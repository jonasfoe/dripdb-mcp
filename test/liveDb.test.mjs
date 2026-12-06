import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const require = createRequire(import.meta.url);
const { DEFAULT_TOOL_POLICIES, MysqlAdapter, PostgresAdapter } = require(
  path.join(rootDir, "dist", "core.cjs")
);
const { readParquetFile } = require(
  path.join(rootDir, "dist", "parquet-exporter.cjs")
);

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

const mysqlHost = process.env.DRIPDB_MCP_TEST_MYSQL_HOST;
test(
  "Live MySQL/MariaDB adapter: introspection, read-only guardrails, and Parquet export",
  { skip: !mysqlHost },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-live-my-"));
    const adapter = new MysqlAdapter({
      connectionId: "live-mysql",
      connectionName: "Live MySQL",
      dialect: "mysql",
      host: mysqlHost,
      port: Number(process.env.DRIPDB_MCP_TEST_MYSQL_PORT || "3306"),
      database: process.env.DRIPDB_MCP_TEST_MYSQL_DB || "chinook",
      user: process.env.DRIPDB_MCP_TEST_MYSQL_USER || "test",
      password: process.env.DRIPDB_MCP_TEST_MYSQL_PASSWORD || "test",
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
        adapter.runQuery("INSERT INTO typed_events (id, big_id, amount, code, event_date, created_at) VALUES (99, 1, 1.00, 'x', '2026-01-01', '2026-01-01 00:00:00')", 10)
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
      assert.equal(decodeInt128WordsToString(tbl.getChild("amount").get(1), 2), "-9876543210.99");
      assert.equal(tbl.getChild("code").get(0), "00123");
      assert.equal(tbl.getChild("note").get(1), null);

      await assert.rejects(
        () => adapter.executeWrite("INSERT INTO typed_events VALUES (1,1,1,'a','2026-01-01','2026-01-01 00:00:00',NULL,NULL); DROP TABLE typed_events", false),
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
        "INSERT INTO typed_events (id, big_id, amount, code, event_date, created_at, payload, note) VALUES (100, 1, 1.00, 'live', '2026-01-01', '2026-01-01 00:00:00', NULL, 'live')",
        false
      );
      assert.equal(committedWrite.committed, true);
      assert.equal(committedWrite.affectedRows, 1);
      await adapter.executeWrite("DELETE FROM typed_events WHERE id = 100", false);
    } finally {
      await adapter.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

const pgHost = process.env.DRIPDB_MCP_TEST_PG_HOST;
test(
  "Live PostgreSQL adapter: introspection, read-only guardrails, and Parquet export",
  { skip: !pgHost },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-live-pg-"));
    const adapter = new PostgresAdapter({
      connectionId: "live-pg",
      connectionName: "Live Postgres",
      dialect: "postgres",
      host: pgHost,
      port: Number(process.env.DRIPDB_MCP_TEST_PG_PORT || "5432"),
      database: process.env.DRIPDB_MCP_TEST_PG_DB || "chinook",
      user: process.env.DRIPDB_MCP_TEST_PG_USER || "test",
      password: process.env.DRIPDB_MCP_TEST_PG_PASSWORD || "test",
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
        adapter.runQuery("INSERT INTO typed_events (id, big_id, amount, code, event_date, created_at) VALUES (99, 1, 1.00, 'x', '2026-01-01', '2026-01-01 00:00:00')", 10)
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
      assert.equal(decodeInt128WordsToString(tbl.getChild("amount").get(1), 2), "-9876543210.99");
      assert.equal(tbl.getChild("code").get(0), "00123");
      assert.equal(tbl.getChild("note").get(1), null);

      await assert.rejects(
        () => adapter.executeWrite("INSERT INTO typed_events VALUES (1,1,1,'a','2026-01-01','2026-01-01 00:00:00',NULL,NULL); DROP TABLE typed_events", false),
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
  }
);
