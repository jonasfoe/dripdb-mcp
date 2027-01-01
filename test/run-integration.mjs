import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VALID_DIALECTS = new Set(["all", "mysql", "mariadb", "postgres"]);
const dialect = process.argv[2] || "all";

if (!VALID_DIALECTS.has(dialect)) {
  console.error(
    `Invalid integration dialect "${dialect}". Expected one of: all, mysql, mariadb, postgres`
  );
  process.exit(2);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const vitestBin = path.join(rootDir, "node_modules", "vitest", "vitest.mjs");

const res = spawnSync(
  process.execPath,
  [vitestBin, "run", "test/liveDb.integration.test.ts"],
  {
    stdio: "inherit",
    cwd: rootDir,
    env: {
      ...process.env,
      DRIPDB_MCP_RUN_INTEGRATION: "1",
      DRIPDB_MCP_TEST_DIALECT: dialect,
    },
  }
);

if (res.error) {
  console.error(res.error);
  process.exit(1);
}
process.exit(res.status ?? 1);
