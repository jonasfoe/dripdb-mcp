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
const {
  ALLOWED_POLICIES_BY_TOOL,
  assertSingleSqlStatement,
  buildBaseServerEnv,
  buildServerLabel,
  computePolicyVersionSuffix,
  ConcurrencyLimiter,
  createCredentialRequest,
  DEFAULT_TOOL_POLICIES,
  executeWithPolicy,
  formatBeforeExecutionMessage,
  formatDelimitedRow,
  formatResultReviewMessage,
  injectCredentialsIntoEnv,
  isDdlSqlStatement,
  loadConfigFromEnv,
  parseToolPolicies,
  receiveConnectionParams,
  redactEnvForDiagnostics,
  resolveExportPath,
  resolveNodeLaunchCommand,
  sanitizeToolPolicy,
  SelectionStore,
  summarizeToolPolicies,
  TokenBucketRateLimiter,
  truncateCell,
} = require(path.join(rootDir, "dist", "core.cjs"));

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
  assert.equal(store.getPolicy("c1").requireReason, false);

  await store.setToolPolicy("c1", "run_query", "review_results");
  assert.equal(store.getPolicy("c1").tools.run_query, "review_results");

  // Clamping: export_query must never enter review_results or confirm_and_review
  await store.setToolPolicy("c1", "export_query", "review_results");
  assert.equal(store.getPolicy("c1").tools.export_query, "confirm_before");
  await store.setToolPolicy("c1", "export_query", "confirm_and_review");
  assert.equal(store.getPolicy("c1").tools.export_query, "confirm_before");

  await store.setRequireReason("c1", true);
  assert.equal(store.getPolicy("c1").requireReason, true);

  await store.applyPreset("c2", "schema_only");
  assert.equal(store.getPolicy("c2").tools.run_query, "off");
  assert.equal(store.getPolicy("c2").tools.export_query, "off");

  const v1 = computePolicyVersionSuffix(store.getPolicy("c1"));
  await store.setRequireReason("c1", false);
  const v2 = computePolicyVersionSuffix(store.getPolicy("c1"));
  assert.notEqual(v1, v2);

  const pruned = await store.pruneUnknownIds(new Set(["c2", "c3"]));
  assert.deepEqual(pruned, ["c2"]);
  assert.deepEqual(store.listEnabledIds(), ["c2"]);
});

