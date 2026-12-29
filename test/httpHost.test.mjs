import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const require = createRequire(import.meta.url);
const {
  buildConfigFromConnectionParams,
  DEFAULT_TOOL_POLICIES,
  detectLoopbackProxyHazard,
  DripDbMcpHttpHost,
} = require(path.join(rootDir, "dist", "core.cjs"));

function rawHttpRequest({ port, path: reqPath, method = "POST", headers = {}, body = "{}" }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          "Content-Type": "application/json",
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

test("detectLoopbackProxyHazard and buildConfigFromConnectionParams validate safely", () => {
  assert.equal(detectLoopbackProxyHazard({}), null);
  assert.equal(
    detectLoopbackProxyHazard({
      HTTP_PROXY: "http://proxy.corp:8080",
      NO_PROXY: "127.0.0.1,localhost",
    }),
    null
  );
  assert.equal(
    detectLoopbackProxyHazard({
      all_proxy: "socks5://10.0.0.1:1080",
      no_proxy: "*",
    }),
    null
  );
  const hazard = detectLoopbackProxyHazard({
    HTTP_PROXY: "http://proxy.corp:8080",
    NO_PROXY: "corp.internal",
  });
  assert.match(hazard, /NO_PROXY/i);

  const validPinRaw = "ab12".repeat(16);
  const cfg = buildConfigFromConnectionParams({
    params: {
      id: "conn-http-1",
      name: "Analytics PG",
      dialect: "postgres",
      host: "127.0.0.1",
      port: 5432,
      database: "analytics",
      user: "ro",
      password: "secret-in-memory-only",
      ssl: "pin-cert",
      sslCertFingerprint256: `SHA256:${validPinRaw}`,
      readOnly: true,
    },
    settings: {
      queryTimeoutMs: 12000,
      exportTimeoutMs: 120000,
      maxPreviewRows: 50,
      maxPayloadBytes: 32768,
      maxCellBytes: 2048,
      maxExportRows: 50000,
      maxExportMb: 100,
      maxConcurrentQueries: 2,
      maxQueriesPerMinute: 30,
      exportDirectory: ".dripdb-exports",
      dbSkillTable: "_dripdb_mcp_skill",
    },
    policy: {
      enabled: true,
      tools: {
        ...DEFAULT_TOOL_POLICIES,
        run_query: { gate: "review_results", requireReason: true, rateLimited: true },
      },
      loadDbSkill: true,
      dbSkillTable: "custom_skill",
    },
    resolvedExportDir: path.join(os.tmpdir(), "dripdb-http-exports"),
  });

  assert.equal(cfg.password, "secret-in-memory-only");
  assert.equal(cfg.ssl, "pin-cert");
  assert.match(cfg.sslCertFingerprint256, /^AB:12:/);
  assert.equal(cfg.dbSkillTable, "custom_skill");
  assert.equal(cfg.toolPolicies.run_query.gate, "review_results");
  assert.equal(process.env.DRIPDB_MCP_PASSWORD, undefined);

  assert.throws(
    () =>
      buildConfigFromConnectionParams({
        params: {
          id: "conn-http-1",
          name: "Bad Pin",
          dialect: "mysql",
          host: "127.0.0.1",
          port: 3306,
          database: "db",
          user: "ro",
          password: "pw",
          ssl: "pin-cert",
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
        policy: { enabled: true, tools: { ...DEFAULT_TOOL_POLICIES } },
        resolvedExportDir: os.tmpdir(),
      }),
    /sslCertFingerprint256/
  );
});

test("DripDbMcpHttpHost enforces loopback security, supports SSE elicitation, and tears down adapters cleanly", async (t) => {
  let adapterCloses = 0;
  let queryCalls = 0;

  const host = new DripDbMcpHttpHost({
    createAdapter: () => ({
      async getServerInfo() {
        return { engine: "PostgreSQL", version: "16.4" };
      },
      async listTables() {
        return [
          {
            schema: "public",
            name: "orders",
            qualifiedName: "public.orders",
            tableType: "BASE TABLE",
            estimatedRows: 12,
          },
        ];
      },
      async describeTable() {
        return [];
      },
      async explainQuery() {
        return { rows: ["Seq Scan on orders"] };
      },
      async runQuery() {
        queryCalls += 1;
        return {
          columns: [{ name: "total", type: "INT8" }],
          rows: [["42"]],
          rowsReturned: 1,
          truncated: false,
          truncatedReason: null,
          executionMs: 3,
        };
      },
      async exportQuery() {
        throw new Error("unused");
      },
      async executeWrite() {
        throw new Error("unused");
      },
      async close() {
        adapterCloses += 1;
      },
    }),
  });
  t.after(async () => {
    await host.close();
  });

  const { port } = await host.start();
  const connId = "pg-conn-1";
  const cfg = buildConfigFromConnectionParams({
    params: {
      id: connId,
      name: "Orders PG",
      dialect: "postgres",
      host: "127.0.0.1",
      port: 5432,
      database: "orders",
      user: "ro",
      password: "super-secret-pg-password",
      ssl: "require",
      readOnly: true,
    },
    settings: {
      queryTimeoutMs: 5000,
      maxPreviewRows: 50,
      maxPayloadBytes: 65536,
      maxCellBytes: 4096,
      maxExportRows: 1000,
      maxExportMb: 100,
      maxConcurrentQueries: 2,
      maxQueriesPerMinute: 60,
      exportDirectory: ".dripdb-exports",
      dbSkillTable: "_dripdb_mcp_skill",
    },
    policy: {
      enabled: true,
      tools: {
        ...DEFAULT_TOOL_POLICIES,
        list_tables: { gate: "allow", requireReason: false, rateLimited: false },
        run_query: {
          gate: "confirm_and_review",
          requireReason: true,
          rateLimited: true,
        },
      },
    },
    resolvedExportDir: os.tmpdir(),
  });

  const route = host.registerConnection(connId, async () => cfg);

  // 1. Origin header blocked (CSRF / DNS rebinding defense)
  const originRes = await rawHttpRequest({
    port,
    path: `/mcp/${connId}`,
    headers: {
      Origin: "https://evil.example",
      Authorization: `Bearer ${route.token}`,
    },
  });
  assert.equal(originRes.statusCode, 403);

  // 2. Spoofed Host header blocked
  const hostRes = await rawHttpRequest({
    port,
    path: `/mcp/${connId}`,
    headers: {
      Host: "evil.example:9999",
      Authorization: `Bearer ${route.token}`,
    },
  });
  assert.equal(hostRes.statusCode, 403);

  // 3. Missing/wrong bearer token and unknown connection route blocked with 401
  const noAuthRes = await rawHttpRequest({ port, path: `/mcp/${connId}` });
  assert.equal(noAuthRes.statusCode, 401);
  const wrongAuthRes = await rawHttpRequest({
    port,
    path: `/mcp/${connId}`,
    headers: { Authorization: "Bearer wrong-token" },
  });
  assert.equal(wrongAuthRes.statusCode, 401);
  const unknownRouteRes = await rawHttpRequest({
    port,
    path: `/mcp/unknown-conn`,
    headers: { Authorization: `Bearer ${route.token}` },
  });
  assert.equal(unknownRouteRes.statusCode, 401);

  // 4. Full MCP HTTP session with server-initiated confirm + review elicitations
  const elicitedPrompts = [];
  let elicitResponse = { action: "accept", content: { approve: true } };

  const transport1 = new StreamableHTTPClientTransport(new URL(route.url), {
    requestInit: { headers: route.headers },
  });
  const client1 = new Client(
    { name: "http-test-client", version: "1.0.0" },
    { capabilities: { elicitation: {} } }
  );
  client1.setRequestHandler(ElicitRequestSchema, async (req) => {
    elicitedPrompts.push(req.params.message);
    return elicitResponse;
  });

  await client1.connect(transport1);

  const tablesRes = await client1.callTool({
    name: "list_tables",
    arguments: {},
  });
  assert.match(tablesRes.content[0].text, /public\.orders/);

  elicitResponse = { action: "accept", content: { approve: true } };
  const approvedQuery = await client1.callTool({
    name: "run_query",
    arguments: {
      sql: "SELECT COUNT(*) AS total FROM public.orders",
      reason: "Count orders for unit test",
    },
  });
  assert.equal(approvedQuery.isError, undefined);
  assert.match(approvedQuery.content[0].text, /42/);
  assert.equal(elicitedPrompts.length, 2);
  assert.match(elicitedPrompts[0], /Approve \*\*`run_query`\*\* on \*\*"Orders PG"\*\*/);
  assert.match(elicitedPrompts[1], /Share \*\*`run_query`\*\* results from \*\*"Orders PG"\*\*/);
  assert.equal(queryCalls, 1);

  // Declining pre-execution confirmation must block DB query cleanly
  elicitedPrompts.length = 0;
  elicitResponse = { action: "decline" };
  const declinedQuery = await client1.callTool({
    name: "run_query",
    arguments: {
      sql: "SELECT COUNT(*) AS total FROM public.orders",
      reason: "Should be blocked before DB execution",
    },
  });
  assert.equal(declinedQuery.isError, true);
  assert.match(declinedQuery.content[0].text, /declined/i);
  assert.equal(queryCalls, 1);

  // Explicit DELETE terminates session and closes adapter
  await transport1.terminateSession();
  await client1.close();
  assert.equal(adapterCloses, 1);

  // 5. Client without elicitation capability fails closed even with valid Bearer token
  const transportNoElicit = new StreamableHTTPClientTransport(
    new URL(route.url),
    { requestInit: { headers: route.headers } }
  );
  const clientNoElicit = new Client(
    { name: "raw-no-elicit", version: "1.0.0" },
    { capabilities: {} }
  );
  await clientNoElicit.connect(transportNoElicit);

  const blockedNoElicit = await clientNoElicit.callTool({
    name: "run_query",
    arguments: {
      sql: "SELECT 1",
      reason: "Must fail closed without elicitation",
    },
  });
  assert.equal(blockedNoElicit.isError, true);
  assert.match(blockedNoElicit.content[0].text, /elicitation/i);
  assert.equal(queryCalls, 1);

  // Invalidating route closes active session & adapter
  await host.invalidateConnection(connId);
  assert.equal(adapterCloses, 2);
  await clientNoElicit.close().catch(() => {});
});

test("DripDbMcpHttpHost shares rateLimiter and concurrencyLimiter across sessions on the same connection", async (t) => {
  let inFlight = 0;
  let peakInFlight = 0;

  const host = new DripDbMcpHttpHost({
    createAdapter: () => ({
      async getServerInfo() {
        return { engine: "PostgreSQL", version: "16.4" };
      },
      async listTables() {
        return [];
      },
      async describeTable() {
        return [];
      },
      async explainQuery() {
        return { rows: [] };
      },
      async runQuery() {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 60));
        inFlight -= 1;
        return {
          columns: [{ name: "v", type: "INT4" }],
          rows: [[1]],
          rowsReturned: 1,
          truncated: false,
          truncatedReason: null,
          executionMs: 60,
        };
      },
      async exportQuery() {
        throw new Error("unused");
      },
      async executeWrite() {
        throw new Error("unused");
      },
      async close() {},
    }),
  });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((c) => c.close()));
    await host.close();
  });

  await host.start();
  const connId = "shared-limit-conn";
  const cfg = buildConfigFromConnectionParams({
    params: {
      id: connId,
      name: "Shared Limits PG",
      dialect: "postgres",
      host: "127.0.0.1",
      port: 5432,
      database: "app",
      user: "ro",
      password: "pw",
      ssl: "require",
      readOnly: true,
    },
    settings: {
      queryTimeoutMs: 5000,
      maxPreviewRows: 50,
      maxPayloadBytes: 65536,
      maxCellBytes: 4096,
      maxExportRows: 1000,
      maxExportMb: 100,
      maxConcurrentQueries: 1,
      maxQueriesPerMinute: 2,
      exportDirectory: ".dripdb-exports",
      dbSkillTable: "_dripdb_mcp_skill",
    },
    policy: {
      enabled: true,
      tools: {
        ...DEFAULT_TOOL_POLICIES,
        run_query: { gate: "allow", requireReason: false, rateLimited: true },
      },
    },
    resolvedExportDir: os.tmpdir(),
  });

  const route = host.registerConnection(connId, async () => cfg);

  const client1 = new Client({ name: "c1", version: "1.0.0" }, { capabilities: {} });
  const client2 = new Client({ name: "c2", version: "1.0.0" }, { capabilities: {} });
  clients.push(client1, client2);

  await client1.connect(
    new StreamableHTTPClientTransport(new URL(route.url), {
      requestInit: { headers: route.headers },
    })
  );
  await client2.connect(
    new StreamableHTTPClientTransport(new URL(route.url), {
      requestInit: { headers: route.headers },
    })
  );

  // Fire concurrently across two sessions -> maxConcurrentQueries=1 must serialize them,
  // and maxQueriesPerMinute=2 lets both consume 1 token each (total 2).
  const [res1, res2] = await Promise.all([
    client1.callTool({ name: "run_query", arguments: { sql: "SELECT 1" } }),
    client2.callTool({ name: "run_query", arguments: { sql: "SELECT 1" } }),
  ]);
  assert.equal(res1.isError, undefined);
  assert.equal(res2.isError, undefined);
  assert.equal(peakInFlight, 1);

  // 3rd call on session 2 hits the shared per-connection rate limit
  const res3 = await client2.callTool({
    name: "run_query",
    arguments: { sql: "SELECT 1" },
  });
  assert.equal(res3.isError, true);
  assert.match(res3.content[0].text, /Rate limit exceeded/i);
});

