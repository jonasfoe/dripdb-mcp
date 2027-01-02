import { Pool, type PoolClient, types as pgTypes } from "pg";
import QueryStream from "pg-query-stream";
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
import { buildPostgresTlsConfig } from "./tls";

// Preserve INT8 / BIGINT (OID 20) as exact string rather than lossy JS number.
pgTypes.setTypeParser(20, (val: string) => val);
// Preserve DATE (1082), TIMESTAMP (1114), and TIMESTAMPTZ (1184) as raw text
// to avoid UTC+ date shifts and JS Date millisecond truncation.
pgTypes.setTypeParser(1082, (val: string) => val);
pgTypes.setTypeParser(1114, (val: string) => val);
pgTypes.setTypeParser(1184, (val: string) => val);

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

interface PgFieldLike {
  name: string;
  dataTypeID: number;
  dataTypeModifier?: number;
}

function mapPgFieldToExportColumn(f: PgFieldLike): ExportColumnMeta {
  const sourceType = PG_OID_TYPE_NAMES[f.dataTypeID] ?? `OID(${f.dataTypeID})`;
  switch (f.dataTypeID) {
    case 16: // BOOL
      return { name: f.name, sourceType, logicalType: "bool" };
    case 21: // INT2
    case 23: // INT4
      return { name: f.name, sourceType, logicalType: "int32" };
    case 20: // INT8
      return { name: f.name, sourceType, logicalType: "int64" };
    case 700: // FLOAT4
    case 701: // FLOAT8
      return { name: f.name, sourceType, logicalType: "float64" };
    case 1700: { // NUMERIC
      const mod = typeof f.dataTypeModifier === "number" ? f.dataTypeModifier : -1;
      if (mod > 4) {
        const raw = mod - 4;
        const precision = (raw >> 16) & 0xffff;
        const scale = raw & 0xffff;
        if (precision >= 1 && precision <= 38 && scale >= 0 && scale <= precision) {
          return {
            name: f.name,
            sourceType,
            logicalType: "decimal",
            precision,
            scale,
          };
        }
      }
      // Unconstrained NUMERIC preserves arbitrary scale best as exact UTF-8 text.
      return { name: f.name, sourceType, logicalType: "utf8" };
    }
    case 1082: // DATE
      return { name: f.name, sourceType, logicalType: "date" };
    case 1114: // TIMESTAMP
    case 1184: // TIMESTAMPTZ
      return { name: f.name, sourceType, logicalType: "timestamp" };
    case 17: // BYTEA
      return { name: f.name, sourceType, logicalType: "binary" };
    default:
      return { name: f.name, sourceType, logicalType: "utf8" };
  }
}

export function normalizePgScriptResults(
  resOrArray: unknown,
  maxPreviewRows: number,
  maxCellBytes: number
): ScriptStatementSummary[] {
  const list = Array.isArray(resOrArray) ? resOrArray : [resOrArray];
  return list.map((entry, index) => {
    const res = (entry ?? {}) as {
      command?: string;
      rowCount?: number | null;
      rows?: unknown[];
      fields?: Array<{ name: string; dataTypeID: number }>;
    };
    const rawRows = Array.isArray(res.rows) ? res.rows : [];
    const columns =
      Array.isArray(res.fields) && res.fields.length > 0
        ? res.fields.map((f) => ({
            name: f.name,
            type: PG_OID_TYPE_NAMES[f.dataTypeID] ?? `OID(${f.dataTypeID})`,
          }))
        : undefined;
    const rows =
      rawRows.length > 0
        ? rawRows
            .slice(0, maxPreviewRows)
            .map((r) =>
              Array.isArray(r)
                ? r.map((cell) => truncateCell(cell, maxCellBytes))
                : [truncateCell(r, maxCellBytes)]
            )
        : undefined;

    return {
      index,
      ...(res.command ? { command: res.command } : {}),
      affectedRows: typeof res.rowCount === "number" ? res.rowCount : null,
      ...(columns ? { columns } : {}),
      ...(rows ? { rows, rowsTruncated: rawRows.length > maxPreviewRows } : {}),
    };
  });
}

export interface PostgresAdapterOptions {
  cancelGraceMs?: number;
  rollbackTimeoutMs?: number;
}

export class PostgresAdapter implements DbAdapter {
  private readonly pool: Pool;
  private readonly cancelGraceMs: number;
  private readonly rollbackTimeoutMs: number;
  private cachedInfo: ServerBackendInfo | null = null;

