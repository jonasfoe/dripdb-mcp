import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfigFromEnv, logStderr } from "./config";
import type { DbAdapter } from "./db/adapter";
import { MysqlAdapter } from "./db/mysqlAdapter";
import { PostgresAdapter } from "./db/postgresAdapter";
import {
  executeWithPolicy,
  formatBeforeExecutionMessage,
  formatResultReviewMessage,
} from "./elicitation";
import {
  ConcurrencyLimiter,
  resolveExportPath,
  TokenBucketRateLimiter,
} from "./guardrails";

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
    ? base.min(5, "Provide a brief purpose (at least 5 characters) explaining why this action is needed.")
    : base.optional();
}

function formatPreviewRows(
  columns: Array<{ name: string; type: string }>,
  rows: unknown[][]
): string[] {
  const header = columns.map((c) => c.name).join(" | ");
  const lines = header ? [header] : [];
  for (const row of rows.slice(0, 5)) {
    lines.push(row.map((cell) => JSON.stringify(cell)).join(" | "));
  }
  return lines;
}

async function run(): Promise<void> {
  const config = loadConfigFromEnv(process.env);
  const adapter: DbAdapter =
    config.dialect === "postgres"
      ? new PostgresAdapter(config)
      : new MysqlAdapter(config);

  const rateLimiter = new TokenBucketRateLimiter(config.maxQueriesPerMinute);
  const concurrency = new ConcurrencyLimiter(config.maxConcurrentQueries);

  const runGuarded = async <T>(
    signal: AbortSignal | undefined,
    fn: () => Promise<T>
  ): Promise<T> => {
    rateLimiter.assertAllowed();
    return concurrency.run(async () => {
      if (signal?.aborted) {
        throw new Error("Request aborted.");
      }
      return fn();
    });
  };

  const server = new McpServer({
    name: "dripdb-mcp",
    version: "0.1.0",
  });

  const reasonSchema = buildReasonSchema(config.requireReason);

  if (config.toolPolicies.list_tables !== "off") {
    server.registerTool(
      "list_tables",
      {
        title: "List Database Tables",
        description: `List tables and views in "${config.connectionName}" (${config.dialect}) with estimated row counts.`,
        inputSchema: {
          reason: reasonSchema,
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      async ({ reason }, extra) => {
        try {
          const outcome = await executeWithPolicy({
            client: server.server,
            toolName: "list_tables",
            policy: config.toolPolicies.list_tables,
            beforeMessage: formatBeforeExecutionMessage({
              toolName: "list_tables",
              connectionName: config.connectionName,
              dialect: config.dialect,
              reason,
              detailLines: [`Database: ${config.database}`],
            }),
            execute: () =>
              runGuarded(extra.signal, () => adapter.listTables(extra.signal)),
            formatReviewMessage: (tables) =>
              formatResultReviewMessage({
                toolName: "list_tables",
                connectionName: config.connectionName,
                dialect: config.dialect,
                reason,
                summaryLine: `Found ${tables.length} table(s)/view(s).`,
                previewLines: tables
                  .slice(0, 5)
                  .map((t) => `${t.qualifiedName} (${t.tableType}, ~${t.estimatedRows ?? "?"} rows)`),
              }),
          });
          if (outcome.declined) return errorContent(outcome.message);
          return jsonContent({
            connection: config.connectionName,
            dialect: config.dialect,
            database: config.database,
            tables: outcome.result,
          });
        } catch (err) {
          return errorContent(formatErrorMessage(err));
        }
      }
    );
  }

  if (config.toolPolicies.describe_table !== "off") {
    server.registerTool(
      "describe_table",
      {
        title: "Describe Table Columns",
        description:
          "Inspect column names, data types, nullability, defaults, and index hints for a table.",
        inputSchema: {
          table: z.string().min(1).describe("Table name to describe."),
          schema: z
            .string()
            .min(1)
            .optional()
            .describe("Schema name (PostgreSQL defaults to 'public'; MySQL uses the connected database)."),
          reason: reasonSchema,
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
          const targetSchema =
            schema ?? (config.dialect === "postgres" ? "public" : config.database);
          const outcome = await executeWithPolicy({
            client: server.server,
            toolName: "describe_table",
            policy: config.toolPolicies.describe_table,
            beforeMessage: formatBeforeExecutionMessage({
              toolName: "describe_table",
              connectionName: config.connectionName,
              dialect: config.dialect,
              reason,
              detailLines: [`Target: ${targetSchema}.${table}`],
            }),
            execute: () =>
              runGuarded(extra.signal, () =>
                adapter.describeTable(table, schema, extra.signal)
              ),
            formatReviewMessage: (columns) =>
              formatResultReviewMessage({
                toolName: "describe_table",
                connectionName: config.connectionName,
                dialect: config.dialect,
                reason,
                summaryLine: `${targetSchema}.${table}: ${columns.length} column(s).`,
                previewLines: columns
                  .slice(0, 5)
                  .map((c) => `${c.name}: ${c.columnType}${c.nullable ? " NULL" : " NOT NULL"}`),
              }),
          });
          if (outcome.declined) return errorContent(outcome.message);
          return jsonContent({
            table,
            schema: targetSchema,
            columns: outcome.result,
          });
        } catch (err) {
          return errorContent(formatErrorMessage(err));
        }
      }
    );
  }

  if (config.toolPolicies.explain_query !== "off") {
    server.registerTool(
      "explain_query",
      {
        title: "Explain SQL Query Plan",
        description:
          "Run EXPLAIN on a read-only SQL query to inspect its execution plan and estimated cost before querying rows.",
        inputSchema: {
          sql: z.string().min(1).describe("SQL query to explain (without leading EXPLAIN)."),
          reason: reasonSchema,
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
            policy: config.toolPolicies.explain_query,
            beforeMessage: formatBeforeExecutionMessage({
              toolName: "explain_query",
              connectionName: config.connectionName,
              dialect: config.dialect,
              reason,
              sql,
            }),
            execute: () =>
              runGuarded(extra.signal, () =>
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
                previewLines: formatPreviewRows(plan.columns, plan.rows),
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

  if (config.toolPolicies.run_query !== "off") {
    server.registerTool(
      "run_query",
      {
        title: "Run Read-Only SQL Preview",
        description:
          `Execute a read-only SQL query and return a bounded preview (capped at ${config.maxPreviewRows} rows and ${config.maxPayloadBytes} bytes). For large result sets or downstream DuckDB/Polars/DripView analysis, use export_query instead.`,
        inputSchema: {
          sql: z.string().min(1).describe("Read-only SQL query to execute."),
          max_rows: z
            .number()
            .int()
            .min(1)
            .max(config.maxPreviewRows)
            .optional()
            .describe(`Optional row cap (1-${config.maxPreviewRows}).`),
          reason: reasonSchema,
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
            policy: config.toolPolicies.run_query,
            beforeMessage: formatBeforeExecutionMessage({
              toolName: "run_query",
              connectionName: config.connectionName,
              dialect: config.dialect,
              reason,
              detailLines: [`Max rows: ${limit}`],
              sql,
            }),
            execute: () =>
              runGuarded(extra.signal, () =>
                adapter.runQuery(sql, limit, extra.signal)
              ),
            formatReviewMessage: (res) =>
              formatResultReviewMessage({
                toolName: "run_query",
                connectionName: config.connectionName,
                dialect: config.dialect,
                reason,
                sql,
                summaryLine: `Returned ${res.rowsReturned} row(s), ${res.columns.length} column(s) in ${res.executionMs} ms${res.truncated ? ` (truncated: ${res.truncatedReason})` : ""}.`,
                previewLines: formatPreviewRows(res.columns, res.rows),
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

  if (config.toolPolicies.export_query !== "off") {
    server.registerTool(
      "export_query",
      {
        title: "Export Query Results to Workspace File",
        description:
          `Stream a read-only SQL query directly into "${config.exportDir}" and return only the output path, schema, row count, and a 5-row sample. Supports 'csv' (default) and 'tsv' ('parquet' coming soon).`,
        inputSchema: {
          sql: z.string().min(1).describe("Read-only SQL query to export."),
          filename: z
            .string()
            .min(1)
            .describe("Relative output filename inside the allowlisted export directory."),
          format: z
            .enum(["csv", "tsv", "parquet"])
            .default("csv")
            .describe("Output format: 'csv' (default), 'tsv', or 'parquet'."),
          max_rows: z
            .number()
            .int()
            .min(1)
            .max(config.maxExportRows)
            .optional()
            .describe(`Optional maximum row cap (up to ${config.maxExportRows}).`),
          reason: reasonSchema,
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        },
      },
      async ({ sql, filename, format, max_rows, reason }, extra) => {
        try {
          const outputPath = resolveExportPath(config.exportDir, filename, format);
          const limit = max_rows ?? config.maxExportRows;
          // export_query strictly permits only off | allow | confirm_before (never post-execution review).
          const outcome = await executeWithPolicy({
            client: server.server,
            toolName: "export_query",
            policy: config.toolPolicies.export_query,
            beforeMessage: formatBeforeExecutionMessage({
              toolName: "export_query",
              connectionName: config.connectionName,
              dialect: config.dialect,
              reason,
              detailLines: [
                `Format: ${format}`,
                `Destination: ${outputPath}`,
                `Max rows: ${limit}`,
              ],
              sql,
            }),
            execute: () =>
              runGuarded(extra.signal, () =>
                adapter.exportQuery(sql, format, outputPath, limit, extra.signal)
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

  const shutdown = async (signalName: string) => {
    logStderr("info", `Received ${signalName}, closing database pool...`);
    await adapter.close().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logStderr(
    "info",
    `MCP server started for "${config.connectionName}" (${config.dialect}://${config.host}:${config.port}/${config.database}).`
  );
}

run().catch((err) => {
  logStderr("error", `Fatal MCP startup error: ${formatErrorMessage(err)}`);
  process.exit(1);
});
