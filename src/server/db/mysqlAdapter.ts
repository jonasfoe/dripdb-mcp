import * as mysql from "mysql2/promise";
import type {
  ColumnDescription,
  ExportFormat,
  ExportResult,
  ForeignKeyDescription,
  IndexDescription,
  McpServerConfig,
  QueryPreviewResult,
  ScriptResult,
  ScriptStatementSummary,
  ServerBackendInfo,
  TableSummary,
  WriteResult,
} from "../../types";
import { logServer } from "../config";
import { createRowExporter } from "../exporters";
import type { ExportColumnMeta, RowExporter } from "../exporters/types";
import {
  assertDryRunSafeWriteSql,
  assertExplainableSql,
  assertReadOnlySql,
  assertSingleSqlStatement,
  estimateRowBytes,
  truncateCell,
} from "../guardrails";
import {
  applyBooleanColumnOverrides,
  createStagedExportHandle,
  groupForeignKeyRows,
  groupIndexRows,
  resolveEffectiveExportRowCap,
  type DbAdapter,
  type ExportQueryOptions,
  type RunQueryOptions,
} from "./adapter";
import { raceWithCancelGrace, runWithBoundedRollback } from "./timeout";
import { buildMysqlTlsOptions } from "./tls";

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

function hasMysqlFlag(
  flags: number | string[] | undefined,
  bit: number,
  name: string
): boolean {
  if (typeof flags === "number") {
    return (flags & bit) !== 0;
  }
  if (Array.isArray(flags)) {
    return flags.some((f) => f.toUpperCase() === name);
  }
  return false;
}

function extractColumns(
  fields: mysql.FieldPacket[] | undefined
): Array<{ name: string; type: string }> {
  if (!Array.isArray(fields)) return [];
  return fields.map((f) => {
    const code = f.columnType ?? f.type;
    const typeName =
      (typeof code === "number" ? MYSQL_FIELD_TYPES[code] : undefined) ??
      "UNKNOWN";
    return {
      name: f.name,
      type: f.extendedTypeName ? `${typeName}(${f.extendedTypeName})` : typeName,
    };
  });
}

function isMysqlBinaryCharset(f: mysql.FieldPacket): boolean {
  return (f.characterSet ?? f.charsetNr) === 63;
}

export function mapMysqlFieldToExportColumn(
  f: mysql.FieldPacket
): ExportColumnMeta {
  const code = f.columnType ?? f.type ?? 253;
  const sourceType = MYSQL_FIELD_TYPES[code] ?? "UNKNOWN";
  const unsigned = hasMysqlFlag(f.flags, 0x20, "UNSIGNED");
  const notNull = hasMysqlFlag(f.flags, 0x01, "NOT_NULL");
  const nullable = !notNull;

  if (f.extendedFormat === "json" || f.extendedTypeName === "uuid" || f.extendedTypeName === "inet4" || f.extendedTypeName === "inet6") {
    return { name: f.name, sourceType, logicalType: "utf8", nullable };
  }

  switch (code) {
    case 1: // TINYINT
    case 2: // SMALLINT
    case 9: // MEDIUMINT
      return { name: f.name, sourceType, logicalType: "int32", nullable };
    case 3: // INT
      return {
        name: f.name,
        sourceType,
        logicalType: unsigned ? "int64" : "int32",
        nullable,
      };
    case 8: // BIGINT
      return {
        name: f.name,
        sourceType,
        logicalType: unsigned ? "uint64" : "int64",
        nullable,
      };
    case 4: // FLOAT
    case 5: // DOUBLE
      return { name: f.name, sourceType, logicalType: "float64", nullable };
    case 0: // DECIMAL
    case 246: { // NEWDECIMAL
      const scale = typeof f.decimals === "number" ? f.decimals : 0;
      if (scale >= 0 && scale <= 38) {
        return {
          name: f.name,
          sourceType,
          logicalType: "decimal",
          precision: 38,
          scale,
          nullable,
        };
      }
      return { name: f.name, sourceType, logicalType: "utf8", nullable };
    }
    case 10: // DATE
    case 14: // NEWDATE
      return { name: f.name, sourceType, logicalType: "date", nullable };
    case 7: // TIMESTAMP
    case 12: // DATETIME
      return { name: f.name, sourceType, logicalType: "timestamp", nullable };
    case 16: { // BIT
      const bitLength = f.columnLength ?? f.length;
      return {
        name: f.name,
        sourceType,
        logicalType: bitLength === 1 ? "bool" : "binary",
        nullable,
      };
    }
    case 249:
    case 250:
    case 251:
    case 252:
    case 255: // BLOB / GEOMETRY
      return {
        name: f.name,
        sourceType,
        logicalType: isMysqlBinaryCharset(f) ? "binary" : "utf8",
        nullable,
      };
    case 253: // VAR_STRING
    case 254: // STRING
      return {
        name: f.name,
        sourceType,
        logicalType: isMysqlBinaryCharset(f) ? "binary" : "utf8",
        nullable,
      };
    default:
      return { name: f.name, sourceType, logicalType: "utf8", nullable };
  }
}

