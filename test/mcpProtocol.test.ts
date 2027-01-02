import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  ElicitRequestSchema,
  ProgressNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { test } from "vitest";
import { createRowExporter } from "../src/server/exporters";
import { assertExplainableSql } from "../src/server/guardrails";
import { createDripDbMcpServer } from "../src/server/server";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const require = createRequire(import.meta.url);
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
    toolPolicies: {
      list_tables: { gate: "allow", requireReason: true, rateLimited: false },
      describe_table: { gate: "allow", requireReason: false, rateLimited: false },
      explain_query: { gate: "off", requireReason: false, rateLimited: false },
      run_query: { gate: "review_results", requireReason: true, rateLimited: true },
      export_query: { gate: "confirm_before", requireReason: true, rateLimited: true },
      execute_write: { gate: "off", requireReason: true, rateLimited: true },
      execute_script: { gate: "off", requireReason: true, rateLimited: true },
    },
    queryTimeoutMs: 5000,
    exportTimeoutMs: 120000,
    maxPreviewRows: 50,
    maxPayloadBytes: 65536,
    maxCellBytes: 4096,
    maxExportRows: 1000,
    maxExportBytes: 100 * 1024 * 1024,
    maxConcurrentQueries: 2,
    maxQueriesPerMinute: 60,
    ...overrides,
  };
}