test("DripDbMcpHttpHost rebinds preferredPort, preserves persisted Bearer token, and falls back on EADDRINUSE", async (t) => {
  const makeStubAdapter = () => ({
    async getServerInfo() {
      return { engine: "MySQL", version: "8.0.40" };
    },
    async listTables() {
      return [
        {
          schema: null,
          name: "Track",
          qualifiedName: "Track",
          tableType: "BASE TABLE",
          estimatedRows: 3503,
        },
      ];
    },
    async describeTable() {
      return [];
    },
    async explainQuery() {
      return { rows: [] };
    },
    async runQuery() {
      throw new Error("unused");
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
  });

  const connId = "reload-conn-1";
  const persistedToken = "ab".repeat(32);
  const cfg = buildConfigFromConnectionParams({
    params: {
      id: connId,
      name: "Chinook Reload",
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
      queryTimeoutMs: 5000,
      maxPreviewRows: 50,
      maxPayloadBytes: 65536,
      maxCellBytes: 4096,
      maxExportRows: 1000,
      maxExportMb: 100,
      maxConcurrentQueries: 2,
      maxQueriesPerMinute: 5,
      exportDirectory: ".dripdb-exports",
      dbSkillTable: "_dripdb_mcp_skill",
    },
    policy: {
      enabled: true,
      tools: {
        ...DEFAULT_TOOL_POLICIES,
        list_tables: { gate: "allow", requireReason: false, rateLimited: false },
      },
    },
    resolvedExportDir: os.tmpdir(),
  });

  const hosts = [];
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((c) => c.close()));
    await Promise.allSettled(hosts.map((h) => h.close()));
  });

  const host1 = new DripDbMcpHttpHost({ createAdapter: makeStubAdapter });
  hosts.push(host1);
  const start1 = await host1.start();
  const route1 = host1.registerConnection(connId, async () => cfg, persistedToken);

  const transport1 = new StreamableHTTPClientTransport(new URL(route1.url), {
    requestInit: { headers: route1.headers },
  });
  const client1 = new Client({ name: "c1", version: "1.0.0" }, { capabilities: {} });
  clients.push(client1);
  await client1.connect(transport1);
  const oldSessionId = transport1.sessionId;
  assert.ok(oldSessionId);

  await client1.close().catch(() => {});
  await host1.close();

  // Rebind same preferredPort and persisted Bearer token after Extension Host reload
  const host2 = new DripDbMcpHttpHost({ createAdapter: makeStubAdapter });
  hosts.push(host2);
  const start2 = await host2.start(start1.port);
  assert.equal(start2.port, start1.port);
  assert.equal(start2.fallbackReason, undefined);
  const route2 = host2.registerConnection(connId, async () => cfg, persistedToken);
  assert.equal(route2.url, route1.url);
  assert.equal(route2.token, persistedToken);

  // Stale pre-restart session ID cleanly returns HTTP 404 (per Streamable HTTP spec)
  const staleRes = await rawHttpRequest({
    port: start2.port,
    path: `/mcp/${connId}`,
    headers: {
      Authorization: `Bearer ${persistedToken}`,
      "mcp-session-id": oldSessionId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(staleRes.statusCode, 404);

  // Client holding cached URL + persisted headers reconnects seamlessly
  const client2 = new Client({ name: "c2", version: "1.0.0" }, { capabilities: {} });
  clients.push(client2);
  await client2.connect(
    new StreamableHTTPClientTransport(new URL(route1.url), {
      requestInit: { headers: route1.headers },
    })
  );
  const tables = await client2.callTool({ name: "list_tables", arguments: {} });
  assert.match(tables.content[0].text, /Track/);

  // Another window requesting the busy preferredPort falls back cleanly to an ephemeral port
  const host3 = new DripDbMcpHttpHost({ createAdapter: makeStubAdapter });
  hosts.push(host3);
  const start3 = await host3.start(start2.port);
  assert.notEqual(start3.port, start2.port);
  assert.equal(start3.fallbackReason, "EADDRINUSE");
});

test("DripDbMcpHttpHost rejects adversarial Host, Origin, HTTP methods, and oversized bodies", async () => {
  const hosts = [];
  const host = new DripDbMcpHttpHost({
    createAdapter: () => ({ async close() {} }),
    maxRequestBodyBytes: 4096,
  });
  hosts.push(host);
  try {
    const { port } = await host.start();
    const connId = "adv-conn";
    const cfg = buildConfigFromConnectionParams({
      params: {
        id: connId,
        name: "Adv",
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
        queryTimeoutMs: 5000,
        exportTimeoutMs: 5000,
        maxPreviewRows: 10,
        maxPayloadBytes: 65536,
        maxCellBytes: 4096,
        maxExportRows: 100,
        maxExportMb: 10,
        exportStageRamMb: 10,
        maxConcurrentQueries: 1,
        maxQueriesPerMinute: 10,
        exportDirectory: os.tmpdir(),
        dbSkillTable: "_dripdb_mcp_skill",
      },
      policy: { enabled: true, tools: DEFAULT_TOOL_POLICIES },
      resolvedExportDir: os.tmpdir(),
    });
    const route = host.registerConnection(connId, async () => cfg);
    const authHeaders = { Authorization: `Bearer ${route.token}` };

    const evilHost = await rawHttpRequest({
      port,
      path: `/mcp/${connId}`,
      headers: { ...authHeaders, Host: `127.0.0.1.evil.com:${port}` },
    });
    assert.equal(evilHost.statusCode, 403);

    const nullOrigin = await rawHttpRequest({
      port,
      path: `/mcp/${connId}`,
      headers: { ...authHeaders, Origin: "null" },
    });
    assert.equal(nullOrigin.statusCode, 403);

    const emptyOrigin = await rawHttpRequest({
      port,
      path: `/mcp/${connId}`,
      headers: { ...authHeaders, Origin: "" },
    });
    assert.equal(emptyOrigin.statusCode, 403);

    for (const method of ["PUT", "OPTIONS"]) {
      const badMethod = await rawHttpRequest({
        port,
        path: `/mcp/${connId}`,
        method,
        headers: authHeaders,
      });
      assert.equal(badMethod.statusCode, 405, `expected 405 for ${method}`);
    }

    const hugeBody = await rawHttpRequest({
      port,
      path: `/mcp/${connId}`,
      headers: {
        ...authHeaders,
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ pad: "x".repeat(8192) }),
    });
    assert.equal(hugeBody.statusCode, 413);
  } finally {
    await Promise.all(hosts.map((h) => h.close().catch(() => {})));
  }
});

