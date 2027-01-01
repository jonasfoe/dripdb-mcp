import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

test("required runtime assets, manifest fields, and .vscodeignore rules are valid", () => {
  const expectedAssets = [
    "images/icon.png",
    "images/icon.svg",
    "dist/extension.js",
    "dist/config-panel.js",
    "dist/parquet-exporter.cjs",
    "dist/parquet_wasm_bg.wasm",
    "media/configPanel.css",
  ];
  for (const relPath of expectedAssets) {
    assert.equal(
      fs.existsSync(path.join(rootDir, relPath)),
      true,
      `Expected asset ${relPath} to exist on disk`
    );
  }

  assert.equal(
    fs.existsSync(path.join(rootDir, "skills/dripdb-sql/SKILL.md")),
    false,
    "Static dripdb-sql skill should be removed in favor of dynamic MCP instructions"
  );

  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  assert.equal(pkg.name, "dripdb-mcp");
  assert.equal(pkg.publisher, "dripgrep");
  assert.equal(pkg.capabilities?.agentsWindow?.supported, true);
  assert.deepEqual(pkg.extensionDependencies, ["dripgrep.dripdb"]);
  assert.equal(
    Array.isArray(pkg.contributes?.mcpServerDefinitionProviders) &&
      pkg.contributes.mcpServerDefinitionProviders.some(
        (p) => p.id === "dripdbMcp.databases"
      ),
    true
  );
  assert.equal(pkg.contributes?.views, undefined);
  assert.equal(pkg.contributes?.chatSkills, undefined);
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.maxQueriesPerMinute"]?.minimum,
    0
  );
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.transport"],
    undefined
  );
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.nodeRuntime"],
    undefined
  );
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.customNodePath"],
    undefined
  );
  assert.equal(
    fs.existsSync(path.join(rootDir, "dist/mcp-server.cjs")),
    false,
    "Legacy dist/mcp-server.cjs bundle should not exist"
  );
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.requireQueryReason"],
    undefined
  );
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.queryTimeoutMs"]?.default,
    15000
  );
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.queryTimeoutMs"]?.maximum,
    300000
  );
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.exportTimeoutMs"]?.default,
    120000
  );
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.exportTimeoutMs"]?.minimum,
    1000
  );
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.exportTimeoutMs"]?.maximum,
    1800000
  );
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.maxExportRows"]?.minimum,
    0
  );
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.maxExportMb"]?.default,
    100
  );
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.maxExportMb"]?.minimum,
    0
  );
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.maxQueriesPerMinute"]?.default,
    5
  );
  assert.equal(
    pkg.contributes?.configuration?.properties?.["dripdbMcp.dbSkillTable"]?.default,
    "_dripdb_mcp_skill"
  );
  assert.equal(
    Array.isArray(pkg.contributes?.commands) &&
      pkg.contributes.commands.some(
        (c) => c.command === "dripdbMcp.configure"
      ),
    true
  );
  assert.equal(
    Array.isArray(pkg.contributes?.commands) &&
      pkg.contributes.commands.some(
        (c) => c.command === "dripdbMcp.grantDripDbTrust"
      ),
    true
  );
  assert.equal(
    Array.isArray(pkg.contributes?.commands) &&
      pkg.contributes.commands.some((c) => c.command === "dripdbMcp.showLogs"),
    true
  );

  const rules = new Set(
    fs
      .readFileSync(path.join(rootDir, ".vscodeignore"), "utf8")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"))
  );

  assert.equal(rules.has("vitest.config.mts"), true);
  assert.equal(rules.has("coverage/**"), true);
  assert.equal(rules.has("tsconfig.webview.json"), true);
  assert.equal(rules.has("dist/config-panel.js"), false);
  assert.equal(rules.has("media/configPanel.css"), false);
  assert.equal(rules.has("dist/parquet-exporter.cjs"), false);
  assert.equal(rules.has("dist/parquet_wasm_bg.wasm"), false);
  assert.equal(rules.has("dist/extension.js"), false);
  assert.equal(rules.has("images/icon.png"), false);
});
