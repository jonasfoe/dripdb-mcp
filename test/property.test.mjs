import assert from "node:assert/strict";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as fc from "fast-check";

const require = createRequire(import.meta.url);
const {
  assertDryRunSafeWriteSql,
  assertExplainableSql,
  assertReadOnlySql,
  assertSingleSqlStatement,
  isDdlSqlStatement,
  resolveExportDirectory,
  tokenizeSql,
} = require("../dist/core.cjs");

const RUNS = 200;

const payloadArb = fc.string({ maxLength: 40 });

function escapeSingleQuoted(text, allowBackslash) {
  let s = text;
  if (allowBackslash) {
    s = s.replace(/\\/g, "\\\\");
  }
  return s.replace(/'/g, "''");
}

const forbiddenReadOnlyArb = fc.constantFrom(
  "DROP TABLE users",
  "DELETE FROM users",
  "INSERT INTO users VALUES (1)",
  "UPDATE users SET a = 1",
  "ALTER TABLE users ADD COLUMN x INT",
  "CREATE TABLE t (id INT)",
  "TRUNCATE TABLE users",
  "GRANT ALL ON t TO u",
  "REVOKE ALL ON t FROM u",
  "COMMIT",
  "ROLLBACK",
  "BEGIN",
  "SET x = 1",
  "CALL proc()",
  "DO $$ BEGIN END $$",
  "COPY users TO '/tmp/x'",
  "LOCK TABLE users",
  "REPLACE INTO users VALUES (1)",
  "MERGE INTO users USING src ON true WHEN MATCHED THEN DELETE"
);

const pgDryRunForbiddenArb = fc.constantFrom(
  "BEGIN",
  "START TRANSACTION",
  "COMMIT",
  "END",
  "ROLLBACK",
  "ABORT",
  "PREPARE p AS SELECT 1",
  "EXECUTE p",
  "DEALLOCATE p",
  "SAVEPOINT s1",
  "RELEASE SAVEPOINT s1",
  "VACUUM",
  "CLUSTER t",
  "REINDEX TABLE t",
  "DISCARD ALL",
  "COPY t TO '/tmp/x'",
  "DO $$ BEGIN END $$",
  "CALL p()",
  "SET work_mem = '1MB'",
  "RESET ALL",
  "LISTEN ch",
  "UNLISTEN ch",
  "NOTIFY ch",
  "LOAD 'pg_stat_statements'",
  "CHECKPOINT",
  "SECURITY LABEL FOR x ON TABLE t IS 'y'"
);

const mysqlDryRunSafeArb = fc.constantFrom(
  "INSERT INTO t VALUES (1)",
  "UPDATE t SET a = 1 WHERE id = 2",
  "DELETE FROM t WHERE id = 2",
  "REPLACE INTO t VALUES (1)",
  "WITH cte AS (SELECT 1) SELECT * FROM cte"
);

const mixedCase = (word, seed) => {
  let out = "";
  for (let i = 0; i < word.length; i++) {
    out += (seed >>> (i % 30)) & 1 ? word[i].toUpperCase() : word[i].toLowerCase();
  }
  return out;
};

test("sqlTokenizer: terminates cleanly on adversarial inputs in both dialects", () => {
  const fragment = fc.oneof(
    fc.string({ maxLength: 40 }),
    fc.constantFrom(
      "--",
      "-- ",
      "#",
      "/*",
      "*/",
      "/*!50000",
      "/*M!",
      "'",
      '"',
      "`",
      "\\",
      "E'",
      "$$",
      "$tag$",
      ";",
      "\0",
      "\r",
      "\n"
    )
  );
  fc.assert(
    fc.property(
      fc.array(fragment, { maxLength: 16 }).map((p) => p.join("")),
      fc.constantFrom("mysql", "postgres"),
      (sql, dialect) => {
        try {
          const res = tokenizeSql(sql, dialect);
          assert.ok(Array.isArray(res.tokens));
          assert.equal(typeof res.hasExecutableComment, "boolean");
        } catch (err) {
          assert.ok(err instanceof Error);
        }
      }
    ),
    { numRuns: RUNS }
  );
});

test("assertSingleSqlStatement: rejects multi-statements and accepts single SELECT", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("mysql", "postgres"),
      payloadArb,
      fc.boolean(),
      (dialect, payload, trailingSemi) => {
        const escaped = escapeSingleQuoted(payload, dialect === "mysql");
        const single = `SELECT '${escaped}'${trailingSemi ? ";" : ""}`;
        assert.doesNotThrow(() => assertSingleSqlStatement(single, dialect));

        const multi = `SELECT '${escaped}'; SELECT 1`;
        assert.throws(() => assertSingleSqlStatement(multi, dialect));

        const commentedMulti = `/* a */ SELECT '${escaped}' /* b */ ; /* c */ SELECT 2`;
        assert.throws(() => assertSingleSqlStatement(commentedMulti, dialect));
      }
    ),
    { numRuns: RUNS }
  );
});

