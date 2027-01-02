import assert from "node:assert/strict";
import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { test } from "vitest";
import { groupForeignKeyRows } from "../src/server/db/adapter";
import { createDripDbMcpServer } from "../src/server/server";
import type { McpServerConfig } from "../src/types";

function makeConfig(): McpServerConfig {
  return {
    connectionId: "conn-meta",
    connectionName: "Meta DB",
    dialect: "postgres",
    host: "127.0.0.1",
    port: 5432,
    database: "app",
    user: "ro",
    password: "pw",
    ssl: "disable",
    exportDir: os.tmpdir(),
    toolPolicies: {
      list_tables: { gate: "allow", requireReason: false, rateLimited: false },
      describe_table: { gate: "allow", requireReason: false, rateLimited: false },
      explain_query: { gate: "off", requireReason: false, rateLimited: false },
      run_query: { gate: "off", requireReason: false, rateLimited: false },
      export_query: { gate: "off", requireReason: false, rateLimited: false },
      execute_write: { gate: "off", requireReason: false, rateLimited: false },
      execute_script: { gate: "off", requireReason: false, rateLimited: false },
    },
    queryTimeoutMs: 5000,
    exportTimeoutMs: 120000,
    maxPreviewRows: 50,
    maxPayloadBytes: 65536,
    maxCellBytes: 4096,
    maxExportRows: 1000,
    maxExportBytes: 10 * 1024 * 1024,
    maxConcurrentQueries: 2,
    maxQueriesPerMinute: 60,
  };
}

test("groupForeignKeyRows merges composite foreign keys preserving column order", () => {
  const fks = groupForeignKeyRows([
    {
      name: "fk_item_order",
      column: "tenant_id",
      referencedSchema: "public",
      referencedTable: "orders",
      referencedColumn: "tenant_id",
      onUpdate: "NO ACTION",
      onDelete: "CASCADE",
    },
    {
      name: "fk_item_order",
      column: "order_id",
      referencedSchema: "public",
      referencedTable: "orders",
      referencedColumn: "id",
      onUpdate: "NO ACTION",
      onDelete: "CASCADE",
    },
  ]);

  assert.deepEqual(fks, [
    {
      name: "fk_item_order",
      columns: ["tenant_id", "order_id"],
      referencedSchema: "public",
      referencedTable: "orders",
      referencedColumns: ["tenant_id", "id"],
      onUpdate: "NO ACTION",
      onDelete: "CASCADE",
    },
  ]);
});

test("describe_table returns foreignKeys and viewDefinition and degrades gracefully on errors", async () => {
  const config = makeConfig();
  let failOptional = false;
  const adapter = {
    async listTables() {
      return [];
    },
    async describeTable() {
      return [
        {
          name: "id",
          dataType: "bigint",
          columnType: "int8",
          nullable: false,
          key: "PRI",
          defaultValue: null,
          extra: null,
        },
      ];
    },
    async listIndexes() {
      return [
        {
          name: "orders_pkey",
          columns: ["id"],
          unique: true,
          primary: true,
          type: "btree",
        },
      ];
    },
    async listForeignKeys() {
      if (failOptional) {
        throw new Error("permission denied");
      }
      return [
        {
          name: "orders_customer_fk",
          columns: ["customer_id"],
          referencedSchema: "public",
          referencedTable: "customers",
          referencedColumns: ["id"],
          onUpdate: "NO ACTION",
          onDelete: "RESTRICT",
        },
      ];
    },
    async getViewDefinition() {
      if (failOptional) {
        throw new Error("permission denied");
      }
      return "SELECT id FROM public.orders";
    },
    async explainQuery() {
      throw new Error("unused");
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
  };

  const server = createDripDbMcpServer(config, adapter);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  try {
    const res1 = await client.callTool({
      name: "describe_table",
      arguments: { table: "active_orders" },
    });
    const payload1 = JSON.parse(
      (res1.content[0] as { type: "text"; text: string }).text
    );
    assert.equal(payload1.foreignKeys.length, 1);
    assert.equal(payload1.foreignKeys[0].name, "orders_customer_fk");
    assert.equal(payload1.viewDefinition, "SELECT id FROM public.orders");

    failOptional = true;
    const res2 = await client.callTool({
      name: "describe_table",
      arguments: { table: "active_orders" },
    });
    const payload2 = JSON.parse(
      (res2.content[0] as { type: "text"; text: string }).text
    );
    assert.equal(payload2.columns.length, 1);
    assert.equal(payload2.foreignKeys, undefined);
    assert.equal(payload2.viewDefinition, undefined);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});
