import * as fs from "fs";
import { Pool, type PoolClient, types as pgTypes } from "pg";
import QueryStream from "pg-query-stream";
import type {
  ColumnDescription,
  ExportFormat,
  ExportResult,
  McpServerEnvConfig,
  QueryPreviewResult,
  TableSummary,
} from "../../types";
import { logStderr } from "../config";
import { truncateCell } from "../guardrails";
import { type DbAdapter, formatDelimitedRow } from "./adapter";

// Preserve INT8 / BIGINT (OID 20) as exact string rather than lossy JS number.
pgTypes.setTypeParser(20, (val: string) => val);

function buildSslOption(
  ssl: McpServerEnvConfig["ssl"]
): boolean | { rejectUnauthorized: boolean } | undefined {
  if (ssl === "disable") return undefined;
  if (ssl === "require") return { rejectUnauthorized: true };
  return { rejectUnauthorized: false };
}

const PG_OID_TYPE_NAMES: Record<number, string> = {
  16: "BOOL",
  17: "BYTEA",
  20: "INT8",
  21: "INT2",
  23: "INT4",
  25: "TEXT",
  26: "OID",
  114: "JSON",
  700: "FLOAT4",
  701: "FLOAT8",
  1042: "BPCHAR",
  1043: "VARCHAR",
  1082: "DATE",
  1083: "TIME",
  1114: "TIMESTAMP",
  1184: "TIMESTAMPTZ",
  1700: "NUMERIC",
  2950: "UUID",
  3802: "JSONB",
};

export class PostgresAdapter implements DbAdapter {
  private readonly pool: Pool;

