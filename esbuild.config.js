const fs = require("fs");
const path = require("path");
const esbuild = require("esbuild");

const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");

/** @type {import('esbuild').BuildOptions} */
const extensionBuild = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["vscode", "pg-native"],
  sourcemap: !production,
  minify: production,
};

/** @type {import('esbuild').BuildOptions} */
const parquetExporterBuild = {
  entryPoints: ["src/server/exporters/parquetExporter.ts"],
  bundle: true,
  outfile: "dist/parquet-exporter.cjs",
  platform: "node",
  format: "cjs",
  target: "node20",
  sourcemap: !production,
  minify: production,
};

/** @type {import('esbuild').BuildOptions} */
const coreBuild = {
  entryPoints: ["src/core.ts"],
  bundle: true,
  outfile: "dist/core.cjs",
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["pg-native"],
  sourcemap: !production,
  minify: production,
};

/** @type {import('esbuild').BuildOptions} */
const configPanelBuild = {
  entryPoints: ["src/webview/configPanel.ts"],
  bundle: true,
  outfile: "dist/config-panel.js",
  platform: "browser",
  format: "iife",
  target: "es2022",
  sourcemap: !production,
  minify: production,
};

function copyWasmAsset() {
  const src = path.join(
    __dirname,
    "node_modules",
    "parquet-wasm",
    "node",
    "parquet_wasm_bg.wasm"
  );
  const dst = path.join(__dirname, "dist", "parquet_wasm_bg.wasm");
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

async function main() {
  if (watch) {
    const [extCtx, parquetCtx, coreCtx, panelCtx] = await Promise.all([
      esbuild.context(extensionBuild),
      esbuild.context(parquetExporterBuild),
      esbuild.context(coreBuild),
      esbuild.context(configPanelBuild),
    ]);
    copyWasmAsset();
    await Promise.all([
      extCtx.watch(),
      parquetCtx.watch(),
      coreCtx.watch(),
      panelCtx.watch(),
    ]);
    console.log("Watching for changes...");
  } else {
    await Promise.all([
      esbuild.build(extensionBuild),
      esbuild.build(parquetExporterBuild),
      esbuild.build(coreBuild),
      esbuild.build(configPanelBuild),
    ]);
    copyWasmAsset();
    console.log("Build complete.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
