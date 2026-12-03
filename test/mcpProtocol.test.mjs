import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const require = createRequire(import.meta.url);
const { createDripDbMcpServer, createRowExporter } = require(
  path.join(rootDir, "dist", "core.cjs")
);
const { readParquetFile } = require(
  path.join(rootDir, "dist", "parquet-exporter.cjs")
);

function makeTestConfig(exportDir, overrides = {}) {
  return {
    connectionId: "conn-1",
    connectionName: "Test DB",
    dialect: "mysql",
    host: "127.0.0.1",
    port: 3306,
    database: "chinook",
    user: "ro",
    password: "pw",
    ssl: "disable",
    exportDir,
    requireReason: true,
    toolPolicies: {
      list_tables: "allow",
      describe_table: "allow",
      explain_query: "off",
      run_query: "review_results",
      export_query: "confirm_before",
      execute_write: "off",
    },
    queryTimeoutMs: 5000,
    maxPreviewRows: 50,
    maxPayloadBytes: 65536,
    maxCellBytes: 4096,
    maxExportRows: 1000,
    maxConcurrentQueries: 2,
    maxQueriesPerMinute: 60,
    ...overrides,
  };
}

function makeMockAdapter() {
  const calls = [];
  const adapter = {
    calls,
    async listTables() {
      calls.push("listTables");
      return [
        {
          schema: "chinook",
          name: "Customer",
          qualifiedName: "chinook.Customer",
          tableType: "BASE TABLE",
          estimatedRows: 59,
        },
      ];
    },
    async describeTable(table) {
      calls.push(`describeTable:${table}`);
      return [
        {
          name: "CustomerId",
          dataType: "int",
          columnType: "int",
          nullable: false,
          key: "PRI",
          defaultValue: null,
          extra: null,
        },
      ];
    },
    async explainQuery(sql) {
      calls.push(`explainQuery:${sql}`);
      return {
        columns: [{ name: "id", type: "INT" }],
        rows: [[1]],
        rowsReturned: 1,
        truncated: false,
        truncatedReason: null,
        executionMs: 1,
      };
    },
    async runQuery(sql) {
      calls.push(`runQuery:${sql}`);
      return {
        columns: [
          { name: "id", type: "INT" },
          { name: "email", type: "VARCHAR" },
        ],
        rows: [[36, "hannah@example.com"]],
        rowsReturned: 1,
        truncated: false,
        truncatedReason: null,
        executionMs: 2,
      };
    },
    async exportQuery(sql, format, outputPath) {
      calls.push(`exportQuery:${format}:${outputPath}`);
      const cols = [
        { name: "id", sourceType: "INT", logicalType: "int32" },
        { name: "code", sourceType: "VARCHAR", logicalType: "utf8" },
      ];
      const exporter = createRowExporter(format, outputPath, cols);
      await exporter.writeRow([1, "007"]);
      await exporter.finish();
      return {
        filePath: outputPath,
        format,
        columns: cols.map((c) => ({ name: c.name, type: c.sourceType })),
        rowCount: 1,
        truncated: false,
        sampleRows: [[1, "007"]],
        executionMs: 3,
      };
    },
    async executeWrite(sql, dryRun) {
      calls.push(`executeWrite:${dryRun}:${sql}`);
      return {
        affectedRows: 1,
        insertId: "7",
        dryRun,
        committed: !dryRun,
        executionMs: 2,
      };
    },
    async close() {},
  };
  return adapter;
}