  constructor(
    private readonly config: McpServerConfig,
    options: PostgresAdapterOptions = {}
  ) {
    this.cancelGraceMs = options.cancelGraceMs ?? 2000;
    this.rollbackTimeoutMs = options.rollbackTimeoutMs ?? 2000;
    // Size pool to maxConcurrentQueries + 1 so pg_cancel_backend never deadlocks.
    this.pool = new Pool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password,
      ...buildPostgresTlsConfig(config.ssl, config.sslCertFingerprint256),
      connectionTimeoutMillis: Math.min(10_000, config.queryTimeoutMs),
      idleTimeoutMillis: 30_000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 15_000,
      max: config.maxConcurrentQueries + 1,
    });
    this.pool.on("error", (err) => {
      logServer(
        "warn",
        `PostgreSQL pool error: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }

  public async getServerInfo(
    signal?: AbortSignal
  ): Promise<ServerBackendInfo | null> {
    if (this.cachedInfo) return this.cachedInfo;
    if (signal?.aborted) return null;

    let client: PoolClient | undefined;
    let release: ((destroy?: boolean) => void) | undefined;
    let tainted = false;
    let settled = false;
    try {
      client = await new Promise<PoolClient>((resolve, reject) => {
        const onAbort = () => {
          settled = true;
          reject(new Error("Aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        this.pool.connect().then(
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
      release = this.makeGuardedRelease(client);

      const res = await this.withAbortHandler(
        client,
        signal,
        () => client!.query<{ server_version?: string }>("SHOW server_version"),
        release
      );
      const version = String(res.rows[0]?.server_version ?? "").trim();
      if (!version) return null;
      this.cachedInfo = { engine: "PostgreSQL", version };
      return this.cachedInfo;
    } catch {
      tainted = true;
      return null;
    } finally {
      release?.(tainted);
    }
  }

  private makeGuardedRelease(client: PoolClient): (destroy?: boolean) => void {
    let released = false;
    return (destroy = false) => {
      if (released) return;
      released = true;
      client.release(destroy);
    };
  }

  private async cancelBackend(pid: number | undefined): Promise<boolean> {
    if (!pid) return false;
    try {
      await this.pool.query("SELECT pg_cancel_backend($1)", [pid]);
      return true;
    } catch (err) {
      logServer(
        "warn",
        `pg_cancel_backend(${pid}) failed: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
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

  private async prepareReadOnlyTx(
    client: PoolClient,
    timeoutMs = this.config.queryTimeoutMs
  ): Promise<void> {
    await client.query("BEGIN TRANSACTION READ ONLY");
    await client.query("SET LOCAL standard_conforming_strings = on");
    await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
  }

  private async withAbortHandler<T>(
    client: PoolClient,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
    releaseFn?: (destroy?: boolean) => void,
    opts?: { timeoutMs?: number; settingName?: string }
  ): Promise<T> {
    const pid = await this.getBackendPid(client);
    const release = releaseFn ?? this.makeGuardedRelease(client);
    return raceWithCancelGrace({
      fn,
      timeoutMs: (opts?.timeoutMs ?? this.config.queryTimeoutMs) + 500,
      cancelGraceMs: this.cancelGraceMs,
      dialect: "postgres",
      signal,
      settingName: opts?.settingName,
      requestCancel: () => this.cancelBackend(pid),
      forceDestroy: () => release(true),
    });
  }

  public async listSchemas(signal?: AbortSignal): Promise<string[]> {
    const client = await this.pool.connect();
    const release = this.makeGuardedRelease(client);
    let tainted = false;
    try {
      const res = await this.withAbortHandler(
        client,
        signal,
        async () => {
          await this.prepareReadOnlyTx(client);
          return client.query<{ nspname: string }>(
            `SELECT nspname
             FROM pg_namespace
             WHERE nspname NOT IN ('pg_catalog', 'information_schema')
               AND nspname NOT LIKE 'pg_toast%'
               AND nspname NOT LIKE 'pg_temp_%'
             ORDER BY nspname ASC`
          );
        },
        release
      );
      return res.rows.map((r) => String(r.nspname));
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => client.query("ROLLBACK"),
        () => release(true),
        () => release(false),
        tainted,
        this.rollbackTimeoutMs
      );
    }
  }

  public async listTables(
    schema?: string,
    signal?: AbortSignal
  ): Promise<TableSummary[]> {
    const targetSchema = schema?.trim();
    const client = await this.pool.connect();
    const release = this.makeGuardedRelease(client);
    let tainted = false;
    try {
      const res = await this.withAbortHandler(
        client,
        signal,
        async () => {
          await this.prepareReadOnlyTx(client);
          return client.query<{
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
               AND ${
                 targetSchema
                   ? "n.nspname = $1"
                   : "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp_%'"
               }
             ORDER BY n.nspname ASC, c.relname ASC`,
            targetSchema ? [targetSchema] : []
          );
        },
        release
      );

      return res.rows.map((r) => ({
        schema: r.table_schema,
        name: r.table_name,
        qualifiedName: `${r.table_schema}.${r.table_name}`,
        tableType: r.table_type,
        estimatedRows: r.est_rows !== null ? Number(r.est_rows) : null,
      }));
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => client.query("ROLLBACK"),
        () => release(true),
        () => release(false),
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
    const targetSchema = schema?.trim() || "public";
    const client = await this.pool.connect();
    const release = this.makeGuardedRelease(client);
    let tainted = false;
    try {
      const res = await this.withAbortHandler(
        client,
        signal,
        async () => {
          await this.prepareReadOnlyTx(client);
          return client.query<{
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
            [targetSchema, table]
          );
        },
        release
      );

      if (res.rows.length === 0) {
        throw new Error(`Table '${targetSchema}.${table}' not found.`);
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
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => client.query("ROLLBACK"),
        () => release(true),
        () => release(false),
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
    const targetSchema = schema?.trim() || "public";
    const client = await this.pool.connect();
    const release = this.makeGuardedRelease(client);
    let tainted = false;
    try {
      const res = await this.withAbortHandler(
        client,
        signal,
        async () => {
          await this.prepareReadOnlyTx(client);
          return client.query<{
            index_name: string;
            is_unique: boolean;
            is_primary: boolean;
            index_type: string | null;
            column_name: string | null;
          }>(
            `SELECT
               idx.relname AS index_name,
               ix.indisunique AS is_unique,
               ix.indisprimary AS is_primary,
               am.amname AS index_type,
               COALESCE(a.attname, pg_get_indexdef(ix.indexrelid, ord.n::int, true)) AS column_name
             FROM pg_index ix
             JOIN pg_class tbl ON tbl.oid = ix.indrelid
             JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
             JOIN pg_class idx ON idx.oid = ix.indexrelid
             JOIN pg_am am ON am.oid = idx.relam
             CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS ord(attnum, n)
             LEFT JOIN pg_attribute a ON a.attrelid = tbl.oid AND a.attnum = ord.attnum
             WHERE ns.nspname = $1
               AND tbl.relname = $2
               AND ix.indisvalid
               AND ord.n <= ix.indnkeyatts
             ORDER BY ix.indisprimary DESC, idx.relname ASC, ord.n ASC`,
            [targetSchema, table]
          );
        },
        release
      );

      return groupIndexRows(
        res.rows.map((r) => ({
          name: r.index_name,
          column: r.column_name,
          unique: Boolean(r.is_unique),
          primary: Boolean(r.is_primary),
          type: r.index_type,
        }))
      );
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => client.query("ROLLBACK"),
        () => release(true),
        () => release(false),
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
    const targetSchema = schema?.trim() || "public";
    const client = await this.pool.connect();
    const release = this.makeGuardedRelease(client);
    let tainted = false;
    try {
      const res = await this.withAbortHandler(
        client,
        signal,
        async () => {
          await this.prepareReadOnlyTx(client);
          return client.query<{
            constraint_name: string;
            column_name: string;
            referenced_schema: string;
            referenced_table: string;
            referenced_column: string;
            on_update: string | null;
            on_delete: string | null;
          }>(
            `SELECT
               con.conname AS constraint_name,
               src_att.attname AS column_name,
               ref_ns.nspname AS referenced_schema,
               ref_tbl.relname AS referenced_table,
               ref_att.attname AS referenced_column,
               CASE con.confupdtype::text
                 WHEN 'a' THEN 'NO ACTION'
                 WHEN 'r' THEN 'RESTRICT'
                 WHEN 'c' THEN 'CASCADE'
                 WHEN 'n' THEN 'SET NULL'
                 WHEN 'd' THEN 'SET DEFAULT'
                 ELSE NULL
               END AS on_update,
               CASE con.confdeltype::text
                 WHEN 'a' THEN 'NO ACTION'
                 WHEN 'r' THEN 'RESTRICT'
                 WHEN 'c' THEN 'CASCADE'
                 WHEN 'n' THEN 'SET NULL'
                 WHEN 'd' THEN 'SET DEFAULT'
                 ELSE NULL
               END AS on_delete
             FROM pg_constraint con
             JOIN pg_class src_tbl ON src_tbl.oid = con.conrelid
             JOIN pg_namespace src_ns ON src_ns.oid = src_tbl.relnamespace
             JOIN pg_class ref_tbl ON ref_tbl.oid = con.confrelid
             JOIN pg_namespace ref_ns ON ref_ns.oid = ref_tbl.relnamespace
             CROSS JOIN LATERAL unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(src_attnum, ref_attnum, ord)
             JOIN pg_attribute src_att ON src_att.attrelid = src_tbl.oid AND src_att.attnum = k.src_attnum
             JOIN pg_attribute ref_att ON ref_att.attrelid = ref_tbl.oid AND ref_att.attnum = k.ref_attnum
             WHERE con.contype = 'f'
               AND src_ns.nspname = $1
               AND src_tbl.relname = $2
             ORDER BY con.conname ASC, k.ord ASC`,
            [targetSchema, table]
          );
        },
        release
      );

      return groupForeignKeyRows(
        res.rows.map((r) => ({
          name: r.constraint_name,
          column: r.column_name,
          referencedSchema: r.referenced_schema,
          referencedTable: r.referenced_table,
          referencedColumn: r.referenced_column,
          onUpdate: r.on_update ?? null,
          onDelete: r.on_delete ?? null,
        }))
      );
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => client.query("ROLLBACK"),
        () => release(true),
        () => release(false),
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
    const targetSchema = schema?.trim() || "public";
    const client = await this.pool.connect();
    const release = this.makeGuardedRelease(client);
    let tainted = false;
    try {
      const res = await this.withAbortHandler(
        client,
        signal,
        async () => {
          await this.prepareReadOnlyTx(client);
          return client.query<{ viewdef: string | null }>(
            `SELECT pg_catalog.pg_get_viewdef(c.oid, true) AS viewdef
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1
               AND c.relname = $2
               AND c.relkind IN ('v', 'm')`,
            [targetSchema, table]
          );
        },
        release
      );
      const raw = res.rows[0]?.viewdef;
      if (typeof raw !== "string") return null;
      const trimmed = raw.trim();
      return trimmed.length > 0 ? trimmed : null;
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => client.query("ROLLBACK"),
        () => release(true),
        () => release(false),
        tainted,
        this.rollbackTimeoutMs
      );
    }
  }

  public async explainQuery(
    sql: string,
    signal?: AbortSignal
  ): Promise<QueryPreviewResult> {
    assertExplainableSql(sql, "postgres");
    // ANALYZE FALSE forces PostgreSQL itself to reject any injected ANALYZE option.
    return this.runQueryInternal(
      `EXPLAIN (ANALYZE FALSE) ${sql}`,
      this.config.maxPreviewRows,
      signal
    );
  }

  public async runQuery(
    sql: string,
    maxRows: number,
    signal?: AbortSignal,
    options?: RunQueryOptions
  ): Promise<QueryPreviewResult> {
    assertReadOnlySql(sql, "postgres");
    return this.runQueryInternal(sql, maxRows, signal, options);
  }

  private async runQueryInternal(
    sql: string,
    maxRows: number,
    signal?: AbortSignal,
    options?: RunQueryOptions
  ): Promise<QueryPreviewResult> {
    const client = await this.pool.connect();
    const release = this.makeGuardedRelease(client);
    const start = performance.now();
    let tainted = false;
    const effectiveMaxCellBytes =
      options?.maxCellBytes ?? this.config.maxCellBytes;
    const effectiveMaxPayloadBytes =
      options?.maxPayloadBytes ?? this.config.maxPayloadBytes;
    try {
      const effectiveMax = Math.min(maxRows, this.config.maxPreviewRows);

      return await this.withAbortHandler(
        client,
        signal,
        async () => {
          await this.prepareReadOnlyTx(client);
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
                  _result?: { fields?: PgFieldLike[] };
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
                tainted = true;
                stream.destroy();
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
        },
        release
      );
    } catch (err) {
      tainted = true;
      throw err;
    } finally {
      await runWithBoundedRollback(
        () => client.query("ROLLBACK"),
        () => release(true),
        () => release(false),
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
    assertReadOnlySql(sql, "postgres", { allowMeta: false });
    const client = await this.pool.connect();
    const release = this.makeGuardedRelease(client);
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

      return await this.withAbortHandler(
        client,
        signal,
        async () => {
          await this.prepareReadOnlyTx(client, exportTimeoutMs);
          return new Promise<ExportResult>((resolve, reject) => {
            const qs = new QueryStream(sql, [], { rowMode: "array" });
            const stream = client.query(qs);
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

            const ensureExporter = () => {
              if (exporter) return;
              const fields = (
                qs as unknown as {
                  _result?: { fields?: PgFieldLike[] };
                }
              )._result?.fields;
              if (Array.isArray(fields) && fields.length > 0) {
                columns = fields.map((f) => ({
                  name: f.name,
                  type: PG_OID_TYPE_NAMES[f.dataTypeID] ?? `OID(${f.dataTypeID})`,
                }));
                exportColumns = applyBooleanColumnOverrides(
                  fields.map(mapPgFieldToExportColumn),
                  format === "parquet" ? options?.booleanColumns : undefined
                );
                exporter = createRowExporter(
                  format,
                  outputPath,
                  exportColumns,
                  exporterOpts
                );
                cleanup.exporter = exporter;
              }
            };

            stream.on("data", (row: unknown[]) => {
              if (finished) return;
              stream.pause();
              writing = true;

              void (async () => {
                try {
                  ensureExporter();
                  if (rowCount >= effectiveMaxRows) {
                    truncated = true;
                    truncatedReason = "row_limit";
                    tainted = true;
                    stream.destroy();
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
              try {
                ensureExporter();
              } catch (err) {
                void finalize(err);
                return;
              }
              if (!writing) {
                void finalize();
              }
            });
          });
        },
        release,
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
        () => client.query("ROLLBACK"),
        () => release(true),
        () => release(false),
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
    assertSingleSqlStatement(sql, "postgres");
    if (dryRun) {
      assertDryRunSafeWriteSql(sql, "postgres");
    }

    const client = await this.pool.connect();
    const release = this.makeGuardedRelease(client);
    const start = performance.now();
    let txFinished = false;
    let tainted = false;

    try {
      // Passing values: [] forces PostgreSQL's Extended Query Protocol, rejecting multi-statement strings at the wire level.
      const res = await this.withAbortHandler(
        client,
        signal,
        async () => {
          await client.query("BEGIN");
          await client.query("SET LOCAL standard_conforming_strings = on");
          await client.query(`SET LOCAL statement_timeout = ${this.config.queryTimeoutMs}`);
          return client.query<unknown[]>({
            text: sql,
            values: [],
            rowMode: "array",
          });
        },
        release
      );

      if (dryRun) {
        await client.query("ROLLBACK");
        txFinished = true;
      } else {
        await client.query("COMMIT");
        txFinished = true;
      }

      const executionMs = Math.round(performance.now() - start);
      const rawRows = Array.isArray(res.rows) ? res.rows : [];
      const columns = Array.isArray(res.fields)
        ? res.fields.map((f) => ({
            name: f.name,
            type: PG_OID_TYPE_NAMES[f.dataTypeID] ?? `OID(${f.dataTypeID})`,
          }))
        : undefined;

      const cap = this.config.maxPreviewRows;
      const returnedRows =
        rawRows.length > 0
          ? rawRows
              .slice(0, cap)
              .map((r) =>
                Array.isArray(r)
                  ? r.map((cell) => truncateCell(cell, this.config.maxCellBytes))
                  : [truncateCell(r, this.config.maxCellBytes)]
              )
          : undefined;

      return {
        affectedRows: typeof res.rowCount === "number" ? res.rowCount : null,
        ...(columns && columns.length > 0 ? { columns } : {}),
        ...(returnedRows ? { returnedRows, returnedRowsTruncated: rawRows.length > cap } : {}),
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
          () => client.query("ROLLBACK"),
          () => release(true),
          () => release(true),
          tainted,
          this.rollbackTimeoutMs
        );
      } else {
        // Destroy write-mode connections so session state (SET, TEMP TABLE, advisory locks) cannot poison read-only pool.
        release(true);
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

    const client = await this.pool.connect();
    const release = this.makeGuardedRelease(client);
    const start = performance.now();

    try {
      await client.query(`SET statement_timeout = ${this.config.queryTimeoutMs}`);
      const resOrArray = await this.withAbortHandler(
        client,
        signal,
        () =>
          client.query<unknown[]>({
            text: sql,
            rowMode: "array",
          }),
        release
      );

      const results = normalizePgScriptResults(
        resOrArray,
        this.config.maxPreviewRows,
        this.config.maxCellBytes
      );

      return {
        statementCount: results.length,
        results,
        executionMs: Math.round(performance.now() - start),
      };
    } finally {
      // Destroy connection after arbitrary scripts (temp tables, GUCs, transactions) so pool stays clean.
      release(true);
    }
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }
}