test("assertReadOnlySql: rejects forbidden writes, multi-statements, executable comments, and INTO OUTFILE/DUMPFILE", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("mysql", "postgres"),
      forbiddenReadOnlyArb,
      fc.boolean(),
      fc.integer({ min: 0, max: 0x3fffffff }),
      (dialect, stmt, allowMeta, seed) => {
        const cased = mixedCase(stmt, seed);
        assert.throws(() => assertReadOnlySql(cased, dialect, { allowMeta }));
        assert.throws(() =>
          assertReadOnlySql(`SELECT 1; ${cased}`, dialect, { allowMeta })
        );
        assert.throws(() =>
          assertReadOnlySql(`EXPLAIN ${cased}`, dialect, { allowMeta })
        );
      }
    ),
    { numRuns: RUNS }
  );

  // MySQL executable comments and INTO OUTFILE/DUMPFILE (even with comments between tokens)
  fc.assert(
    fc.property(
      fc.constantFrom("OUTFILE", "DUMPFILE"),
      fc.constantFrom(" ", " /* gap */ ", "\n"),
      fc.boolean(),
      (target, sep, allowMeta) => {
        assert.throws(() =>
          assertReadOnlySql(`SELECT 1 INTO${sep}${target} '/tmp/x'`, "mysql", {
            allowMeta,
          })
        );
        assert.throws(() =>
          assertReadOnlySql(`/*!50000 SELECT 1 */`, "mysql", { allowMeta })
        );
        assert.throws(() =>
          assertReadOnlySql(`/*M! SELECT 1 */`, "mysql", { allowMeta })
        );
      }
    ),
    { numRuns: 50 }
  );

  // Accepts valid single SELECT with arbitrary escaped payload
  fc.assert(
    fc.property(
      fc.constantFrom("mysql", "postgres"),
      payloadArb,
      fc.boolean(),
      (dialect, payload, allowMeta) => {
        const escaped = escapeSingleQuoted(payload, dialect === "mysql");
        assert.doesNotThrow(() =>
          assertReadOnlySql(`SELECT '${escaped}'`, dialect, { allowMeta })
        );
      }
    ),
    { numRuns: RUNS }
  );
});

test("assertExplainableSql: accepts SELECT/WITH/VALUES/TABLE and rejects EXPLAIN/ANALYZE/writes/file output", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("mysql", "postgres"),
      fc.constantFrom(
        "EXPLAIN SELECT 1",
        "EXPLAIN ANALYZE SELECT 1",
        "ANALYZE TABLE t",
        "DROP TABLE t",
        "DELETE FROM t",
        "INSERT INTO t VALUES (1)",
        "SELECT 1; SELECT 2"
      ),
      (dialect, sql) => {
        assert.throws(() => assertExplainableSql(sql, dialect));
      }
    ),
    { numRuns: 100 }
  );

  fc.assert(
    fc.property(
      fc.constantFrom("mysql", "postgres"),
      fc.constantFrom(
        "SELECT 1",
        "WITH cte AS (SELECT 1) SELECT * FROM cte",
        "VALUES (1)",
        "TABLE users"
      ),
      (dialect, sql) => {
        assert.doesNotThrow(() => assertExplainableSql(sql, dialect));
      }
    ),
    { numRuns: 50 }
  );

  assert.throws(() =>
    assertExplainableSql("SELECT 1 INTO /* c */ OUTFILE '/tmp/x'", "mysql")
  );
  assert.throws(() =>
    assertExplainableSql("/*!50000 SELECT 1 */", "mysql")
  );
});

