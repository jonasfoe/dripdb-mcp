import * as path from "path";
import {
  DEFAULT_TOOL_POLICIES,
  sanitizeConnectionLimits,
  sanitizeCustomInstructions,
  sanitizeToolPolicies,
} from "../policy";
import type {
  ConnectionMcpPolicy,
  DbConnectionParams,
  McpRuntimeSettings,
  McpServerConfig,
  SslMode,
} from "../types";
import { normalizeCertFingerprint256 } from "./db/tls";
import { sanitizeDbSkillTableName } from "./dbSkill";

export type ServerLogLevel = "info" | "warn" | "error";
export type ServerLogSink = (level: ServerLogLevel, message: string) => void;

const defaultServerLogSink: ServerLogSink = (level, message) => {
  const ts = new Date().toISOString();
  process.stderr.write(`[dripdb-mcp ${ts}] [${level}] ${message}\n`);
};

let serverLogSink: ServerLogSink = defaultServerLogSink;

export function setServerLogger(sink: ServerLogSink | null): void {
  serverLogSink = sink ?? defaultServerLogSink;
}

export function logServer(level: ServerLogLevel, message: string): void {
  serverLogSink(level, message);
}

function resolveValidatedTlsSettings(opts: {
  sslRaw: string | undefined;
  pinRaw: string | undefined;
}): { ssl: SslMode; sslCertFingerprint256: string | null } {
  const trimmedSsl = opts.sslRaw?.trim();
  let ssl: SslMode;
  if (!trimmedSsl) {
    ssl = "require";
  } else if (
    trimmedSsl === "require" ||
    trimmedSsl === "pin-cert" ||
    trimmedSsl === "disable" ||
    trimmedSsl === "skip-verify"
  ) {
    ssl = trimmedSsl;
  } else {
    throw new Error(
      `Invalid TLS mode (${trimmedSsl}); expected "require", "pin-cert", "disable", or "skip-verify".`
    );
  }

  const trimmedPin = opts.pinRaw?.trim() ?? "";
  let sslCertFingerprint256: string | null = null;
  if (trimmedPin) {
    const normalized = normalizeCertFingerprint256(trimmedPin);
    if (!normalized) {
      throw new Error(
        "Invalid sslCertFingerprint256 SHA-256 fingerprint in connection configuration."
      );
    }
    sslCertFingerprint256 = normalized;
  }
  if (ssl === "pin-cert" && !sslCertFingerprint256) {
    throw new Error(
      'TLS mode "pin-cert" requires a valid sslCertFingerprint256 SHA-256 fingerprint.'
    );
  }
  return { ssl, sslCertFingerprint256 };
}

function clampInt(val: number, fallback: number, min: number): number {
  if (!Number.isFinite(val)) return fallback;
  const floored = Math.floor(val);
  return floored < min ? fallback : floored;
}

/**
 * Build an in-memory `McpServerConfig` directly from DripDB connection
 * params, settings, and policy without ever exposing credentials in `env`.
 */
export function buildConfigFromConnectionParams(opts: {
  params: DbConnectionParams;
  settings: McpRuntimeSettings;
  policy: ConnectionMcpPolicy;
  resolvedExportDir: string;
}): McpServerConfig {
  const { params, settings, policy, resolvedExportDir } = opts;
  const host = params.host?.trim() ?? "";
  if (!host) {
    throw new Error("Missing database host in connection configuration.");
  }
  const database = params.database?.trim() ?? "";
  if (!database && params.dialect !== "mysql") {
    throw new Error("Missing database name in connection configuration.");
  }
  const user = params.user?.trim() ?? "";
  if (!user) {
    throw new Error("Missing database user in connection configuration.");
  }

  const { ssl, sslCertFingerprint256 } = resolveValidatedTlsSettings({
    sslRaw: params.ssl,
    pinRaw: params.sslCertFingerprint256,
  });

  let dbSkillTable: string | null = null;
  if (policy.loadDbSkill === true) {
    const rawTable =
      policy.dbSkillTable?.trim() || settings.dbSkillTable.trim();
    dbSkillTable = sanitizeDbSkillTableName(rawTable);
    if (rawTable && !dbSkillTable) {
      logServer(
        "warn",
        `Ignoring invalid DB skill table identifier "${rawTable}".`
      );
    }
  }

  const limits = sanitizeConnectionLimits(policy.limits);
  const customInstructions = sanitizeCustomInstructions(policy.customInstructions);
  const maxExportMb = clampInt(limits?.maxExportMb ?? settings.maxExportMb, 100, 0);
  const exportStageRamMb = Math.min(
    2048,
    clampInt(settings.exportStageRamMb ?? 100, 100, 0)
  );

  return {
    connectionId: params.id.trim() || "default",
    connectionName:
      params.name.trim() ||
      (database ? `${database} (${host})` : `${host}:${clampInt(params.port, params.dialect === "postgres" ? 5432 : 3306, 1)}`),
    dialect: params.dialect,
    host,
    port: clampInt(params.port, params.dialect === "postgres" ? 5432 : 3306, 1),
    database,
    user,
    password: params.password ?? "",
    ssl,
    sslCertFingerprint256,
    exportDir: path.resolve(resolvedExportDir.trim() || ".dripdb-exports"),
    toolPolicies: sanitizeToolPolicies(policy.tools, DEFAULT_TOOL_POLICIES),
    queryTimeoutMs: Math.min(
      300000,
      clampInt(limits?.queryTimeoutMs ?? settings.queryTimeoutMs, 15000, 1000)
    ),
    exportTimeoutMs: Math.min(
      1800000,
      clampInt(
        limits?.exportTimeoutMs ?? settings.exportTimeoutMs,
        120000,
        1000
      )
    ),
    maxPreviewRows: Math.min(1000, clampInt(settings.maxPreviewRows, 100, 1)),
    maxPayloadBytes: Math.min(10 * 1024 * 1024, clampInt(settings.maxPayloadBytes, 65536, 4096)),
    maxCellBytes: Math.min(1024 * 1024, clampInt(settings.maxCellBytes, 4096, 256)),
    maxExportRows: clampInt(limits?.maxExportRows ?? settings.maxExportRows, 1000000, 0),
    maxExportBytes: maxExportMb > 0 ? maxExportMb * 1024 * 1024 : 0,
    exportStageRamBytes: exportStageRamMb * 1024 * 1024,
    maxConcurrentQueries: Math.min(
      16,
      clampInt(limits?.maxConcurrentQueries ?? settings.maxConcurrentQueries, 2, 1)
    ),
    maxQueriesPerMinute: clampInt(
      limits?.maxQueriesPerMinute ?? settings.maxQueriesPerMinute,
      5,
      0
    ),
    dbSkillTable,
    customInstructions: customInstructions || null,
  };
}