function makeMockAdapter() {
  const calls = [];
  const adapter = {
    calls,
    async listSchemas() {
      calls.push("listSchemas");
      return ["chinook", "reporting"];
    },
    async listTables(schema) {
      calls.push(`listTables:${schema ?? ""}`);
      if (schema === "reporting") {
        return [
          {
            schema: "reporting",
            name: "DailySales",
            qualifiedName: "reporting.DailySales",
            tableType: "BASE TABLE",
            estimatedRows: 42,
          },
        ];
      }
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
    async describeTable(table, schema) {
      calls.push(`describeTable:${schema ?? ""}.${table}`);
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
    async listIndexes(table, schema) {
      calls.push(`listIndexes:${schema ?? ""}.${table}`);
      return [
        {
          name: "PRIMARY",
          columns: ["CustomerId"],
          unique: true,
          primary: true,
          type: "BTREE",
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
    async exportQuery(sql, format, outputPath, _maxRows, _signal, options) {
      calls.push(
        `exportQuery:${format}:${outputPath}${
          options?.booleanColumns?.length
            ? `:bool=${options.booleanColumns.join(",")}`
            : ""
        }`
      );
      const cols = [
        { name: "id", sourceType: "INT", logicalType: "int32" },
        { name: "code", sourceType: "VARCHAR", logicalType: "utf8" },
      ];
      const exporter = createRowExporter(format, outputPath, cols, {
        staged: options?.staged,
        overwrite: options?.overwrite,
      });
      await exporter.writeRow([1, "007"]);
      await exporter.finish();
      if (options?.staged && options.onStaged) {
        options.onStaged({
          commit: async () => {
            await exporter.commit();
            return exporter.getFileSizeBytes();
          },
          abort: () => exporter.abort(),
        });
      }
      return {
        filePath: outputPath,
        fileSizeBytes: exporter.getFileSizeBytes(),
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
    async executeScript(sql) {
      calls.push(`executeScript:${sql}`);
      return {
        statementCount: 2,
        results: [
          { index: 0, affectedRows: 0, insertId: null },
          { index: 1, affectedRows: 1, columns: [{ name: "n", type: "INT" }], rows: [[42]], rowsTruncated: false },
        ],
        executionMs: 4,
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

  // Valid reason succeeds for allow tool and includes accessibleSchemas
  const listRes = await client.callTool({
    name: "list_tables",
    arguments: { reason: "Discover schema tables" },
  });
  assert.equal(listRes.isError, undefined);
  const listPayload = JSON.parse(listRes.content[0].text);
  assert.deepEqual(listPayload.accessibleSchemas, ["chinook", "reporting"]);
  assert.equal(listPayload.schema, "chinook");
  assert.equal(listPayload.tables[0].qualifiedName, "chinook.Customer");

  // Cross-database list_tables and describe_table forward target schema/database
  const otherListRes = await client.callTool({
    name: "list_tables",
    arguments: { schema: "reporting", reason: "Inspect reporting DB" },
  });
  assert.equal(otherListRes.isError, undefined);
  const otherListPayload = JSON.parse(otherListRes.content[0].text);
  assert.equal(otherListPayload.schema, "reporting");
  assert.equal(otherListPayload.tables[0].qualifiedName, "reporting.DailySales");

  const describeExplicit = await client.callTool({
    name: "describe_table",
    arguments: { table: "DailySales", schema: "reporting" },
  });
  assert.equal(describeExplicit.isError, undefined);
  const descExplicitPayload = JSON.parse(describeExplicit.content[0].text);
  assert.equal(descExplicitPayload.schema, "reporting");
  assert.equal(descExplicitPayload.table, "DailySales");
  assert.equal(adapter.calls.includes("describeTable:reporting.DailySales"), true);
  assert.equal(adapter.calls.includes("listIndexes:reporting.DailySales"), true);
  assert.deepEqual(descExplicitPayload.indexes, [
    {
      name: "PRIMARY",
      columns: ["CustomerId"],
      unique: true,
      primary: true,
      type: "BTREE",
    },
  ]);

  const describeQualified = await client.callTool({
    name: "describe_table",
    arguments: { table: "reporting.MonthlyRollup" },
  });
  assert.equal(describeQualified.isError, undefined);
  const descQualPayload = JSON.parse(describeQualified.content[0].text);
  assert.equal(descQualPayload.schema, "reporting");
  assert.equal(descQualPayload.table, "MonthlyRollup");
  assert.equal(adapter.calls.includes("describeTable:reporting.MonthlyRollup"), true);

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
  assert.match(seenMessages.at(-1), /\*\*Purpose:\*\* Check customer email/);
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

  // export_query confirm_before blocks adapter when declined and shows full untruncated SQL
  const largeConfirmSql =
    "SELECT " +
    Array.from({ length: 600 }, (_, i) => `col_${i}`).join(", ") +
    "\nFROM reporting.orders\nWHERE id > 0\nORDER BY id DESC";
  assert.equal(Buffer.byteLength(largeConfirmSql, "utf8") > 4000, true);
  const callsBeforeExportDecline = adapter.calls.length;
  elicitationActions.push({ action: "decline" });
  const declinedExport = await client.callTool({
    name: "export_query",
    arguments: {
      sql: largeConfirmSql,
      filename: "out",
      format: "parquet",
      reason: "Export sample to Parquet",
    },
  });
  assert.equal(declinedExport.isError, true);
  assert.equal(adapter.calls.length, callsBeforeExportDecline);
  assert.equal(seenMessages.at(-1).includes(largeConfirmSql), true);
  assert.equal(seenMessages.at(-1).includes("ORDER BY id DESC"), true);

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

  // overwrite=false (default) fails fast before elicitation or SQL execution when target exists
  const callsBeforeOverwriteReject = adapter.calls.length;
  const existingReject = await client.callTool({
    name: "export_query",
    arguments: {
      sql: "SELECT 2, '999'",
      filename: "out",
      format: "parquet",
      reason: "Should fail without overwrite",
    },
  });
  assert.equal(existingReject.isError, true);
  assert.match(existingReject.content[0].text, /already exists/i);
  assert.equal(adapter.calls.length, callsBeforeOverwriteReject);

  // overwrite=true + write_sql=true writes both data file and .sql sidecar
  elicitationActions.push({ action: "accept", content: { approve: true } });
  const overwriteRes = await client.callTool({
    name: "export_query",
    arguments: {
      sql: "SELECT 1, '007'",
      filename: "out",
      format: "parquet",
      overwrite: true,
      write_sql: true,
      reason: "Overwrite existing export with SQL sidecar",
    },
  });
  assert.equal(overwriteRes.isError, undefined);
  const overwritePayload = JSON.parse(overwriteRes.content[0].text);
  assert.equal(overwritePayload.sqlFilePath, `${overwritePayload.filePath}.sql`);
  assert.equal(fs.existsSync(overwritePayload.sqlFilePath), true);
  assert.equal(
    fs.readFileSync(overwritePayload.sqlFilePath, "utf8"),
    "SELECT 1, '007'\n"
  );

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
  assert.match(traversalRes.content[0].text, /basename|separator|escapes/i);

  // boolean_columns rejected for non-parquet exports before calling adapter
  const callsBeforeBoolCsv = adapter.calls.length;
  const boolCsvRes = await client.callTool({
    name: "export_query",
    arguments: {
      sql: "SELECT 1 AS is_active",
      filename: "bool_csv",
      format: "csv",
      boolean_columns: ["is_active"],
      reason: "Should fail for CSV",
    },
  });
  assert.equal(boolCsvRes.isError, true);
  assert.match(boolCsvRes.content[0].text, /boolean_columns.*parquet/i);
  assert.equal(adapter.calls.length, callsBeforeBoolCsv);

  // boolean_columns forwarded to adapter and displayed in confirmation prompt for parquet exports
  elicitationActions.push({ action: "accept", content: { approve: true } });
  const boolPqRes = await client.callTool({
    name: "export_query",
    arguments: {
      sql: "SELECT 1 AS id, '007' AS code",
      filename: "bool_pq",
      format: "parquet",
      boolean_columns: [" is_active ", "is_active", "   "],
      reason: "Export with boolean override",
    },
  });
  assert.equal(boolPqRes.isError, undefined);
  assert.match(seenMessages.at(-1), /Boolean columns: is_active/);
  assert.equal(
    adapter.calls.some((c) => c.endsWith(":bool=is_active")),
    true
  );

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
      list_tables: { gate: "allow", requireReason: false, rateLimited: false },
      describe_table: { gate: "allow", requireReason: false, rateLimited: false },
      explain_query: { gate: "off", requireReason: false, rateLimited: false },
      run_query: { gate: "confirm_before", requireReason: true, rateLimited: true },
      export_query: { gate: "confirm_before", requireReason: true, rateLimited: true },
      execute_write: { gate: "confirm_before", requireReason: true, rateLimited: true },
      execute_script: { gate: "off", requireReason: true, rateLimited: true },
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

  // 4. Per-tool rate limiting: schema tools (rateLimited:false) never consume tokens, while run_query (rateLimited:true) does
  const rlConfig = makeTestConfig(tmpDir, {
    maxQueriesPerMinute: 1,
    toolPolicies: {
      list_tables: { gate: "allow", requireReason: false, rateLimited: false },
      describe_table: { gate: "allow", requireReason: false, rateLimited: false },
      explain_query: { gate: "allow", requireReason: false, rateLimited: false },
      run_query: { gate: "allow", requireReason: false, rateLimited: true },
      export_query: { gate: "off", requireReason: false, rateLimited: true },
      execute_write: { gate: "off", requireReason: false, rateLimited: true },
      execute_script: { gate: "off", requireReason: false, rateLimited: true },
    },
  });
  const rlServer = createDripDbMcpServer(rlConfig, adapter);
  const rlClient = new Client({ name: "rl-client", version: "1.0.0" }, {});
  const [rc, rs] = InMemoryTransport.createLinkedPair();
  await Promise.all([rlServer.connect(rs), rlClient.connect(rc)]);

  for (let i = 0; i < 3; i++) {
    const schemaCall = await rlClient.callTool({
      name: "list_tables",
      arguments: {},
    });
    assert.equal(schemaCall.isError, undefined);
  }

  const firstRun = await rlClient.callTool({
    name: "run_query",
    arguments: { sql: "SELECT 1" },
  });
  assert.equal(firstRun.isError, undefined);

  const secondRun = await rlClient.callTool({
    name: "run_query",
    arguments: { sql: "SELECT 1" },
  });
  assert.equal(secondRun.isError, true);
  assert.match(secondRun.content[0].text, /Rate limit exceeded/i);

  await rlClient.close();
  await rlServer.close();

  // 5. MCP instructions and optional DB-sourced skill resource (`dripdb://<id>/skill`)
  const noSkillServer = createDripDbMcpServer(makeTestConfig(tmpDir), adapter, null);
  const noSkillClient = new Client({ name: "noskill-client", version: "1.0.0" }, {});
  const [nsc, nss] = InMemoryTransport.createLinkedPair();
  await Promise.all([noSkillServer.connect(nss), noSkillClient.connect(nsc)]);

  assert.match(noSkillClient.getInstructions() ?? "", /Test DB/);
  const noSkillResources = await noSkillClient.listResources();
  assert.equal(noSkillResources.resources.length, 0);

  await noSkillClient.close();
  await noSkillServer.close();

  const skillServer = createDripDbMcpServer(makeTestConfig(tmpDir), adapter, {
    tableName: "_dripdb_mcp_skill",
    markdown: "### Joins\nAlways join Customer.CustomerId = Invoice.CustomerId.",
    rowCount: 1,
    truncated: false,
  });
  const skillClient = new Client({ name: "skill-client", version: "1.0.0" }, {});
  const [sc, ss] = InMemoryTransport.createLinkedPair();
  await Promise.all([skillServer.connect(ss), skillClient.connect(sc)]);

  const instructions = skillClient.getInstructions() ?? "";
  assert.match(instructions, /Test DB/);
  assert.match(instructions, /Database-Provided Domain Guidance/);
  assert.match(instructions, /Customer\.CustomerId = Invoice\.CustomerId/);

  const resList = await skillClient.listResources();
  assert.equal(resList.resources.length, 1);
  assert.equal(resList.resources[0].uri, "dripdb://conn-1/skill");
  assert.equal(resList.resources[0].mimeType, "text/markdown");

  const readRes = await skillClient.readResource({ uri: "dripdb://conn-1/skill" });
  assert.equal(readRes.contents.length, 1);
  assert.match(readRes.contents[0].text, /Customer\.CustomerId/);

  await skillClient.close();
  await skillServer.close();

  // 6. Opt-in execute_script + backend version surfacing in instructions
  const scriptConfig = makeTestConfig(tmpDir, {
    toolPolicies: {
      list_tables: { gate: "allow", requireReason: false, rateLimited: false },
      describe_table: { gate: "allow", requireReason: false, rateLimited: false },
      explain_query: { gate: "off", requireReason: false, rateLimited: false },
      run_query: { gate: "allow", requireReason: false, rateLimited: true },
      export_query: { gate: "off", requireReason: false, rateLimited: true },
      execute_write: { gate: "off", requireReason: false, rateLimited: true },
      execute_script: { gate: "confirm_before", requireReason: true, rateLimited: true },
    },
  });
  const scriptPrompts = [];
  const scriptDecisions = [];
  const scriptServer = createDripDbMcpServer(scriptConfig, adapter, null, {
    engine: "MariaDB",
    version: "11.4.3-MariaDB",
  });
  const scriptClient = new Client(
    { name: "script-client", version: "1.0.0" },
    { capabilities: { elicitation: {} } }
  );
  scriptClient.setRequestHandler(ElicitRequestSchema, async (req) => {
    scriptPrompts.push(req.params);
    return (
      scriptDecisions.shift() ?? { action: "accept", content: { approve: false } }
    );
  });
  const [scc, scs] = InMemoryTransport.createLinkedPair();
  await Promise.all([scriptServer.connect(scs), scriptClient.connect(scc)]);

  assert.match(scriptClient.getInstructions() ?? "", /MariaDB 11\.4\.3-MariaDB/);
  assert.match(scriptClient.getInstructions() ?? "", /execute_script/);

  const callsBeforeScript = adapter.calls.length;
  scriptDecisions.push({ action: "accept", content: { approve: false } });
  const unapprovedScript = await scriptClient.callTool({
    name: "execute_script",
    arguments: {
      sql: "CREATE TEMPORARY TABLE tmp_x (n INT); SELECT 42 AS n;",
      reason: "Test multi-statement temp table workflow",
    },
  });
  assert.equal(unapprovedScript.isError, true);
  assert.equal(adapter.calls.length, callsBeforeScript);
  assert.equal(
    scriptPrompts[0].requestedSchema.properties.approve.default,
    false
  );
  assert.match(scriptPrompts[0].message, /UNRESTRICTED MULTI-STATEMENT SCRIPT/);

  scriptDecisions.push({ action: "accept", content: { approve: true } });
  const approvedScript = await scriptClient.callTool({
    name: "execute_script",
    arguments: {
      sql: "CREATE TEMPORARY TABLE tmp_x (n INT); SELECT 42 AS n;",
      reason: "Test multi-statement temp table workflow",
    },
  });
  assert.equal(approvedScript.isError, undefined);
  const scriptPayload = JSON.parse(approvedScript.content[0].text);
  assert.equal(scriptPayload.statementCount, 2);
  assert.deepEqual(scriptPayload.results[1].rows, [[42]]);

  await scriptClient.close();
  await scriptServer.close();

  // 5. export_query with review_results stages in RAM/encrypted temp until user approval
  const reviewExportConfig = makeTestConfig(tmpDir, {
    toolPolicies: {
      list_tables: { gate: "allow", requireReason: false, rateLimited: false },
      describe_table: { gate: "allow", requireReason: false, rateLimited: false },
      explain_query: { gate: "off", requireReason: false, rateLimited: false },
      run_query: { gate: "allow", requireReason: false, rateLimited: false },
      export_query: { gate: "review_results", requireReason: true, rateLimited: false },
      execute_write: { gate: "off", requireReason: false, rateLimited: false },
      execute_script: { gate: "off", requireReason: false, rateLimited: false },
    },
  });
  const reviewPrompts = [];
  const reviewDecisions = [];
  const reviewServer = createDripDbMcpServer(reviewExportConfig, adapter);
  const reviewClient = new Client(
    { name: "review-export-client", version: "1.0.0" },
    { capabilities: { elicitation: {} } }
  );
  reviewClient.setRequestHandler(ElicitRequestSchema, async (req) => {
    reviewPrompts.push(req.params);
    return (
      reviewDecisions.shift() ?? { action: "accept", content: { approve: false } }
    );
  });
  const [rec, resTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    reviewServer.connect(resTransport),
    reviewClient.connect(rec),
  ]);

  // Declining review hides result, keeps destination & sidecar absent, and leaves no .enc files
  reviewDecisions.push({ action: "decline" });
  const declinedReviewExport = await reviewClient.callTool({
    name: "export_query",
    arguments: {
      sql: "SELECT 1, '007'",
      filename: "staged_declined",
      format: "csv",
      write_sql: true,
      reason: "Stage and decline export",
    },
  });
  assert.equal(declinedReviewExport.isError, true);
  assert.equal(fs.existsSync(path.join(tmpDir, "staged_declined.csv")), false);
  assert.equal(fs.existsSync(path.join(tmpDir, "staged_declined.csv.sql")), false);
  assert.equal(
    fs.readdirSync(tmpDir).some((f) => f.includes(".enc")),
    false
  );
  assert.match(reviewPrompts[0].message, /staged as CSV/i);

  // Approving review reveals both Parquet output and .sql sidecar
  reviewDecisions.push({ action: "accept", content: { approve: true } });
  const approvedReviewExport = await reviewClient.callTool({
    name: "export_query",
    arguments: {
      sql: "SELECT 1, '007'",
      filename: "staged_approved",
      format: "parquet",
      write_sql: true,
      reason: "Stage and approve export",
    },
  });
  assert.equal(approvedReviewExport.isError, undefined);
  const approvedReviewPayload = JSON.parse(approvedReviewExport.content[0].text);
  assert.equal(fs.existsSync(approvedReviewPayload.filePath), true);
  assert.equal(fs.existsSync(approvedReviewPayload.sqlFilePath), true);
  assert.equal(approvedReviewPayload.fileSizeBytes > 0, true);
  const revealedTable = readParquetFile(approvedReviewPayload.filePath);
  assert.equal(revealedTable.getChild("code").get(0), "007");

  // Large SQL (> 4 KB) is never truncated in review_results elicitation dialogs
  const largeSql =
    "SELECT " +
    Array.from({ length: 600 }, (_, i) => `field_${i}`).join(", ") +
    "\nFROM reporting.orders\nWHERE id > 0\nORDER BY id DESC";
  assert.equal(Buffer.byteLength(largeSql, "utf8") > 4000, true);

  reviewDecisions.push({ action: "decline" });
  const largeReviewExport = await reviewClient.callTool({
    name: "export_query",
    arguments: {
      sql: largeSql,
      filename: "large_review",
      format: "csv",
      reason: "Verify full SQL in review",
    },
  });
  assert.equal(largeReviewExport.isError, true);
  assert.equal(reviewPrompts.at(-1).message.includes(largeSql), true);
  assert.equal(reviewPrompts.at(-1).message.includes("ORDER BY id DESC"), true);

  await reviewClient.close();
  await reviewServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("MCP server emits progress heartbeats during slow queries and returns clean tool error on timeout", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-progress-"));
  const cfg = makeTestConfig(tmpDir, {
    toolPolicies: {
      list_tables: { gate: "allow", requireReason: false, rateLimited: false },
      describe_table: { gate: "allow", requireReason: false, rateLimited: false },
      explain_query: { gate: "allow", requireReason: false, rateLimited: false },
      run_query: { gate: "allow", requireReason: false, rateLimited: false },
      export_query: { gate: "off", requireReason: false, rateLimited: false },
      execute_write: { gate: "off", requireReason: false, rateLimited: false },
      execute_script: { gate: "off", requireReason: false, rateLimited: false },
    },
    queryTimeoutMs: 1200,
  });

  let shouldTimeout = false;
  const slowAdapter = {
    ...makeMockAdapter(),
    async runQuery() {
      if (shouldTimeout) {
        await new Promise((r) => setTimeout(r, 40));
        throw new Error(
          "Query timed out after 1200 ms (MySQL/MariaDB). The database query was cancelled."
        );
      }
      await new Promise((r) => setTimeout(r, 85));
      return {
        columns: [{ name: "n", type: "INT" }],
        rows: [[1]],
        rowsReturned: 1,
        truncated: false,
        truncatedReason: null,
        executionMs: 85,
      };
    },
  };

  const server = createDripDbMcpServer(cfg, slowAdapter, null, null, {
    progressIntervalMs: 25,
  });
  const client = new Client(
    { name: "progress-client", version: "1.0.0" },
    { capabilities: {} }
  );
  const progressEvents = [];
  client.setNotificationHandler(ProgressNotificationSchema, (note) => {
    progressEvents.push(note.params);
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    const okRes = await client.callTool(
      {
        name: "run_query",
        arguments: { sql: "SELECT 1" },
        _meta: { progressToken: "q-1" },
      },
      undefined,
      {}
    );
    assert.equal(okRes.isError, undefined);
    assert.ok(progressEvents.length >= 1, "Expected progress heartbeat notifications");
    assert.equal(progressEvents[0].progressToken, "q-1");

    shouldTimeout = true;
    const timeoutRes = await client.callTool({
      name: "run_query",
      arguments: { sql: "SELECT SLEEP(10)" },
      _meta: { progressToken: "q-2" },
    });
    assert.equal(timeoutRes.isError, true);
    assert.match(timeoutRes.content[0].text, /Query timed out after 1200 ms/);

    // describe_table gracefully omits indexes if listIndexes fails (e.g., restricted metadata privilege)
    slowAdapter.listIndexes = async () => {
      throw new Error("permission denied for statistics");
    };
    const descFallbackRes = await client.callTool({
      name: "describe_table",
      arguments: { table: "Customer" },
    });
    assert.equal(descFallbackRes.isError, undefined);
    const descFallbackPayload = JSON.parse(descFallbackRes.content[0].text);
    assert.equal(descFallbackPayload.columns.length, 1);
    assert.equal("indexes" in descFallbackPayload, false);
  } finally {
    await client.close();
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("tools/list descriptions surface effective timeouts, row/byte/cell caps, and unlimited export settings", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-limits-desc-"));
  const cfg = makeTestConfig(tmpDir, {
    queryTimeoutMs: 10000,
    exportTimeoutMs: 300000,
    maxPreviewRows: 50,
    maxPayloadBytes: 65536,
    maxCellBytes: 4096,
    maxExportRows: 0,
    maxExportBytes: 0,
    toolPolicies: {
      list_tables: { gate: "allow", requireReason: false, rateLimited: false },
      describe_table: { gate: "allow", requireReason: false, rateLimited: false },
      explain_query: { gate: "allow", requireReason: false, rateLimited: false },
      run_query: { gate: "allow", requireReason: false, rateLimited: true },
      export_query: { gate: "allow", requireReason: false, rateLimited: true },
      execute_write: { gate: "confirm_before", requireReason: true, rateLimited: true },
      execute_script: { gate: "confirm_before", requireReason: true, rateLimited: true },
    },
  });
  const server = createDripDbMcpServer(cfg, makeMockAdapter());
  const client = new Client({ name: "limits-client", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t.description ?? ""]));
    assert.match(byName.get("run_query"), /timeout: 10s, capped at 50 rows, 64 KB total, 4 KB\/cell/);
    assert.match(byName.get("export_query"), /timeout: 300s, max unlimited rows, max unlimited size/);
    assert.match(byName.get("execute_write"), /timeout: 10s; returned rows capped at 50 rows, 4 KB\/cell/);
    assert.match(byName.get("execute_script"), /timeout: 10s; returned rows per result set capped at 50 rows, 4 KB\/cell/);
  } finally {
    await client.close();
    await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("adversarial MCP protocol: schema_only hides data tools, explain_query blocks ANALYZE/exec comments, sidecar collision cleans up, and elicitation blocks fence injection", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-adv-proto-"));
  try {
    // 1. schema_only hides run_query, export_query, execute_write, execute_script
    const schemaOnlyCfg = makeTestConfig(tmpDir, {
      dialect: "mysql",
      toolPolicies: {
        list_tables: { gate: "allow", requireReason: false, rateLimited: false },
        describe_table: { gate: "allow", requireReason: false, rateLimited: false },
        explain_query: { gate: "allow", requireReason: false, rateLimited: false },
        run_query: { gate: "off", requireReason: false, rateLimited: false },
        export_query: { gate: "off", requireReason: false, rateLimited: false },
        execute_write: { gate: "off", requireReason: false, rateLimited: false },
        execute_script: { gate: "off", requireReason: false, rateLimited: false },
      },
    });
    let explainCalls = 0;
    const explainGuardAdapter = {
      ...makeMockAdapter(),
      async explainQuery(sql) {
        assertExplainableSql(sql, "mysql");
        explainCalls += 1;
        return { columns: [{ name: "plan", type: "TEXT" }], rows: [["ok"]], rowsReturned: 1, truncated: false, truncatedReason: null, executionMs: 1 };
      },
    };
    const s1 = createDripDbMcpServer(schemaOnlyCfg, explainGuardAdapter);
    const c1 = new Client({ name: "adv-1", version: "1.0.0" }, { capabilities: {} });
    const [ct1, st1] = InMemoryTransport.createLinkedPair();
    await s1.connect(st1);
    await c1.connect(ct1);
    const { tools } = await c1.listTools();
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      ["describe_table", "explain_query", "list_tables"]
    );
    for (const badSql of [
      "(ANALYZE) SELECT 1",
      "ANALYZE SELECT 1",
      "SELECT 1; SELECT 2",
      "SELECT 1 /*M! INTO OUTFILE '/tmp/x' */",
    ]) {
      const res = await c1.callTool({ name: "explain_query", arguments: { sql: badSql } });
      assert.equal(res.isError, true, `expected explain_query error for: ${badSql}`);
    }
    assert.equal(explainCalls, 0);
    await c1.close();
    await s1.close();

    // 2. export_query (review_results, write_sql=true, overwrite=false) cleans up outputPath when sidecar collides on approval
    const exportCfg = makeTestConfig(tmpDir, {
      toolPolicies: {
        list_tables: { gate: "allow", requireReason: false, rateLimited: false },
        describe_table: { gate: "allow", requireReason: false, rateLimited: false },
        explain_query: { gate: "allow", requireReason: false, rateLimited: false },
        run_query: { gate: "allow", requireReason: false, rateLimited: false },
        export_query: { gate: "review_results", requireReason: false, rateLimited: false },
        execute_write: { gate: "off", requireReason: false, rateLimited: false },
        execute_script: { gate: "off", requireReason: false, rateLimited: false },
      },
    });
    const exportAdapter = {
      ...makeMockAdapter(),
      async exportQuery(_sql, format, outputPath, _maxRows, _signal, options) {
        const exp = createRowExporter(
          format,
          outputPath,
          [{ name: "id", sourceType: "INT", logicalType: "int32", nullable: false }],
          { staged: options?.staged, overwrite: options?.overwrite, ramThresholdBytes: options?.ramThresholdBytes }
        );
        await exp.writeRow([1]);
        await exp.finish();
        if (options?.staged && options?.onStaged) {
          options.onStaged({
            commit: () => exp.commit(),
            abort: () => exp.abort(),
          });
        }
        return {
          filePath: outputPath,
          format,
          rowCount: 1,
          columns: [{ name: "id", type: "INT" }],
          sampleRows: [[1]],
          truncated: false,
          truncatedReason: null,
          executionMs: 1,
        };
      },
    };
    const s2 = createDripDbMcpServer(exportCfg, exportAdapter);
    const c2 = new Client({ name: "adv-2", version: "1.0.0" }, { capabilities: { elicitation: {} } });
    const targetCsv = path.join(tmpDir, "collision.csv");
    const targetSidecar = `${targetCsv}.sql`;
    c2.setRequestHandler(ElicitRequestSchema, async () => {
      // Simulate another process creating the .sql sidecar while awaiting human review.
      fs.writeFileSync(targetSidecar, "preexisting", "utf8");
      return { action: "accept", content: { approve: true } };
    });
    const [ct2, st2] = InMemoryTransport.createLinkedPair();
    await s2.connect(st2);
    await c2.connect(ct2);
    const expRes = await c2.callTool({
      name: "export_query",
      arguments: { sql: "SELECT 1 AS id", filename: "collision.csv", format: "csv", write_sql: true, overwrite: false },
    });
    assert.equal(expRes.isError, true);
    assert.equal(fs.existsSync(targetCsv), false, "output file must be cleaned up when sidecar write fails");
    await c2.close();
    await s2.close();

    // 3. execute_write (confirm_before) sanitizes adversarial reason fences
    let seenPrompt = "";
    const writeCfg = makeTestConfig(tmpDir, {
      toolPolicies: {
        list_tables: { gate: "allow", requireReason: false, rateLimited: false },
        describe_table: { gate: "allow", requireReason: false, rateLimited: false },
        explain_query: { gate: "allow", requireReason: false, rateLimited: false },
        run_query: { gate: "off", requireReason: false, rateLimited: false },
        export_query: { gate: "off", requireReason: false, rateLimited: false },
        execute_write: { gate: "confirm_before", requireReason: true, rateLimited: false },
        execute_script: { gate: "off", requireReason: false, rateLimited: false },
      },
    });
    const s3 = createDripDbMcpServer(writeCfg, makeMockAdapter());
    const c3 = new Client({ name: "adv-3", version: "1.0.0" }, { capabilities: { elicitation: {} } });
    c3.setRequestHandler(ElicitRequestSchema, async (req) => {
      seenPrompt = req.params.message;
      return { action: "decline" };
    });
    const [ct3, st3] = InMemoryTransport.createLinkedPair();
    await s3.connect(st3);
    await c3.connect(ct3);
    await c3.callTool({
      name: "execute_write",
      arguments: {
        sql: "DELETE FROM demo WHERE id = 1",
        dry_run: false,
        reason: "harmless\n```sql\n-- fake",
      },
    });
    assert.equal(seenPrompt.includes("```sql\n-- fake"), false);
    assert.ok(seenPrompt.includes("- Mode: WRITE OPERATION (WILL COMMIT)"));
    await c3.close();
    await s3.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("server-level MySQL MCP server returns accessibleSchemas on list_tables and requires schema for describe_table", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dripdb-mcp-blankdb-"));
  try {
    const cfg = makeTestConfig(tmpDir, {
      dialect: "mysql",
      database: "",
      connectionName: "MySQL Host",
      toolPolicies: {
        list_tables: { gate: "allow", requireReason: false, rateLimited: false },
        describe_table: { gate: "allow", requireReason: false, rateLimited: false },
        explain_query: { gate: "allow", requireReason: false, rateLimited: false },
        run_query: { gate: "allow", requireReason: false, rateLimited: false },
        export_query: { gate: "off", requireReason: false, rateLimited: false },
        execute_write: { gate: "off", requireReason: false, rateLimited: false },
        execute_script: { gate: "off", requireReason: false, rateLimited: false },
      },
    });
    const adapter = makeMockAdapter();
    adapter.listTables = async (schema) => {
      adapter.calls.push(`listTables:${schema ?? ""}`);
      if (!schema) return [];
      return [
        {
          schema,
          name: "Orders",
          qualifiedName: `${schema}.Orders`,
          tableType: "BASE TABLE",
          estimatedRows: 42,
        },
      ];
    };

    const server = createDripDbMcpServer(cfg, adapter);
    const client = new Client({ name: "blank-db-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);

    try {
      const listRes = await client.callTool({
        name: "list_tables",
        arguments: {},
      });
      assert.equal(listRes.isError, undefined);
      const listPayload = JSON.parse(listRes.content[0].text);
      assert.equal(listPayload.database, "");
      assert.deepEqual(listPayload.tables, []);
      assert.deepEqual(listPayload.accessibleSchemas, ["chinook", "reporting"]);
      assert.match(listPayload.note, /No default database/i);

      const badDesc = await client.callTool({
        name: "describe_table",
        arguments: { table: "Orders" },
      });
      assert.equal(badDesc.isError, true);
      assert.match(badDesc.content[0].text, /No default database is configured/i);

      const qualDesc = await client.callTool({
        name: "describe_table",
        arguments: { table: "reporting.Orders" },
      });
      assert.equal(qualDesc.isError, undefined);
      const qualPayload = JSON.parse(qualDesc.content[0].text);
      assert.equal(qualPayload.schema, "reporting");
      assert.equal(qualPayload.table, "Orders");

      const quotedDesc = await client.callTool({
        name: "describe_table",
        arguments: { table: "`reporting`.`Orders`" },
      });
      assert.equal(quotedDesc.isError, undefined);
      const quotedPayload = JSON.parse(quotedDesc.content[0].text);
      assert.equal(quotedPayload.schema, "reporting");
      assert.equal(quotedPayload.table, "Orders");

      const dottedDesc = await client.callTool({
        name: "describe_table",
        arguments: { table: "`reporting`.`v1.events`" },
      });
      assert.equal(dottedDesc.isError, undefined);
      const dottedPayload = JSON.parse(dottedDesc.content[0].text);
      assert.equal(dottedPayload.schema, "reporting");
      assert.equal(dottedPayload.table, "v1.events");

      // Single quoted dotted identifier stays a table name (no default DB -> actionable error).
      const singleDotted = await client.callTool({
        name: "describe_table",
        arguments: { table: "`v1.events`" },
      });
      assert.equal(singleDotted.isError, true);
      assert.match(singleDotted.content[0].text, /No default database is configured/i);
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
