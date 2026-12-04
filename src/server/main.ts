import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfigFromEnv, logStderr } from "./config";
import type { DbAdapter } from "./db/adapter";
import { MysqlAdapter } from "./db/mysqlAdapter";
import { PostgresAdapter } from "./db/postgresAdapter";
import { loadDbSkillFromAdapter, type LoadedDbSkill } from "./dbSkill";
import { createDripDbMcpServer } from "./server";

async function run(): Promise<void> {
  const config = loadConfigFromEnv(process.env);
  const adapter: DbAdapter =
    config.dialect === "postgres"
      ? new PostgresAdapter(config)
      : new MysqlAdapter(config);

  const backendInfo = adapter.getServerInfo
    ? await adapter.getServerInfo(AbortSignal.timeout(1500)).catch(() => null)
    : null;
  if (backendInfo) {
    logStderr(
      "info",
      `Detected backend ${backendInfo.engine} ${backendInfo.version} for "${config.connectionName}".`
    );
  }

  let dbSkill: LoadedDbSkill | null = null;
  if (config.dbSkillTable) {
    dbSkill = await loadDbSkillFromAdapter(
      adapter,
      config.dialect,
      config.dbSkillTable
    );
    if (dbSkill) {
      logStderr(
        "info",
        `Loaded DB skill from "${dbSkill.tableName}" (${dbSkill.rowCount} section(s), ${Buffer.byteLength(dbSkill.markdown, "utf8")} bytes).`
      );
    }
  }

  const server = createDripDbMcpServer(config, adapter, dbSkill, backendInfo);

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
