import * as fs from "fs";
import * as path from "path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { McpServerConfig, ServerBackendInfo } from "../types";
import type { DbAdapter, StagedExportHandle } from "./db/adapter";
import {
  buildConnectionSkillResourceMarkdown,
  buildServerInstructions,
  formatByteBudget,
  formatTimeoutLabel,
  type LoadedDbSkill,
} from "./dbSkill";
import {
  executeWithPolicy,
  formatBeforeExecutionMessage,
  formatResultReviewMessage,
} from "./elicitation";
import { sweepStaleStagingFiles } from "./exporters/stagedFileSink";
import { writeAtomicFile } from "./exporters/atomicCommit";
import {
  assertExportTargetAvailable,
  ConcurrencyLimiter,
  resolveExportPath,
  TokenBucketRateLimiter,
} from "./guardrails";

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

async function writeSqlSidecar(
  sqlFilePath: string,
  sql: string,
  overwrite: boolean
): Promise<void> {
  const content = `${sql.trimEnd()}\n`;
  await writeAtomicFile(sqlFilePath, content, overwrite, "utf8");
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function jsonContent(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errorContent(message: string) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: message,
      },
    ],
  };
}

function buildReasonSchema(required: boolean) {
  const base = z
    .string()
    .trim()
    .max(300)
    .describe(
      "Brief explanation of why this query/action is needed and what you expect to learn."
    );
  return required
    ? base.min(
        5,
        "Provide a brief purpose (at least 5 characters) explaining why this action is needed."
      )
    : base.optional();
}

export interface McpServerLimiters {
  rateLimiter?: TokenBucketRateLimiter;
  concurrency?: ConcurrencyLimiter;
  progressIntervalMs?: number;
}

interface ToolCallExtraLike {
  signal?: AbortSignal;
  _meta?: {
    progressToken?: string | number;
  };
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      message?: string;
    };
  }) => Promise<void>;
}