test("MCP protocol: hides off tools, enforces requireReason, fails closed, and handles elicitation gates", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-proto-"));
  const adapter = makeMockAdapter();
  const config = makeTestConfig(tmpDir);

  // 1. Client WITH elicitation support
  const elicitationActions = [];
  const seenMessages = [];
  const server = createDripDbMcpServer(config, adapter);
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    { capabilities: { elicitation: {} } }
  );
  client.setRequestHandler(ElicitRequestSchema, async (req) => {
    seenMessages.push(req.params.message);
    const nextAction = elicitationActions.shift() ?? {
      action: "accept",
      content: { approve: true },
    };
    return nextAction;
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  const toolsList = await client.listTools();
  const toolNames = toolsList.tools.map((t) => t.name).sort();
  assert.deepEqual(toolNames, [
    "describe_table",
    "export_query",
    "list_tables",
    "run_query",
  ]);

  // Missing reason rejected when requireReason is true
  const missingReasonRes = await client.callTool({
    name: "list_tables",
    arguments: {},
  });
  assert.equal(missingReasonRes.isError, true);

  // Valid reason succeeds for allow tool
  const listRes = await client.callTool({
    name: "list_tables",
    arguments: { reason: "Discover schema tables" },
  });
  assert.equal(listRes.isError, undefined);
  assert.match(listRes.content[0].text, /chinook\.Customer/);

  // review_results runs query, prompts with preview, and redacts when declined
  elicitationActions.push({ action: "decline" });
  const declinedRun = await client.callTool({
    name: "run_query",
    arguments: {
      sql: "SELECT CustomerId, Email FROM Customer LIMIT 1",
      reason: "Check customer email",
    },
  });
  assert.equal(declinedRun.isError, true);
  assert.match(declinedRun.content[0].text, /declined sharing results/i);
  assert.equal(declinedRun.content[0].text.includes("hannah@example.com"), false);
  assert.match(seenMessages.at(-1), /Purpose: Check customer email/);
  assert.match(seenMessages.at(-1), /hannah@example\.com/);

  // review_results returns full payload when accepted
  elicitationActions.push({ action: "accept", content: { approve: true } });
  const acceptedRun = await client.callTool({
    name: "run_query",
    arguments: {
      sql: "SELECT CustomerId, Email FROM Customer LIMIT 1",
      reason: "Check customer email",
    },
  });
  assert.equal(acceptedRun.isError, undefined);
  assert.match(acceptedRun.content[0].text, /hannah@example\.com/);

  // export_query confirm_before blocks adapter when declined
  const callsBeforeExportDecline = adapter.calls.length;
  elicitationActions.push({ action: "decline" });
  const declinedExport = await client.callTool({
    name: "export_query",
    arguments: {
      sql: "SELECT 1, '007'",
      filename: "out",
      format: "parquet",
      reason: "Export sample to Parquet",
    },
  });
  assert.equal(declinedExport.isError, true);
  assert.equal(adapter.calls.length, callsBeforeExportDecline);

  // export_query confirm_before writes real Parquet when accepted
  elicitationActions.push({ action: "accept", content: { approve: true } });
  const acceptedExport = await client.callTool({
    name: "export_query",
    arguments: {
      sql: "SELECT 1, '007'",
      filename: "out",
      format: "parquet",
      reason: "Export sample to Parquet",
    },
  });
  assert.equal(acceptedExport.isError, undefined);
  const exportPayload = JSON.parse(acceptedExport.content[0].text);
  assert.equal(fs.existsSync(exportPayload.filePath), true);
  const pqTable = readParquetFile(exportPayload.filePath);
  assert.equal(pqTable.numRows, 1);
  assert.equal(pqTable.getChild("code").get(0), "007");

  // Traversal path rejected before elicitation
  const traversalRes = await client.callTool({
    name: "export_query",
    arguments: {
      sql: "SELECT 1",
      filename: "../escape",
      format: "csv",
      reason: "Should fail path check",
    },
  });
  assert.equal(traversalRes.isError, true);
  assert.match(traversalRes.content[0].text, /escapes/i);

  await client.close();
  await server.close();

  // 2. Client WITHOUT elicitation capability fails closed on confirm_before
  const noElicitServer = createDripDbMcpServer(config, adapter);
  const noElicitClient = new Client(
    { name: "no-elicit", version: "1.0.0" },
    { capabilities: {} }
  );
  const [c2, s2] = InMemoryTransport.createLinkedPair();
  await Promise.all([noElicitServer.connect(s2), noElicitClient.connect(c2)]);

  const callsBefore = adapter.calls.length;
  const failClosedRes = await noElicitClient.callTool({
    name: "export_query",
    arguments: {
      sql: "SELECT 1",
      filename: "blocked",
      format: "csv",
      reason: "Should fail closed",
    },
  });
  assert.equal(failClosedRes.isError, true);
  assert.match(failClosedRes.content[0].text, /does not advertise elicitation/i);
  assert.equal(adapter.calls.length, callsBefore);

  await noElicitClient.close();
  await noElicitServer.close();

  // 3. Opt-in execute_write: confirm_before uses default:false, blocks when declined/false, executes dry_run on accept
  const writeConfig = makeTestConfig(tmpDir, {
    toolPolicies: {
      list_tables: "allow",
      describe_table: "allow",
      explain_query: "off",
      run_query: "confirm_before",
      export_query: "confirm_before",
      execute_write: "confirm_before",
    },
  });
  const writePrompts = [];
  const writeDecisions = [];
  const writeServer = createDripDbMcpServer(writeConfig, adapter);
  const writeClient = new Client(
    { name: "write-client", version: "1.0.0" },
    { capabilities: { elicitation: {} } }
  );
  writeClient.setRequestHandler(ElicitRequestSchema, async (req) => {
    writePrompts.push(req.params);
    return (
      writeDecisions.shift() ?? { action: "accept", content: { approve: false } }
    );
  });
  const [wc, ws] = InMemoryTransport.createLinkedPair();
  await Promise.all([writeServer.connect(ws), writeClient.connect(wc)]);

  const writeTools = await writeClient.listTools();
  assert.equal(
    writeTools.tools.some((t) => t.name === "execute_write"),
    true
  );

  // If user hits accept without flipping default=false approve checkbox, write is blocked
  const callsBeforeWrite = adapter.calls.length;
  writeDecisions.push({ action: "accept", content: { approve: false } });
  const unapprovedWrite = await writeClient.callTool({
    name: "execute_write",
    arguments: {
      sql: "INSERT INTO items VALUES (1)",
      dry_run: false,
      reason: "Seed sample item",
    },
  });
  assert.equal(unapprovedWrite.isError, true);
  assert.equal(adapter.calls.length, callsBeforeWrite);
  assert.equal(
    writePrompts[0].requestedSchema.properties.approve.default,
    false
  );
  assert.match(writePrompts[0].message, /WILL COMMIT/);

  // With approve: true and dry_run: true, adapter executes dry run cleanly
  writeDecisions.push({ action: "accept", content: { approve: true } });
  const dryWrite = await writeClient.callTool({
    name: "execute_write",
    arguments: {
      sql: "INSERT INTO items VALUES (1)",
      dry_run: true,
      reason: "Dry-run sample insert",
    },
  });
  assert.equal(dryWrite.isError, undefined);
  assert.match(writePrompts[1].message, /DRY RUN/);
  const dryPayload = JSON.parse(dryWrite.content[0].text);
  assert.equal(dryPayload.dryRun, true);
  assert.equal(dryPayload.committed, false);

  await writeClient.close();
  await writeServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