function normalizeSingleMysqlStatement(
  index: number,
  res: unknown,
  fields: mysql.FieldPacket[] | undefined,
  maxPreviewRows: number,
  maxCellBytes: number
): ScriptStatementSummary {
  if (Array.isArray(res)) {
    const rawRows = res as unknown[][];
    const sliced = rawRows.slice(0, maxPreviewRows);
    return {
      index,
      affectedRows: rawRows.length,
      columns: extractColumns(fields),
      rows: sliced.map((r) =>
        Array.isArray(r)
          ? r.map((cell) => truncateCell(cell, maxCellBytes))
          : [truncateCell(r, maxCellBytes)]
      ),
      rowsTruncated: rawRows.length > maxPreviewRows,
    };
  }

  const header = (res ?? {}) as mysql.ResultSetHeader;
  const insertId =
    header.insertId !== undefined &&
    header.insertId !== null &&
    Number(header.insertId) !== 0
      ? String(header.insertId)
      : null;
  return {
    index,
    affectedRows:
      typeof header.affectedRows === "number" ? header.affectedRows : null,
    insertId,
  };
}

export function normalizeMysqlScriptResults(
  resultOrRows: unknown,
  fields: unknown,
  maxPreviewRows: number,
  maxCellBytes: number
): ScriptStatementSummary[] {
  if (!Array.isArray(resultOrRows)) {
    return [
      normalizeSingleMysqlStatement(
        0,
        resultOrRows,
        Array.isArray(fields) ? (fields as mysql.FieldPacket[]) : undefined,
        maxPreviewRows,
        maxCellBytes
      ),
    ];
  }

  const isSingleRowset =
    Array.isArray(fields) &&
    fields.some((f) => f !== undefined && f !== null && !Array.isArray(f));

  if (isSingleRowset) {
    return [
      normalizeSingleMysqlStatement(
        0,
        resultOrRows,
        fields as mysql.FieldPacket[],
        maxPreviewRows,
        maxCellBytes
      ),
    ];
  }

  const fieldGroups = Array.isArray(fields) ? fields : [];
  return resultOrRows.map((entry, idx) =>
    normalizeSingleMysqlStatement(
      idx,
      entry,
      Array.isArray(fieldGroups[idx])
        ? (fieldGroups[idx] as mysql.FieldPacket[])
        : undefined,
      maxPreviewRows,
      maxCellBytes
    )
  );
}

type MysqlQueryStream = NodeJS.ReadableStream & {
  destroy(): void;
  on(event: "fields", cb: (fields: mysql.FieldPacket[]) => void): unknown;
};

function openMysqlRowStream(
  conn: mysql.PoolConnection,
  sql: string
): MysqlQueryStream {
  const rawConn = (conn as unknown as {
    connection: {
      query: (opts: { sql: string; rowsAsArray: boolean }) => {
        stream(streamOpts?: { highWaterMark?: number }): MysqlQueryStream;
      };
    };
  }).connection;
  return rawConn.query({ sql, rowsAsArray: true }).stream({ highWaterMark: 16 });
}

export interface MysqlAdapterOptions {
  cancelGraceMs?: number;
  rollbackTimeoutMs?: number;
}

export class MysqlAdapter implements DbAdapter {
  private readonly pool: mysql.Pool;
  private readonly cancelGraceMs: number;
  private readonly rollbackTimeoutMs: number;
  private isMariaDb: boolean | null = null;
  private serverTokenizerOpts: {
    noBackslashEscapes?: boolean;
    ansiQuotes?: boolean;
  } = {};
  private serverVersion: string | null = null;

