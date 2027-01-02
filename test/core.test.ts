import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { onTestFinished, test } from "vitest";
import {
  createCredentialRequest,
  receiveConnectionParams,
} from "../src/credentialInbox";
import {
  ALLOWED_POLICIES_BY_TOOL,
  computePolicyVersionSuffix,
  createDefaultToolPolicies,
  DEFAULT_TOOL_POLICIES,
  sanitizeToolGate,
  sanitizeToolPolicies,
  summarizeToolPolicies,
  TOOL_PRESETS,
} from "../src/policy";
import { SelectionStore } from "../src/selectionStore";
import { buildServerLabel } from "../src/serverDefinition";
import {
  buildConfigFromConnectionParams,
  setServerLogger,
} from "../src/server/config";
import { MysqlAdapter } from "../src/server/db/mysqlAdapter";
import {
  buildConnectionSkillResourceMarkdown,
  buildServerInstructions,
  CUSTOM_NOTES_MAX_BYTES,
  DB_SKILL_MAX_BYTES,
  DB_SKILL_MAX_ROWS,
  evaluateGuidanceHealth,
  formatDbSkillRows,
  inspectDbSkillFromAdapter,
  isValidSkillTableName,
  loadDbSkillFromAdapter,
  sanitizeDbSkillTableName,
} from "../src/server/dbSkill";
import {
  ELICITATION_TIMEOUT_MS,
  executeWithPolicy,
  formatBeforeExecutionMessage,
  formatMarkdownTable,
  formatResultReviewMessage,
  formatSqlForDisplay,
} from "../src/server/elicitation";
import {
  assertDryRunSafeWriteSql,
  assertExplainableSql,
  assertExportTargetAvailable,
  assertReadOnlySql,
  assertSingleSqlStatement,
  ConcurrencyLimiter,
  estimateRowBytes,
  isDdlSqlStatement,
  resolveExportDirectory,
  resolveExportPath,
  TokenBucketRateLimiter,
  truncateCell,
} from "../src/server/guardrails";
import { formatDelimitedRow, groupIndexRows } from "../src/server/db/adapter";
import { normalizeMysqlScriptResults } from "../src/server/db/mysqlAdapter";
import { normalizePgScriptResults } from "../src/server/db/postgresAdapter";
import {
  formatQueryTimeoutError,
  formatTransientDbError,
  isServerQueryTimeoutError,
  raceWithCancelGrace,
  runWithBoundedRollback,
} from "../src/server/db/timeout";
import {
  DEFAULT_STAGE_CHUNK_BYTES,
  DEFAULT_STAGE_RAM_THRESHOLD_BYTES,
  StagedFileSink,
  sweepStaleStagingFiles,
} from "../src/server/exporters/stagedFileSink";
import {
  SHARED_USER_POLICIES_SECRET_KEY,
  SharedUserMemento,
  USER_POLICIES_MEMENTO_KEY,
} from "../src/sharedUserStorage";

test("credential inbox resolves single-use request IDs and rejects unknown IDs", async () => {
  const req = createCredentialRequest(2000);
  const sample = {
    id: "db-1",
    name: "Chinook",
    dialect: "mysql",
    host: "127.0.0.1",
    port: 3306,
    database: "chinook",
    user: "ro",
    password: "secret",
    ssl: "disable",
    readOnly: true,
  };

  assert.equal(receiveConnectionParams("unknown-id", sample), false);
  assert.equal(receiveConnectionParams(req.requestId, sample), true);
  assert.equal(receiveConnectionParams(req.requestId, sample), false);

  const resolved = await req.promise;
  assert.deepEqual(resolved, sample);
});

test("SelectionStore manages per-connection policies, presets, legacy migration, and export_query clamping", async () => {
  const mem = new Map();
  mem.set("dripdbMcp.enabledConnectionIds.v1", ["legacy-1"]);
  const storage = {
    get(key, fallback) {
      return mem.has(key) ? mem.get(key) : fallback;
    },
    async update(key, value) {
      mem.set(key, value);
    },
  };

  const store = new SelectionStore(storage);
  assert.deepEqual(store.listEnabledIds(), ["legacy-1"]);
  assert.equal(store.isEnabled("legacy-1"), true);

  await store.setEnabledIds(["c1", "c2", "c1", "  "], false);
  assert.deepEqual(store.listEnabledIds(), ["c1", "c2"]);
  assert.equal(store.getPolicy("c1").tools.run_query.requireReason, false);
  assert.equal(store.getPolicy("c1").tools.list_tables.requireReason, false);

  await store.setToolPolicy("c1", "run_query", "review_results");
  assert.equal(store.getPolicy("c1").tools.run_query.gate, "review_results");

  // export_query now supports review_results and confirm_and_review
  await store.setToolPolicy("c1", "export_query", "review_results");
  assert.equal(store.getPolicy("c1").tools.export_query.gate, "review_results");
  await store.setToolPolicy("c1", "export_query", "confirm_and_review");
  assert.equal(store.getPolicy("c1").tools.export_query.gate, "confirm_and_review");

  // Per-tool requireReason and rateLimited toggles are independent per connection & per tool
  await store.setToolRequireReason("c1", "run_query", true);
  assert.equal(store.getPolicy("c1").tools.run_query.requireReason, true);
  assert.equal(store.getPolicy("c1").tools.export_query.requireReason, false);
  assert.equal(store.getPolicy("c1").tools.list_tables.rateLimited, false);
  assert.equal(store.getPolicy("c1").tools.run_query.rateLimited, true);

  await store.setToolRateLimited("c1", "list_tables", true);
  assert.equal(store.getPolicy("c1").tools.list_tables.rateLimited, true);

  await store.applyPreset("c2", "schema_only");
  assert.equal(store.getPolicy("c2").tools.run_query.gate, "off");
  assert.equal(store.getPolicy("c2").tools.export_query.gate, "off");

  const v1 = computePolicyVersionSuffix(store.getPolicy("c1"));
  await store.setToolRequireReason("c1", "run_query", false);
  const v2 = computePolicyVersionSuffix(store.getPolicy("c1"));
  assert.notEqual(v1, v2);
  await store.setToolRateLimited("c1", "list_tables", false);
  const v3 = computePolicyVersionSuffix(store.getPolicy("c1"));
  assert.notEqual(v2, v3);

  await store.setDbSkill("c1", true, "analytics._skill");
  assert.equal(store.getPolicy("c1").loadDbSkill, true);
  assert.equal(store.getPolicy("c1").dbSkillTable, "analytics._skill");
  const v4 = computePolicyVersionSuffix(store.getPolicy("c1"));
  assert.notEqual(v3, v4);

  await store.setDbSkill("c1", true, "analytics._skill_v2");
  const v5 = computePolicyVersionSuffix(store.getPolicy("c1"));
  assert.notEqual(v4, v5);

  // Legacy flat-string tool policy migration (and missing rateLimited fallback)
  mem.set("dripdbMcp.connectionPolicies.v1", {
    "legacy-conn": {
      enabled: true,
      requireReason: true,
      tools: {
        list_tables: "allow",
        describe_table: "allow",
        explain_query: "allow",
        run_query: "confirm_before",
        export_query: "review_results",
      },
    },
  });
  const migrated = store.getPolicy("legacy-conn");
  assert.equal(migrated.tools.list_tables.rateLimited, false);
  assert.equal(migrated.tools.run_query.gate, "confirm_before");
  assert.equal(migrated.tools.run_query.requireReason, true);
  assert.equal(migrated.tools.run_query.rateLimited, true);
  assert.equal(migrated.tools.export_query.gate, "review_results");
  assert.equal(migrated.tools.execute_write.gate, "off");

  // Clean up test key back to c1/c2 for prune check
  await store.setEnabledIds(["c2"]);
  const pruned = await store.pruneUnknownIds(new Set(["c2", "c3"]));
  assert.deepEqual(pruned, ["c2"]);
  assert.deepEqual(store.listEnabledIds(), ["c2"]);
});

test("SelectionStore supports per-connection workspace vs user policy scope", async () => {
  const createMemento = () => {
    const map = new Map();
    return {
      map,
      get(key, fallback) {
        return map.has(key) ? map.get(key) : fallback;
      },
      async update(key, value) {
        map.set(key, value);
      },
    };
  };

  const ws1 = createMemento();
  const ws2 = createMemento();
  const user = createMemento();

  const store1 = new SelectionStore(ws1, user);
  assert.equal(store1.getScope("db-1"), "workspace");

  await store1.setEnabled("db-1", true, true);
  await store1.setToolPolicy("db-1", "run_query", "review_results");
  await store1.setDbSkill("db-1", true, "app._skill");

  // Fresh workspace does not inherit workspace-scoped connections
  const freshBefore = new SelectionStore(ws2, user);
  assert.equal(freshBefore.isEnabled("db-1"), false);

  // Move db-1 to User scope -> moves out of ws1 into user and propagates to fresh workspace
  const moved = await store1.setScope("db-1", "user", true);
  assert.equal(moved.scope, "user");
  assert.equal(store1.getScope("db-1"), "user");
  assert.equal(ws1.map.get("dripdbMcp.connectionPolicies.v1")["db-1"], undefined);

  const freshAfter = new SelectionStore(ws2, user);
  assert.equal(freshAfter.getScope("db-1"), "user");
  assert.equal(freshAfter.isEnabled("db-1"), true);
  assert.equal(freshAfter.getPolicy("db-1").tools.run_query.gate, "review_results");
  assert.equal(freshAfter.getPolicy("db-1").dbSkillTable, "app._skill");

  // Mutations on a user-scoped connection stay in userStorage without creating a workspace shadow
  await store1.setToolRequireReason("db-1", "run_query", false);
  assert.equal(ws1.map.get("dripdbMcp.connectionPolicies.v1")["db-1"], undefined);
  assert.equal(freshAfter.getPolicy("db-1").tools.run_query.requireReason, false);

  // setEnabledIds preserves user scope when toggling user-scoped connections
  await store1.setEnabledIds(["db-1"]);
  assert.equal(store1.getScope("db-1"), "user");
  assert.equal(store1.isEnabled("db-1"), true);

  await store1.setEnabledIds([]);
  assert.equal(store1.getScope("db-1"), "user");
  assert.equal(store1.isEnabled("db-1"), false);

  await store1.setEnabled("db-1", true);
  assert.equal(freshAfter.isEnabled("db-1"), true);

  // Moving back to workspace scope removes it from userStorage
  await store1.setScope("db-1", "workspace", true);
  assert.equal(store1.getScope("db-1"), "workspace");
  assert.equal(user.map.get("dripdbMcp.connectionPolicies.v1")["db-1"], undefined);
  assert.equal(freshAfter.isEnabled("db-1"), false);
  assert.equal(store1.isEnabled("db-1"), true);
});

test("SelectionStore persists per-connection limit overrides and custom instructions across scopes and version hashes", async () => {
  const memWs = new Map();
  const memUser = new Map();
  const makeStorage = (map) => ({
    get(key, fallback) {
      return map.has(key) ? map.get(key) : fallback;
    },
    async update(key, value) {
      map.set(key, value);
    },
  });

  const store = new SelectionStore(makeStorage(memWs), makeStorage(memUser));
  const vBase = computePolicyVersionSuffix(store.getPolicy("c1"));

  await store.setLimits("c1", {
    maxQueriesPerMinute: 0,
    maxConcurrentQueries: 4,
    queryTimeoutMs: 45000,
    exportTimeoutMs: 300000,
    maxExportRows: 0,
    maxExportMb: 250,
  });
  await store.setCustomInstructions("c1", "Always filter deleted_at IS NULL.");

  const policy = store.getPolicy("c1");
  assert.deepEqual(policy.limits, {
    maxQueriesPerMinute: 0,
    maxConcurrentQueries: 4,
    queryTimeoutMs: 45000,
    exportTimeoutMs: 300000,
    maxExportRows: 0,
    maxExportMb: 250,
  });
  assert.equal(policy.customInstructions, "Always filter deleted_at IS NULL.");
  assert.notEqual(computePolicyVersionSuffix(policy), vBase);

  await store.setScope("c1", "user", true);
  const storeOtherWs = new SelectionStore(makeStorage(new Map()), makeStorage(memUser));
  assert.deepEqual(storeOtherWs.getPolicy("c1").limits, policy.limits);
  assert.equal(
    storeOtherWs.getPolicy("c1").customInstructions,
    "Always filter deleted_at IS NULL."
  );

  // Clearing limits removes the overrides cleanly
  await storeOtherWs.setLimits("c1", undefined);
  assert.equal(storeOtherWs.getPolicy("c1").limits, undefined);
});

