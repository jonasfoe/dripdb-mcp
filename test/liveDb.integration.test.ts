import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { fileURLToPath } from "node:url";
import mysql from "mysql2/promise";
import pg from "pg";
import { DEFAULT_TOOL_POLICIES } from "../src/policy";
import { MysqlAdapter } from "../src/server/db/mysqlAdapter";
import { PostgresAdapter } from "../src/server/db/postgresAdapter";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const require = createRequire(import.meta.url);
const { readParquetFile } = require(path.join(rootDir, "dist", "parquet-exporter.cjs"));

const selectedDialect = (process.env.DRIPDB_MCP_TEST_DIALECT || "all").toLowerCase();
if (!["all", "mysql", "mariadb", "postgres"].includes(selectedDialect)) {
  throw new Error(
    `Invalid DRIPDB_MCP_TEST_DIALECT="${selectedDialect}". Expected all | mysql | mariadb | postgres.`
  );
}

const shouldRun = (dialect) => selectedDialect === "all" || selectedDialect === dialect;

function decodeInt128WordsToString(words, scale) {
  let value = 0n;
  for (let i = 3; i >= 0; i--) {
    value = (value << 32n) | BigInt(words[i] >>> 0);
  }
  if ((value & (1n << 127n)) !== 0n) {
    value -= 1n << 128n;
  }
  const neg = value < 0n;
  const absStr = (neg ? -value : value).toString().padStart(scale + 1, "0");
  return `${neg ? "-" : ""}${absStr.slice(0, absStr.length - scale)}.${absStr.slice(absStr.length - scale)}`;
}

function resolveMysqlLikeConfig(kind) {
  if (kind === "mariadb") {
    return {
      host:
        process.env.DRIPDB_MCP_TEST_MARIADB_HOST ||
        process.env.DRIPDB_MCP_TEST_MYSQL_HOST ||
        "127.0.0.1",
      port: Number(
        process.env.DRIPDB_MCP_TEST_MARIADB_PORT ||
          process.env.DRIPDB_MCP_TEST_MYSQL_PORT ||
          "13307"
      ),
      database:
        process.env.DRIPDB_MCP_TEST_MARIADB_DB ||
        process.env.DRIPDB_MCP_TEST_MYSQL_DB ||
        "driptest",
      user:
        process.env.DRIPDB_MCP_TEST_MARIADB_USER ||
        process.env.DRIPDB_MCP_TEST_MYSQL_USER ||
        "test",
      password:
        process.env.DRIPDB_MCP_TEST_MARIADB_PASSWORD ||
        process.env.DRIPDB_MCP_TEST_MYSQL_PASSWORD ||
        "test",
    };
  }
  return {
    host: process.env.DRIPDB_MCP_TEST_MYSQL_HOST || "127.0.0.1",
    port: Number(process.env.DRIPDB_MCP_TEST_MYSQL_PORT || "13306"),
    database: process.env.DRIPDB_MCP_TEST_MYSQL_DB || "driptest",
    user: process.env.DRIPDB_MCP_TEST_MYSQL_USER || "test",
    password: process.env.DRIPDB_MCP_TEST_MYSQL_PASSWORD || "test",
  };
}

function resolvePostgresConfig() {
  return {
    host: process.env.DRIPDB_MCP_TEST_PG_HOST || "127.0.0.1",
    port: Number(process.env.DRIPDB_MCP_TEST_PG_PORT || "15432"),
    database: process.env.DRIPDB_MCP_TEST_PG_DB || "driptest",
    user: process.env.DRIPDB_MCP_TEST_PG_USER || "test",
    password: process.env.DRIPDB_MCP_TEST_PG_PASSWORD || "test",
  };
}

async function connectMysqlWithRetry(cfg, label, retries = 15, delayMs = 1000) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await mysql.createConnection({
        host: cfg.host,
        port: cfg.port,
        user: cfg.user,
        password: cfg.password,
        database: cfg.database,
        allowPublicKeyRetrieval: true,
        connectTimeout: 3000,
      });
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  const detail = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(
    `Failed to connect to ${label} at ${cfg.host}:${cfg.port}/${cfg.database} (${detail}). ` +
      `Start the local test containers with: docker compose -f test/compose.yml up -d --wait`
  );
}

async function connectPostgresWithRetry(cfg, retries = 15, delayMs = 1000) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const client = new pg.Client({
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password,
      database: cfg.database,
      connectionTimeoutMillis: 3000,
    });
    try {
      await client.connect();
      return client;
    } catch (err) {
      lastErr = err;
      await client.end().catch(() => {});
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  const detail = lastErr instanceof Error ? lastErr.message : String(lastErr);
  throw new Error(
    `Failed to connect to PostgreSQL at ${cfg.host}:${cfg.port}/${cfg.database} (${detail}). ` +
      `Start the local test containers with: docker compose -f test/compose.yml up -d --wait`
  );
}