  constructor(
    private readonly config: McpServerConfig,
    options: MysqlAdapterOptions = {}
  ) {
    this.cancelGraceMs = options.cancelGraceMs ?? 2000;
    this.rollbackTimeoutMs = options.rollbackTimeoutMs ?? 2000;
    // Size pool to maxConcurrentQueries + 1 so timeout/abort KILL QUERY never deadlocks.
    this.pool = mysql.createPool({
      host: config.host,
      port: config.port,
      ...(config.database ? { database: config.database } : {}),
      user: config.user,
      password: config.password,
      ssl: buildMysqlTlsOptions(config.ssl, config.sslCertFingerprint256),
      ...(config.ssl === "disable" ? { allowPublicKeyRetrieval: true } : {}),
      connectTimeout: Math.min(10_000, config.queryTimeoutMs),
      connectionLimit: config.maxConcurrentQueries + 1,
      maxIdle: Math.max(1, Math.min(2, config.maxConcurrentQueries)),
      idleTimeout: 30_000,
      enableKeepAlive: true,
      keepAliveInitialDelay: 15_000,
      multipleStatements: false,
      supportBigNumbers: true,
      bigNumberStrings: true,
      decimalNumbers: false,
      dateStrings: true,
      waitForConnections: true,
    });
    const rawPool = (this.pool as unknown as {
      pool?: { on?: (event: string, cb: (err: unknown) => void) => void };
      on?: (event: string, cb: (err: unknown) => void) => void;
    });
    const emitter = rawPool.pool?.on ? rawPool.pool : rawPool;
    emitter.on?.("error", (err: unknown) => {
      logServer(
        "warn",
        `MySQL pool error: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }

  private async detectServerFlavor(
    conn: Pick<mysql.PoolConnection, "query">
  ): Promise<boolean> {
    if (this.isMariaDb !== null) return this.isMariaDb;
    try {
      const [rows] = await conn.query<mysql.RowDataPacket[]>(
        "SELECT VERSION() AS v, @@SESSION.sql_mode AS m"
      );
      const version = String(rows[0]?.v ?? "").trim();
      const sqlMode = String(rows[0]?.m ?? "").toUpperCase();
      this.serverVersion = version || null;
      this.isMariaDb = version.toLowerCase().includes("mariadb");
      this.serverTokenizerOpts = {
        noBackslashEscapes: sqlMode.includes("NO_BACKSLASH_ESCAPES"),
        ansiQuotes: sqlMode.includes("ANSI_QUOTES"),
      };
    } catch {
      this.isMariaDb = false;
      this.serverTokenizerOpts = {};
    }
    return this.isMariaDb;
  }

  public async getServerInfo(
    signal?: AbortSignal
  ): Promise<ServerBackendInfo | null> {
    if (this.isMariaDb !== null && this.serverVersion) {
      return {
        engine: this.isMariaDb ? "MariaDB" : "MySQL",
        version: this.serverVersion,
      };
    }

    if (signal?.aborted) return null;

    let conn: mysql.PoolConnection | undefined;
    let tainted = false;
    let settled = false;
    try {
      conn = await new Promise<mysql.PoolConnection>((resolve, reject) => {
        const onAbort = () => {
          settled = true;
          reject(new Error("Aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.pool.getConnection().then(
          (c) => {
            signal?.removeEventListener("abort", onAbort);
            if (settled) {
              c.release();
              return;
            }
            resolve(c);
          },
          (err) => {
            signal?.removeEventListener("abort", onAbort);
            if (!settled) reject(err);
          }
        );
      });

      await this.withTimeoutAndAbort(conn, signal, async () => {
        await this.detectServerFlavor(conn!);
      });

      if (!this.serverVersion) return null;
      return {
        engine: this.isMariaDb ? "MariaDB" : "MySQL",
        version: this.serverVersion,
      };
    } catch {
      tainted = true;
      return null;
    } finally {
      if (conn) {
        if (tainted) {
          this.destroyPoolConn(conn);
        } else {
          conn.release();
        }
      }
    }
  }

  private async prepareReadOnlySession(
    conn: mysql.PoolConnection,
    timeoutMs = this.config.queryTimeoutMs
  ): Promise<void> {
    await conn.query("SET SESSION transaction_read_only = 1");
    const maria = await this.detectServerFlavor(conn);
    try {
      if (maria) {
        const seconds = Math.max(1, timeoutMs / 1000);
        await conn.query(`SET SESSION max_statement_time = ${seconds}`);
      } else {
        await conn.query(`SET SESSION max_execution_time = ${timeoutMs}`);
      }
    } catch (err) {
      logServer(
        "warn",
        `Could not apply server-side timeout variable; relying on client-side KILL QUERY: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    await conn.query("START TRANSACTION READ ONLY");
  }

  private async cancelConnection(threadId: number | undefined): Promise<boolean> {
    if (!threadId) return false;
    try {
      await this.pool.query(`KILL QUERY ${Number(threadId)}`);
      return true;
    } catch (err) {
      logServer(
        "warn",
        `KILL QUERY ${threadId} failed: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  }

  private destroyPoolConn(conn: { destroy?: () => void }): void {
    try {
      conn.destroy?.();
    } catch {
      // ignore destroy errors
    }
  }

  private withTimeoutAndAbort<T>(
    conn: { threadId?: number; destroy?: () => void },
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
    opts?: { timeoutMs?: number; settingName?: string }
  ): Promise<T> {
    const threadId = conn.threadId;
    return raceWithCancelGrace({
      fn,
      timeoutMs: opts?.timeoutMs ?? this.config.queryTimeoutMs,
      cancelGraceMs: this.cancelGraceMs,
      dialect: "mysql",
      signal,
      settingName: opts?.settingName,
      requestCancel: () => this.cancelConnection(threadId),
      forceDestroy: () => this.destroyPoolConn(conn),
    });
  }

  private acquireConnection(
    signal?: AbortSignal
  ): Promise<mysql.PoolConnection> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Query cancelled by client."));
    }
    const timeoutMs = Math.min(10_000, this.config.queryTimeoutMs);
    return new Promise<mysql.PoolConnection>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Query cancelled by client."));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new Error(
            `Timed out after ${timeoutMs} ms acquiring MySQL/MariaDB pooled connection.`
          )
        );
      }, Math.max(100, timeoutMs));
      signal?.addEventListener("abort", onAbort, { once: true });

      this.pool.getConnection().then(
        (conn) => {
          if (settled) {
            try {
              conn.release();
            } catch {
              this.destroyPoolConn(conn);
            }
            return;
          }
          settled = true;
          cleanup();
          resolve(conn);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        }
      );
    });
  }

  public async listSchemas(signal?: AbortSignal): Promise<string[]> {
    const conn = await this.acquireConnection(signal);
    let tainted = false;
    try {
      const [rows] = await this.withTimeoutAndAbort(conn, signal, async () => {
        await this.prepareReadOnlySession(conn);
        return conn.query<mysql.RowDataPacket[]>(
          `SELECT SCHEMA_NAME
           FROM information_schema.SCHEMATA
           WHERE SCHEMA_NAME NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')
           ORDER BY SCHEMA_NAME ASC`
        );
      });
      return rows.map((r) => String(r.SCHEMA_NAME));
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => conn.query("ROLLBACK"),
        () => this.destroyPoolConn(conn),
        () => conn.release(),
        tainted,
        this.rollbackTimeoutMs
      );
    }
  }

  public async listTables(
    schema?: string,
    signal?: AbortSignal
  ): Promise<TableSummary[]> {
    const targetSchema = schema?.trim() || this.config.database;
    if (!targetSchema) {
      return [];
    }
    const conn = await this.acquireConnection(signal);
    let tainted = false;
    try {
      const [rows] = await this.withTimeoutAndAbort(conn, signal, async () => {
        await this.prepareReadOnlySession(conn);
        return conn.query<mysql.RowDataPacket[]>(
          `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE, TABLE_ROWS
           FROM information_schema.TABLES
           WHERE TABLE_SCHEMA = ?
           ORDER BY TABLE_NAME ASC`,
          [targetSchema]
        );
      });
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
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => conn.query("ROLLBACK"),
        () => this.destroyPoolConn(conn),
        () => conn.release(),
        tainted,
        this.rollbackTimeoutMs
      );
    }
  }

  public async describeTable(
    table: string,
    schema?: string,
    signal?: AbortSignal
  ): Promise<ColumnDescription[]> {
    const targetSchema = schema?.trim() || this.config.database;
    if (!targetSchema) {
      throw new Error(
        "No default database is configured on this MySQL connection. Pass `schema` (from `list_tables` `accessibleSchemas`) or qualify the table as `schema.table`."
      );
    }
    const conn = await this.acquireConnection(signal);
    let tainted = false;
    try {
      const [rows] = await this.withTimeoutAndAbort(conn, signal, async () => {
        await this.prepareReadOnlySession(conn);
        return conn.query<mysql.RowDataPacket[]>(
          `SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, EXTRA
           FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
           ORDER BY ORDINAL_POSITION ASC`,
          [targetSchema, table]
        );
      });
      if (rows.length === 0) {
        throw new Error(
          `Table '${table}' not found in database '${targetSchema}'.`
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
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => conn.query("ROLLBACK"),
        () => this.destroyPoolConn(conn),
        () => conn.release(),
        tainted,
        this.rollbackTimeoutMs
      );
    }
  }

  public async listIndexes(
    table: string,
    schema?: string,
    signal?: AbortSignal
  ): Promise<IndexDescription[]> {
    const targetSchema = schema?.trim() || this.config.database;
    if (!targetSchema) {
      throw new Error(
        "No default database is configured on this MySQL connection. Pass `schema` (from `list_tables` `accessibleSchemas`) or qualify the table as `schema.table`."
      );
    }
    const conn = await this.acquireConnection(signal);
    let tainted = false;
    try {
      const [rows] = await this.withTimeoutAndAbort(conn, signal, async () => {
        await this.prepareReadOnlySession(conn);
        return conn.query<mysql.RowDataPacket[]>(
          `SELECT INDEX_NAME, COLUMN_NAME, NON_UNIQUE, INDEX_TYPE, SEQ_IN_INDEX
           FROM information_schema.STATISTICS
           WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
           ORDER BY (INDEX_NAME = 'PRIMARY') DESC, INDEX_NAME ASC, SEQ_IN_INDEX ASC`,
          [targetSchema, table]
        );
      });
      return groupIndexRows(
        rows.map((r) => {
          const name = String(r.INDEX_NAME ?? "");
          return {
            name,
            column:
              r.COLUMN_NAME !== null && r.COLUMN_NAME !== undefined
                ? String(r.COLUMN_NAME)
                : null,
            unique: Number(r.NON_UNIQUE) === 0,
            primary: name === "PRIMARY",
            type:
              r.INDEX_TYPE !== null && r.INDEX_TYPE !== undefined
                ? String(r.INDEX_TYPE)
                : null,
          };
        })
      );
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => conn.query("ROLLBACK"),
        () => this.destroyPoolConn(conn),
        () => conn.release(),
        tainted,
        this.rollbackTimeoutMs
      );
    }
  }

  public async listForeignKeys(
    table: string,
    schema?: string,
    signal?: AbortSignal
  ): Promise<ForeignKeyDescription[]> {
    const targetSchema = schema?.trim() || this.config.database;
    if (!targetSchema) {
      throw new Error(
        "No default database is configured on this MySQL connection. Pass `schema` (from `list_tables` `accessibleSchemas`) or qualify the table as `schema.table`."
      );
    }
    const conn = await this.acquireConnection(signal);
    let tainted = false;
    try {
      const [rows] = await this.withTimeoutAndAbort(conn, signal, async () => {
        await this.prepareReadOnlySession(conn);
        return conn.query<mysql.RowDataPacket[]>(
          `SELECT
             kcu.CONSTRAINT_NAME AS constraint_name,
             kcu.COLUMN_NAME AS column_name,
             kcu.REFERENCED_TABLE_SCHEMA AS referenced_schema,
             kcu.REFERENCED_TABLE_NAME AS referenced_table,
             kcu.REFERENCED_COLUMN_NAME AS referenced_column,
             rc.UPDATE_RULE AS update_rule,
             rc.DELETE_RULE AS delete_rule
           FROM information_schema.KEY_COLUMN_USAGE kcu
           LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS rc
             ON rc.CONSTRAINT_SCHEMA = kcu.CONSTRAINT_SCHEMA
            AND rc.TABLE_NAME = kcu.TABLE_NAME
            AND rc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
           WHERE kcu.TABLE_SCHEMA = ?
             AND kcu.TABLE_NAME = ?
             AND kcu.REFERENCED_TABLE_NAME IS NOT NULL
           ORDER BY kcu.CONSTRAINT_NAME ASC, kcu.ORDINAL_POSITION ASC`,
          [targetSchema, table]
        );
      });
      return groupForeignKeyRows(
        rows.map((r) => ({
          name: String(r.constraint_name ?? ""),
          column: String(r.column_name ?? ""),
          referencedSchema: String(r.referenced_schema ?? targetSchema),
          referencedTable: String(r.referenced_table ?? ""),
          referencedColumn: String(r.referenced_column ?? ""),
          onUpdate:
            r.update_rule !== null && r.update_rule !== undefined
              ? String(r.update_rule)
              : null,
          onDelete:
            r.delete_rule !== null && r.delete_rule !== undefined
              ? String(r.delete_rule)
              : null,
        }))
      );
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => conn.query("ROLLBACK"),
        () => this.destroyPoolConn(conn),
        () => conn.release(),
        tainted,
        this.rollbackTimeoutMs
      );
    }
  }

  public async getViewDefinition(
    table: string,
    schema?: string,
    signal?: AbortSignal
  ): Promise<string | null> {
    const targetSchema = schema?.trim() || this.config.database;
    if (!targetSchema) {
      throw new Error(
        "No default database is configured on this MySQL connection. Pass `schema` (from `list_tables` `accessibleSchemas`) or qualify the table as `schema.table`."
      );
    }
    const conn = await this.acquireConnection(signal);
    let tainted = false;
    try {
      const [rows] = await this.withTimeoutAndAbort(conn, signal, async () => {
        await this.prepareReadOnlySession(conn);
        return conn.query<mysql.RowDataPacket[]>(
          `SELECT VIEW_DEFINITION AS view_def
           FROM information_schema.VIEWS
           WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
          [targetSchema, table]
        );
      });
      const raw = rows[0]?.view_def;
      if (typeof raw !== "string") return null;
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : null;
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => conn.query("ROLLBACK"),
        () => this.destroyPoolConn(conn),
        () => conn.release(),
        tainted,
        this.rollbackTimeoutMs
      );
    }
  }

