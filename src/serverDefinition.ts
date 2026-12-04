import { serializeToolPolicies } from "./policy";
import type {
  ConnectionMcpPolicy,
  DbConnectionParams,
  DripDbConnectionSummary,
  McpRuntimeSettings,
  NodeRuntimeMode,
} from "./types";

export interface NodeLaunchSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * Resolve the executable command, argv, and base environment used to launch
 * the bundled MCP server without placing any credentials in argv.
 */
export function resolveNodeLaunchCommand(opts: {
  mode: NodeRuntimeMode;
  customNodePath: string;
  processExecPath: string;
  serverScriptPath: string;
}): NodeLaunchSpec {
  const args = [opts.serverScriptPath];
  if (opts.mode === "node") {
    return { command: "node", args, env: {} };
  }
  if (opts.mode === "custom") {
    const trimmed = opts.customNodePath.trim();
    return { command: trimmed || "node", args, env: {} };
  }
  return {
    command: opts.processExecPath,
    args,
    env: { ELECTRON_RUN_AS_NODE: "1" },
  };
}

export function buildServerLabel(conn: DripDbConnectionSummary): string {
  const dialectTag = conn.format === "postgres" ? "PostgreSQL" : "MySQL";
  return `DripDB: ${conn.name} (${dialectTag})`;
}

export function buildBaseServerEnv(opts: {
  conn: DripDbConnectionSummary;
  settings: McpRuntimeSettings;
  policy: ConnectionMcpPolicy;
  resolvedExportDir: string;
  baseEnv?: Record<string, string>;
}): Record<string, string> {
  const env: Record<string, string> = {
    ...(opts.baseEnv ?? {}),
    DRIPDB_MCP_CONNECTION_ID: opts.conn.id,
    DRIPDB_MCP_CONNECTION_NAME: opts.conn.name,
    DRIPDB_MCP_DIALECT: opts.conn.format,
    DRIPDB_MCP_EXPORT_DIR: opts.resolvedExportDir,
    DRIPDB_MCP_TOOL_POLICIES: serializeToolPolicies(opts.policy.tools),
    DRIPDB_MCP_QUERY_TIMEOUT_MS: String(opts.settings.queryTimeoutMs),
    DRIPDB_MCP_MAX_PREVIEW_ROWS: String(opts.settings.maxPreviewRows),
    DRIPDB_MCP_MAX_PAYLOAD_BYTES: String(opts.settings.maxPayloadBytes),
    DRIPDB_MCP_MAX_CELL_BYTES: String(opts.settings.maxCellBytes),
    DRIPDB_MCP_MAX_EXPORT_ROWS: String(opts.settings.maxExportRows),
    DRIPDB_MCP_MAX_CONCURRENT: String(opts.settings.maxConcurrentQueries),
    DRIPDB_MCP_MAX_QPM: String(opts.settings.maxQueriesPerMinute),
  };
  if (opts.policy.loadDbSkill === true) {
    const resolvedTable =
      opts.policy.dbSkillTable?.trim() || opts.settings.dbSkillTable.trim();
    if (resolvedTable) {
      env.DRIPDB_MCP_DB_SKILL_TABLE = resolvedTable;
    }
  }
  return env;
}

/**
 * Inject resolved connection parameters into the server's in-memory env map.
 * Never logs or writes secrets to argv or disk.
 */
export function injectCredentialsIntoEnv(
  existingEnv: Record<string, string | number | null>,
  params: DbConnectionParams
): Record<string, string | number | null> {
  const result: Record<string, string | number | null> = {
    ...existingEnv,
    DRIPDB_MCP_CONNECTION_ID: params.id,
    DRIPDB_MCP_CONNECTION_NAME: params.name,
    DRIPDB_MCP_DIALECT: params.dialect,
    DRIPDB_MCP_HOST: params.host,
    DRIPDB_MCP_PORT: String(params.port),
    DRIPDB_MCP_DATABASE: params.database,
    DRIPDB_MCP_USER: params.user,
    DRIPDB_MCP_PASSWORD: params.password,
    DRIPDB_MCP_SSL: params.ssl,
  };
  const pin = params.sslCertFingerprint256?.trim();
  if (pin) {
    result.DRIPDB_MCP_SSL_CERT_SHA256 = pin;
  } else {
    delete result.DRIPDB_MCP_SSL_CERT_SHA256;
  }
  return result;
}

export function redactEnvForDiagnostics(
  env: Record<string, string | number | null>
): Record<string, string | number | null> {
  const copy: Record<string, string | number | null> = { ...env };
  if ("DRIPDB_MCP_PASSWORD" in copy) {
    copy.DRIPDB_MCP_PASSWORD = "<redacted>";
  }
  return copy;
}
