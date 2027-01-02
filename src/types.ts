export type DbDialect = "mysql" | "postgres";

export type SslMode = "require" | "pin-cert" | "disable" | "skip-verify";

export type ExportFormat = "csv" | "tsv" | "parquet";

export type PolicyScope = "workspace" | "user";

export type McpToolName =
  | "list_tables"
  | "describe_table"
  | "explain_query"
  | "run_query"
  | "export_query"
  | "execute_write"
  | "execute_script";

export type ToolGatePolicy =
  | "off"
  | "allow"
  | "confirm_before"
  | "review_results"
  | "confirm_and_review";

export type ExportToolGatePolicy = ToolGatePolicy;

export type WriteToolGatePolicy = "off" | "allow" | "confirm_before";

export type ScriptToolGatePolicy = "off" | "allow" | "confirm_before";

export interface ToolPolicyEntry<G extends ToolGatePolicy = ToolGatePolicy> {
  gate: G;
  requireReason: boolean;
  rateLimited: boolean;
}

export interface ConnectionToolPolicies {
  list_tables: ToolPolicyEntry<ToolGatePolicy>;
  describe_table: ToolPolicyEntry<ToolGatePolicy>;
  explain_query: ToolPolicyEntry<ToolGatePolicy>;
  run_query: ToolPolicyEntry<ToolGatePolicy>;
  export_query: ToolPolicyEntry<ExportToolGatePolicy>;
  execute_write: ToolPolicyEntry<WriteToolGatePolicy>;
  execute_script: ToolPolicyEntry<ScriptToolGatePolicy>;
}

export type ToolPresetId =
  | "safe_read"
  | "review_results"
  | "schema_only"
  | "unrestricted_read"
  | "dev_read_write";

export interface ConnectionLimitsOverride {
  queryTimeoutMs?: number;
  exportTimeoutMs?: number;
  maxConcurrentQueries?: number;
  maxQueriesPerMinute?: number;
  maxExportRows?: number;
  maxExportMb?: number;
}

export interface ConnectionMcpPolicy {
  enabled: boolean;
  tools: ConnectionToolPolicies;
  loadDbSkill?: boolean;
  dbSkillTable?: string;
  customInstructions?: string;
  limits?: ConnectionLimitsOverride;
}

export interface DripDbConnectionSummary {
  id: string;
  uri: string;
  name: string;
  detail: string;
  format: DbDialect;
  defaultEnabled: boolean;
  allowWrite?: boolean;
}

export interface DbConnectionParams {
  id: string;
  name: string;
  dialect: DbDialect;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: SslMode;
  sslCertFingerprint256?: string;
  sslCertSummary?: string;
  defaultEnabled?: boolean;
  allowWrite?: boolean;
  readOnly?: boolean;
}

export interface DripDbApiV1 {
  readonly version: 1;
  onDidChangeConnections?(listener: () => void): { dispose(): void };
  listConnections(): Promise<DripDbConnectionSummary[]>;
  listDatabases?(uri: string): Promise<string[]>;
  getSchema?(uri: string): Promise<{ tables: unknown[] }>;
  deliverCredentials(
    uri: string,
    requestId: string,
    recipientExtensionId?: string
  ): Promise<boolean>;
}

export interface McpRuntimeSettings {
  queryTimeoutMs: number;
  exportTimeoutMs: number;
  maxPreviewRows: number;
  maxPayloadBytes: number;
  maxCellBytes: number;
  maxExportRows: number;
  maxExportMb: number;
  exportStageRamMb?: number;
  maxConcurrentQueries: number;
  maxQueriesPerMinute: number;
  exportDirectory: string;
  dbSkillTable: string;
}

export interface McpServerConfig {
  connectionId: string;
  connectionName: string;
  dialect: DbDialect;
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: SslMode;
  sslCertFingerprint256: string | null;
  exportDir: string;
  toolPolicies: ConnectionToolPolicies;
  queryTimeoutMs: number;
  exportTimeoutMs?: number;
  maxPreviewRows: number;
  maxPayloadBytes: number;
  maxCellBytes: number;
  maxExportRows: number;
  maxExportBytes: number;
  exportStageRamBytes?: number;
  maxConcurrentQueries: number;
  maxQueriesPerMinute: number;
  dbSkillTable: string | null;
  customInstructions: string | null;
}

export interface TableSummary {
  schema: string | null;
  name: string;
  qualifiedName: string;
  tableType: string;
  estimatedRows: number | null;
}

export interface ColumnDescription {
  name: string;
  dataType: string;
  columnType: string;
  nullable: boolean;
  key: string | null;
  defaultValue: string | null;
  extra: string | null;
}

export interface IndexDescription {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
  type: string | null;
}

export interface ForeignKeyDescription {
  name: string;
  columns: string[];
  referencedSchema: string;
  referencedTable: string;
  referencedColumns: string[];
  onUpdate?: string | null;
  onDelete?: string | null;
}

export interface QueryPreviewResult {
  columns: Array<{ name: string; type: string }>;
  rows: unknown[][];
  rowsReturned: number;
  truncated: boolean;
  truncatedReason: "row_limit" | "byte_limit" | null;
  executionMs: number;
}

export interface ExportResult {
  filePath: string;
  fileSizeBytes?: number;
  sqlFilePath?: string;
  format: ExportFormat;
  columns: Array<{ name: string; type: string }>;
  rowCount: number;
  truncated: boolean;
  truncatedReason?: "row_limit" | "byte_limit" | null;
  sampleRows: unknown[][];
  executionMs: number;
}

export interface WriteResult {
  affectedRows: number | null;
  insertId?: string | null;
  columns?: Array<{ name: string; type: string }>;
  returnedRows?: unknown[][];
  returnedRowsTruncated?: boolean;
  dryRun: boolean;
  committed: boolean;
  executionMs: number;
}

export interface ServerBackendInfo {
  engine: "MySQL" | "MariaDB" | "PostgreSQL";
  version: string;
}

export interface ScriptStatementSummary {
  index: number;
  command?: string;
  affectedRows: number | null;
  insertId?: string | null;
  columns?: Array<{ name: string; type: string }>;
  rows?: unknown[][];
  rowsTruncated?: boolean;
}

export interface ScriptResult {
  statementCount: number;
  results: ScriptStatementSummary[];
  executionMs: number;
}