  public async explainQuery(
    sql: string,
    signal?: AbortSignal
  ): Promise<QueryPreviewResult> {
    assertExplainableSql(sql, "mysql", this.serverTokenizerOpts);
    return this.runQueryInternal(`EXPLAIN ${sql}`, this.config.maxPreviewRows, signal);
  }

  public async runQuery(
    sql: string,
    maxRows: number,
    signal?: AbortSignal,
    options?: RunQueryOptions
  ): Promise<QueryPreviewResult> {
    assertReadOnlySql(sql, "mysql", { tokenizerOpts: this.serverTokenizerOpts });
    return this.runQueryInternal(sql, maxRows, signal, options);
  }

  private async runQueryInternal(
    sql: string,
    maxRows: number,
    signal?: AbortSignal,
    options?: RunQueryOptions
  ): Promise<QueryPreviewResult> {
    const conn = await this.acquireConnection(signal);
    const start = performance.now();
    let tainted = false;
    const effectiveMaxCellBytes =
      options?.maxCellBytes ?? this.config.maxCellBytes;
    const effectiveMaxPayloadBytes =
      options?.maxPayloadBytes ?? this.config.maxPayloadBytes;
    try {
      const effectiveMax = Math.min(maxRows, this.config.maxPreviewRows);

      return await this.withTimeoutAndAbort(conn, signal, async () => {
        const hadFlavor = this.isMariaDb !== null;
        await this.prepareReadOnlySession(conn);
        if (
          !hadFlavor &&
          (this.serverTokenizerOpts.noBackslashEscapes ||
            this.serverTokenizerOpts.ansiQuotes)
        ) {
          assertReadOnlySql(sql, "mysql", {
            tokenizerOpts: this.serverTokenizerOpts,
          });
        }
        return new Promise<QueryPreviewResult>((resolve, reject) => {
          const stream = openMysqlRowStream(conn, sql);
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
              tainted = true;
              stream.destroy();
              void this.cancelConnection(conn.threadId);
              done();
              return;
            }

            const sanitized = Array.isArray(row)
              ? row.map((cell) => truncateCell(cell, effectiveMaxCellBytes))
              : [truncateCell(row, effectiveMaxCellBytes)];
            let rowBytes = Buffer.byteLength(JSON.stringify(sanitized), "utf8");
            if (rows.length === 0 && rowBytes > effectiveMaxPayloadBytes) {
              const maxPerCell = Math.max(
                16,
                Math.floor(
                  (effectiveMaxPayloadBytes - 64) / Math.max(1, sanitized.length)
                )
              );
              for (let c = 0; c < sanitized.length; c += 1) {
                sanitized[c] = truncateCell(sanitized[c], maxPerCell);
              }
              rowBytes = Buffer.byteLength(JSON.stringify(sanitized), "utf8");
              truncated = true;
              truncatedReason = "byte_limit";
            } else if (
              rows.length > 0 &&
              usedBytes + rowBytes > effectiveMaxPayloadBytes
            ) {
              truncated = true;
              truncatedReason = "byte_limit";
              tainted = true;
              stream.destroy();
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
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => conn.query("ROLLBACK"),
        () => this.destroyPoolConn(conn),
        () => conn.release(),
        tainted,
        this.rollbackTimeoutMs
      );
    }
  }

  public async exportQuery(
    sql: string,
    format: ExportFormat,
    outputPath: string,
    maxRows: number,
    signal?: AbortSignal,
    options?: ExportQueryOptions
  ): Promise<ExportResult> {
    assertReadOnlySql(sql, "mysql", {
      allowMeta: false,
      tokenizerOpts: this.serverTokenizerOpts,
    });
    const conn = await this.acquireConnection(signal);
    const start = performance.now();
    let exporter: RowExporter | null = null;
    const cleanup: {
      exporter: RowExporter | null;
      stream: { destroy(): void } | null;
    } = { exporter: null, stream: null };
    let tainted = false;
    const exporterOpts = options
      ? {
          staged: options.staged,
          overwrite: options.overwrite,
          ramThresholdBytes: options.ramThresholdBytes,
        }
      : undefined;

    try {
      const exportTimeoutMs =
        this.config.exportTimeoutMs ?? this.config.queryTimeoutMs;
      const effectiveMaxRows = resolveEffectiveExportRowCap(
        maxRows,
        this.config.maxExportRows
      );
      const effectiveMaxBytes =
        this.config.maxExportBytes > 0 ? this.config.maxExportBytes : Infinity;

      return await this.withTimeoutAndAbort(
        conn,
        signal,
        async () => {
        const hadFlavor = this.isMariaDb !== null;
        await this.prepareReadOnlySession(conn, exportTimeoutMs);
        if (
          !hadFlavor &&
          (this.serverTokenizerOpts.noBackslashEscapes ||
            this.serverTokenizerOpts.ansiQuotes)
        ) {
          assertReadOnlySql(sql, "mysql", {
            allowMeta: false,
            tokenizerOpts: this.serverTokenizerOpts,
          });
        }
        return new Promise<ExportResult>((resolve, reject) => {
          const stream = openMysqlRowStream(conn, sql);
          cleanup.stream = stream;
          let columns: Array<{ name: string; type: string }> = [];
          let exportColumns: ExportColumnMeta[] = [];
          let rowCount = 0;
          let estimatedBytes = 0;
          let truncated = false;
          let truncatedReason: "row_limit" | "byte_limit" | null = null;
          const sampleRows: unknown[][] = [];
          let finished = false;
          let writing = false;
          let ended = false;

          const finalize = async (err?: unknown) => {
            if (finished) return;
            finished = true;
            if (err) {
              await exporter?.abort();
              reject(err);
              return;
            }
            try {
              const activeExporter =
                exporter ??
                createRowExporter(
                  format,
                  outputPath,
                  exportColumns,
                  exporterOpts
                );
              exporter = activeExporter;
              cleanup.exporter = activeExporter;
              await activeExporter.finish();
              if (options?.staged && options.onStaged) {
                options.onStaged(createStagedExportHandle(activeExporter));
              }
              resolve({
                filePath: outputPath,
                fileSizeBytes: activeExporter.getFileSizeBytes?.(),
                format,
                columns,
                rowCount,
                truncated,
                truncatedReason,
                sampleRows,
                executionMs: Math.round(performance.now() - start),
              });
            } catch (finishErr) {
              await exporter?.abort();
              reject(finishErr);
            }
          };

          stream.on("fields", (fields: mysql.FieldPacket[]) => {
            try {
              columns = extractColumns(fields);
              const mapped = Array.isArray(fields)
                ? fields.map(mapMysqlFieldToExportColumn)
                : [];
              exportColumns = applyBooleanColumnOverrides(
                mapped,
                format === "parquet" ? options?.booleanColumns : undefined
              );
              if (!exporter) {
                exporter = createRowExporter(
                  format,
                  outputPath,
                  exportColumns,
                  exporterOpts
                );
                cleanup.exporter = exporter;
              }
            } catch (fieldErr) {
              tainted = true;
              stream.destroy();
              void this.cancelConnection(conn.threadId);
              void finalize(fieldErr);
            }
          });

          stream.on("data", (row: unknown[]) => {
            if (finished) return;
            stream.pause();
            writing = true;

            void (async () => {
              try {
                if (rowCount >= effectiveMaxRows) {
                  truncated = true;
                  truncatedReason = "row_limit";
                  tainted = true;
                  stream.destroy();
                  void this.cancelConnection(conn.threadId);
                  await finalize();
                  return;
                }

                const arr = Array.isArray(row) ? row : [row];
                const rowBytes = estimateRowBytes(arr);
                if (estimatedBytes + rowBytes > effectiveMaxBytes) {
                  truncated = true;
                  truncatedReason = "byte_limit";
                  tainted = true;
                  stream.destroy();
                  void this.cancelConnection(conn.threadId);
                  await finalize();
                  return;
                }

                if (!exporter) {
                  exporter = createRowExporter(
                    format,
                    outputPath,
                    exportColumns,
                    exporterOpts
                  );
                }

                estimatedBytes += rowBytes;
                rowCount += 1;
                if (sampleRows.length < 5) {
                  sampleRows.push(
                    arr.map((cell) => truncateCell(cell, this.config.maxCellBytes))
                  );
                }

                await exporter.writeRow(arr);
                writing = false;
                if (ended) {
                  await finalize();
                } else if (!finished) {
                  stream.resume();
                }
              } catch (writeErr) {
                writing = false;
                tainted = true;
                stream.destroy();
                void this.cancelConnection(conn.threadId);
                await finalize(writeErr);
              }
            })();
          });

          stream.on("error", (err: unknown) => {
            if (truncated) {
              void finalize();
            } else {
              void finalize(err);
            }
          });

          stream.on("end", () => {
            ended = true;
            if (!writing) {
              void finalize();
            }
          });
        });
      },
        {
          timeoutMs: exportTimeoutMs,
          settingName: "dripdbMcp.exportTimeoutMs",
        }
      );
    } catch (err) {
      tainted = true;
      try {
        cleanup.stream?.destroy();
      } catch {
        /* ignore destroy error */
      }
      await cleanup.exporter?.abort().catch(() => {});
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => conn.query("ROLLBACK"),
        () => this.destroyPoolConn(conn),
        () => conn.release(),
        tainted,
        this.rollbackTimeoutMs
      );
    }
  }

  public async executeWrite(
    sql: string,
    dryRun: boolean,
    signal?: AbortSignal
  ): Promise<WriteResult> {
    assertSingleSqlStatement(sql, "mysql");
    if (dryRun) {
      assertDryRunSafeWriteSql(sql, "mysql", this.serverTokenizerOpts);
    }

    const conn = await this.acquireConnection(signal);
    const start = performance.now();
    let txFinished = false;
    let tainted = false;

    try {
      const [resultOrRows, fields] = await this.withTimeoutAndAbort(
        conn,
        signal,
        async () => {
          await conn.query("SET SESSION transaction_read_only = 0");
          const hadFlavor = this.isMariaDb !== null;
          const maria = await this.detectServerFlavor(conn);
          if (
            !hadFlavor &&
            (this.serverTokenizerOpts.noBackslashEscapes ||
              this.serverTokenizerOpts.ansiQuotes)
          ) {
            assertSingleSqlStatement(sql, "mysql");
            if (dryRun) {
              assertDryRunSafeWriteSql(sql, "mysql", this.serverTokenizerOpts);
            }
          }
          try {
            if (maria) {
              const seconds = Math.max(1, this.config.queryTimeoutMs / 1000);
              await conn.query(`SET SESSION max_statement_time = ${seconds}`);
            } else {
              await conn.query(`SET SESSION max_execution_time = ${this.config.queryTimeoutMs}`);
            }
          } catch (err) {
            logServer(
              "warn",
              `Could not apply server-side timeout variable for write; relying on client-side KILL QUERY: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          }

          await conn.query("START TRANSACTION");
          return conn.query<mysql.ResultSetHeader | mysql.RowDataPacket[]>({
            sql,
            rowsAsArray: true,
          });
        }
      );

      if (dryRun) {
        await conn.query("ROLLBACK");
        txFinished = true;
      } else {
        await conn.query("COMMIT");
        txFinished = true;
      }

      const executionMs = Math.round(performance.now() - start);
      if (Array.isArray(resultOrRows)) {
        const rawRows = resultOrRows as unknown as unknown[][];
        const cap = this.config.maxPreviewRows;
        const sliced = rawRows.slice(0, cap);
        const returnedRows = sliced.map((r) =>
          Array.isArray(r)
            ? r.map((cell) => truncateCell(cell, this.config.maxCellBytes))
            : [truncateCell(r, this.config.maxCellBytes)]
        );
        return {
          affectedRows: rawRows.length,
          columns: extractColumns(fields),
          returnedRows,
          returnedRowsTruncated: rawRows.length > cap,
          dryRun,
          committed: !dryRun,
          executionMs,
        };
      }

      const header = resultOrRows as mysql.ResultSetHeader;
      const insertId =
        header.insertId !== undefined && header.insertId !== null && Number(header.insertId) !== 0
          ? String(header.insertId)
          : null;
      return {
        affectedRows:
          typeof header.affectedRows === "number" ? header.affectedRows : null,
        insertId,
        dryRun,
        committed: !dryRun,
        executionMs,
      };
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      if (tainted || !txFinished) {
        await runWithBoundedRollback(
          async () => {
            if (!txFinished) {
              await conn.query("ROLLBACK");
            }
          },
          () => this.destroyPoolConn(conn),
          () => this.destroyPoolConn(conn),
          tainted,
          this.rollbackTimeoutMs
        );
      } else {
        // Destroy write-mode connections so session state (USE, SET, TEMP TABLE, PREPARE, GET_LOCK, @vars) cannot poison read-only pool.
        this.destroyPoolConn(conn);
      }
    }
  }

  public async executeScript(
    sql: string,
    signal?: AbortSignal
  ): Promise<ScriptResult> {
    if (!sql.trim()) {
      throw new Error("SQL script must not be empty.");
    }

    const start = performance.now();
    // Isolated single-use connection with multipleStatements=true so this.pool stays multipleStatements=false.
    const conn = await mysql.createConnection({
      host: this.config.host,
      port: this.config.port,
      ...(this.config.database ? { database: this.config.database } : {}),
      user: this.config.user,
      password: this.config.password,
      ssl: buildMysqlTlsOptions(this.config.ssl, this.config.sslCertFingerprint256),
      ...(this.config.ssl === "disable" ? { allowPublicKeyRetrieval: true } : {}),
      connectTimeout: Math.min(10_000, this.config.queryTimeoutMs),
      multipleStatements: true,
      supportBigNumbers: true,
      bigNumberStrings: true,
      decimalNumbers: false,
      dateStrings: true,
    });

    let scriptFailed = false;
    try {
      await conn.query("SET SESSION transaction_read_only = 0");
      const maria = await this.detectServerFlavor(conn);
      try {
        if (maria) {
          const seconds = Math.max(1, this.config.queryTimeoutMs / 1000);
          await conn.query(`SET SESSION max_statement_time = ${seconds}`);
        } else {
          await conn.query(
            `SET SESSION max_execution_time = ${this.config.queryTimeoutMs}`
          );
        }
      } catch (err) {
        logServer(
          "warn",
          `Could not apply server-side timeout variable for script; relying on client-side KILL QUERY: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }

      const [resultOrRows, fields] = await this.withTimeoutAndAbort(
        conn,
        signal,
        () =>
          conn.query({
            sql,
            rowsAsArray: true,
          })
      );

      const results = normalizeMysqlScriptResults(
        resultOrRows,
        fields,
        this.config.maxPreviewRows,
        this.config.maxCellBytes
      );

      return {
        statementCount: results.length,
        results,
        executionMs: Math.round(performance.now() - start),
      };
    } catch (err) {
      scriptFailed = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => conn.end(),
        () => conn.destroy(),
        () => {},
        scriptFailed,
        this.rollbackTimeoutMs
      );
    }
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}

export { quoteMysqlIdent };