  constructor(private readonly config: McpServerEnvConfig) {
    // Size pool to maxConcurrentQueries + 1 so pg_cancel_backend never deadlocks.
    this.pool = new Pool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password,
      ssl: buildSslOption(config.ssl),
      max: config.maxConcurrentQueries + 1,
    });
  }

  private async cancelBackend(pid: number | undefined): Promise<void> {
    if (!pid) return;
    try {
      await this.pool.query("SELECT pg_cancel_backend($1)", [pid]);
    } catch (err) {
      logStderr(
        "warn",
        `pg_cancel_backend(${pid}) failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async getBackendPid(client: PoolClient): Promise<number | undefined> {
    const pid = (client as unknown as { processID?: number | null }).processID;
    if (typeof pid === "number" && pid > 0) return pid;
    try {
      const res = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      return res.rows[0]?.pid;
    } catch {
      return undefined;
    }
  }

  private async prepareReadOnlyTx(client: PoolClient): Promise<void> {
    await client.query("BEGIN TRANSACTION READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${this.config.queryTimeoutMs}`);
  }

  private async withAbortHandler<T>(
    client: PoolClient,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>
  ): Promise<T> {
    const pid = await this.getBackendPid(client);
    let timedOut = false;
    let aborted = false;

    const timer = setTimeout(() => {
      timedOut = true;
      void this.cancelBackend(pid);
    }, this.config.queryTimeoutMs + 500);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      void this.cancelBackend(pid);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      return await fn();
    } catch (err) {
      if (timedOut) {
        throw new Error(`Query timed out after ${this.config.queryTimeoutMs} ms.`);
      }
      if (aborted) {
        throw new Error("Query cancelled by client.");
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  public async listTables(signal?: AbortSignal): Promise<TableSummary[]> {
    const client = await this.pool.connect();
    try {
      await this.prepareReadOnlyTx(client);
      const res = await this.withAbortHandler(client, signal, () =>
        client.query<{
          table_schema: string;
          table_name: string;
          table_type: string;
          est_rows: string | null;
        }>(
          `SELECT
             n.nspname AS table_schema,
             c.relname AS table_name,
             CASE c.relkind
               WHEN 'r' THEN 'BASE TABLE'
               WHEN 'p' THEN 'PARTITIONED TABLE'
               WHEN 'v' THEN 'VIEW'
               WHEN 'm' THEN 'MATERIALIZED VIEW'
               WHEN 'f' THEN 'FOREIGN TABLE'
               ELSE 'OTHER'
             END AS table_type,
             GREATEST(c.reltuples::bigint, 0) AS est_rows
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
             AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           ORDER BY n.nspname ASC, c.relname ASC`
        )
      );

      return res.rows.map((r) => ({
        schema: r.table_schema,
        name: r.table_name,
        qualifiedName: `${r.table_schema}.${r.table_name}`,
        tableType: r.table_type,
        estimatedRows: r.est_rows !== null ? Number(r.est_rows) : null,
      }));
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  }

  public async describeTable(
    table: string,
    schema = "public",
    signal?: AbortSignal
  ): Promise<ColumnDescription[]> {
    const client = await this.pool.connect();
    try {
      await this.prepareReadOnlyTx(client);
      const res = await this.withAbortHandler(client, signal, () =>
        client.query<{
          column_name: string;
          data_type: string;
          udt_name: string;
          is_nullable: string;
          column_default: string | null;
          is_indexed: boolean;
        }>(
          `SELECT
             c.column_name,
             c.data_type,
             c.udt_name,
             c.is_nullable,
             c.column_default,
             EXISTS (
               SELECT 1
               FROM pg_index ix
               JOIN pg_class tbl ON tbl.oid = ix.indrelid
               JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
               JOIN pg_attribute a ON a.attrelid = tbl.oid AND a.attnum = ANY(ix.indkey)
               WHERE ns.nspname = c.table_schema
                 AND tbl.relname = c.table_name
                 AND a.attname = c.column_name
             ) AS is_indexed
           FROM information_schema.columns c
           WHERE c.table_schema = $1 AND c.table_name = $2
           ORDER BY c.ordinal_position ASC`,
          [schema, table]
        )
      );

      if (res.rows.length === 0) {
        throw new Error(`Table '${schema}.${table}' not found.`);
      }

      return res.rows.map((r) => ({
        name: r.column_name,
        dataType: r.data_type,
        columnType: r.udt_name,
        nullable: r.is_nullable.toUpperCase() === "YES",
        key: r.is_indexed ? "IDX" : null,
        defaultValue: r.column_default,
        extra: null,
      }));
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  }

  public async explainQuery(
    sql: string,
    signal?: AbortSignal
  ): Promise<QueryPreviewResult> {
    return this.runQuery(`EXPLAIN ${sql}`, this.config.maxPreviewRows, signal);
  }

  public async runQuery(
    sql: string,
    maxRows: number,
    signal?: AbortSignal
  ): Promise<QueryPreviewResult> {
    const client = await this.pool.connect();
    const start = performance.now();
    try {
      await this.prepareReadOnlyTx(client);
      const effectiveMax = Math.min(maxRows, this.config.maxPreviewRows);

      return await this.withAbortHandler(client, signal, () => {
        return new Promise<QueryPreviewResult>((resolve, reject) => {
          const qs = new QueryStream(sql, [], { rowMode: "array" });
          const stream = client.query(qs);
          let columns: Array<{ name: string; type: string }> = [];
          const rows: unknown[][] = [];
          let usedBytes = 0;
          let truncated = false;
          let truncatedReason: "row_limit" | "byte_limit" | null = null;
          let finished = false;

          const done = (err?: unknown) => {
            if (finished) return;
            finished = true;
            if (err) {
              reject(err);
              return;
            }
            resolve({
              columns,
              rows,
              rowsReturned: rows.length,
              truncated,
              truncatedReason,
              executionMs: Math.round(performance.now() - start),
            });
          };

          const captureColumns = () => {
            if (columns.length > 0) return;
            const fields = (
              qs as unknown as {
                _result?: { fields?: Array<{ name: string; dataTypeID: number }> };
              }
            )._result?.fields;
            if (Array.isArray(fields)) {
              columns = fields.map((f) => ({
                name: f.name,
                type: PG_OID_TYPE_NAMES[f.dataTypeID] ?? `OID(${f.dataTypeID})`,
              }));
            }
          };

          stream.on("data", (row: unknown[]) => {
            if (finished) return;
            captureColumns();
            if (rows.length >= effectiveMax) {
              truncated = true;
              truncatedReason = "row_limit";
              stream.destroy();
              done();
              return;
            }

            const sanitized = Array.isArray(row)
              ? row.map((cell) => truncateCell(cell, this.config.maxCellBytes))
              : [truncateCell(row, this.config.maxCellBytes)];
            const rowBytes = Buffer.byteLength(JSON.stringify(sanitized), "utf8");
            if (rows.length > 0 && usedBytes + rowBytes > this.config.maxPayloadBytes) {
              truncated = true;
              truncatedReason = "byte_limit";
              stream.destroy();
              done();
              return;
            }

            usedBytes += rowBytes;
            rows.push(sanitized);
          });

          stream.on("error", (err: unknown) => {
            if (truncated) {
              done();
            } else {
              done(err);
            }
          });

          stream.on("end", () => {
            captureColumns();
            done();
          });
        });
      });
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  }

  public async exportQuery(
    sql: string,
    format: ExportFormat,
    outputPath: string,
    maxRows: number,
    signal?: AbortSignal
  ): Promise<ExportResult> {
    if (format === "parquet") {
      throw new Error(
        "Parquet export is not wired yet; use format 'csv' or 'tsv' for now."
      );
    }

    const delimiter: "," | "\t" = format === "tsv" ? "\t" : ",";
    const client = await this.pool.connect();
    const start = performance.now();
    const outStream = fs.createWriteStream(outputPath, { encoding: "utf8" });

    try {
      await this.prepareReadOnlyTx(client);
      const effectiveMax = Math.min(maxRows, this.config.maxExportRows);

      return await this.withAbortHandler(client, signal, () => {
        return new Promise<ExportResult>((resolve, reject) => {
          const qs = new QueryStream(sql, [], { rowMode: "array" });
          const stream = client.query(qs);
          let columns: Array<{ name: string; type: string }> = [];
          let headerWritten = false;
          let rowCount = 0;
          let truncated = false;
          const sampleRows: unknown[][] = [];
          let finished = false;

          const cleanupAndFinish = (err?: unknown) => {
            if (finished) return;
            finished = true;
            if (err) {
              outStream.destroy();
              reject(err);
              return;
            }
            outStream.end(() => {
              resolve({
                filePath: outputPath,
                format,
                columns,
                rowCount,
                truncated,
                sampleRows,
                executionMs: Math.round(performance.now() - start),
              });
            });
          };

          const ensureHeader = () => {
            if (headerWritten) return;
            const fields = (
              qs as unknown as {
                _result?: { fields?: Array<{ name: string; dataTypeID: number }> };
              }
            )._result?.fields;
            if (Array.isArray(fields) && fields.length > 0) {
              columns = fields.map((f) => ({
                name: f.name,
                type: PG_OID_TYPE_NAMES[f.dataTypeID] ?? `OID(${f.dataTypeID})`,
              }));
              headerWritten = true;
              outStream.write(
                formatDelimitedRow(
                  columns.map((c) => c.name),
                  delimiter
                )
              );
            }
          };

          outStream.on("error", (err) => cleanupAndFinish(err));

          stream.on("data", (row: unknown[]) => {
            if (finished) return;
            ensureHeader();
            if (rowCount >= effectiveMax) {
              truncated = true;
              stream.destroy();
              cleanupAndFinish();
              return;
            }

            const arr = Array.isArray(row) ? row : [row];
            rowCount += 1;
            if (sampleRows.length < 5) {
              sampleRows.push(arr.map((cell) => truncateCell(cell, this.config.maxCellBytes)));
            }

            const line = formatDelimitedRow(arr, delimiter);
            if (!outStream.write(line)) {
              stream.pause();
              outStream.once("drain", () => stream.resume());
            }
          });

          stream.on("error", (err: unknown) => {
            if (truncated) {
              cleanupAndFinish();
            } else {
              cleanupAndFinish(err);
            }
          });

          stream.on("end", () => {
            ensureHeader();
            cleanupAndFinish();
          });
        });
      });
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}
