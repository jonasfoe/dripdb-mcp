import * as fs from "fs";
import * as mysql from "mysql2/promise";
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

function buildSslOption(
  ssl: McpServerEnvConfig["ssl"]
): mysql.SslOptions | undefined {
  if (ssl === "disable") return undefined;
  if (ssl === "require") return { rejectUnauthorized: true };
  return { rejectUnauthorized: false };
}

function quoteMysqlIdent(ident: string): string {
  return `\`${ident.replace(/`/g, "``")}\``;
}

const MYSQL_FIELD_TYPES: Record<number, string> = {
  0: "DECIMAL",
  1: "TINYINT",
  2: "SMALLINT",
  3: "INT",
  4: "FLOAT",
  5: "DOUBLE",
  6: "NULL",
  7: "TIMESTAMP",
  8: "BIGINT",
  9: "MEDIUMINT",
  10: "DATE",
  11: "TIME",
  12: "DATETIME",
  13: "YEAR",
  14: "NEWDATE",
  15: "VARCHAR",
  16: "BIT",
  245: "JSON",
  246: "NEWDECIMAL",
  247: "ENUM",
  248: "SET",
  249: "TINY_BLOB",
  250: "MEDIUM_BLOB",
  251: "LONG_BLOB",
  252: "BLOB",
  253: "VAR_STRING",
  254: "STRING",
  255: "GEOMETRY",
};

function extractColumns(
  fields: mysql.FieldPacket[] | undefined
): Array<{ name: string; type: string }> {
  if (!Array.isArray(fields)) return [];
  return fields.map((f) => ({
    name: f.name,
    type:
      (typeof f.columnType === "number"
        ? MYSQL_FIELD_TYPES[f.columnType]
        : undefined) ?? "UNKNOWN",
  }));
}

export class MysqlAdapter implements DbAdapter {
  private readonly pool: mysql.Pool;
  private isMariaDb: boolean | null = null;

