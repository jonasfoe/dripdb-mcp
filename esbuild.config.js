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

async function main() {
  if (watch) {
    const [extCtx, serverCtx, coreCtx] = await Promise.all([
      esbuild.context(extensionBuild),
      esbuild.context(mcpServerBuild),
      esbuild.context(coreBuild),
    ]);
    await Promise.all([extCtx.watch(), serverCtx.watch(), coreCtx.watch()]);
    console.log("Watching for changes...");
  } else {
    await Promise.all([
      esbuild.build(extensionBuild),
      esbuild.build(mcpServerBuild),
      esbuild.build(coreBuild),
    ]);
    console.log("Build complete.");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