test("DripDbMcpHttpHost.removeConnection revokes token and invalidateConnection cancels in-flight init", async () => {
  let resolveLoader;
  let loaderStarted;
  const startedPromise = new Promise((r) => {
    loaderStarted = r;
  });
  let adapterCloses = 0;

  const host = new DripDbMcpHttpHost({
    createAdapter: () => ({
      async getServerInfo() {
        return { engine: "PostgreSQL", version: "16.4" };
      },
      async listTables() {
        return [];
      },
      async describeTable() {
        return [];
      },
      async explainQuery() {
        return { rows: [] };
      },
      async runQuery() {
        return {
          columns: [],
          rows: [],
          rowsReturned: 0,
          truncated: false,
          truncatedReason: null,
          executionMs: 0,
        };
      },
      async exportQuery() {
        throw new Error("unused");
      },
      async executeWrite() {
        throw new Error("unused");
      },
      async close() {
        adapterCloses += 1;
      },
    }),
  });

  try {
    const { port } = await host.start();
    const connId = "conn-race";
    const cfg = buildConfigFromConnectionParams({
      params: {
        id: connId,
        name: "Race Test",
        dialect: "postgres",
        host: "127.0.0.1",
        port: 5432,
        database: "app",
        user: "u",
        password: "p",
        ssl: "require",
        defaultEnabled: false,
        readOnly: true,
      },
      settings: {
        queryTimeoutMs: 5000,
        exportTimeoutMs: 10000,
        maxPreviewRows: 50,
        maxPayloadBytes: 65536,
        maxCellBytes: 4096,
        maxExportRows: 100,
        maxExportMb: 10,
        exportStageRamMb: 10,
        maxConcurrentQueries: 1,
        maxQueriesPerMinute: 10,
        exportDirectory: os.tmpdir(),
        dbSkillTable: "_dripdb_mcp_skill",
      },
      policy: { enabled: true, tools: DEFAULT_TOOL_POLICIES },
      resolvedExportDir: os.tmpdir(),
    });

    const route = host.registerConnection(connId, async () => {
      loaderStarted?.();
      await new Promise((r) => {
        resolveLoader = r;
      });
      return cfg;
    });

    // Start slow session init, then invalidate mid-flight -> must fail with 503.
    const initPromise = rawHttpRequest({
      port,
      path: `/mcp/${connId}`,
      headers: {
        Authorization: `Bearer ${route.token}`,
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "race-client", version: "1.0.0" },
        },
      }),
    });
    await startedPromise;
    await host.invalidateConnection(connId);
    resolveLoader();
    const raceRes = await initPromise;
    assert.equal(raceRes.statusCode, 503);
    assert.equal(adapterCloses, 0);

    // removeConnection revokes the route immediately -> 401 on subsequent request.
    await host.removeConnection(connId);
    const revokedRes = await rawHttpRequest({
      port,
      path: `/mcp/${connId}`,
      headers: {
        Authorization: `Bearer ${route.token}`,
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
    });
    assert.equal(revokedRes.statusCode, 401);
  } finally {
    await host.close().catch(() => {});
  }
});

