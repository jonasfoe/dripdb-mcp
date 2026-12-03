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
  external: ["vscode"],
  sourcemap: !production,
  minify: production,
};

/** @type {import('esbuild').BuildOptions} */
const mcpServerBuild = {
  entryPoints: ["src/server/main.ts"],
  bundle: true,
  outfile: "dist/mcp-server.cjs",
  platform: "node",
  format: "cjs",
  target: "node20",
  external: ["pg-native"],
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
    const [extCtx, serverCtx, parquetCtx, coreCtx] = await Promise.all([
      esbuild.context(extensionBuild),
      esbuild.context(mcpServerBuild),
      esbuild.context(parquetExporterBuild),
      esbuild.context(coreBuild),
    ]);
    copyWasmAsset();
    await Promise.all([
      extCtx.watch(),
      serverCtx.watch(),
      parquetCtx.watch(),
      coreCtx.watch(),
    ]);
    console.log("Watching for changes...");
  } else {
    await Promise.all([
      esbuild.build(extensionBuild),
      esbuild.build(mcpServerBuild),
      esbuild.build(parquetExporterBuild),
      esbuild.build(coreBuild),
    ]);
    copyWasmAsset();
    console.log("Build complete.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