for (const kind of ["mysql", "mariadb"]) {
  if (!shouldRun(kind)) continue;

  const isMariaDb = kind === "mariadb";
  const label = isMariaDb ? "MariaDB 11" : "MySQL 8.4";

  describe(`Live ${label} MCP adapter integration`, () => {
    const cfg = resolveMysqlLikeConfig(kind);
    let seedConn;

    beforeAll(async () => {
      seedConn = await connectMysqlWithRetry(cfg, label);
      await seedConn.query("DROP TABLE IF EXISTS typed_events");
      await seedConn.query(`
        CREATE TABLE typed_events (
          id INT NOT NULL PRIMARY KEY,
          big_id BIGINT NOT NULL,
          amount DECIMAL(12, 2) NOT NULL,
          code VARCHAR(16) NOT NULL,
          event_date DATE NOT NULL,
          created_at DATETIME NOT NULL,
          payload VARBINARY(16),
          bit_flag BIT(1) DEFAULT NULL,
          tiny_flag TINYINT(1) DEFAULT NULL,
          note VARCHAR(120)
        )
      `);
      await seedConn.query(`
        INSERT INTO typed_events (id, big_id, amount, code, event_date, created_at, payload, bit_flag, tiny_flag, note)
        VALUES
          (1, 9007199254740993, 1234.56, '00123', '2026-12-03', '2026-12-03 14:15:16', X'DEADBEEF', b'1', 1, 'first row'),
          (2, -9007199254740993, -9876543210.99, '0000', '2025-01-15', '2025-01-15 08:30:00', NULL, b'0', 0, NULL)
      `);
    });

    afterAll(async () => {
      if (seedConn) {
        try {
          await seedConn.query("DROP TABLE IF EXISTS typed_events");
        } finally {
          await seedConn.end();
        }
      }
    });

    it("supports introspection, read-only guardrails, Parquet export, and executeWrite dry-run/commit", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `dripdb-mcp-live-${kind}-`));
      const adapter = new MysqlAdapter({
        connectionId: `live-${kind}`,
        connectionName: `Live ${label}`,
        dialect: "mysql",
        host: cfg.host,
        port: cfg.port,
        database: cfg.database,
        user: cfg.user,
        password: cfg.password,
        ssl: "disable",
        exportDir: tmpDir,
        toolPolicies: { ...DEFAULT_TOOL_POLICIES },
        queryTimeoutMs: 5000,
        maxPreviewRows: 50,
        maxPayloadBytes: 65536,
        maxCellBytes: 4096,
        maxExportRows: 1000,
        maxExportBytes: 100 * 1024 * 1024,
        maxConcurrentQueries: 2,
        maxQueriesPerMinute: 60,
      });

      try {
        const tables = await adapter.listTables();
        assert.equal(tables.some((t) => t.name === "typed_events"), true);

        const cols = await adapter.describeTable("typed_events");
        assert.equal(cols.some((c) => c.name === "big_id"), true);

        const plan = await adapter.explainQuery("SELECT * FROM typed_events ORDER BY id");
        assert.equal(plan.rowsReturned >= 1, true);

        const preview = await adapter.runQuery(
          "SELECT id, big_id, amount, code FROM typed_events ORDER BY id",
          1
        );
        assert.equal(preview.rowsReturned, 1);
        assert.equal(preview.truncated, true);
        assert.equal(preview.rows[0][1], "9007199254740993");

        await assert.rejects(() =>
          adapter.runQuery(
            "INSERT INTO typed_events (id, big_id, amount, code, event_date, created_at) VALUES (99, 1, 1.00, 'x', '2026-01-01', '2026-01-01 00:00:00')",
            10
          )
        );

        const pqPath = path.join(tmpDir, "events.parquet");
        const exported = await adapter.exportQuery(
          "SELECT id, big_id, amount, code, event_date, created_at, payload, bit_flag, tiny_flag, note FROM typed_events ORDER BY id",
          "parquet",
          pqPath,
          100
        );
        assert.equal(exported.rowCount, 2);

        const tbl = readParquetFile(pqPath);
        assert.equal(tbl.numRows, 2);
        assert.equal(tbl.getChild("big_id").get(0), 9007199254740993n);
        assert.equal(tbl.getChild("big_id").get(1), -9007199254740993n);
        assert.equal(decodeInt128WordsToString(tbl.getChild("amount").get(0), 2), "1234.56");
        assert.equal(
          decodeInt128WordsToString(tbl.getChild("amount").get(1), 2),
          "-9876543210.99"
        );
        assert.equal(tbl.getChild("code").get(0), "00123");
        assert.deepEqual(Array.from(tbl.getChild("payload").get(0)), [0xde, 0xad, 0xbe, 0xef]);
        assert.equal(tbl.getChild("payload").get(1), null);
        assert.equal(String(tbl.schema.fields.find((f) => f.name === "bit_flag").type), "Bool");
        assert.equal(tbl.getChild("bit_flag").get(0), true);
        assert.equal(tbl.getChild("bit_flag").get(1), false);
        assert.equal(String(tbl.schema.fields.find((f) => f.name === "tiny_flag").type), "Int32");
        assert.equal(tbl.getChild("tiny_flag").get(0), 1);
        assert.equal(tbl.getChild("tiny_flag").get(1), 0);
        assert.equal(tbl.getChild("note").get(1), null);

        const pqBoolPath = path.join(tmpDir, "events-bool.parquet");
        await adapter.exportQuery(
          "SELECT id, tiny_flag, id > 1 AS is_high FROM typed_events ORDER BY id",
          "parquet",
          pqBoolPath,
          100,
          undefined,
          { booleanColumns: ["tiny_flag", "is_high"] }
        );
        const boolTbl = readParquetFile(pqBoolPath);
        assert.equal(String(boolTbl.schema.fields.find((f) => f.name === "tiny_flag").type), "Bool");
        assert.equal(String(boolTbl.schema.fields.find((f) => f.name === "is_high").type), "Bool");
        assert.equal(boolTbl.getChild("tiny_flag").get(0), true);
        assert.equal(boolTbl.getChild("tiny_flag").get(1), false);
        assert.equal(boolTbl.getChild("is_high").get(0), false);
        assert.equal(boolTbl.getChild("is_high").get(1), true);

        await assert.rejects(
          () =>
            adapter.executeWrite(
              "INSERT INTO typed_events VALUES (1,1,1,'a','2026-01-01','2026-01-01 00:00:00',NULL,NULL,NULL,NULL); DROP TABLE typed_events",
              false
            ),
          /Multiple SQL statements/i
        );

        const dryWrite = await adapter.executeWrite(
          "INSERT INTO typed_events (id, big_id, amount, code, event_date, created_at, payload, bit_flag, tiny_flag, note) VALUES (99, 1, 1.00, 'dry', '2026-01-01', '2026-01-01 00:00:00', NULL, b'0', 0, 'dry')",
          true
        );
        assert.equal(dryWrite.dryRun, true);
        assert.equal(dryWrite.committed, false);
        const afterDry = await adapter.runQuery("SELECT COUNT(*) FROM typed_events", 10);
        assert.equal(Number(afterDry.rows[0][0]), 2);

        const committedWrite = await adapter.executeWrite(
          "INSERT INTO typed_events (id, big_id, amount, code, event_date, created_at, payload, bit_flag, tiny_flag, note) VALUES (100, 1, 1.00, 'live', '2026-01-01', '2026-01-01 00:00:00', NULL, b'1', 1, 'live')",
          false
        );
        assert.equal(committedWrite.committed, true);
        assert.equal(committedWrite.affectedRows, 1);
        await adapter.executeWrite("DELETE FROM typed_events WHERE id = 100", false);
      } finally {
        await adapter.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
}

if (shouldRun("postgres")) {
  describe("Live PostgreSQL 16 MCP adapter integration", () => {
    const cfg = resolvePostgresConfig();
    let seedClient;

    beforeAll(async () => {
      seedClient = await connectPostgresWithRetry(cfg);
      await seedClient.query("DROP TABLE IF EXISTS typed_events");
      await seedClient.query(`
        CREATE TABLE typed_events (
          id INT NOT NULL PRIMARY KEY,
          big_id BIGINT NOT NULL,
          amount NUMERIC(12, 2) NOT NULL,
          code VARCHAR(16) NOT NULL,
          event_date DATE NOT NULL,
          created_at TIMESTAMP NOT NULL,
          payload BYTEA,
          note TEXT
        )
      `);
      await seedClient.query(`
        INSERT INTO typed_events (id, big_id, amount, code, event_date, created_at, payload, note)
        VALUES
          (1, 9007199254740993, 1234.56, '00123', '2026-12-03', '2026-12-03 14:15:16', E'\\\\xdeadbeef', 'first row'),
          (2, -9007199254740993, -9876543210.99, '0000', '2025-01-15', '2025-01-15 08:30:00', NULL, NULL)
      `);
    });

    afterAll(async () => {
      if (seedClient) {
        try {
          await seedClient.query("DROP TABLE IF EXISTS typed_events");
        } finally {
          await seedClient.end();
        }
      }
    });

    it("supports introspection, read-only guardrails, Parquet export, and executeWrite dry-run/commit", async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-live-pg-"));
      const adapter = new PostgresAdapter({
        connectionId: "live-pg",
        connectionName: "Live Postgres",
        dialect: "postgres",
        host: cfg.host,
        port: cfg.port,
        database: cfg.database,
        user: cfg.user,
        password: cfg.password,
        ssl: "disable",
        exportDir: tmpDir,
        toolPolicies: { ...DEFAULT_TOOL_POLICIES },
        queryTimeoutMs: 5000,
        maxPreviewRows: 50,
        maxPayloadBytes: 65536,
        maxCellBytes: 4096,
        maxExportRows: 1000,
        maxExportBytes: 100 * 1024 * 1024,
        maxConcurrentQueries: 2,
        maxQueriesPerMinute: 60,
      });

      try {
        const tables = await adapter.listTables();
        assert.equal(tables.some((t) => t.name === "typed_events"), true);

        const cols = await adapter.describeTable("typed_events", "public");
        assert.equal(cols.some((c) => c.name === "big_id"), true);

        const plan = await adapter.explainQuery("SELECT * FROM typed_events ORDER BY id");
        assert.equal(plan.rowsReturned >= 1, true);

        const preview = await adapter.runQuery(
          "SELECT id, big_id, amount, code FROM typed_events ORDER BY id",
          1
        );
        assert.equal(preview.rowsReturned, 1);
        assert.equal(preview.truncated, true);
        assert.equal(preview.rows[0][1], "9007199254740993");

        await assert.rejects(() =>
          adapter.runQuery(
            "INSERT INTO typed_events (id, big_id, amount, code, event_date, created_at) VALUES (99, 1, 1.00, 'x', '2026-01-01', '2026-01-01 00:00:00')",
            10
          )
        );

        const pqPath = path.join(tmpDir, "events.parquet");
        const exported = await adapter.exportQuery(
          "SELECT id, big_id, amount, code, event_date, created_at, payload, note FROM typed_events ORDER BY id",
          "parquet",
          pqPath,
          100
        );
        assert.equal(exported.rowCount, 2);

        const tbl = readParquetFile(pqPath);
        assert.equal(tbl.numRows, 2);
        assert.equal(tbl.getChild("big_id").get(0), 9007199254740993n);
        assert.equal(tbl.getChild("big_id").get(1), -9007199254740993n);
        assert.equal(decodeInt128WordsToString(tbl.getChild("amount").get(0), 2), "1234.56");
        assert.equal(
          decodeInt128WordsToString(tbl.getChild("amount").get(1), 2),
          "-9876543210.99"
        );
        assert.equal(tbl.getChild("code").get(0), "00123");
        assert.equal(tbl.getChild("note").get(1), null);

        await assert.rejects(
          () =>
            adapter.executeWrite(
              "INSERT INTO typed_events VALUES (1,1,1,'a','2026-01-01','2026-01-01 00:00:00',NULL,NULL); DROP TABLE typed_events",
              false
            ),
          /Multiple SQL statements/i
        );

        const dryWrite = await adapter.executeWrite(
          "INSERT INTO typed_events (id, big_id, amount, code, event_date, created_at, payload, note) VALUES (99, 1, 1.00, 'dry', '2026-01-01', '2026-01-01 00:00:00', NULL, 'dry')",
          true
        );
        assert.equal(dryWrite.dryRun, true);
        assert.equal(dryWrite.committed, false);
        const afterDry = await adapter.runQuery("SELECT COUNT(*) FROM typed_events", 10);
        assert.equal(Number(afterDry.rows[0][0]), 2);

        const committedWrite = await adapter.executeWrite(
          "INSERT INTO typed_events (id, big_id, amount, code, event_date, created_at, payload, note) VALUES (100, 1, 1.00, 'live', '2026-01-01', '2026-01-01 00:00:00', NULL, 'live') RETURNING id",
          false
        );
        assert.equal(committedWrite.committed, true);
        assert.equal(committedWrite.affectedRows, 1);
        assert.deepEqual(committedWrite.returnedRows, [[100]]);
        await adapter.executeWrite("DELETE FROM typed_events WHERE id = 100", false);
      } finally {
        await adapter.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
}