test("policy clamping forbids review_results and confirm_and_review for export_query and execute_write", () => {
  assert.equal(DEFAULT_TOOL_POLICIES.execute_write, "off");
  assert.deepEqual(ALLOWED_POLICIES_BY_TOOL.export_query, [
    "off",
    "allow",
    "confirm_before",
  ]);
  assert.deepEqual(ALLOWED_POLICIES_BY_TOOL.execute_write, [
    "off",
    "confirm_before",
    "allow",
  ]);
  assert.equal(sanitizeToolPolicy("export_query", "review_results"), "confirm_before");
  assert.equal(
    sanitizeToolPolicy("export_query", "confirm_and_review"),
    "confirm_before"
  );
  assert.equal(sanitizeToolPolicy("execute_write", "review_results"), "confirm_before");
  assert.equal(
    sanitizeToolPolicy("execute_write", "confirm_and_review"),
    "confirm_before"
  );
  const parsed = parseToolPolicies(
    JSON.stringify({
      run_query: "review_results",
      export_query: "review_results",
      execute_write: "review_results",
    })
  );
  assert.equal(parsed.run_query, "review_results");
  assert.equal(parsed.export_query, "confirm_before");
  assert.equal(parsed.execute_write, "confirm_before");
  assert.equal(
    summarizeToolPolicies({ ...DEFAULT_TOOL_POLICIES, execute_write: "confirm_before" }),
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
  assert.match(seenReviewMsg, /Purpose: Inspect active customer emails/);
  assert.match(seenReviewMsg, /secret@example\.com/);
  assert.equal(reviewDecline.declined, true);
  assert.equal("result" in reviewDecline, false);

  // 5. confirm_and_review prompts twice and succeeds when both accepted
  let promptCount = 0;
  const bothAccept = await executeWithPolicy({
    client: {
      getClientCapabilities: () => ({ elicitation: {} }),
      elicitInput: async () => {
        promptCount += 1;
        return { action: "accept", content: { approve: true } };
      },
    },
    toolName: "run_query",
    policy: "confirm_and_review",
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
  assert.equal(executed, 3);
  assert.equal(bothAccept.declined, false);
  assert.deepEqual(bothAccept.result, { count: 42 });
});

test("formatResultReviewMessage enforces bounded output size", () => {
  const msg = formatResultReviewMessage({
    toolName: "run_query",
    connectionName: "BigDB",
    dialect: "mysql",
    reason: "r".repeat(500),
    sql: "SELECT " + "x,".repeat(500) + "1",
    summaryLine: "Returned 100 rows",
    previewLines: Array.from({ length: 10 }, (_, i) => `row-${i}-${"z".repeat(400)}`),
  });
  assert.equal(Buffer.byteLength(msg, "utf8") <= 1800, true);
});

test("server definition helpers build launch commands and keep passwords out of argv and logs", () => {
  const autoSpec = resolveNodeLaunchCommand({
    mode: "auto",
    customNodePath: "",
    processExecPath: "/usr/share/code/code",
    serverScriptPath: "/ext/dist/mcp-server.cjs",
  });
  assert.equal(autoSpec.command, "/usr/share/code/code");
  assert.deepEqual(autoSpec.args, ["/ext/dist/mcp-server.cjs"]);
  assert.equal(autoSpec.env.ELECTRON_RUN_AS_NODE, "1");

  const nodeSpec = resolveNodeLaunchCommand({
    mode: "node",
    customNodePath: "",
    processExecPath: "/usr/share/code/code",
    serverScriptPath: "/ext/dist/mcp-server.cjs",
  });
  assert.equal(nodeSpec.command, "node");
  assert.deepEqual(nodeSpec.env, {});

  const conn = {
    id: "pg-1",
    uri: "dripdb://postgres/pg-1",
    name: "Analytics PG",
    detail: "ro@db.internal:5432/analytics",
    format: "postgres",
    defaultEnabled: true,
  };
  assert.equal(buildServerLabel(conn), "DripDB: Analytics PG (PostgreSQL)");

  const baseEnv = buildBaseServerEnv({
    conn,
    settings: {
      nodeRuntime: "auto",
      customNodePath: "",
      requireQueryReason: true,
      queryTimeoutMs: 15000,
      maxPreviewRows: 100,
      maxPayloadBytes: 65536,
      maxCellBytes: 4096,
      maxExportRows: 1000000,
      maxConcurrentQueries: 2,
      maxQueriesPerMinute: 60,
      exportDirectory: ".dripdb-exports",
    },
    policy: {
      enabled: true,
      requireReason: true,
      tools: { ...DEFAULT_TOOL_POLICIES },
    },
    resolvedExportDir: "/ws/.dripdb-exports",
    baseEnv: autoSpec.env,
  });

  assert.equal(baseEnv.DRIPDB_MCP_REQUIRE_REASON, "1");
  assert.equal(parseToolPolicies(baseEnv.DRIPDB_MCP_TOOL_POLICIES).run_query, "confirm_before");

  const fullEnv = injectCredentialsIntoEnv(baseEnv, {
    id: "pg-1",
    name: "Analytics PG",
    dialect: "postgres",
    host: "db.internal",
    port: 5432,
    database: "analytics",
    user: "ro",
    password: "super-secret-value",
    ssl: "require",
    readOnly: true,
  });

  assert.equal(fullEnv.DRIPDB_MCP_PASSWORD, "super-secret-value");
  const redacted = redactEnvForDiagnostics(fullEnv);
  assert.equal(redacted.DRIPDB_MCP_PASSWORD, "<redacted>");
});

test("loadConfigFromEnv validates required env vars and parses guardrails and policies", () => {
  assert.throws(() => loadConfigFromEnv({}), /DRIPDB_MCP_DIALECT/);
  assert.throws(
    () => loadConfigFromEnv({ DRIPDB_MCP_DIALECT: "mysql" }),
    /DRIPDB_MCP_HOST/
  );

  const cfg = loadConfigFromEnv({
    DRIPDB_MCP_DIALECT: "postgres",
    DRIPDB_MCP_HOST: "127.0.0.1",
    DRIPDB_MCP_DATABASE: "chinook",
    DRIPDB_MCP_USER: "ro",
    DRIPDB_MCP_PASSWORD: "pw",
    DRIPDB_MCP_SSL: "require",
    DRIPDB_MCP_EXPORT_DIR: "/tmp/exports",
    DRIPDB_MCP_REQUIRE_REASON: "0",
    DRIPDB_MCP_TOOL_POLICIES: JSON.stringify({
      run_query: "review_results",
      export_query: "review_results",
    }),
  });
  assert.equal(cfg.port, 5432);
  assert.equal(cfg.ssl, "require");
  assert.equal(cfg.queryTimeoutMs, 15000);
  assert.equal(cfg.requireReason, false);
  assert.equal(cfg.toolPolicies.run_query, "review_results");
  assert.equal(cfg.toolPolicies.export_query, "confirm_before");
});

test("rate limiter, concurrency limiter, cell truncation, and CSV formatting behave safely", async () => {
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
});

test("resolveExportPath rejects directory traversal, absolute paths, and symlink escapes", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-test-"));
  const exportDir = path.join(tmpRoot, "exports");
  const outsideDir = path.join(tmpRoot, "outside");
  fs.mkdirSync(exportDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const okPath = resolveExportPath(exportDir, "sub/orders", "csv");
  assert.equal(okPath, path.join(fs.realpathSync(exportDir), "sub", "orders.csv"));

  assert.throws(() => resolveExportPath(exportDir, "../secret", "csv"), /escapes/i);
  assert.throws(() => resolveExportPath(exportDir, "/etc/passwd", "csv"), /relative/i);
  assert.throws(() => resolveExportPath(exportDir, "bad\0name", "csv"), /NUL/i);

  const linkDir = path.join(exportDir, "escape-link");
  fs.symlinkSync(outsideDir, linkDir);
  assert.throws(
    () => resolveExportPath(exportDir, "escape-link/dump", "csv"),
    /symlink escapes/i
  );

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
