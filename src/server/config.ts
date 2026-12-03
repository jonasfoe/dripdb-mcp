import * as path from "path";
import { parseToolPolicies } from "../policy";
import type { DbDialect, McpServerEnvConfig, SslMode } from "../types";

export function logStderr(level: "info" | "warn" | "error", message: string): void {
  const ts = new Date().toISOString();
  process.stderr.write(`[dripdb-mcp ${ts}] [${level}] ${message}\n`);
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

function parseDialect(raw: string | undefined): DbDialect {
  if (raw === "mysql" || raw === "postgres") return raw;
  throw new Error(
    `Missing or invalid DRIPDB_MCP_DIALECT (${raw ?? "unset"}); expected "mysql" or "postgres".`
  );
}

function parseSslMode(raw: string | undefined): SslMode {
  if (raw === "disable" || raw === "require" || raw === "skip-verify") {
    return raw;
  }
  return "disable";
}

export function loadConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env
): McpServerEnvConfig {
  const dialect = parseDialect(env.DRIPDB_MCP_DIALECT);
  const host = env.DRIPDB_MCP_HOST?.trim() ?? "";
  if (!host) {
    throw new Error("Missing DRIPDB_MCP_HOST in MCP server environment.");
  }

  const database = env.DRIPDB_MCP_DATABASE?.trim() ?? "";
  if (!database) {
    throw new Error("Missing DRIPDB_MCP_DATABASE in MCP server environment.");
  }

  const user = env.DRIPDB_MCP_USER?.trim() ?? "";
  if (!user) {
    throw new Error("Missing DRIPDB_MCP_USER in MCP server environment.");
  }

  const defaultPort = dialect === "postgres" ? 5432 : 3306;
  const port = parsePositiveInt(env.DRIPDB_MCP_PORT, defaultPort, 1);
  if (port > 65535) {
    throw new Error(`Invalid DRIPDB_MCP_PORT: ${port}`);
  }

  const exportDirRaw = env.DRIPDB_MCP_EXPORT_DIR?.trim() || ".dripdb-exports";
  const exportDir = path.resolve(exportDirRaw);

  return {
    connectionId: env.DRIPDB_MCP_CONNECTION_ID?.trim() || "default",
    connectionName: env.DRIPDB_MCP_CONNECTION_NAME?.trim() || `${database} (${host})`,
    dialect,
    host,
    port,
    database,
    user,
    password: env.DRIPDB_MCP_PASSWORD ?? "",
    ssl: parseSslMode(env.DRIPDB_MCP_SSL),
    exportDir,
    requireReason: parseBooleanEnv(env.DRIPDB_MCP_REQUIRE_REASON, true),
    toolPolicies: parseToolPolicies(env.DRIPDB_MCP_TOOL_POLICIES),
    queryTimeoutMs: parsePositiveInt(env.DRIPDB_MCP_QUERY_TIMEOUT_MS, 15000, 1000),
    maxPreviewRows: parsePositiveInt(env.DRIPDB_MCP_MAX_PREVIEW_ROWS, 100, 1),
    maxPayloadBytes: parsePositiveInt(env.DRIPDB_MCP_MAX_PAYLOAD_BYTES, 65536, 4096),
    maxCellBytes: parsePositiveInt(env.DRIPDB_MCP_MAX_CELL_BYTES, 4096, 256),
    maxExportRows: parsePositiveInt(env.DRIPDB_MCP_MAX_EXPORT_ROWS, 1000000, 1),
    maxConcurrentQueries: parsePositiveInt(env.DRIPDB_MCP_MAX_CONCURRENT, 2, 1),
    maxQueriesPerMinute: parsePositiveInt(env.DRIPDB_MCP_MAX_QPM, 60, 1),
  };
}
