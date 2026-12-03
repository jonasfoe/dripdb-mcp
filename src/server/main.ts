import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfigFromEnv, logStderr } from "./config";
import type { DbAdapter } from "./db/adapter";
import { MysqlAdapter } from "./db/mysqlAdapter";
import { PostgresAdapter } from "./db/postgresAdapter";
import { createDripDbMcpServer } from "./server";

async function run(): Promise<void> {
  const config = loadConfigFromEnv(process.env);
  const adapter: DbAdapter =
    config.dialect === "postgres"
      ? new PostgresAdapter(config)
      : new MysqlAdapter(config);

  const server = createDripDbMcpServer(config, adapter);

  const shutdown = async (signalName: string) => {
    logStderr("info", `Received ${signalName}, closing database pool...`);
    await adapter.close().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  const transport = new StdioServerTransport();
  await server.connect(transport);
  logStderr(
    "info",
    `MCP server started for "${config.connectionName}" (${config.dialect}://${config.host}:${config.port}/${config.database}).`
  );
}

run().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  logStderr("error", `Fatal MCP startup error: ${msg}`);
  process.exit(1);
});
