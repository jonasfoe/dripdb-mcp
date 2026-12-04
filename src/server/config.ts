import * as path from "path";
import { parseToolPolicies } from "../policy";
import type { DbDialect, McpServerEnvConfig, SslMode } from "../types";
import { normalizeCertFingerprint256 } from "./db/tls";
import { sanitizeDbSkillTableName } from "./dbSkill";

export function logStderr(level: "info" | "warn" | "error", message: string): void {
  const ts = new Date().toISOString();
  process.stderr.write(`[dripdb-mcp ${ts}] [${level}] ${message}\n`);
}

function getSafeEnvDiagnosticSuffix(env: NodeJS.ProcessEnv): string {
  const keys = Object.keys(env)
    .filter((k) => k.startsWith("DRIPDB_MCP_"))
    .sort();
  return ` (received DRIPDB_MCP_* keys: ${JSON.stringify(keys)})`;
}

function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  min = 1
): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

function parseBooleanEnv(raw: string | undefined, fallback: boolean): boolean {
  if (!raw) return fallback;
  const norm = raw.trim().toLowerCase();
  if (norm === "0" || norm === "false" || norm === "no") return false;
  if (norm === "1" || norm === "true" || norm === "yes") return true;
  return fallback;
}

function parseDialect(
  raw: string | undefined,
  envForDiag: NodeJS.ProcessEnv
): DbDialect {
  if (raw === "mysql" || raw === "postgres") return raw;
  throw new Error(
    `Missing or invalid DRIPDB_MCP_DIALECT (${raw ?? "unset"}); expected "mysql" or "postgres".${getSafeEnvDiagnosticSuffix(envForDiag)}`
  );
}

function parseSslMode(
  raw: string | undefined,
  envForDiag: NodeJS.ProcessEnv
): SslMode {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return "require";
  }
  if (
    trimmed === "require" ||
    trimmed === "pin-cert" ||
    trimmed === "disable" ||
    trimmed === "skip-verify"
  ) {
    return trimmed;
  }
  throw new Error(
    `Invalid DRIPDB_MCP_SSL (${trimmed}); expected "require", "pin-cert", "disable", or "skip-verify".${getSafeEnvDiagnosticSuffix(envForDiag)}`
  );
}

export function loadConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): McpServerEnvConfig {
  const diag = getSafeEnvDiagnosticSuffix(env);
  const dialect = parseDialect(env.DRIPDB_MCP_DIALECT, env);
  const host = env.DRIPDB_MCP_HOST?.trim() ?? "";
  if (!host) {
    throw new Error(`Missing DRIPDB_MCP_HOST in MCP server environment.${diag}`);
  }

  const database = env.DRIPDB_MCP_DATABASE?.trim() ?? "";
  if (!database) {
    throw new Error(`Missing DRIPDB_MCP_DATABASE in MCP server environment.${diag}`);
  }

  const user = env.DRIPDB_MCP_USER?.trim() ?? "";
  if (!user) {
    throw new Error(`Missing DRIPDB_MCP_USER in MCP server environment.${diag}`);
  }

  const defaultPort = dialect === "postgres" ? 5432 : 3306;
  const port = parsePositiveInt(env.DRIPDB_MCP_PORT, defaultPort, 1);
  if (port > 65535) {
    throw new Error(`Invalid DRIPDB_MCP_PORT: ${port}`);
  }

  const exportDirRaw = env.DRIPDB_MCP_EXPORT_DIR?.trim() || ".dripdb-exports";
  const exportDir = path.resolve(exportDirRaw);

  const legacyReason = parseBooleanEnv(env.DRIPDB_MCP_REQUIRE_REASON, true);
  const rawDbSkillTable = env.DRIPDB_MCP_DB_SKILL_TABLE?.trim() || "";
  const dbSkillTable = sanitizeDbSkillTableName(rawDbSkillTable);
  if (rawDbSkillTable && !dbSkillTable) {
    logStderr(
      "warn",
      `Ignoring invalid DRIPDB_MCP_DB_SKILL_TABLE identifier "${rawDbSkillTable}".`
    );
  }

  const ssl = parseSslMode(env.DRIPDB_MCP_SSL, env);
  const rawPin = env.DRIPDB_MCP_SSL_CERT_SHA256?.trim() ?? "";
  let sslCertFingerprint256: string | null = null;
  if (rawPin) {
    const normalized = normalizeCertFingerprint256(rawPin);
    if (!normalized) {
      throw new Error(
        `Invalid DRIPDB_MCP_SSL_CERT_SHA256 fingerprint in MCP server environment.${diag}`
      );
    }
    sslCertFingerprint256 = normalized;
  }
  if (ssl === "pin-cert" && !sslCertFingerprint256) {
    throw new Error(
      `DRIPDB_MCP_SSL="pin-cert" requires a valid DRIPDB_MCP_SSL_CERT_SHA256 fingerprint.${diag}`
    );
  }

  return {
    connectionId: env.DRIPDB_MCP_CONNECTION_ID?.trim() || "default",
    connectionName: env.DRIPDB_MCP_CONNECTION_NAME?.trim() || `${database} (${host})`,
    dialect,
    host,
    port,
    database,
    user,
    password: env.DRIPDB_MCP_PASSWORD ?? "",
    ssl,
    sslCertFingerprint256,
    exportDir,
    toolPolicies: parseToolPolicies(env.DRIPDB_MCP_TOOL_POLICIES, legacyReason),
    queryTimeoutMs: parsePositiveInt(env.DRIPDB_MCP_QUERY_TIMEOUT_MS, 15000, 1000),
    maxPreviewRows: parsePositiveInt(env.DRIPDB_MCP_MAX_PREVIEW_ROWS, 100, 1),
    maxPayloadBytes: parsePositiveInt(env.DRIPDB_MCP_MAX_PAYLOAD_BYTES, 65536, 4096),
    maxCellBytes: parsePositiveInt(env.DRIPDB_MCP_MAX_CELL_BYTES, 4096, 256),
    maxExportRows: parsePositiveInt(env.DRIPDB_MCP_MAX_EXPORT_ROWS, 1000000, 1),
    maxConcurrentQueries: parsePositiveInt(env.DRIPDB_MCP_MAX_CONCURRENT, 2, 1),
    maxQueriesPerMinute: parsePositiveInt(env.DRIPDB_MCP_MAX_QPM, 60, 1),
    dbSkillTable,
  };
}