test("policy clamping forbids review_results and confirm_and_review for execute_write and execute_script while allowing them on export_query", () => {
  assert.equal(DEFAULT_TOOL_POLICIES.execute_write.gate, "off");
  assert.equal(DEFAULT_TOOL_POLICIES.execute_script.gate, "off");
  for (const preset of Object.values(TOOL_PRESETS)) {
    assert.equal(preset.gates.execute_script, "off");
  }
  assert.deepEqual(ALLOWED_POLICIES_BY_TOOL.export_query, [
    "off",
    "allow",
    "confirm_before",
    "review_results",
    "confirm_and_review",
  ]);
  assert.deepEqual(ALLOWED_POLICIES_BY_TOOL.execute_write, [
    "off",
    "confirm_before",
    "allow",
  ]);
  assert.deepEqual(ALLOWED_POLICIES_BY_TOOL.execute_script, [
    "off",
    "confirm_before",
    "allow",
  ]);
  assert.equal(sanitizeToolGate("export_query", "review_results"), "review_results");
  assert.equal(
    sanitizeToolGate("export_query", "confirm_and_review"),
    "confirm_and_review"
  );
  assert.equal(sanitizeToolGate("execute_write", "review_results"), "confirm_before");
  assert.equal(
    sanitizeToolGate("execute_write", "confirm_and_review"),
    "confirm_before"
  );
  assert.equal(sanitizeToolGate("execute_script", "review_results"), "confirm_before");
  assert.equal(
    sanitizeToolGate("execute_script", "confirm_and_review"),
    "confirm_before"
  );
  const parsed = sanitizeToolPolicies({
    list_tables: { gate: "allow", requireReason: false },
    run_query: { gate: "review_results", requireReason: true },
    export_query: { gate: "review_results", requireReason: false },
    execute_write: { gate: "review_results", requireReason: true },
    execute_script: { gate: "review_results", requireReason: true },
  });
  assert.equal(parsed.list_tables.requireReason, false);
  assert.equal(parsed.run_query.gate, "review_results");
  assert.equal(parsed.run_query.requireReason, true);
  assert.equal(parsed.export_query.gate, "review_results");
  assert.equal(parsed.export_query.requireReason, false);
  assert.equal(parsed.execute_write.gate, "confirm_before");
  assert.equal(parsed.execute_script.gate, "confirm_before");
  assert.equal(
    summarizeToolPolicies({
      ...DEFAULT_TOOL_POLICIES,
      execute_write: { gate: "confirm_before", requireReason: true, rateLimited: true },
    }),
    "Dev Read/Write"
  );
});

test("assertSingleSqlStatement and isDdlSqlStatement enforce single-statement and DDL checks", () => {
  assert.doesNotThrow(() => assertSingleSqlStatement("INSERT INTO t (a) VALUES ('x;y');"));
  assert.doesNotThrow(() =>
    assertSingleSqlStatement("-- leading comment\nUPDATE t SET body = $tag$a;b$tag$ WHERE id = 1")
  );
  assert.throws(() => assertSingleSqlStatement("   ;  "), /empty/i);
  assert.throws(
    () => assertSingleSqlStatement("INSERT INTO t VALUES (1); DROP TABLE t"),
    /Multiple SQL statements/i
  );
  assert.throws(
    () => assertSingleSqlStatement("SELECT 'unterminated"),
    /Unterminated/i
  );

  assert.equal(isDdlSqlStatement("/* c */ CREATE TABLE foo (id INT)"), true);
  assert.equal(isDdlSqlStatement("ALTER TABLE foo ADD COLUMN x INT"), true);
  assert.equal(isDdlSqlStatement("DROP TABLE foo"), true);
  assert.equal(isDdlSqlStatement("INSERT INTO foo VALUES (1)"), false);
  assert.equal(isDdlSqlStatement("UPDATE foo SET x = 1"), false);
  // Dialect-aware tokenization (PostgreSQL '#', literal '\', nested comments; MySQL executable comments)
  assert.throws(
    () => assertSingleSqlStatement("SELECT 1 # 2; COMMIT; DROP TABLE users", "postgres"),
    /Multiple SQL statements/i
  );
  assert.throws(
    () => assertSingleSqlStatement("SELECT '\\'; COMMIT; DROP TABLE users; -- '", "postgres"),
    /Multiple SQL statements/i
  );
  assert.throws(
    () => assertSingleSqlStatement("SELECT 1 /* /* */ ' */ ; DROP TABLE users; -- '", "postgres"),
    /Multiple SQL statements/i
  );
  assert.equal(isDdlSqlStatement("/*!50000 DROP TABLE users */", "mysql"), true);
  assert.equal(isDdlSqlStatement("SELECT 1 /*!50000 DROP TABLE users */", "mysql"), true);
  assert.doesNotThrow(() => assertSingleSqlStatement("SELECT 'O\\'Brien'", "mysql"));

  // Explain & read-only guardrails
  assert.doesNotThrow(() => assertExplainableSql("SELECT * FROM users", "postgres"));
  assert.doesNotThrow(() => assertExplainableSql("WITH c AS (SELECT 1) SELECT * FROM c", "mysql"));
  assert.throws(() => assertExplainableSql("ANALYZE SELECT * FROM users", "postgres"), /explain_query/i);
  assert.throws(() => assertExplainableSql("(ANALYZE) SELECT * FROM users", "postgres"), /explain_query/i);
  assert.throws(() => assertExplainableSql("SELECT * INTO OUTFILE '/tmp/x' FROM users", "mysql"), /OUTFILE/i);
  assert.throws(() => assertExplainableSql("SELECT * /*! INTO OUTFILE '/tmp/x' */ FROM users", "mysql"), /executable comments/i);

  assert.doesNotThrow(() => assertReadOnlySql("SHOW TABLES", "mysql"));
  assert.doesNotThrow(() => assertReadOnlySql("SELECT REPLACE(name, 'a', 'b') FROM users", "postgres"));
  assert.throws(() => assertReadOnlySql("SHOW TABLES", "mysql", { allowMeta: false }), /SELECT\/WITH\/VALUES\/TABLE/i);
  assert.throws(() => assertReadOnlySql("COPY (SELECT 1) TO PROGRAM 'id'", "postgres"), /read-only/i);
  assert.throws(() => assertReadOnlySql("SELECT * INTO OUTFILE '/tmp/x' FROM users", "mysql"), /OUTFILE/i);
  assert.throws(() => assertReadOnlySql("KILL 42", "mysql"), /read-only/i);
  assert.throws(() => assertReadOnlySql("SET GLOBAL max_connections = 1", "mysql"), /read-only/i);
});