export function createDripDbMcpServer(
  config: McpServerConfig,
  adapter: DbAdapter,
  dbSkill?: LoadedDbSkill | null,
  backendInfo?: ServerBackendInfo | null,
  limiters?: McpServerLimiters
): McpServer {
  const rateLimiter =
    limiters?.rateLimiter ?? new TokenBucketRateLimiter(config.maxQueriesPerMinute);
  const concurrency =
    limiters?.concurrency ?? new ConcurrencyLimiter(config.maxConcurrentQueries);
  const progressIntervalMs = limiters?.progressIntervalMs ?? 10_000;

  const runGuarded = async <T>(
    extra: ToolCallExtraLike,
    rateLimited: boolean,
    fn: () => Promise<T>
  ): Promise<T> => {
    if (rateLimited) {
      rateLimiter.assertAllowed();
    }
    return concurrency.run(async () => {
      if (extra.signal?.aborted) {
        throw new Error("Request aborted.");
      }
      const progressToken = extra._meta?.progressToken;
      const sendNotification = extra.sendNotification;
      const startedAt = Date.now();
      let timer: ReturnType<typeof setInterval> | undefined;
      if (
        progressToken !== undefined &&
        typeof sendNotification === "function" &&
        progressIntervalMs > 0
      ) {
        timer = setInterval(() => {
          const elapsedSec = Math.max(
            1,
            Math.round((Date.now() - startedAt) / 1000)
          );
          void Promise.resolve(
            sendNotification({
              method: "notifications/progress",
              params: {
                progressToken,
                progress: elapsedSec,
                message: `Executing database query (${elapsedSec}s elapsed)...`,
              },
            })
          ).catch(() => {});
        }, progressIntervalMs);
        timer.unref?.();
      }
      try {
        return await fn();
      } finally {
        if (timer) {
          clearInterval(timer);
        }
      }
    });
  };

  const queryTimeoutLabel = formatTimeoutLabel(config.queryTimeoutMs);
  const exportTimeoutLabel = formatTimeoutLabel(
    config.exportTimeoutMs ?? config.queryTimeoutMs
  );
  const exportRowsLabel =
    config.maxExportRows > 0
      ? `${config.maxExportRows.toLocaleString("en-US")} rows`
      : "unlimited rows";
  const exportSizeLabel =
    config.maxExportBytes > 0
      ? formatByteBudget(config.maxExportBytes)
      : "unlimited size";

  const server = new McpServer(
    {
      name: "dripdb-mcp",
      version: "0.1.0",
    },
    {
      capabilities: {
        resources: {},
      },
      instructions: buildServerInstructions(config, dbSkill, backendInfo),
    }
  );

  const skillResourceMarkdown = buildConnectionSkillResourceMarkdown(
    dbSkill,
    config.customInstructions
  );
  if (skillResourceMarkdown) {
    const resourceDesc =
      dbSkill && config.customInstructions
        ? `Domain guidance loaded from ${dbSkill.tableName} plus user-provided notes on ${config.connectionName}`
        : dbSkill
          ? `Domain guidance loaded from ${dbSkill.tableName} on ${config.connectionName}`
          : `User-provided connection notes on ${config.connectionName}`;
    server.registerResource(
      "database-skill",
      `dripdb://${encodeURIComponent(config.connectionId)}/skill`,
      {
        title: `${config.connectionName} — Connection Guidance`,
        description: resourceDesc,
        mimeType: "text/markdown",
      },
      async (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: skillResourceMarkdown,
          },
        ],
      })
    );
  }

  const listPolicy = config.toolPolicies.list_tables;
  if (listPolicy.gate !== "off") {
    const schemaParamDesc =
      config.dialect === "postgres"
        ? "Optional schema name to filter tables (defaults to all non-system schemas)."
        : config.database
          ? `Optional database/schema name on the same host (defaults to "${config.database}").`
          : "Database/schema name on the same host (no default database set — omit to discover `accessibleSchemas`, then pass `schema` to list tables).";

    server.registerTool(
      "list_tables",
      {
        title: "List Database Tables",
        description: `List tables and views in "${config.connectionName}" (${config.dialect}) with estimated row counts, plus \`accessibleSchemas\` (accessible databases/schemas on the connection). Pass optional \`schema\` to inspect another accessible database/schema.`,
        inputSchema: {
          schema: z.string().min(1).optional().describe(schemaParamDesc),
          reason: buildReasonSchema(listPolicy.requireReason),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ schema, reason }, extra) => {
        try {
          const targetSchema =
            schema?.trim() ||
            (config.dialect === "postgres"
              ? undefined
              : config.database || undefined);
          const detailLines =
            config.dialect === "postgres"
              ? [
                  `Database: ${config.database}`,
                  ...(targetSchema ? [`Schema: ${targetSchema}`] : []),
                ]
              : [
                  targetSchema
                    ? `Database/schema: ${targetSchema}`
                    : "Scope: Server-level (discover accessible schemas)",
                ];

          const outcome = await executeWithPolicy({
            client: server.server,
            toolName: "list_tables",
            policy: listPolicy.gate,
            signal: extra.signal,
            beforeMessage: formatBeforeExecutionMessage({
              toolName: "list_tables",
              connectionName: config.connectionName,
              dialect: config.dialect,
              reason,
              detailLines,
            }),
            execute: () =>
              runGuarded(extra, listPolicy.rateLimited, async () => {
                const tables = await adapter.listTables(
                  targetSchema,
                  extra.signal
                );
                const accessibleSchemas = adapter.listSchemas
                  ? await adapter.listSchemas(extra.signal)
                  : undefined;
                return { tables, accessibleSchemas };
              }),
            formatReviewMessage: ({ tables, accessibleSchemas }) => {
              const scopeNote = targetSchema
                ? ` in ${targetSchema}`
                : config.dialect === "mysql"
                  ? " (server-level — pass `schema` to list tables)"
                  : "";
              const schemasNote = accessibleSchemas
                ? ` (${accessibleSchemas.length} accessible schema(s))`
                : "";
              return formatResultReviewMessage({
                toolName: "list_tables",
                connectionName: config.connectionName,
                dialect: config.dialect,
                reason,
                summaryLine: `Found ${tables.length} table(s)/view(s)${scopeNote}${schemasNote}.`,
                previewTable: {
                  columns: ["Table", "Type", "Est. Rows"],
                  rows: tables
                    .slice(0, 5)
                    .map((t) => [t.qualifiedName, t.tableType, t.estimatedRows]),
                  totalRows: tables.length,
                },
              });
            },
          });
          if (outcome.declined) return errorContent(outcome.message);
          return jsonContent({
            connection: config.connectionName,
            dialect: config.dialect,
            database: config.database,
            ...(targetSchema ? { schema: targetSchema } : {}),
            ...(outcome.result.accessibleSchemas
              ? { accessibleSchemas: outcome.result.accessibleSchemas }
              : {}),
            ...(!config.database && !targetSchema
              ? {
                  note: "No default database is configured on this server connection; pass `schema` to `list_tables`/`describe_table` and qualify tables as `schema.table` in SQL.",
                }
              : {}),
            tables: outcome.result.tables,
          });
        } catch (err) {
          return errorContent(formatErrorMessage(err));
        }
      }
    );
  }

  const describePolicy = config.toolPolicies.describe_table;
  if (describePolicy.gate !== "off") {
    server.registerTool(
      "describe_table",
      {
        title: "Describe Table Columns, Indexes, Foreign Keys & Views",
        description:
          "Inspect column names, data types, nullability, defaults, full index definitions, foreign key constraints, and view SQL definitions for a table or view in the connected database/schema or any accessible database/schema on the same host (no need to run SHOW INDEX / SHOW CREATE VIEW via run_query).",
        inputSchema: {
          table: z
            .string()
            .min(1)
            .describe(
              "Table name to describe (or 'schema.table' / 'database.table' when `schema` is omitted)."
            ),
          schema: z
            .string()
            .min(1)
            .optional()
            .describe(
              config.dialect === "postgres"
                ? "Schema name (defaults to 'public')."
                : config.database
                  ? `Database/schema name on the same host (defaults to "${config.database}").`
                  : "Database/schema name on the same host (required when no default database is configured, unless `table` is qualified as `schema.table`)."
            ),
          reason: buildReasonSchema(describePolicy.requireReason),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ table, schema, reason }, extra) => {
        try {
          const quoteChar = config.dialect === "mysql" ? "`" : '"';
          const stripIdentQuotes = (value: string): string => {
            const trimmed = value.trim();
            if (
              trimmed.length >= 2 &&
              trimmed.startsWith(quoteChar) &&
              trimmed.endsWith(quoteChar)
            ) {
              return trimmed
                .slice(1, -1)
                .replaceAll(quoteChar + quoteChar, quoteChar);
            }
            return trimmed;
          };
          const splitQualifiedTable = (raw: string): string[] => {
            const parts: string[] = [];
            let cur = "";
            let inQuote = false;
            for (let i = 0; i < raw.length; i++) {
              const ch = raw[i];
              if (ch === quoteChar) {
                if (inQuote && raw[i + 1] === quoteChar) {
                  cur += quoteChar + quoteChar;
                  i++;
                  continue;
                }
                inQuote = !inQuote;
                cur += ch;
                continue;
              }
              if (ch === "." && !inQuote) {
                parts.push(cur);
                cur = "";
                continue;
              }
              cur += ch;
            }
            parts.push(cur);
            return parts;
          };
          const trimmedTable = table.trim();
          const trimmedSchema = schema ? stripIdentQuotes(schema) : "";
          let resolvedSchema = trimmedSchema || undefined;
          let resolvedTable = stripIdentQuotes(trimmedTable);
          if (!resolvedSchema) {
            const parts = splitQualifiedTable(trimmedTable);
            if (parts.length === 2 && parts[0].trim() && parts[1].trim()) {
              resolvedSchema = stripIdentQuotes(parts[0]);
              resolvedTable = stripIdentQuotes(parts[1]);
            }
          }
          const targetSchema =
            resolvedSchema ??
            (config.dialect === "postgres" ? "public" : config.database);
          if (config.dialect === "mysql" && !targetSchema) {
            return errorContent(
              "No default database is configured on this MySQL connection. Pass `schema` (from `list_tables` `accessibleSchemas`) or qualify the table as `schema.table`."
            );
          }
          const outcome = await executeWithPolicy({
            client: server.server,
            toolName: "describe_table",
            policy: describePolicy.gate,
            signal: extra.signal,
            beforeMessage: formatBeforeExecutionMessage({
              toolName: "describe_table",
              connectionName: config.connectionName,
              dialect: config.dialect,
              reason,
              detailLines: [`Target: ${targetSchema}.${resolvedTable}`],
            }),
            execute: () =>
              runGuarded(extra, describePolicy.rateLimited, async () => {
                const columns = await adapter.describeTable(
                  resolvedTable,
                  targetSchema,
                  extra.signal
                );
                const runOptional = async <T>(
                  fn: (() => Promise<T>) | undefined
                ): Promise<T | undefined> => {
                  if (!fn) return undefined;
                  try {
                    return await fn();
                  } catch (err) {
                    if (extra.signal?.aborted) {
                      throw err;
                    }
                    return undefined;
                  }
                };
                const [indexes, foreignKeys, viewDefinition] = await Promise.all([
                  runOptional(
                    adapter.listIndexes
                      ? () =>
                          adapter.listIndexes!(
                            resolvedTable,
                            targetSchema,
                            extra.signal
                          )
                      : undefined
                  ),
                  runOptional(
                    adapter.listForeignKeys
                      ? () =>
                          adapter.listForeignKeys!(
                            resolvedTable,
                            targetSchema,
                            extra.signal
                          )
                      : undefined
                  ),
                  runOptional(
                    adapter.getViewDefinition
                      ? () =>
                          adapter.getViewDefinition!(
                            resolvedTable,
                            targetSchema,
                            extra.signal
                          )
                      : undefined
                  ),
                ]);
                return { columns, indexes, foreignKeys, viewDefinition };
              }),
            formatReviewMessage: ({ columns, indexes, foreignKeys, viewDefinition }) =>
              formatResultReviewMessage({
                toolName: "describe_table",
                connectionName: config.connectionName,
                dialect: config.dialect,
                reason,
                summaryLine: `${targetSchema}.${resolvedTable}: ${columns.length} column(s)${indexes ? `, ${indexes.length} index(es)` : ""}${foreignKeys?.length ? `, ${foreignKeys.length} foreign key(s)` : ""}${viewDefinition ? ", view definition included" : ""}.`,
                previewTable: {
                  columns: ["Column", "Type", "Nullable", "Key"],
                  rows: columns
                    .slice(0, 5)
                    .map((c) => [
                      c.name,
                      c.columnType,
                      c.nullable ? "YES" : "NO",
                      c.key,
                    ]),
                  totalRows: columns.length,
                },
              }),
          });
          if (outcome.declined) return errorContent(outcome.message);
          return jsonContent({
            table: resolvedTable,
            schema: targetSchema,
            columns: outcome.result.columns,
            ...(outcome.result.indexes ? { indexes: outcome.result.indexes } : {}),
            ...(outcome.result.foreignKeys?.length
              ? { foreignKeys: outcome.result.foreignKeys }
              : {}),
            ...(outcome.result.viewDefinition
              ? { viewDefinition: outcome.result.viewDefinition }
              : {}),
          });
        } catch (err) {
          return errorContent(formatErrorMessage(err));
        }
      }
    );
  }

  const explainPolicy = config.toolPolicies.explain_query;
  if (explainPolicy.gate !== "off") {
    server.registerTool(
      "explain_query",
      {
        title: "Explain SQL Query Plan",
        description:
          "Run plan-only EXPLAIN on a read-only SQL query (SELECT, WITH, VALUES, TABLE) to inspect its execution plan and estimated cost before querying rows. For EXPLAIN ANALYZE on read-only queries use run_query; for EXPLAIN on write statements use execute_write with dry_run=true.",
        inputSchema: {
          sql: z
            .string()
            .min(1)
            .describe("SQL query to explain (without leading EXPLAIN)."),
          reason: buildReasonSchema(explainPolicy.requireReason),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ sql, reason }, extra) => {
        try {
          const outcome = await executeWithPolicy({
            client: server.server,
            toolName: "explain_query",
            policy: explainPolicy.gate,
            signal: extra.signal,
            beforeMessage: formatBeforeExecutionMessage({
              toolName: "explain_query",
              connectionName: config.connectionName,
              dialect: config.dialect,
              reason,
              sql,
            }),
            execute: () =>
              runGuarded(extra, explainPolicy.rateLimited, () =>
                adapter.explainQuery(sql, extra.signal)
              ),
            formatReviewMessage: (plan) =>
              formatResultReviewMessage({
                toolName: "explain_query",
                connectionName: config.connectionName,
                dialect: config.dialect,
                reason,
                sql,
                summaryLine: `Plan returned ${plan.rowsReturned} row(s) in ${plan.executionMs} ms${plan.truncated ? " (truncated)" : ""}.`,
                previewTable: {
                  columns: plan.columns.map((c) => c.name),
                  rows: plan.rows,
                  totalRows: plan.rowsReturned,
                },
              }),
          });
          if (outcome.declined) return errorContent(outcome.message);
          return jsonContent(outcome.result);
        } catch (err) {
          return errorContent(formatErrorMessage(err));
        }
      }
    );
  }

  const runPolicy = config.toolPolicies.run_query;
  if (runPolicy.gate !== "off") {
    server.registerTool(
      "run_query",
      {
        title: "Run Read-Only SQL Preview",
        description:
          `Execute a read-only SQL query for targeted filtering, aggregation, or bounded preview (timeout: ${queryTimeoutLabel}, capped at ${config.maxPreviewRows} rows, ${formatByteBudget(config.maxPayloadBytes)} total, ${formatByteBudget(config.maxCellBytes)}/cell). Reserve export_query for tasks that genuinely require writing a dataset to disk rather than bypassing row caps.`,
        inputSchema: {
          sql: z.string().min(1).describe("Read-only SQL query to execute."),
          max_rows: z
            .number()
            .int()
            .min(1)
            .max(config.maxPreviewRows)
            .optional()
            .describe(`Optional row cap (1-${config.maxPreviewRows}).`),
          reason: buildReasonSchema(runPolicy.requireReason),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ sql, max_rows, reason }, extra) => {
        try {
          const limit = max_rows ?? config.maxPreviewRows;
          const outcome = await executeWithPolicy({
            client: server.server,
            toolName: "run_query",
            policy: runPolicy.gate,
            signal: extra.signal,
            beforeMessage: formatBeforeExecutionMessage({
              toolName: "run_query",
              connectionName: config.connectionName,
              dialect: config.dialect,
              reason,
              detailLines: [`Max rows: ${limit}`, `Timeout: ${queryTimeoutLabel}`],
              sql,
            }),
            execute: () =>
              runGuarded(extra, runPolicy.rateLimited, () =>
                adapter.runQuery(sql, limit, extra.signal)
              ),
            formatReviewMessage: (res) =>
              formatResultReviewMessage({
                toolName: "run_query",
                connectionName: config.connectionName,
                dialect: config.dialect,
                reason,
                sql,
                summaryLine: `${res.rowsReturned} row(s), ${res.columns.length} column(s) in ${res.executionMs} ms${res.truncated ? ` (truncated: ${res.truncatedReason})` : ""}.`,
                previewTable: {
                  columns: res.columns.map((c) => c.name),
                  rows: res.rows,
                  totalRows: res.rowsReturned,
                },
              }),
          });
          if (outcome.declined) return errorContent(outcome.message);
          return jsonContent(outcome.result);
        } catch (err) {
          return errorContent(formatErrorMessage(err));
        }
      }
    );
  }

  const exportPolicy = config.toolPolicies.export_query;
  if (exportPolicy.gate !== "off") {
    const exportMaxRowsSchema =
      config.maxExportRows > 0
        ? z
            .number()
            .int()
            .min(1)
            .max(config.maxExportRows)
            .optional()
            .describe(`Optional maximum row cap (up to ${config.maxExportRows}).`)
        : z
            .number()
            .int()
            .min(1)
            .optional()
            .describe("Optional maximum row cap (unlimited by default).");

    server.registerTool(
      "export_query",
      {
        title: "Export Query Results to Drop Directory",
        description:
          `Stream a read-only SQL query directly into the dedicated drop directory "${config.exportDir}" as a flat file (no subdirectories) (timeout: ${exportTimeoutLabel}, max ${exportRowsLabel}, max ${exportSizeLabel}) and return only the output path, size, schema, row count, and a 5-row sample. Use only when a task genuinely calls for a local file export (not to bypass run_query row caps). If the exported file is needed elsewhere in the workspace, move or copy it from "${config.exportDir}" using your own file tools. Supports 'csv' (default), 'tsv', and 'parquet' (a good option when already working in a compatible local pipeline such as DuckDB, Polars, Arrow-capable Python/R, or DripView). For Parquet exports, pass \`boolean_columns\` to export MySQL/MariaDB TINYINT(1) flags or computed 0/1 expressions as typed booleans. Refuses to overwrite existing files by default unless overwrite=true; set write_sql=true to also save the executed SQL to <outputPath>.sql.`,
        inputSchema: {
          sql: z.string().min(1).describe("Read-only SQL query to export."),
          filename: z
            .string()
            .min(1)
            .describe("Plain output basename (no directory separators; extension is appended from format if omitted). Always written directly inside the dedicated export drop directory."),
          format: z
            .enum(["csv", "tsv", "parquet"])
            .default("csv")
            .describe("Output format: 'csv' (default), 'tsv', or 'parquet'."),
          boolean_columns: z
            .array(z.string().min(1))
            .max(256)
            .optional()
            .describe(
              "Optional list of output column names to export as Parquet booleans (useful for MySQL/MariaDB TINYINT(1) flags or computed 0/1 expressions; only supported when format='parquet'). Fails if a named column is missing or contains a non-boolean value."
            ),
          overwrite: z
            .boolean()
            .default(false)
            .describe("Overwrite existing destination file (and .sql sidecar if write_sql=true). Defaults to false."),
          write_sql: z
            .boolean()
            .default(false)
            .describe("Write the executed SQL statement to <outputPath>.sql alongside the export."),
          max_rows: exportMaxRowsSchema,
          reason: buildReasonSchema(exportPolicy.requireReason),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async (
        {
          sql,
          filename,
          format,
          boolean_columns,
          overwrite,
          write_sql,
          max_rows,
          reason,
        },
        extra
      ) => {
        try {
          const normalizedBooleanColumns: string[] = [];
          const seenBooleanCols = new Set<string>();
          if (Array.isArray(boolean_columns)) {
            for (const raw of boolean_columns) {
              const name = raw.trim();
              if (!name || seenBooleanCols.has(name)) continue;
              seenBooleanCols.add(name);
              normalizedBooleanColumns.push(name);
            }
          }
          if (normalizedBooleanColumns.length > 0 && format !== "parquet") {
            return errorContent(
              "boolean_columns is only supported when format='parquet'."
            );
          }

          const outputPath = resolveExportPath(config.exportDir, filename, format);
          const sqlFilePath = write_sql ? `${outputPath}.sql` : undefined;
          assertExportTargetAvailable(outputPath, overwrite);
          if (sqlFilePath) {
            assertExportTargetAvailable(sqlFilePath, overwrite);
          }
          await sweepStaleStagingFiles(path.dirname(outputPath));

          const limit = max_rows ?? config.maxExportRows;
          const detailLines = [
            `Format: ${format}`,
            `Destination: ${outputPath}`,
            `Timeout: ${exportTimeoutLabel}`,
            `Max rows: ${limit > 0 ? limit : "unlimited"}`,
          ];
          if (normalizedBooleanColumns.length > 0) {
            detailLines.push(
              `Boolean columns: ${normalizedBooleanColumns.join(", ")}`
            );
          }
          if (config.maxExportBytes > 0) {
            const maxMb = Math.round((config.maxExportBytes / (1024 * 1024)) * 10) / 10;
            detailLines.push(`Max size: ${maxMb} MB`);
          }
          if (overwrite) {
            detailLines.push("Overwrite: true");
          }
          if (sqlFilePath) {
            detailLines.push(`SQL sidecar: ${sqlFilePath}`);
          }

          const isReviewGated =
            exportPolicy.gate === "review_results" ||
            exportPolicy.gate === "confirm_and_review";
          let stagedHandle: StagedExportHandle | null = null;

          const outcome = await executeWithPolicy({
            client: server.server,
            toolName: "export_query",
            policy: exportPolicy.gate,
            signal: extra.signal,
            beforeMessage: formatBeforeExecutionMessage({
              toolName: "export_query",
              connectionName: config.connectionName,
              dialect: config.dialect,
              reason,
              detailLines,
              sql,
            }),
            execute: async () => {
              const res = await runGuarded(
                extra,
                exportPolicy.rateLimited,
                () =>
                  adapter.exportQuery(
                    sql,
                    format,
                    outputPath,
                    limit,
                    extra.signal,
                    {
                      staged: isReviewGated,
                      overwrite,
                      ramThresholdBytes: config.exportStageRamBytes,
                      ...(normalizedBooleanColumns.length > 0
                        ? { booleanColumns: normalizedBooleanColumns }
                        : {}),
                      onStaged: (handle) => {
                        stagedHandle = handle;
                      },
                    }
                  )
              );
              if (sqlFilePath) {
                res.sqlFilePath = sqlFilePath;
                if (!isReviewGated) {
                  try {
                    await writeSqlSidecar(sqlFilePath, sql, overwrite);
                  } catch (err) {
                    if (!overwrite) {
                      await fs.promises.rm(outputPath, { force: true }).catch(() => {});
                    }
                    throw err;
                  }
                }
              }
              return res;
            },
            formatReviewMessage: (result) => {
              const sizeText =
                typeof result.fileSizeBytes === "number"
                  ? `, ${formatByteSize(result.fileSizeBytes)}`
                  : "";
              const truncatedNote = result.truncated
                ? ` (truncated at ${result.truncatedReason ?? "limit"})`
                : "";
              const sqlNote = result.sqlFilePath ? " + SQL sidecar" : "";
              return formatResultReviewMessage({
                toolName: "export_query",
                connectionName: config.connectionName,
                dialect: config.dialect,
                reason,
                sql,
                summaryLine: `${result.rowCount} row(s), ${result.columns.length} column(s) staged as ${result.format.toUpperCase()}${sizeText} -> ${path.basename(result.filePath)}${sqlNote} in ${result.executionMs} ms${truncatedNote}.`,
                previewTable: {
                  columns: result.columns.map((c) => c.name),
                  rows: result.sampleRows,
                  totalRows: result.rowCount,
                },
              });
            },
            onReviewApproved: async (result) => {
              if (stagedHandle) {
                const finalSize = await stagedHandle.commit();
                if (typeof finalSize === "number") {
                  result.fileSizeBytes = finalSize;
                }
                stagedHandle = null;
              }
              if (sqlFilePath) {
                try {
                  await writeSqlSidecar(sqlFilePath, sql, overwrite);
                } catch (err) {
                  if (!overwrite) {
                    await fs.promises.rm(outputPath, { force: true }).catch(() => {});
                  }
                  throw err;
                }
              }
            },
            onReviewDeclined: async () => {
              if (stagedHandle) {
                await stagedHandle.abort();
                stagedHandle = null;
              }
            },
          });
          if (outcome.declined) return errorContent(outcome.message);
          return jsonContent(outcome.result);
        } catch (err) {
          return errorContent(formatErrorMessage(err));
        }
      }
    );
  }

  const writePolicy = config.toolPolicies.execute_write;
  if (writePolicy.gate !== "off") {
    server.registerTool(
      "execute_write",
      {
        title: "Execute Single Write Statement",
        description:
          `Execute a single write/DDL SQL statement against "${config.connectionName}" (${config.dialect}) inside a transaction (timeout: ${queryTimeoutLabel}; returned rows capped at ${config.maxPreviewRows} rows, ${formatByteBudget(config.maxCellBytes)}/cell). Supports dry_run=true to execute inside a transaction and ROLLBACK (rejected for non-transactional MySQL/MariaDB DDL). Disabled by default; requires explicit opt-in per connection.`,
        inputSchema: {
          sql: z.string().min(1).describe("Single SQL write or DDL statement to execute."),
          dry_run: z
            .boolean()
            .default(false)
            .describe("If true, runs inside a transaction and rolls back instead of committing."),
          reason: buildReasonSchema(writePolicy.requireReason),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ sql, dry_run, reason }, extra) => {
        try {
          // execute_write strictly permits only off | confirm_before | allow, with defaultApprove=false.
          const outcome = await executeWithPolicy({
            client: server.server,
            toolName: "execute_write",
            policy: writePolicy.gate,
            defaultApprove: false,
            signal: extra.signal,
            beforeMessage: formatBeforeExecutionMessage({
              toolName: "execute_write",
              connectionName: config.connectionName,
              dialect: config.dialect,
              reason,
              detailLines: [
                dry_run
                  ? "Mode: WRITE OPERATION (DRY RUN — will ROLLBACK)"
                  : "Mode: WRITE OPERATION (WILL COMMIT)",
                `Database: ${config.database || "(server-level — no default database)"}`,
              ],
              sql,
            }),
            execute: () =>
              runGuarded(extra, writePolicy.rateLimited, () =>
                adapter.executeWrite(sql, dry_run, extra.signal)
              ),
            formatReviewMessage: () => "",
          });
          if (outcome.declined) return errorContent(outcome.message);
          return jsonContent(outcome.result);
        } catch (err) {
          return errorContent(formatErrorMessage(err));
        }
      }
    );
  }

  const scriptPolicy = config.toolPolicies.execute_script;
  if (scriptPolicy.gate !== "off") {
    server.registerTool(
      "execute_script",
      {
        title: "Execute Multi-Statement SQL Script",
        description:
          `Execute an unrestricted multi-statement SQL script (DDL/DML/temp tables/multiple statements) against "${config.connectionName}" (${config.dialect}) outside the read-only pool (timeout: ${queryTimeoutLabel}; returned rows per result set capped at ${config.maxPreviewRows} rows, ${formatByteBudget(config.maxCellBytes)}/cell). Disabled by default across all presets; requires explicit opt-in per connection.`,
        inputSchema: {
          sql: z.string().min(1).describe("Multi-statement SQL script to execute."),
          reason: buildReasonSchema(scriptPolicy.requireReason),
        },
        annotations: {
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ sql, reason }, extra) => {
        try {
          // execute_script strictly permits only off | confirm_before | allow, with defaultApprove=false.
          const outcome = await executeWithPolicy({
            client: server.server,
            toolName: "execute_script",
            policy: scriptPolicy.gate,
            defaultApprove: false,
            signal: extra.signal,
            beforeMessage: formatBeforeExecutionMessage({
              toolName: "execute_script",
              connectionName: config.connectionName,
              dialect: config.dialect,
              reason,
              detailLines: [
                "Mode: UNRESTRICTED MULTI-STATEMENT SCRIPT (MAY COMMIT / MODIFY SCHEMA OR DATA)",
                `Database: ${config.database || "(server-level — no default database)"}`,
              ],
              sql,
            }),
            execute: () =>
              runGuarded(extra, scriptPolicy.rateLimited, () =>
                adapter.executeScript(sql, extra.signal)
              ),
            formatReviewMessage: () => "",
          });
          if (outcome.declined) return errorContent(outcome.message);
          return jsonContent(outcome.result);
        } catch (err) {
          return errorContent(formatErrorMessage(err));
        }
      }
    );
  }

  return server;
}