test("assertDryRunSafeWriteSql: enforces MySQL DML allowlist and PostgreSQL non-tx blocklist", () => {
  // MySQL: safe DML accepted
  fc.assert(
    fc.property(mysqlDryRunSafeArb, (sql) => {
      assert.doesNotThrow(() => assertDryRunSafeWriteSql(sql, "mysql"));
    }),
    { numRuns: 50 }
  );

  // MySQL: DDL, tx control, executable comments, OUTFILE, multi-statement rejected
  fc.assert(
    fc.property(
      fc.constantFrom(
        "CREATE TABLE t (id INT)",
        "ALTER TABLE t ADD COLUMN x INT",
        "DROP TABLE t",
        "TRUNCATE TABLE t",
        "BEGIN",
        "COMMIT",
        "ROLLBACK",
        "/*!50000 INSERT INTO t VALUES (1) */",
        "INSERT INTO t VALUES (1); DELETE FROM t",
        "SELECT 1 INTO OUTFILE '/tmp/x'"
      ),
      (sql) => {
        assert.throws(() => assertDryRunSafeWriteSql(sql, "mysql"));
      }
    ),
    { numRuns: 50 }
  );

  // Postgres: forbidden leading keywords, ALTER SYSTEM, CREATE/DROP DATABASE|TABLESPACE, CONCURRENTLY
  fc.assert(
    fc.property(pgDryRunForbiddenArb, (sql) => {
      assert.throws(() => assertDryRunSafeWriteSql(sql, "postgres"));
    }),
    { numRuns: 100 }
  );
  for (const sql of [
    "ALTER SYSTEM SET work_mem = '1MB'",
    "CREATE DATABASE d2",
    "DROP DATABASE d2",
    "CREATE TABLESPACE ts LOCATION '/tmp'",
    "DROP TABLESPACE ts",
    "CREATE INDEX CONCURRENTLY idx ON t (a)",
    "REINDEX INDEX CONCURRENTLY idx",
  ]) {
    assert.throws(() => assertDryRunSafeWriteSql(sql, "postgres"));
  }
});

test("isDdlSqlStatement: detects leading DDL and MySQL executable comment DDL", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("CREATE", "ALTER", "DROP", "TRUNCATE", "RENAME", "GRANT", "REVOKE"),
      fc.constantFrom("mysql", "postgres"),
      (kw, dialect) => {
        assert.equal(isDdlSqlStatement(`${kw} TABLE t`, dialect), true);
      }
    ),
    { numRuns: 50 }
  );
  assert.equal(isDdlSqlStatement("/*!50000 DROP TABLE t */", "mysql"), true);
  assert.equal(isDdlSqlStatement("SELECT 'DROP TABLE t'", "postgres"), false);
});

test("resolveExportDirectory: never returns filesystem root, workspace root, or ancestor", () => {
  const workspaceRoot = path.join(os.tmpdir(), "dripdb-prop-ws", "nested", "proj");
  const segArb = fc.oneof(
    fc.constantFrom("..", ".", "", "exports", "sub", "a/b", "..\\.."),
    fc.stringMatching(/^[a-z0-9_-]{0,8}$/)
  );
  const pathArb = fc
    .array(segArb, { minLength: 0, maxLength: 6 })
    .map((segs) => segs.join(path.sep));

  const isSameOrAncestor = (candidate, target) => {
    const rel = path.relative(candidate, target);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };

  fc.assert(
    fc.property(pathArb, fc.boolean(), (rawPath, absolutePrefix) => {
      const configured = absolutePrefix
        ? path.resolve(path.sep, rawPath)
        : rawPath;
      const res = resolveExportDirectory(configured, workspaceRoot);
      const resolved = path.resolve(res.path);
      assert.notEqual(
        path.dirname(resolved),
        resolved,
        `Export dir must not be filesystem root: ${resolved} (from ${configured})`
      );
      assert.equal(
        isSameOrAncestor(resolved, workspaceRoot),
        false,
        `Export dir must not be workspace root or ancestor: ${resolved} vs ${workspaceRoot} (from ${configured})`
      );
    }),
    { numRuns: RUNS }
  );
});