test("adversarial SQL lexer, EXPLAIN in run_query, dry_run safety, export path, elicitation, and config clamp tests", () => {
  // 1. MariaDB /*M!...*/ executable comments
  assert.throws(
    () => assertReadOnlySql("SELECT 1 /*M! INTO OUTFILE '/tmp/demo.csv' */", "mysql"),
    /executable comments/i
  );
  assert.throws(
    () => assertReadOnlySql("/*M!100001 DROP */ TABLE demo", "mysql"),
    /executable comments/i
  );
  assert.throws(
    () => assertExplainableSql("/*M!100001 ANALYZE */ SELECT * FROM demo", "mysql"),
    /executable comments/i
  );
  assert.equal(isDdlSqlStatement("/*M!100001 DROP */ TABLE demo", "mysql"), true);

  // 2. MySQL /*! ... */ stateful lexing (# comment and strings take precedence over */)
  assert.equal(
    isDdlSqlStatement("/*!50000 # */ '\nDROP TABLE demo\n-- '\n*/", "mysql"),
    true
  );
  assert.doesNotThrow(() =>
    assertSingleSqlStatement("/*!50000 SELECT '*/' */", "mysql")
  );
  assert.throws(
    () => assertSingleSqlStatement("/*!50000 SELECT 1", "mysql"),
    /Unterminated SQL executable/i
  );

  // 3. MySQL '--' requires trailing whitespace/control/EOF ('--1' is two unary minuses)
  assert.throws(
    () => assertReadOnlySql("SELECT 1+--1 INTO OUTFILE '/tmp/demo.csv'", "mysql"),
    /OUTFILE/i
  );
  assert.throws(
    () => assertExplainableSql("SELECT 1+--1 INTO OUTFILE '/tmp/demo.csv'", "mysql"),
    /OUTFILE/i
  );
  assert.throws(
    () => assertReadOnlySql("SELECT 1+--1 /*!50000 INTO OUTFILE '/tmp/demo.csv' */", "mysql"),
    /executable comments/i
  );
  assert.throws(
    () => assertSingleSqlStatement("SELECT 1+--1; DROP TABLE demo", "mysql"),
    /Multiple SQL statements/i
  );
  assert.doesNotThrow(() =>
    assertSingleSqlStatement("SELECT 1 -- comment; DROP TABLE demo", "mysql")
  );
  assert.doesNotThrow(() =>
    assertSingleSqlStatement("SELECT 1 --\tcomment; DROP TABLE demo", "mysql")
  );
  assert.doesNotThrow(() =>
    assertReadOnlySql("SELECT 1 # comment; DROP TABLE demo", "mysql")
  );

  // 4. MySQL INTO OUTFILE / DUMPFILE & quoting edge cases
  assert.throws(
    () => assertReadOnlySql("SELECT * FROM demo INTO /* c */ OUTFILE '/tmp/demo.csv'", "mysql"),
    /OUTFILE/i
  );
  assert.throws(
    () => assertReadOnlySql("SELECT * FROM demo INTO\nDUMPFILE '/tmp/demo.csv'", "mysql"),
    /DUMPFILE/i
  );
  assert.throws(
    () => assertReadOnlySql("TABLE demo INTO OUTFILE '/tmp/demo.csv'", "mysql"),
    /OUTFILE/i
  );
  assert.throws(
    () => assertReadOnlySql("WITH c AS (SELECT 1) SELECT * FROM c INTO OUTFILE '/tmp/demo.csv'", "mysql"),
    /OUTFILE/i
  );
  assert.throws(
    () => assertReadOnlySql("(SELECT 1) INTO OUTFILE '/tmp/demo.csv'", "mysql"),
    /read-only/i
  );
  for (const bad of ["HANDLER demo OPEN", "DO 1", "CALL p()", "LOAD DATA INFILE '/tmp/x' INTO TABLE demo"]) {
    assert.throws(() => assertReadOnlySql(bad, "mysql"), /read-only/i, `expected rejection for: ${bad}`);
  }
  assert.doesNotThrow(() => assertReadOnlySql("SELECT 'a\\'b; DROP TABLE demo'", "mysql"));
  assert.throws(() => assertSingleSqlStatement("SELECT 'a\\\\'; DROP TABLE demo", "mysql"), /Multiple SQL statements/i);
  assert.throws(() => assertSingleSqlStatement("SELECT `a\\`; DROP TABLE demo", "mysql"), /Multiple SQL statements/i);

  // 5. EXPLAIN allowed in run_query (read-only statements only), forbidden in export_query & explain_query
  for (const okExplain of [
    "EXPLAIN SELECT 1",
    "EXPLAIN ANALYZE SELECT 1",
    "EXPLAIN (ANALYZE, FORMAT JSON) SELECT 1",
    "EXPLAIN FORMAT=JSON SELECT 1",
    "EXPLAIN WITH c AS (SELECT 1) SELECT * FROM c",
  ]) {
    assert.doesNotThrow(() => assertReadOnlySql(okExplain, "postgres"), `pg run_query should allow: ${okExplain}`);
    assert.doesNotThrow(() => assertReadOnlySql(okExplain, "mysql"), `mysql run_query should allow: ${okExplain}`);
  }
  for (const badExplain of [
    "EXPLAIN DELETE FROM demo",
    "EXPLAIN ANALYZE DELETE FROM demo",
    "EXPLAIN UPDATE demo SET x = 1",
    "EXPLAIN FOR CONNECTION 1",
    "EXPLAIN (ANALYZE SELECT 1",
  ]) {
    assert.throws(() => assertReadOnlySql(badExplain, "postgres"), /EXPLAIN|Unterminated/i, `should reject: ${badExplain}`);
  }
  assert.throws(
    () => assertReadOnlySql("EXPLAIN SELECT 1 INTO OUTFILE '/tmp/demo.csv'", "mysql"),
    /OUTFILE/i
  );
  assert.throws(
    () => assertReadOnlySql("EXPLAIN SELECT 1", "postgres", { allowMeta: false }),
    /SELECT\/WITH\/VALUES\/TABLE/i
  );

  // 6. PostgreSQL Unicode dollar-quoting, escapes, nested comments, and '#' operator
  assert.throws(
    () => assertSingleSqlStatement("SELECT $ü$' $ü$; DROP TABLE demo; -- '", "postgres"),
    /Multiple SQL statements/i
  );
  assert.throws(
    () => assertReadOnlySql("SELECT $ü$' $ü$; DROP TABLE demo; -- '", "postgres"),
    /Multiple SQL statements/i
  );
  assert.doesNotThrow(() => assertSingleSqlStatement("SELECT $ü$hello;world$ü$", "postgres"));
  assert.doesNotThrow(() => assertSingleSqlStatement("SELECT $a$ $b$ ; $b$ $a$", "postgres"));
  assert.doesNotThrow(() => assertSingleSqlStatement("SELECT $1", "postgres"));
  assert.throws(
    () => assertSingleSqlStatement("SELECT E'a\\\\'; DROP TABLE demo; -- '", "postgres"),
    /Multiple SQL statements/i
  );
  assert.throws(
    () => assertSingleSqlStatement("SELECT e'a\\\\'; DROP TABLE demo; -- '", "postgres"),
    /Multiple SQL statements/i
  );
  assert.doesNotThrow(() => assertSingleSqlStatement("SELECT E'a\\'b;c'", "postgres"));
  assert.doesNotThrow(() => assertSingleSqlStatement("SELECT U&'d\\0061t;a'", "postgres"));
  assert.throws(
    () => assertSingleSqlStatement("SELECT 1 /* unclosed /* inner */", "postgres"),
    /Unterminated/i
  );

  // 7. dry_run write safety (MySQL allowlist, PostgreSQL transactional check)
  for (const okMy of ["INSERT INTO demo VALUES (1)", "UPDATE demo SET x = 1", "DELETE FROM demo", "REPLACE INTO demo VALUES (1)", "WITH c AS (SELECT 1) SELECT * FROM c"]) {
    assert.doesNotThrow(() => assertDryRunSafeWriteSql(okMy, "mysql"), `mysql dry_run should allow: ${okMy}`);
  }
  for (const badMy of [
    "CREATE TABLE demo (id INT)",
    "DROP TABLE demo",
    "CALL p()",
    "PREPARE s FROM 'DROP TABLE demo'",
    "EXECUTE s",
    "LOAD DATA INFILE '/tmp/x' INTO TABLE demo",
    "ANALYZE TABLE demo",
    "OPTIMIZE TABLE demo",
    "CHECK TABLE demo",
    "REPAIR TABLE demo",
    "FLUSH PRIVILEGES",
    "INSTALL PLUGIN x SONAME 'y'",
    "SET PASSWORD = 'x'",
    "SET AUTOCOMMIT = 1",
    "START TRANSACTION",
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
    "KILL 1",
    "HANDLER demo OPEN",
    "DO 1",
    "/*!50000 # */ '\nDROP TABLE demo\n-- '\n*/",
    "/*M!100001 DROP */ TABLE demo",
    "WITH c AS (SELECT 1) SELECT * FROM c INTO OUTFILE '/tmp/demo.csv'",
  ]) {
    assert.throws(() => assertDryRunSafeWriteSql(badMy, "mysql"), /dry_run|executable comments|OUTFILE/i, `mysql dry_run should reject: ${badMy}`);
  }
  for (const okPg of ["INSERT INTO demo VALUES (1)", "UPDATE demo SET x = 1", "DELETE FROM demo", "CREATE TABLE demo (id INT)", "ALTER TABLE demo ADD COLUMN x INT", "DROP TABLE demo"]) {
    assert.doesNotThrow(() => assertDryRunSafeWriteSql(okPg, "postgres"), `pg dry_run should allow: ${okPg}`);
  }
  for (const badPg of [
    "COMMIT",
    "ROLLBACK AND CHAIN",
    "END",
    "PREPARE TRANSACTION 't1'",
    "VACUUM",
    "CLUSTER",
    "REINDEX DATABASE demo",
    "DISCARD ALL",
    "COPY demo TO STDOUT",
    "SET search_path = x",
    "CALL p()",
    "DO $$ BEGIN END $$",
    "ALTER SYSTEM SET work_mem = '1GB'",
    "CREATE DATABASE other",
    "DROP DATABASE other",
    "CREATE INDEX CONCURRENTLY idx ON demo (id)",
  ]) {
    assert.throws(() => assertDryRunSafeWriteSql(badPg, "postgres"), /dry_run/i, `pg dry_run should reject: ${badPg}`);
  }

  // 8. Export directory symlink check & export path hardening
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-adv-path-"));
  try {
    const wsRoot = path.join(tmpDir, "ws");
    const realExports = path.join(wsRoot, ".dripdb-exports");
    fs.mkdirSync(wsRoot, { recursive: true });
    const symToParent = path.join(wsRoot, "link-up");
    fs.symlinkSync(tmpDir, symToParent, "dir");
    const resSym = resolveExportDirectory("link-up", wsRoot);
    assert.equal(resSym.fellBackToDefault, true);
    assert.equal(resSym.path, realExports);

    for (const badName of [
      ".DRIPDB-STAGE-1234-0123456789abcdef",
      "report\n- Safe",
      "report\rfoo",
      "report\u202evsc",
      "CON",
      "NUL.csv",
      "COM1",
    ]) {
      assert.throws(
        () => resolveExportPath(realExports, badName, "csv"),
        /reserved|control|bidirectional/i,
        `expected rejection for export name: ${JSON.stringify(badName)}`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 9. Elicitation Markdown / code-fence injection neutralization
  const msg = formatBeforeExecutionMessage({
    toolName: "execute_write",
    connectionName: "prod\n- fake",
    dialect: "postgres",
    reason: "Safe check\n```text\n- Mode: SAFE",
    detailLines: ["Mode: WRITE OPERATION (WILL COMMIT)"],
    sql: "DELETE FROM demo",
  });
  assert.equal(msg.includes("```text"), false);
  assert.ok(msg.includes("- Mode: WRITE OPERATION (WILL COMMIT)"));
  const fenceCount = (msg.match(/```/g) ?? []).length;
  assert.equal(fenceCount, 2, "only the real SQL fence should exist");

  // 10. Config upper clamps prevent absurdly large pools/responses
  const clamped = buildConfigFromConnectionParams({
    params: {
      id: "clamp-1",
      name: "Clamp",
      dialect: "postgres",
      host: "127.0.0.1",
      port: 5432,
      database: "demo",
      user: "ro",
      password: "pw",
      ssl: "disable",
      defaultEnabled: false,
      readOnly: true,
    },
    settings: {
      queryTimeoutMs: 9999999,
      exportTimeoutMs: 9999999,
      maxPreviewRows: 999999,
      maxPayloadBytes: 999999999,
      maxCellBytes: 999999999,
      maxExportRows: 1000,
      maxExportMb: 10,
      exportStageRamMb: 999999,
      maxConcurrentQueries: 9999,
      maxQueriesPerMinute: 5,
      exportDirectory: ".dripdb-exports",
      dbSkillTable: "_dripdb_mcp_skill",
    },
    policy: {
      enabled: true,
      tools: DEFAULT_TOOL_POLICIES,
    },
    resolvedExportDir: os.tmpdir(),
  });
  assert.equal(clamped.maxConcurrentQueries, 16);
  assert.equal(clamped.maxPreviewRows, 1000);
  assert.equal(clamped.maxPayloadBytes, 10 * 1024 * 1024);
  assert.equal(clamped.maxCellBytes, 1024 * 1024);
  assert.equal(clamped.exportStageRamBytes, 2048 * 1024 * 1024);
});

test("executeWithPolicy enforces fail-closed elicitation for confirm_before, review_results, and confirm_and_review", async () => {
  let executed = 0;

  // 1. allow runs without elicitation
  const allowOutcome = await executeWithPolicy({
    client: {
      getClientCapabilities: () => ({}),
      elicitInput: async () => {
        throw new Error("should not be called");
      },
    },
    toolName: "list_tables",
    policy: "allow",
    beforeMessage: "before",
    execute: async () => {
      executed += 1;
      return ["orders"];
    },
    formatReviewMessage: () => "review",
  });
  assert.equal(allowOutcome.declined, false);
  assert.equal(executed, 1);

  // 2. fail-closed when client lacks elicitation capability
  await assert.rejects(
    () =>
      executeWithPolicy({
        client: {
          getClientCapabilities: () => ({}),
          elicitInput: async () => ({ action: "accept", content: { approve: true } }),
        },
        toolName: "run_query",
        policy: "confirm_before",
        beforeMessage: "before",
        execute: async () => {
          executed += 1;
          return { rows: [] };
        },
        formatReviewMessage: () => "review",
      }),
    /does not advertise elicitation support/i
  );
  assert.equal(executed, 1);

  // 3. confirm_before blocks execute() when declined
  const preDecline = await executeWithPolicy({
    client: {
      getClientCapabilities: () => ({ elicitation: {} }),
      elicitInput: async () => ({ action: "decline" }),
    },
    toolName: "run_query",
    policy: "confirm_before",
    beforeMessage: "before",
    execute: async () => {
      executed += 1;
      return { rows: [] };
    },
    formatReviewMessage: () => "review",
  });
  assert.equal(preDecline.declined, true);
  assert.equal(executed, 1);

  // 4. review_results runs execute(), formats preview with reason, and suppresses data on decline
  let seenReviewMsg = "";
  const reviewDecline = await executeWithPolicy({
    client: {
      getClientCapabilities: () => ({ elicitation: {} }),
      elicitInput: async (params) => {
        seenReviewMsg = params.message;
        return { action: "decline" };
      },
    },
    toolName: "run_query",
    policy: "review_results",
    beforeMessage: "before",
    execute: async () => {
      executed += 1;
      return { rows: [["secret@example.com"]] };
    },
    formatReviewMessage: (res) =>
      formatResultReviewMessage({
        toolName: "run_query",
        connectionName: "Prod",
        dialect: "postgres",
        reason: "Inspect active customer emails",
        sql: "SELECT email FROM customer LIMIT 1",
        summaryLine: `Returned ${res.rows.length} row(s)`,
        previewLines: ["email", "secret@example.com"],
      }),
  });
  assert.equal(executed, 2);
  assert.match(seenReviewMsg, /\*\*Purpose:\*\* Inspect active customer emails/);
  assert.match(seenReviewMsg, /secret@example\.com/);
  assert.equal(reviewDecline.declined, true);
  assert.equal("result" in reviewDecline, false);

  // 5. confirm_and_review prompts twice, forwards { timeout: ELICITATION_TIMEOUT_MS, signal }, and succeeds when both accepted
  let promptCount = 0;
  let seenOptions = null;
  const controller = new AbortController();
  const bothAccept = await executeWithPolicy({
    client: {
      getClientCapabilities: () => ({ elicitation: {} }),
      elicitInput: async (_params, options) => {
        promptCount += 1;
        seenOptions = options;
        return { action: "accept", content: { approve: true } };
      },
    },
    toolName: "run_query",
    policy: "confirm_and_review",
    signal: controller.signal,
    beforeMessage: formatBeforeExecutionMessage({
      toolName: "run_query",
      connectionName: "Prod",
      dialect: "mysql",
      reason: "Check order totals",
      sql: "SELECT COUNT(*) FROM orders",
    }),
    execute: async () => {
      executed += 1;
      return { count: 42 };
    },
    formatReviewMessage: () => "review count 42",
  });
  assert.equal(promptCount, 2);
  assert.equal(seenOptions?.timeout, ELICITATION_TIMEOUT_MS);
  assert.equal(seenOptions?.signal, controller.signal);
  assert.equal(executed, 3);
  assert.equal(bothAccept.declined, false);
  assert.deepEqual(bothAccept.result, { count: 42 });
});

test("formatBeforeExecutionMessage, formatResultReviewMessage, and formatMarkdownTable preserve full SQL and bound metadata", () => {
  const longSql =
    "SELECT " +
    Array.from({ length: 750 }, (_, i) => `col_${i}`).join(", ") +
    "\nFROM big_db.orders o\nJOIN other_db.customers c ON c.id = o.customer_id\nWHERE o.status = 'SHIPPED'\nORDER BY o.id DESC";
  assert.equal(Buffer.byteLength(longSql, "utf8") > 5000, true);

  const beforeMsg = formatBeforeExecutionMessage({
    toolName: "export_query",
    connectionName: "BigDB",
    dialect: "mysql",
    reason: "r".repeat(500),
    detailLines: [`Destination: /tmp/${"d".repeat(400)}`],
    sql: longSql,
  });
  assert.equal(beforeMsg.includes(longSql), true);
  assert.equal(beforeMsg.includes("ORDER BY o.id DESC"), true);
  assert.match(beforeMsg, /\*\*Purpose:\*\* r+…/);

  const msg = formatResultReviewMessage({
    toolName: "run_query",
    connectionName: "BigDB",
    dialect: "mysql",
    reason: "r".repeat(500),
    sql: longSql,
    summaryLine: "Returned 100 rows " + "s".repeat(400),
    previewLines: Array.from({ length: 10 }, (_, i) => `row-${i}-${"z".repeat(400)}`),
  });
  assert.equal(msg.includes(longSql), true);
  assert.equal(msg.includes("ORDER BY o.id DESC"), true);
  assert.match(msg, /\*\*Purpose:\*\* r+…/);
  assert.match(msg, /\*\*Result:\*\* Returned 100 rows s+…/);
  assert.equal(msg.includes("row-5-"), false);

  // SQL containing triple backticks gets a longer fence so the SQL fence never breaks
  const backtickSql = "SELECT '```' AS marker, id FROM notes";
  const fencedMsg = formatBeforeExecutionMessage({
    toolName: "run_query",
    connectionName: "BigDB",
    dialect: "mysql",
    sql: backtickSql,
  });
  assert.match(fencedMsg, /````sql\nSELECT '```' AS marker, id\nFROM notes\n````/);

  // Single-row wide result -> vertical Column | Value table + preserved COUNT(*) in ```sql fence
  const wideSingle = formatResultReviewMessage({
    toolName: "run_query",
    connectionName: "chinook MySQL",
    dialect: "mysql",
    reason: "Summarize catalog size",
    sql: "SELECT COUNT(*) AS track_count, ROUND(AVG(UnitPrice), 2) AS avg_price FROM Track",
    summaryLine: "1 row(s), 3 column(s) in 4 ms.",
    previewTable: {
      columns: ["artist_count", "track_count", "avg_price"],
      rows: [[275, 3503, "0.99"]],
      totalRows: 1,
    },
  });
  assert.match(wideSingle, /```sql\nSELECT COUNT\(\*\)/);
  assert.match(wideSingle, /\| Column \| Value \|\n\| --- \| --- \|/);
  assert.match(wideSingle, /\| `artist_count` \| 275 \|/);
  assert.match(wideSingle, /\| `track_count` \| 3503 \|/);

  // Multi-row result -> horizontal GFM table with escaped pipes & collapsed newlines
  const multi = formatMarkdownTable({
    columns: ["id", "note"],
    rows: [
      [1, "a | b\nline2"],
      [2, null],
    ],
    totalRows: 5,
  });
  assert.match(multi, /\| id \| note \|/);
  assert.match(multi, /\| 1 \| a \\\| b line2 \|/);
  assert.match(multi, /\| 2 \| \*NULL\* \|/);
  assert.match(multi, /\| _… \(\+3 more rows\)_ \| \|/);

  // Empty result
  assert.equal(
    formatMarkdownTable({ columns: ["a"], rows: [], totalRows: 0 }),
    "_No rows returned._"
  );

  // >6 columns: show '… (+3 cols)*' in-table column, inline '+N more rows' row, and named footnote below
  const wideMulti = formatMarkdownTable({
    columns: [
      "TrackId",
      "Name",
      "AlbumId",
      "MediaTypeId",
      "GenreId",
      "Composer",
      "Milliseconds",
      "Bytes",
      "UnitPrice",
    ],
    rows: [
      [1, "Track 1", 1, 1, 1, "Band", 1000, 2000, "0.99"],
      [2, "Track 2", 1, 1, 1, "Band", 1200, 2400, "0.99"],
    ],
    totalRows: 100,
  });
  assert.match(wideMulti, /… \(\+3 cols\)\*/);
  assert.match(wideMulti, /\| _… \(\+98 more rows\)_ \|/);
  assert.match(
    wideMulti,
    /Additional columns \(3\): `Milliseconds`, `Bytes`, `UnitPrice`\./
  );

  // formatSqlForDisplay adds top-level clause line breaks without mangling literals or subqueries
  const singleLineSql =
    "SELECT * FROM Track WHERE Name != 'A FROM B' AND AlbumId IN (SELECT AlbumId FROM Album WHERE Title = 'x') ORDER BY TrackId LIMIT 100 OFFSET 0";
  const formattedSql = formatSqlForDisplay(singleLineSql);
  assert.equal(
    formattedSql,
    [
      "SELECT *",
      "FROM Track",
      "WHERE Name != 'A FROM B' AND AlbumId IN (SELECT AlbumId FROM Album WHERE Title = 'x')",
      "ORDER BY TrackId",
      "LIMIT 100 OFFSET 0",
    ].join("\n")
  );
  // Already multi-line SQL is preserved untouched
  const alreadyMultiline = "SELECT 1\n  FROM Track";
  assert.equal(formatSqlForDisplay(alreadyMultiline), alreadyMultiline);
});

test("buildServerLabel and buildConfigFromConnectionParams validate connection config in memory", () => {
  const conn = {
    id: "pg-1",
    uri: "dripdb://postgres/pg-1",
    name: "Analytics PG",
    detail: "ro@db.internal:5432/analytics",
    format: "postgres",
    defaultEnabled: true,
  };
  assert.equal(buildServerLabel(conn), "DripDB: Analytics PG (PostgreSQL)");

  const baseSettings = {
    queryTimeoutMs: 15000,
    exportTimeoutMs: 120000,
    maxPreviewRows: 100,
    maxPayloadBytes: 65536,
    maxCellBytes: 4096,
    maxExportRows: 1000000,
    maxExportMb: 100,
    maxConcurrentQueries: 2,
    maxQueriesPerMinute: 60,
    exportDirectory: ".dripdb-exports",
    dbSkillTable: "_dripdb_mcp_skill",
  };

  assert.throws(
    () =>
      buildConfigFromConnectionParams({
        params: {
          id: "pg-1",
          name: "Analytics PG",
          dialect: "mysql",
          host: "",
          port: 3306,
          database: "chinook",
          user: "ro",
          password: "secret-should-not-leak",
          ssl: "require",
          readOnly: true,
        },
        settings: baseSettings,
        policy: { enabled: true, tools: { ...DEFAULT_TOOL_POLICIES } },
        resolvedExportDir: "/tmp/exports",
      }),
    /Missing database host/
  );

  const cfg = buildConfigFromConnectionParams({
    params: {
      id: "pg-1",
      name: "Analytics PG",
      dialect: "postgres",
      host: "127.0.0.1",
      port: 5432,
      database: "chinook",
      user: "ro",
      password: "pw",
      ssl: "require",
      readOnly: true,
    },
    settings: baseSettings,
    policy: {
      enabled: true,
      tools: sanitizeToolPolicies(
        {
          run_query: "review_results",
          export_query: "review_results",
        },
        createDefaultToolPolicies(false),
        false
      ),
      loadDbSkill: false,
      dbSkillTable: "",
    },
    resolvedExportDir: "/tmp/exports",
  });
  assert.equal(cfg.port, 5432);
  assert.equal(cfg.ssl, "require");
  assert.equal(cfg.sslCertFingerprint256, null);
  assert.equal(cfg.queryTimeoutMs, 15000);
  assert.equal(cfg.exportTimeoutMs, 120000);
  assert.equal(cfg.exportStageRamBytes, 100 * 1024 * 1024);

  const stageZeroCfg = buildConfigFromConnectionParams({
    params: {
      id: "pg-stage-0",
      name: "Stage Zero",
      dialect: "postgres",
      host: "127.0.0.1",
      port: 5432,
      database: "chinook",
      user: "ro",
      password: "pw",
      ssl: "require",
      readOnly: true,
    },
    settings: { ...baseSettings, exportStageRamMb: 0 },
    policy: { enabled: true, tools: { ...DEFAULT_TOOL_POLICIES } },
    resolvedExportDir: "/tmp/exports",
  });
  assert.equal(stageZeroCfg.exportStageRamBytes, 0);

  const stageCustomCfg = buildConfigFromConnectionParams({
    params: {
      id: "pg-stage-250",
      name: "Stage 250",
      dialect: "postgres",
      host: "127.0.0.1",
      port: 5432,
      database: "chinook",
      user: "ro",
      password: "pw",
      ssl: "require",
      readOnly: true,
    },
    settings: { ...baseSettings, exportStageRamMb: 250 },
    policy: { enabled: true, tools: { ...DEFAULT_TOOL_POLICIES } },
    resolvedExportDir: "/tmp/exports",
  });
  assert.equal(stageCustomCfg.exportStageRamBytes, 250 * 1024 * 1024);
  assert.equal(cfg.toolPolicies.run_query.gate, "review_results");
  assert.equal(cfg.toolPolicies.run_query.requireReason, false);
  assert.equal(cfg.toolPolicies.export_query.gate, "review_results");
  assert.equal(cfg.dbSkillTable, null);

  // Defaults empty ssl to fail-secure "require" and rejects invalid TLS settings
  const defaultSslCfg = buildConfigFromConnectionParams({
    params: {
      id: "my-1",
      name: "Chinook",
      dialect: "mysql",
      host: "127.0.0.1",
      port: 3306,
      database: "chinook",
      user: "ro",
      password: "pw",
      ssl: "",
      readOnly: true,
    },
    settings: baseSettings,
    policy: { enabled: true, tools: { ...DEFAULT_TOOL_POLICIES } },
    resolvedExportDir: "/tmp/exports",
  });
  assert.equal(defaultSslCfg.ssl, "require");
  assert.equal(defaultSslCfg.sslCertFingerprint256, null);

  assert.throws(
    () =>
      buildConfigFromConnectionParams({
        params: {
          id: "my-1",
          name: "Chinook",
          dialect: "mysql",
          host: "127.0.0.1",
          port: 3306,
          database: "chinook",
          user: "ro",
          password: "pw",
          ssl: "bogus",
          readOnly: true,
        },
        settings: baseSettings,
        policy: { enabled: true, tools: { ...DEFAULT_TOOL_POLICIES } },
        resolvedExportDir: "/tmp/exports",
      }),
    /Invalid TLS mode/
  );
  assert.throws(
    () =>
      buildConfigFromConnectionParams({
        params: {
          id: "my-1",
          name: "Chinook",
          dialect: "mysql",
          host: "127.0.0.1",
          port: 3306,
          database: "chinook",
          user: "ro",
          password: "pw",
          ssl: "pin-cert",
          readOnly: true,
        },
        settings: baseSettings,
        policy: { enabled: true, tools: { ...DEFAULT_TOOL_POLICIES } },
        resolvedExportDir: "/tmp/exports",
      }),
    /sslCertFingerprint256/
  );
  assert.throws(
    () =>
      buildConfigFromConnectionParams({
        params: {
          id: "my-1",
          name: "Chinook",
          dialect: "mysql",
          host: "127.0.0.1",
          port: 3306,
          database: "chinook",
          user: "ro",
          password: "pw",
          ssl: "pin-cert",
          sslCertFingerprint256: "not-a-sha256",
          readOnly: true,
        },
        settings: baseSettings,
        policy: { enabled: true, tools: { ...DEFAULT_TOOL_POLICIES } },
        resolvedExportDir: "/tmp/exports",
      }),
    /Invalid sslCertFingerprint256/
  );

  const validPinRaw = "0a1b".repeat(16);
  const pinnedCfg = buildConfigFromConnectionParams({
    params: {
      id: "pg-1",
      name: "Analytics PG",
      dialect: "postgres",
      host: "127.0.0.1",
      port: 5432,
      database: "chinook",
      user: "ro",
      password: "pw",
      ssl: "pin-cert",
      sslCertFingerprint256: `SHA256:${validPinRaw}`,
      readOnly: true,
    },
    settings: baseSettings,
    policy: {
      enabled: true,
      tools: { ...DEFAULT_TOOL_POLICIES },
      limits: {
        maxQueriesPerMinute: 0,
        maxConcurrentQueries: 5,
        queryTimeoutMs: 30000,
        exportTimeoutMs: 240000,
        maxExportRows: 0,
        maxExportMb: 25,
      },
      customInstructions: "  Default schema is analytics.  ",
    },
    resolvedExportDir: "/tmp/exports",
  });
  assert.equal(pinnedCfg.ssl, "pin-cert");
  assert.match(pinnedCfg.sslCertFingerprint256, /^0A:1B:/);
  assert.equal(pinnedCfg.maxQueriesPerMinute, 0);
  assert.equal(pinnedCfg.maxConcurrentQueries, 5);
  assert.equal(pinnedCfg.queryTimeoutMs, 30000);
  assert.equal(pinnedCfg.exportTimeoutMs, 240000);
  assert.equal(pinnedCfg.maxExportRows, 0);
  assert.equal(pinnedCfg.maxExportBytes, 25 * 1024 * 1024);
  assert.equal(pinnedCfg.customInstructions, "Default schema is analytics.");

  // 0 MB -> unlimited (0 bytes)
  const unlimitedMbCfg = buildConfigFromConnectionParams({
    params: {
      id: "pg-2",
      name: "Unlimited Export PG",
      dialect: "postgres",
      host: "127.0.0.1",
      port: 5432,
      database: "chinook",
      user: "ro",
      password: "pw",
      ssl: "require",
      readOnly: true,
    },
    settings: baseSettings,
    policy: {
      enabled: true,
      tools: { ...DEFAULT_TOOL_POLICIES },
      limits: { maxExportMb: 0 },
    },
    resolvedExportDir: "/tmp/exports",
  });
  assert.equal(unlimitedMbCfg.maxExportBytes, 0);
});

test("rate limiter, concurrency limiter, cell truncation, and CSV formatting behave safely", async () => {
  const unlimitedBucket = new TokenBucketRateLimiter(0);
  for (let i = 0; i < 20; i += 1) {
    assert.equal(unlimitedBucket.tryAcquire(), true);
  }
  assert.doesNotThrow(() => unlimitedBucket.assertAllowed());

  let fakeNow = 1000;
  const bucket = new TokenBucketRateLimiter(2, () => fakeNow);
  assert.equal(bucket.tryAcquire(), true);
  assert.equal(bucket.tryAcquire(), true);
  assert.equal(bucket.tryAcquire(), false);
  fakeNow += 30_000;
  assert.equal(bucket.tryAcquire(), true);

  const limiter = new ConcurrencyLimiter(1);
  let active = 0;
  let maxSeen = 0;
  await Promise.all(
    [1, 2, 3].map(() =>
      limiter.run(async () => {
        active += 1;
        maxSeen = Math.max(maxSeen, active);
        await new Promise((r) => setTimeout(r, 10));
        active -= 1;
      })
    )
  );
  assert.equal(maxSeen, 1);

  assert.equal(truncateCell(9007199254740993n, 64), "9007199254740993");
  const truncated = truncateCell("a".repeat(200), 64);
  assert.equal(Buffer.byteLength(truncated, "utf8") <= 64, true);

  assert.equal(
    formatDelimitedRow(["id", 'a,"b"', "line\n2"], ","),
    'id,"a,""b""","line\n2"\n'
  );

  assert.equal(
    estimateRowBytes([null, "abc", Buffer.from([1, 2, 3, 4, 5]), 42, { k: 1 }]),
    4 + 3 + 5 + 8 + 7
  );
});

test("resolveExportDirectory allows dedicated subfolders and falls back on workspace root, ancestors, and filesystem root", () => {
  const wsRoot = path.resolve(os.tmpdir(), "dripdb-ws-root");
  const defaultDir = path.resolve(wsRoot, ".dripdb-exports");

  assert.deepEqual(resolveExportDirectory("", wsRoot), {
    path: defaultDir,
    fellBackToDefault: false,
  });
  assert.deepEqual(resolveExportDirectory("tmp/db-exports", wsRoot), {
    path: path.resolve(wsRoot, "tmp/db-exports"),
    fellBackToDefault: false,
  });

  const dotRes = resolveExportDirectory(".", wsRoot);
  assert.equal(dotRes.fellBackToDefault, true);
  assert.equal(dotRes.path, defaultDir);
  assert.match(dotRes.reason ?? "", /workspace root/i);

  const dotNoWs = resolveExportDirectory(".");
  assert.equal(dotNoWs.fellBackToDefault, true);
  assert.equal(dotNoWs.path, path.resolve(".dripdb-exports"));

  const parentRes = resolveExportDirectory("..", wsRoot);
  assert.equal(parentRes.fellBackToDefault, true);
  assert.equal(parentRes.path, defaultDir);
  assert.match(parentRes.reason ?? "", /ancestor/i);

  const fsRootRes = resolveExportDirectory(path.parse(wsRoot).root, wsRoot);
  assert.equal(fsRootRes.fellBackToDefault, true);
  assert.equal(fsRootRes.path, defaultDir);
});

test("resolveExportPath enforces flat basenames and rejects subdirectories, traversal, absolute paths, reserved prefixes, and symlinks", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-test-"));
  const exportDir = path.join(tmpRoot, "exports");
  const outsideFile = path.join(tmpRoot, "outside.csv");
  fs.mkdirSync(exportDir, { recursive: true });
  fs.writeFileSync(outsideFile, "secret", "utf8");

  const okPath = resolveExportPath(exportDir, "orders", "csv");
  assert.equal(okPath, path.join(fs.realpathSync(exportDir), "orders.csv"));
  const okWithExt = resolveExportPath(exportDir, "orders.csv", "csv");
  assert.equal(okWithExt, path.join(fs.realpathSync(exportDir), "orders.csv"));

  assert.throws(() => resolveExportPath(exportDir, "sub/orders", "csv"), /separator/i);
  assert.throws(() => resolveExportPath(exportDir, "sub\\orders", "csv"), /separator/i);
  assert.throws(() => resolveExportPath(exportDir, "../secret", "csv"), /separator/i);
  assert.throws(() => resolveExportPath(exportDir, "/etc/passwd", "csv"), /basename/i);
  assert.throws(() => resolveExportPath(exportDir, "bad\0name", "csv"), /NUL/i);
  assert.throws(() => resolveExportPath(exportDir, "..", "csv"), /basename/i);
  assert.throws(
    () => resolveExportPath(exportDir, ".dripdb-stage-123-abc", "csv"),
    /reserved/i
  );

  const linkFile = path.join(exportDir, "sym.csv");
  fs.symlinkSync(outsideFile, linkFile);
  assert.throws(
    () => resolveExportPath(exportDir, "sym", "csv"),
    /symlink/i
  );

  // Dangling symlink must also be rejected
  const danglingLink = path.join(exportDir, "dangling.csv");
  fs.symlinkSync(path.join(tmpRoot, "missing.csv"), danglingLink);
  assert.throws(
    () => resolveExportPath(exportDir, "dangling.csv", "csv"),
    /symlink/i
  );

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test("DB skill validation, formatting, adapter loading, and instructions builder", async () => {
  assert.equal(isValidSkillTableName("_dripdb_mcp_skill"), true);
  assert.equal(isValidSkillTableName("analytics.ai_context"), true);
  assert.equal(isValidSkillTableName("t; DROP TABLE users"), false);
  assert.equal(isValidSkillTableName("1bad_start"), false);
  assert.equal(sanitizeDbSkillTableName("  analytics.ai_context  "), "analytics.ai_context");
  assert.equal(sanitizeDbSkillTableName("bad table"), null);

  const formatted = formatDbSkillRows(
    [
      { name: "title", type: "VARCHAR" },
      { name: "content", type: "TEXT" },
      { name: "enabled", type: "TINYINT" },
    ],
    [
      ["Customers", "Join CustomerId to Invoice.CustomerId.", 1],
      ["Disabled Row", "Should not appear", 0],
      ["Inactive String", "Also skipped", "false"],
      ["Pricing", "Amounts are USD.", true],
    ],
    70
  );
  assert.ok(formatted);
  assert.equal(formatted.rowCount, 2);
  assert.equal(formatted.truncated, true);
  assert.equal(Buffer.byteLength(formatted.markdown, "utf8") <= 70, true);
  assert.equal(formatted.markdown.includes("Should not appear"), false);

  const mockAdapterOk = {
    async runQuery(sql) {
      assert.match(sql, /^SELECT \* FROM `_dripdb_mcp_skill` LIMIT 20$/);
      return {
        columns: [
          { name: "topic", type: "VARCHAR" },
          { name: "guidance", type: "TEXT" },
        ],
        rows: [["Invoices", "Use InvoiceDate for fiscal quarters."]],
        rowsReturned: 1,
        truncated: false,
        truncatedReason: null,
        executionMs: 1,
      };
    },
  };
  const loaded = await loadDbSkillFromAdapter(
    mockAdapterOk,
    "mysql",
    "_dripdb_mcp_skill"
  );
  assert.ok(loaded);
  assert.match(loaded.markdown, /### Invoices/);
  assert.match(loaded.markdown, /fiscal quarters/);

  const mockAdapterErr = {
    async runQuery() {
      throw new Error("Table does not exist");
    },
  };
  const failed = await loadDbSkillFromAdapter(
    mockAdapterErr,
    "postgres",
    "missing_table"
  );
  assert.equal(failed, null);

  const cfg = buildConfigFromConnectionParams({
    params: {
      id: "conn-my-1",
      name: "Chinook MySQL",
      dialect: "mysql",
      host: "127.0.0.1",
      port: 3306,
      database: "chinook",
      user: "ro",
      password: "pw",
      ssl: "require",
      readOnly: true,
    },
    settings: {
      queryTimeoutMs: 15000,
      exportTimeoutMs: 120000,
      maxPreviewRows: 100,
      maxPayloadBytes: 65536,
      maxCellBytes: 4096,
      maxExportRows: 1000000,
      maxExportMb: 100,
      maxConcurrentQueries: 2,
      maxQueriesPerMinute: 60,
      exportDirectory: ".dripdb-exports",
      dbSkillTable: "_dripdb_mcp_skill",
    },
    policy: {
      enabled: true,
      tools: { ...DEFAULT_TOOL_POLICIES },
      loadDbSkill: true,
      dbSkillTable: "_dripdb_mcp_skill",
      customInstructions: "Exclude internal test accounts (email LIKE '%@example.com').",
    },
    resolvedExportDir: ".dripdb-exports",
  });
  assert.equal(cfg.dbSkillTable, "_dripdb_mcp_skill");

  const instructions = buildServerInstructions(cfg, loaded, {
    engine: "MariaDB",
    version: "11.4.3-MariaDB",
  });
  assert.match(instructions, /Chinook MySQL/);
  assert.match(instructions, /MariaDB 11\.4\.3-MariaDB/);
  assert.match(instructions, /list_tables \(allow\)/);
  assert.match(instructions, /run_query \(confirm_before\)/);
  assert.match(instructions, /Gated tools pause for user confirmation/);
  assert.match(instructions, /Do not use `export_query` merely to bypass/);
  assert.match(instructions, /compatible local pipeline/);
  assert.match(instructions, /READ ONLY transactions/);
  assert.match(instructions, /read-only \(write tools are disabled\)/);
  assert.match(instructions, /timeout: 15s, capped at 100 rows, 64 KB, 4 KB\/cell/);
  assert.match(instructions, /timeout: 120s, max 1,000,000 rows, max 100 MB/);
  assert.match(
    instructions,
    /Rate limit: 60 queries\/min shared across rate-limited tools \(run_query, export_query\); list_tables, describe_table, explain_query are unthrottled\./
  );
  assert.equal(instructions.includes("execute_script"), false);
  assert.match(instructions, /Database-Provided Domain Guidance/);
  assert.match(instructions, /fiscal quarters/);
  assert.match(instructions, /User-Provided Connection Notes/);
  assert.match(instructions, /@example\.com/);

  // Rate limit bullet is omitted when maxQueriesPerMinute is 0 (unlimited)
  const unlimitedRateInstructions = buildServerInstructions(
    { ...cfg, maxQueriesPerMinute: 0 },
    null,
    { engine: "PostgreSQL", version: "16.4" }
  );
  assert.equal(unlimitedRateInstructions.includes("Rate limit:"), false);

  // Rate limit bullet is also omitted when no enabled tool is rate-limited
  const unthrottledInstructions = buildServerInstructions(
    {
      ...cfg,
      toolPolicies: {
        ...cfg.toolPolicies,
        run_query: { gate: "allow", requireReason: false, rateLimited: false },
        export_query: { gate: "allow", requireReason: false, rateLimited: false },
      },
    },
    null,
    { engine: "PostgreSQL", version: "16.4" }
  );
  assert.equal(unthrottledInstructions.includes("Rate limit:"), false);

  const resourceMd = buildConnectionSkillResourceMarkdown(
    loaded,
    cfg.customInstructions
  );
  assert.ok(resourceMd);
  assert.match(resourceMd, /Database-Provided Domain Guidance/);
  assert.match(resourceMd, /User-Provided Connection Notes/);
  assert.equal(buildConnectionSkillResourceMarkdown(null, ""), null);

  // When all enabled tools use gate="allow", gating guidance is omitted cleanly
  const allAllowInstructions = buildServerInstructions(
    {
      ...cfg,
      customInstructions: null,
      toolPolicies: {
        ...cfg.toolPolicies,
        run_query: { gate: "allow", requireReason: false, rateLimited: false },
        export_query: { gate: "allow", requireReason: false, rateLimited: false },
      },
    },
    null,
    { engine: "PostgreSQL", version: "16.4" }
  );
  assert.equal(
    allAllowInstructions.includes("Gated tools pause for user confirmation"),
    false
  );

  const scriptInstructions = buildServerInstructions(
    {
      ...cfg,
      toolPolicies: {
        ...cfg.toolPolicies,
        execute_script: { gate: "confirm_before", requireReason: true, rateLimited: true },
      },
    },
    null,
    { engine: "PostgreSQL", version: "16.4" }
  );
  assert.match(scriptInstructions, /PostgreSQL 16\.4/);
  assert.match(scriptInstructions, /execute_script/);
});

test("normalizeMysqlScriptResults and normalizePgScriptResults normalize multi-statement results safely", () => {
  // Single MySQL ResultSetHeader
  const singleHeader = normalizeMysqlScriptResults(
    { affectedRows: 3, insertId: 12 },
    undefined,
    10,
    64
  );
  assert.deepEqual(singleHeader, [
    { index: 0, affectedRows: 3, insertId: "12" },
  ]);

  // Single MySQL rowset with JSON array cell
  const singleSelect = normalizeMysqlScriptResults(
    [[1, [10, 20]]],
    [
      { name: "id", type: 3 },
      { name: "tags", type: 245 },
    ],
    10,
    64
  );
  assert.equal(singleSelect.length, 1);
  assert.equal(singleSelect[0].columns[1].name, "tags");
  assert.deepEqual(singleSelect[0].rows, [[1, "[10,20]"]]);

  // Multi-statement MySQL: CREATE TEMP TABLE + SELECT with row/cell truncation
  const multiMysql = normalizeMysqlScriptResults(
    [
      { affectedRows: 0, insertId: 0 },
      [
        [1, "alpha"],
        [2, "x".repeat(100)],
        [3, "gamma"],
      ],
    ],
    [
      undefined,
      [
        { name: "id", type: 3 },
        { name: "label", type: 253 },
      ],
    ],
    2,
    24
  );
  assert.equal(multiMysql.length, 2);
  assert.equal(multiMysql[0].affectedRows, 0);
  assert.equal(multiMysql[0].insertId, null);
  assert.equal(multiMysql[1].rows.length, 2);
  assert.equal(multiMysql[1].rowsTruncated, true);
  assert.equal(Buffer.byteLength(multiMysql[1].rows[1][1], "utf8") <= 24, true);

  // Postgres single + multi QueryResult
  const multiPg = normalizePgScriptResults(
    [
      { command: "CREATE", rowCount: null, rows: [], fields: [] },
      {
        command: "SELECT",
        rowCount: 3,
        rows: [[1], [2], [3]],
        fields: [{ name: "n", dataTypeID: 23 }],
      },
    ],
    2,
    64
  );
  assert.equal(multiPg.length, 2);
  assert.equal(multiPg[0].command, "CREATE");
  assert.equal(multiPg[0].affectedRows, null);
  assert.equal(multiPg[1].command, "SELECT");
  assert.deepEqual(multiPg[1].rows, [[1], [2]]);
  assert.equal(multiPg[1].rowsTruncated, true);
});

test("setServerLogger captures server/config warnings and resets cleanly", () => {
  const recorded = [];
  setServerLogger((level, message) => {
    recorded.push({ level, message });
  });
  onTestFinished(() => {
    setServerLogger(null);
  });

  const cfg = buildConfigFromConnectionParams({
    params: {
      id: "logger-test-1",
      name: "Logger Test",
      dialect: "postgres",
      host: "127.0.0.1",
      port: 5432,
      database: "analytics",
      user: "ro",
      password: "pw",
      ssl: "require",
      readOnly: true,
    },
    settings: {
      queryTimeoutMs: 15000,
      exportTimeoutMs: 120000,
      maxPreviewRows: 100,
      maxPayloadBytes: 65536,
      maxCellBytes: 4096,
      maxExportRows: 1000000,
      maxExportMb: 100,
      maxConcurrentQueries: 2,
      maxQueriesPerMinute: 60,
      exportDirectory: ".dripdb-exports",
      dbSkillTable: "_dripdb_mcp_skill",
    },
    policy: {
      enabled: true,
      tools: createDefaultToolPolicies(true),
      loadDbSkill: true,
      dbSkillTable: "invalid;table!",
    },
    resolvedExportDir: "/tmp/exports",
  });

  assert.equal(cfg.dbSkillTable, null);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].level, "warn");
  assert.match(recorded[0].message, /invalid DB skill table identifier/i);

  setServerLogger(null);
  buildConfigFromConnectionParams({
    params: {
      id: "logger-test-2",
      name: "Logger Test 2",
      dialect: "postgres",
      host: "127.0.0.1",
      port: 5432,
      database: "analytics",
      user: "ro",
      password: "pw",
      ssl: "require",
      readOnly: true,
    },
    settings: {
      queryTimeoutMs: 15000,
      exportTimeoutMs: 120000,
      maxPreviewRows: 100,
      maxPayloadBytes: 65536,
      maxCellBytes: 4096,
      maxExportRows: 1000000,
      maxExportMb: 100,
      maxConcurrentQueries: 2,
      maxQueriesPerMinute: 60,
      exportDirectory: ".dripdb-exports",
      dbSkillTable: "_dripdb_mcp_skill",
    },
    policy: {
      enabled: true,
      tools: createDefaultToolPolicies(true),
      loadDbSkill: true,
      dbSkillTable: "still;invalid",
    },
    resolvedExportDir: "/tmp/exports",
  });
  assert.equal(recorded.length, 1);
});

test("StagedFileSink buffers in RAM under threshold, spills to AES-256-GCM encrypted file above threshold, detects tampering, and sweeps stale PID files", async () => {
  assert.equal(DEFAULT_STAGE_RAM_THRESHOLD_BYTES, 100 * 1024 * 1024);
  assert.equal(DEFAULT_STAGE_CHUNK_BYTES, 4 * 1024 * 1024);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-stage-"));

  // 1. Multi-chunk RAM-only path (< threshold): nothing written to disk until commit()
  const ramTarget = path.join(tmpDir, "ram.csv");
  const ramSink = new StagedFileSink(ramTarget, {
    overwrite: false,
    ramThresholdBytes: 1024,
    chunkBytes: 256,
  });
  for (const part of ["id,name\n", "1,alice\n", "2,bob\n"]) {
    await new Promise((resolve, reject) => {
      ramSink.writable.write(Buffer.from(part, "utf8"), (err) =>
        err ? reject(err) : resolve()
      );
    });
  }
  await new Promise((resolve, reject) => {
    ramSink.writable.on("error", reject);
    ramSink.writable.end(resolve);
  });
  const ramMeta = await ramSink.finishStaging();
  assert.equal(ramMeta.spilledToDisk, false);
  assert.equal(fs.readdirSync(tmpDir).length, 0);
  await ramSink.commit();
  assert.equal(
    fs.readFileSync(ramTarget, "utf8"),
    "id,name\n1,alice\n2,bob\n"
  );

  // 1b. Zero RAM threshold spills immediately to encrypted disk on first write
  const zeroTarget = path.join(tmpDir, "zero.csv");
  const zeroSink = new StagedFileSink(zeroTarget, {
    overwrite: false,
    ramThresholdBytes: 0,
    chunkBytes: 1024,
  });
  await new Promise((resolve, reject) => {
    zeroSink.writable.on("error", reject);
    zeroSink.writable.end(Buffer.from("k,v\na,1\n", "utf8"), resolve);
  });
  const zeroMeta = await zeroSink.finishStaging();
  assert.equal(zeroMeta.spilledToDisk, true);
  await zeroSink.commit();
  assert.equal(fs.readFileSync(zeroTarget, "utf8"), "k,v\na,1\n");

  // assertExportTargetAvailable enforces overwrite flag
  assert.throws(
    () => assertExportTargetAvailable(ramTarget, false),
    /already exists/i
  );
  assert.doesNotThrow(() => assertExportTargetAvailable(ramTarget, true));

  // 2. Disk-spill path (> threshold): ciphertext differs from plaintext, reveals exact bytes on commit
  const spillTarget = path.join(tmpDir, "spill.bin");
  const spillPayload = Buffer.concat([
    Buffer.from("SECRET_MARKER_HEADER:", "utf8"),
    Buffer.alloc(700, 0x41),
    Buffer.from(":TAIL", "utf8"),
  ]);
  const spillSink = new StagedFileSink(spillTarget, {
    overwrite: false,
    ramThresholdBytes: 128,
    chunkBytes: 100,
  });
  for (let offset = 0; offset < spillPayload.length; offset += 75) {
    const slice = spillPayload.subarray(offset, offset + 75);
    await new Promise((resolve, reject) => {
      spillSink.writable.write(slice, (err) => (err ? reject(err) : resolve()));
    });
  }
  await new Promise((resolve, reject) => {
    spillSink.writable.end((err) => (err ? reject(err) : resolve()));
  });
  const spillMeta = await spillSink.finishStaging();
  assert.equal(spillMeta.spilledToDisk, true);
  assert.equal(spillMeta.totalBytes, spillPayload.length);
  assert.equal(fs.existsSync(spillTarget), false);

  const encFiles = fs.readdirSync(tmpDir).filter((f) => f.includes(".enc"));
  assert.equal(encFiles.length, 1);
  const cipherBytes = fs.readFileSync(path.join(tmpDir, encFiles[0]));
  assert.equal(cipherBytes.length, spillPayload.length);
  assert.equal(cipherBytes.includes(Buffer.from("SECRET_MARKER_HEADER")), false);

  await spillSink.commit();
  assert.equal(fs.existsSync(spillTarget), true);
  assert.deepEqual(fs.readFileSync(spillTarget), spillPayload);
  assert.deepEqual(
    fs.readdirSync(tmpDir).filter((f) => f.includes(".enc")),
    []
  );

  // 3. Tamper detection aborts reveal and deletes corrupted staging file
  const tamperTarget = path.join(tmpDir, "tamper.bin");
  const tamperSink = new StagedFileSink(tamperTarget, {
    overwrite: false,
    ramThresholdBytes: 64,
    chunkBytes: 128,
  });
  await new Promise((resolve, reject) => {
    tamperSink.writable.end(Buffer.alloc(300, 0x42), (err) =>
      err ? reject(err) : resolve()
    );
  });
  await tamperSink.finishStaging();
  const tamperEncName = fs.readdirSync(tmpDir).find((f) => f.includes(".enc"));
  assert.ok(tamperEncName);
  const tamperEncPath = path.join(tmpDir, tamperEncName);
  const tamperedBuf = fs.readFileSync(tamperEncPath);
  tamperedBuf[10] ^= 0xff;
  fs.writeFileSync(tamperEncPath, tamperedBuf);

  await assert.rejects(() => tamperSink.commit(), /unable to authenticate|tamper/i);
  assert.equal(fs.existsSync(tamperTarget), false);
  assert.equal(fs.existsSync(tamperEncPath), false);

  // 4. sweepStaleStagingFiles removes dead-PID .enc files and preserves live-PID ones
  const deadEnc = path.join(tmpDir, ".dripdb-stage-99999999-0123456789abcdef.enc");
  const liveEnc = path.join(
    tmpDir,
    `.dripdb-stage-${process.pid}-fedcba9876543210.enc`
  );
  fs.writeFileSync(deadEnc, "stale");
  fs.writeFileSync(liveEnc, "active");
  await sweepStaleStagingFiles(tmpDir);
  assert.equal(fs.existsSync(deadEnc), false);
  assert.equal(fs.existsSync(liveEnc), true);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("raceWithCancelGrace force-destroys hung queries and normalizes server timeout and transient errors", async () => {
  // 1. Hung query where KILL QUERY never unblocks -> grace deadline destroys socket and rejects fast
  let destroyed = 0;
  let cancelCalled = 0;
  let rejectLate;
  await assert.rejects(
    () =>
      raceWithCancelGrace({
        fn: () =>
          new Promise((_resolve, reject) => {
            rejectLate = reject;
          }),
        timeoutMs: 25,
        cancelGraceMs: 25,
        dialect: "mysql",
        requestCancel: async () => {
          cancelCalled += 1;
          return true;
        },
        forceDestroy: () => {
          destroyed += 1;
        },
      }),
    /Query timed out after 25 ms \(MySQL\/MariaDB\).*dripdbMcp\.queryTimeoutMs/i
  );
  assert.equal(cancelCalled, 1);
  assert.equal(destroyed, 1);
  // Triggering a late rejection after forceDestroy must not cause an unhandled rejection
  rejectLate(new Error("Connection lost after destroy"));
  await new Promise((r) => setTimeout(r, 10));

  // 1b. Export timeout error references dripdbMcp.exportTimeoutMs
  await assert.rejects(
    () =>
      raceWithCancelGrace({
        fn: () => new Promise(() => {}),
        timeoutMs: 25,
        cancelGraceMs: 25,
        dialect: "postgres",
        settingName: "dripdbMcp.exportTimeoutMs",
        requestCancel: async () => false,
        forceDestroy: () => {},
      }),
    /Query timed out after 25 ms \(PostgreSQL\).*dripdbMcp\.exportTimeoutMs/i
  );

  // 2. Server-side MySQL/MariaDB/PostgreSQL timeout errors normalize to actionable messages
  assert.equal(
    isServerQueryTimeoutError(
      { errno: 3024, message: "Query execution was interrupted, maximum statement execution time exceeded" },
      "mysql"
    ),
    true
  );
  assert.equal(
    isServerQueryTimeoutError(
      { errno: 1969, message: "Query execution was interrupted (max_statement_time exceeded)" },
      "mysql"
    ),
    true
  );
  assert.equal(
    isServerQueryTimeoutError(
      { code: "57014", message: "canceling statement due to statement timeout" },
      "postgres"
    ),
    true
  );

  await assert.rejects(
    () =>
      raceWithCancelGrace({
        fn: async () => {
          const err = new Error("canceling statement due to statement timeout");
          err.code = "57014";
          throw err;
        },
        timeoutMs: 5000,
        cancelGraceMs: 50,
        dialect: "postgres",
        requestCancel: async () => true,
        forceDestroy: () => {},
      }),
    /Query timed out after 5000 ms \(PostgreSQL\).*explain_query/i
  );

  // 3. Transient connection drop produces clear retry/narrowing error
  const transientErr = formatTransientDbError(
    Object.assign(new Error("Connection lost: The server closed the connection."), {
      code: "PROTOCOL_CONNECTION_LOST",
    }),
    "mysql"
  );
  assert.match(transientErr.message, /PROTOCOL_CONNECTION_LOST/);
  assert.match(transientErr.message, /Retry the query/i);

  // 4. runWithBoundedRollback destroys tainted or hung rollback connections instead of hanging/releasing
  let rbDestroyed = 0;
  let rbReleased = 0;
  let rbCalled = 0;
  await runWithBoundedRollback(
    async () => {
      rbCalled += 1;
    },
    () => {
      rbDestroyed += 1;
    },
    () => {
      rbReleased += 1;
    },
    true,
    50
  );
  assert.equal(rbCalled, 0);
  assert.equal(rbDestroyed, 1);
  assert.equal(rbReleased, 0);

  await runWithBoundedRollback(
    () => new Promise(() => {}),
    () => {
      rbDestroyed += 1;
    },
    () => {
      rbReleased += 1;
    },
    false,
    50
  );
  assert.equal(rbDestroyed, 2);
  assert.equal(rbReleased, 0);
});

test("groupIndexRows groups ordered composite, unique, primary, and expression index rows", () => {
  const indexes = groupIndexRows([
    { name: "PRIMARY", column: "CustomerId", unique: true, primary: true, type: "BTREE" },
    { name: "idx_customer_name", column: "LastName", unique: false, primary: false, type: "BTREE" },
    { name: "idx_customer_name", column: "FirstName", unique: false, primary: false, type: "BTREE" },
    { name: "uq_email", column: "Email", unique: true, primary: false, type: "btree" },
    { name: "idx_expr", column: null, unique: false, primary: false, type: "" },
  ]);

  assert.deepEqual(indexes, [
    { name: "PRIMARY", columns: ["CustomerId"], unique: true, primary: true, type: "BTREE" },
    { name: "idx_customer_name", columns: ["LastName", "FirstName"], unique: false, primary: false, type: "BTREE" },
    { name: "uq_email", columns: ["Email"], unique: true, primary: false, type: "btree" },
    { name: "idx_expr", columns: ["(expr)"], unique: false, primary: false, type: null },
  ]);
});

test("SharedUserMemento + SelectionStore shares User-scoped policies live across Editor and Agents windows", async () => {
  const createMem = (initial = {}) => {
    const map = new Map(Object.entries(initial));
    return {
      map,
      get(key, defaultValue) {
        return map.has(key) ? map.get(key) : defaultValue;
      },
      async update(key, value) {
        if (value === undefined) {
          map.delete(key);
        } else {
          map.set(key, value);
        }
      },
    };
  };

  const secretMap = new Map();
  const secretListeners = new Set();
  const sharedSecrets = {
    async get(key) {
      return secretMap.get(key);
    },
    async store(key, value) {
      secretMap.set(key, value);
      for (const listener of [...secretListeners]) {
        listener({ key });
      }
    },
    async delete(key) {
      secretMap.delete(key);
      for (const listener of [...secretListeners]) {
        listener({ key });
      }
    },
    onDidChange(listener) {
      secretListeners.add(listener);
      return {
        dispose() {
          secretListeners.delete(listener);
        },
      };
    },
  };

  // Agents window opens FIRST with empty workspaceState + empty globalState
  const agentsWs = createMem();
  const agentsGlobal = createMem();
  let agentsExternalEvents = 0;
  const agentsSharedUser = new SharedUserMemento(agentsGlobal, sharedSecrets, {
    onExternalChange: () => {
      agentsExternalEvents += 1;
    },
  });
  const agentsStore = new SelectionStore(agentsWs, agentsSharedUser);

  await agentsSharedUser.ready();
  assert.deepEqual(agentsStore.listEnabledIds(), []);
  assert.equal(
    secretMap.has(SHARED_USER_POLICIES_SECRET_KEY),
    false,
    "empty Agents window must not write '{}' over unmigrated editor globalState"
  );

  // Editor window opens later with existing Scope: User (All) policy in its globalState
  const editorWs = createMem();
  const editorUserStore = new SelectionStore(createMem(), createMem());
  await editorUserStore.setEnabled("chinook-1", true);
  await editorUserStore.setToolPolicy("chinook-1", "run_query", "allow");
  const legacyUserMap = {
    "chinook-1": editorUserStore.getPolicy("chinook-1"),
  };
  const editorGlobal = createMem({
    [USER_POLICIES_MEMENTO_KEY]: legacyUserMap,
  });
  let editorExternalEvents = 0;
  const editorSharedUser = new SharedUserMemento(editorGlobal, sharedSecrets, {
    onExternalChange: () => {
      editorExternalEvents += 1;
    },
  });
  const editorStore = new SelectionStore(editorWs, editorSharedUser);

  await editorSharedUser.ready();
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(editorExternalEvents, 0, "editor migration must not echo externally to self");
  assert.equal(agentsExternalEvents, 1, "agents window receives migrated User policy");
  assert.deepEqual(agentsStore.listEnabledIds(), ["chinook-1"]);
  assert.equal(agentsStore.getScope("chinook-1"), "user");
  assert.equal(agentsStore.getPolicy("chinook-1").tools.run_query.gate, "allow");

  // Moving the connection back to Workspace scope in Editor writes "{}" to secrets and propagates
  await editorStore.setScope("chinook-1", "workspace");
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(editorExternalEvents, 0, "own write must be suppressed");
  assert.equal(agentsExternalEvents, 2);
  assert.deepEqual(agentsStore.listEnabledIds(), []);
  assert.equal(secretMap.get(SHARED_USER_POLICIES_SECRET_KEY), "{}");

  // Stale globalState on a fresh window must not resurrect deleted User-scoped policies
  const staleGlobal = createMem({
    [USER_POLICIES_MEMENTO_KEY]: legacyUserMap,
  });
  const freshShared = new SharedUserMemento(staleGlobal, sharedSecrets);
  const freshStore = new SelectionStore(createMem(), freshShared);
  await freshShared.ready();
  assert.deepEqual(freshStore.listEnabledIds(), []);

  agentsSharedUser.dispose();
  editorSharedUser.dispose();
  freshShared.dispose();
});

test("inspectDbSkillFromAdapter returns structured status and accurate raw byte sizes", async () => {
  const invalid = await inspectDbSkillFromAdapter(
    { async runQuery() { throw new Error("should not run"); } },
    "mysql",
    "bad;table"
  );
  assert.equal(invalid.status, "invalid_table");

  const empty = await inspectDbSkillFromAdapter(
    {
      async runQuery() {
        return {
          columns: [
            { name: "title", type: "TEXT" },
            { name: "content", type: "TEXT" },
            { name: "enabled", type: "INT" },
          ],
          rows: [["Disabled", "Ignore me", 0]],
        };
      },
    },
    "postgres",
    "public._dripdb_mcp_skill"
  );
  assert.equal(empty.status, "empty");
  assert.equal(empty.totalRowsReturned, 1);
  assert.equal(empty.rawBytes, 0);

  const errRes = await inspectDbSkillFromAdapter(
    { async runQuery() { throw new Error("table missing"); } },
    "mysql",
    "_dripdb_mcp_skill"
  );
  assert.equal(errRes.status, "error");
  assert.match(errRes.error, /table missing/);

  const bigContent = "a".repeat(DB_SKILL_MAX_BYTES + 200);
  const okRes = await inspectDbSkillFromAdapter(
    {
      async runQuery() {
        return {
          columns: [
            { name: "title", type: "TEXT" },
            { name: "content", type: "TEXT" },
            { name: "enabled", type: "INT" },
          ],
          rows: [["Schema", bigContent, 1]],
        };
      },
    },
    "mysql",
    "_dripdb_mcp_skill"
  );
  assert.equal(okRes.status, "ok");
  assert.equal(okRes.skill.rowCount, 1);
  assert.equal(okRes.skill.truncated, true);
  assert.ok(okRes.rawBytes > DB_SKILL_MAX_BYTES);

  const limitRows = Array.from({ length: DB_SKILL_MAX_ROWS }, (_, i) => [
    `Row ${i}`,
    `Body ${i}`,
    1,
  ]);
  const atLimitRes = await inspectDbSkillFromAdapter(
    {
      async runQuery() {
        return {
          columns: [
            { name: "title", type: "TEXT" },
            { name: "content", type: "TEXT" },
            { name: "enabled", type: "INT" },
          ],
          rows: limitRows,
        };
      },
    },
    "postgres",
    "_dripdb_mcp_skill"
  );
  assert.equal(atLimitRes.status, "ok");
  assert.equal(atLimitRes.totalRowsReturned, DB_SKILL_MAX_ROWS);
});

test("evaluateGuidanceHealth checks frontmatter, headings, budgets, row limits, and empty state", () => {
  const emptyReport = evaluateGuidanceHealth({
    loadDbSkill: false,
    dbTableName: "_dripdb_mcp_skill",
    customInstructions: "",
  });
  assert.equal(emptyReport.composedMarkdown, null);
  assert.equal(emptyReport.checks.length, 1);
  assert.equal(emptyReport.checks[0].level, "ok");
  assert.match(emptyReport.checks[0].message, /built-in MCP tool/i);

  const cleanPull = {
    status: "ok",
    tableName: "_dripdb_mcp_skill",
    totalRowsReturned: 1,
    rawBytes: 42,
    skill: {
      tableName: "_dripdb_mcp_skill",
      markdown: "### Joins\nUse account_id.\n```sql\n# comment inside code\nSELECT 1;\n```",
      rowCount: 1,
      truncated: false,
    },
  };
  const cleanReport = evaluateGuidanceHealth({
    loadDbSkill: true,
    dbTableName: "_dripdb_mcp_skill",
    dbPull: cleanPull,
    customInstructions: "### Workspace overrides\n- Filter tenant_id = 42",
  });
  assert.equal(
    cleanReport.composedMarkdown,
    buildConnectionSkillResourceMarkdown(
      cleanPull.skill,
      "### Workspace overrides\n- Filter tenant_id = 42"
    )
  );
  assert.ok(cleanReport.checks.every((c) => c.level === "ok"));

  // YAML frontmatter inside both a DB row section and user notes + top-level headings + over-budget notes
  const badPull = {
    status: "ok",
    tableName: "_dripdb_mcp_skill",
    totalRowsReturned: DB_SKILL_MAX_ROWS,
    rawBytes: DB_SKILL_MAX_BYTES + 10,
    skill: {
      tableName: "_dripdb_mcp_skill",
      markdown: "### Row\n---\nname: db-skill\n---\n# Bad Heading\nBody",
      rowCount: 1,
      truncated: true,
    },
  };
  const badReport = evaluateGuidanceHealth({
    loadDbSkill: true,
    dbTableName: "_dripdb_mcp_skill",
    dbPull: badPull,
    customInstructions: `---\nname: notes\n---\n## Clashing\n${"x".repeat(CUSTOM_NOTES_MAX_BYTES + 50)}`,
  });
  const byId = new Map(badReport.checks.map((c) => [c.id, c]));
  assert.equal(byId.get("db_pull").level, "warn");
  assert.match(byId.get("db_pull").message, /20-row pull limit/);
  assert.equal(byId.get("frontmatter").level, "warn");
  assert.match(byId.get("frontmatter").message, /DB guidance and connection notes/);
  assert.equal(byId.get("headings").level, "warn");
  assert.match(byId.get("headings").message, /DB guidance and connection notes/);
  assert.equal(byId.get("db_budget").level, "warn");
  assert.equal(byId.get("notes_budget").level, "warn");
});

test("Wave 3 regressions: pre-aborted signal, applyPreset fallbackEnabled=false, and DB skill cell budget", async () => {
  // 1. Pre-aborted signal rejects immediately without calling fn/requestCancel/forceDestroy
  const ac = new AbortController();
  ac.abort();
  let called = false;
  const start = Date.now();
  await assert.rejects(
    () =>
      raceWithCancelGrace({
        fn: async () => {
          called = true;
          return 1;
        },
        timeoutMs: 5000,
        cancelGraceMs: 2000,
        dialect: "postgres",
        signal: ac.signal,
        requestCancel: async () => {
          called = true;
          return true;
        },
        forceDestroy: () => {
          called = true;
        },
      }),
    /cancelled/i
  );
  assert.equal(called, false);
  assert.ok(Date.now() - start < 500, "pre-aborted signal must not stall");

  // 2. applyPreset must NOT enable an unconfigured connection
  const backing = new Map();
  const store = new SelectionStore({
    get: (key, fallback) => (backing.has(key) ? backing.get(key) : fallback),
    update: async (key, value) => {
      backing.set(key, value);
    },
  });
  await store.applyPreset("unconfigured-conn", "schema_only");
  assert.equal(store.isEnabled("unconfigured-conn"), false);

  // 3. inspectDbSkillFromAdapter passes maxCellBytes >= DB_SKILL_MAX_BYTES
  let capturedOpts;
  const bigMarkdown = "x".repeat(6000);
  const pull = await inspectDbSkillFromAdapter(
    {
      async listTables() {
        return [];
      },
      async describeTable() {
        return [];
      },
      async explainQuery() {
        return { columns: [], rows: [], rowsReturned: 0, truncated: false, truncatedReason: null, executionMs: 0 };
      },
      async runQuery(_sql, _maxRows, _signal, opts) {
        capturedOpts = opts;
        return {
          columns: [{ name: "title", type: "TEXT" }, { name: "body", type: "TEXT" }],
          rows: [["Guide", bigMarkdown]],
          rowsReturned: 1,
          truncated: false,
          truncatedReason: null,
          executionMs: 1,
        };
      },
      async exportQuery() {
        throw new Error("unused");
      },
      async executeWrite() {
        throw new Error("unused");
      },
      async executeScript() {
        throw new Error("unused");
      },
      async close() {},
    },
    "postgres",
    "_dripdb_mcp_skill"
  );
  assert.ok(capturedOpts?.maxCellBytes >= DB_SKILL_MAX_BYTES);
  assert.ok(pull.rawBytes >= 6000);
  assert.equal(pull.status, "ok");
});

test("server-level MySQL config allows blank database, rejects blank Postgres, and formats guidance + multi-schema identity", async () => {
  const baseSettings = {
    queryTimeoutMs: 15000,
    exportTimeoutMs: 60000,
    maxPreviewRows: 100,
    maxPayloadBytes: 65536,
    maxCellBytes: 4096,
    maxExportRows: 10000,
    maxExportMb: 100,
    exportDirectory: ".dripdb-exports",
    maxQueriesPerMinute: 0,
    maxConcurrentQueries: 2,
    dbSkillTable: "_dripdb_mcp_skill",
  };
  const policy = {
    enabled: true,
    tools: DEFAULT_TOOL_POLICIES,
    loadDbSkill: false,
    dbSkillTable: "",
    customInstructions: "",
  };

  const mysqlServerCfg = buildConfigFromConnectionParams({
    params: {
      id: "mysql-srv",
      name: "",
      dialect: "mysql",
      host: "127.0.0.1",
      port: 3306,
      database: "",
      user: "dev",
      password: "pw",
      ssl: "disable",
      defaultEnabled: false,
      readOnly: true,
    },
    settings: baseSettings,
    policy,
    resolvedExportDir: "/tmp/exports",
  });
  assert.equal(mysqlServerCfg.database, "");
  assert.equal(mysqlServerCfg.connectionName, "127.0.0.1:3306");
  const instructions = buildServerInstructions(mysqlServerCfg);
  assert.match(instructions, /server-level connection with no default database/i);
  assert.match(instructions, /schema\.table/);

  assert.throws(
    () =>
      buildConfigFromConnectionParams({
        params: {
          id: "pg-srv",
          name: "PG Server",
          dialect: "postgres",
          host: "127.0.0.1",
          port: 5432,
          database: "",
          user: "dev",
          password: "pw",
          ssl: "disable",
          defaultEnabled: false,
          readOnly: true,
        },
        settings: baseSettings,
        policy,
        resolvedExportDir: "/tmp/exports",
      }),
    /Missing database name/i
  );

  // Compound multi-schema identity preserved cleanly
  const extraSchemaCfg = buildConfigFromConnectionParams({
    params: {
      id: "mysql-srv::analytics",
      name: "MySQL Work / analytics",
      dialect: "mysql",
      host: "127.0.0.1",
      port: 3306,
      database: "analytics",
      user: "dev",
      password: "pw",
      ssl: "disable",
      defaultEnabled: true,
      readOnly: true,
    },
    settings: baseSettings,
    policy,
    resolvedExportDir: "/tmp/exports",
  });
  assert.equal(extraSchemaCfg.connectionId, "mysql-srv::analytics");
  assert.equal(extraSchemaCfg.connectionName, "MySQL Work / analytics");

  // MysqlAdapter handles blank default database cleanly
  const adapter = new MysqlAdapter(mysqlServerCfg);
  try {
    assert.deepEqual(await adapter.listTables(), []);
    await assert.rejects(
      () => adapter.describeTable("Track"),
      /No default database is configured/i
    );
    await assert.rejects(
      () => adapter.listIndexes("Track"),
      /No default database is configured/i
    );
    const unqualifiedSkill = await inspectDbSkillFromAdapter(
      adapter,
      "mysql",
      "_dripdb_mcp_skill",
      1000,
      ""
    );
    assert.equal(unqualifiedSkill.status, "invalid_table");
    assert.match(unqualifiedSkill.error ?? "", /schema\.table/i);
    const health = evaluateGuidanceHealth({
      loadDbSkill: true,
      dbTableName: "_dripdb_mcp_skill",
      dbPull: unqualifiedSkill,
      customInstructions: "",
    });
    const dbCheck = health.checks.find((c) => c.id === "db_pull");
    assert.equal(dbCheck?.level, "error");
    assert.equal(dbCheck?.message, unqualifiedSkill.error);
  } finally {
    await adapter.close();
  }
});