test("DripDbMcpHttpHost evicts oldest idle session when maxSessionsPerRoute is reached", async () => {
  let adapterCloses = 0;
  const host = new DripDbMcpHttpHost({
    maxSessionsPerRoute: 2,
    createAdapter: () => ({
      async getServerInfo() {
        return { engine: "PostgreSQL", version: "16.4" };
      },
      async listTables() {
        return [];
      },
      async describeTable() {
        return [];
      },
      async explainQuery() {
        return { columns: [], rows: [], rowsReturned: 0, truncated: false, truncatedReason: null, executionMs: 0 };
      },
      async runQuery() {
        return { columns: [], rows: [], rowsReturned: 0, truncated: false, truncatedReason: null, executionMs: 0 };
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
      async close() {
        adapterCloses += 1;
      },
    }),
  });

  const clients = [];
  try {
    const { port } = await host.start();
    const connId = "conn-cap";
    const cfg = buildConfigFromConnectionParams({
      params: {
        id: connId,
        name: "Cap Test",
        dialect: "postgres",
        host: "127.0.0.1",
        port: 5432,
        database: "app",
        user: "u",
        password: "p",
        ssl: "require",
        defaultEnabled: false,
        readOnly: true,
      },
      settings: {
        queryTimeoutMs: 5000,
        exportTimeoutMs: 10000,
        maxPreviewRows: 50,
        maxPayloadBytes: 65536,
        maxCellBytes: 4096,
        maxExportRows: 100,
        maxExportMb: 10,
        exportStageRamMb: 10,
        maxConcurrentQueries: 1,
        maxQueriesPerMinute: 10,
        exportDirectory: os.tmpdir(),
        dbSkillTable: "_dripdb_mcp_skill",
      },
      policy: { enabled: true, tools: DEFAULT_TOOL_POLICIES },
      resolvedExportDir: os.tmpdir(),
    });
    const route = host.registerConnection(connId, async () => cfg);

    // Three POST-only initialized sessions (no open GET SSE stream): 3rd evicts oldest idle session.
    for (let i = 0; i < 3; i += 1) {
      const initRes = await rawHttpRequest({
        port,
        path: `/mcp/${connId}`,
        headers: {
          Authorization: `Bearer ${route.token}`,
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: i + 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: `cap-client-${i}`, version: "1.0.0" },
          },
        }),
      });
      assert.equal(initRes.statusCode, 200);
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(adapterCloses, 1, "expected oldest idle session to be evicted");

    // Two active SSE clients fill the route cap; a 3rd receives 429 instead of evicting an active stream.
    for (let i = 0; i < 2; i += 1) {
      const transport = new StreamableHTTPClientTransport(new URL(route.url), {
        requestInit: { headers: route.headers },
      });
      const client = new Client(
        { name: `sse-client-${i}`, version: "1.0.0" },
        { capabilities: {} }
      );
      await client.connect(transport);
      clients.push(client);
    }
    const thirdTransport = new StreamableHTTPClientTransport(new URL(route.url), {
      requestInit: { headers: route.headers },
    });
    const thirdClient = new Client(
      { name: "sse-client-2", version: "1.0.0" },
      { capabilities: {} }
    );
    await assert.rejects(() => thirdClient.connect(thirdTransport), (err) => err?.code === 429);
  } finally {
    await Promise.all(clients.map((c) => c.close().catch(() => {})));
    await host.close().catch(() => {});
  }
});