  constructor(private readonly config: McpServerEnvConfig) {
    // Size pool to maxConcurrentQueries + 1 so timeout/abort KILL QUERY never deadlocks.
    this.pool = mysql.createPool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password,
      ssl: buildSslOption(config.ssl),
      connectionLimit: config.maxConcurrentQueries + 1,
      multipleStatements: false,
      supportBigNumbers: true,
      bigNumberStrings: true,
      decimalNumbers: false,
      dateStrings: true,
      waitForConnections: true,
    });
  }

  private async detectServerFlavor(conn: mysql.PoolConnection): Promise<boolean> {
    if (this.isMariaDb !== null) return this.isMariaDb;
    try {
      const [rows] = await conn.query<mysql.RowDataPacket[]>("SELECT VERSION() AS v");
      const version = String(rows[0]?.v ?? "");
      this.isMariaDb = version.toLowerCase().includes("mariadb");
    } catch {
      this.isMariaDb = false;
    }
    return this.isMariaDb;
  }

  private async prepareReadOnlySession(conn: mysql.PoolConnection): Promise<void> {
    await conn.query("SET SESSION transaction_read_only = 1");
    const maria = await this.detectServerFlavor(conn);
    try {
      if (maria) {
        const seconds = Math.max(1, this.config.queryTimeoutMs / 1000);
        await conn.query(`SET SESSION max_statement_time = ${seconds}`);
      } else {
        await conn.query(`SET SESSION max_execution_time = ${this.config.queryTimeoutMs}`);
      }
    } catch (err) {
      logStderr(
        "warn",
        `Could not apply server-side timeout variable; relying on client-side KILL QUERY: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    await conn.query("START TRANSACTION READ ONLY");
  }

  private async cancelConnection(threadId: number | undefined): Promise<void> {
    if (!threadId) return;
    try {
      await this.pool.query(`KILL QUERY ${Number(threadId)}`);
    } catch (err) {
      logStderr(
        "warn",
        `KILL QUERY ${threadId} failed: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async withTimeoutAndAbort<T>(
    conn: mysql.PoolConnection,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>
  ): Promise<T> {
    const threadId = conn.threadId;
    let timedOut = false;
    let aborted = false;

    const timer = setTimeout(() => {
      timedOut = true;
      void this.cancelConnection(threadId);
    }, this.config.queryTimeoutMs);
    timer.unref?.();

    const onAbort = () => {
      aborted = true;
      void this.cancelConnection(threadId);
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
    const conn = await this.pool.getConnection();
    try {
      await this.prepareReadOnlySession(conn);
      const [rows] = await this.withTimeoutAndAbort(conn, signal, () =>
        conn.query<mysql.RowDataPacket[]>(
          `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_ROWS
           FROM information_schema.TABLES
           WHERE TABLE_SCHEMA = ?
           ORDER BY TABLE_NAME ASC`,
          [this.config.database]
        )
      );
      return rows.map((r) => ({
        schema: String(r.TABLE_SCHEMA),
        name: String(r.TABLE_NAME),
        qualifiedName: `${String(r.TABLE_SCHEMA)}.${String(r.TABLE_NAME)}`,
        tableType: String(r.TABLE_TYPE ?? "BASE TABLE"),
        estimatedRows:
          r.TABLE_ROWS !== null && r.TABLE_ROWS !== undefined
            ? Number(r.TABLE_ROWS)
            : null,
      }));
    } finally {
      await conn.query("ROLLBACK").catch(() => {});
      conn.release();
    }
  }

  public async describeTable(
    table: string,
    _schema?: string,
    signal?: AbortSignal
  ): Promise<ColumnDescription[]> {
    const conn = await this.pool.getConnection();
    try {
      await this.prepareReadOnlySession(conn);
      const [rows] = await this.withTimeoutAndAbort(conn, signal, () =>
        conn.query<mysql.RowDataPacket[]>(
          `SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, EXTRA
           FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
           ORDER BY ORDINAL_POSITION ASC`,
          [this.config.database, table]
        )
      );
      if (rows.length === 0) {
        throw new Error(
          `Table '${table}' not found in database '${this.config.database}'.`
        );
      }
      return rows.map((r) => ({
        name: String(r.COLUMN_NAME),
        dataType: String(r.DATA_TYPE ?? ""),
        columnType: String(r.COLUMN_TYPE ?? ""),
        nullable: String(r.IS_NULLABLE).toUpperCase() === "YES",
        key: r.COLUMN_KEY ? String(r.COLUMN_KEY) : null,
        defaultValue:
          r.COLUMN_DEFAULT !== null && r.COLUMN_DEFAULT !== undefined
            ? String(r.COLUMN_DEFAULT)
            : null,
        extra: r.EXTRA ? String(r.EXTRA) : null,
      }));
    } finally {
      await conn.query("ROLLBACK").catch(() => {});
      conn.release();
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
    const conn = await this.pool.getConnection();
    const start = performance.now();
    try {
      await this.prepareReadOnlySession(conn);
      const effectiveMax = Math.min(maxRows, this.config.maxPreviewRows);

      return await this.withTimeoutAndAbort(conn, signal, () => {
        return new Promise<QueryPreviewResult>((resolve, reject) => {
          const rawConn = (conn as unknown as {
            connection: {
              query: (opts: { sql: string; rowsAsArray: boolean }) => NodeJS.ReadableStream & {
                on(event: "fields", cb: (fields: mysql.FieldPacket[]) => void): unknown;
              };
            };
          }).connection;

          const stream = rawConn.query({ sql, rowsAsArray: true });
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

          stream.on("fields", (fields: mysql.FieldPacket[]) => {
            columns = extractColumns(fields);
          });

          stream.on("data", (row: unknown[]) => {
            if (finished) return;
            if (rows.length >= effectiveMax) {
              truncated = true;
              truncatedReason = "row_limit";
              void this.cancelConnection(conn.threadId);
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
              void this.cancelConnection(conn.threadId);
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

          stream.on("end", () => done());
        });
      });
    } finally {
      await conn.query("ROLLBACK").catch(() => {});
      conn.release();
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
    const conn = await this.pool.getConnection();
    const start = performance.now();
    const outStream = fs.createWriteStream(outputPath, { encoding: "utf8" });

    try {
      await this.prepareReadOnlySession(conn);
      const effectiveMax = Math.min(maxRows, this.config.maxExportRows);

      return await this.withTimeoutAndAbort(conn, signal, () => {
        return new Promise<ExportResult>((resolve, reject) => {
          const rawConn = (conn as unknown as {
            connection: {
              query: (opts: { sql: string; rowsAsArray: boolean }) => NodeJS.ReadableStream & {
                on(event: "fields", cb: (fields: mysql.FieldPacket[]) => void): unknown;
              };
            };
          }).connection;

          const stream = rawConn.query({ sql, rowsAsArray: true });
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

          outStream.on("error", (err) => cleanupAndFinish(err));

          stream.on("fields", (fields: mysql.FieldPacket[]) => {
            columns = extractColumns(fields);
            if (!headerWritten && columns.length > 0) {
              headerWritten = true;
              const line = formatDelimitedRow(
                columns.map((c) => c.name),
                delimiter
              );
              outStream.write(line);
            }
          });

          stream.on("data", (row: unknown[]) => {
            if (finished) return;
            if (rowCount >= effectiveMax) {
              truncated = true;
              void this.cancelConnection(conn.threadId);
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

          stream.on("end", () => cleanupAndFinish());
        });
      });
    } finally {
      await conn.query("ROLLBACK").catch(() => {});
      conn.release();
    }
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}

export { quoteMysqlIdent };
