# Contributing to DripDB MCP

Thanks for your interest in contributing to **DripDB MCP** (`dripgrep.dripdb-mcp`).

## AI-Assisted Contributions

This extension is built using an **AI-native workflow**. AI-assisted pull requests and issues are explicitly welcome.

The engineering bar is the same regardless of how a change was authored:

- **Keep changes focused:** One logical improvement or fix per PR.
- **Verify locally:** Run typecheck, build, and tests before opening a PR.
- **Own what you submit:** Be ready to explain what changed, why it works, and what was tested.

If you prefer software developed strictly without AI assistance, this probably isn't the project for you — no hard feelings.

## Local Development

**Prerequisites:** Node.js 20+ (tested on Node 22 LTS), npm

```bash
npm install
npm run typecheck
npm run build
npm test
```

## Security & Architecture Invariants

1. **No credentials on disk or CLI `argv`:** Keep passwords in DripDB's VS Code `SecretStorage` and deliver them only via push handoff into child process `env` inside `resolveMcpServerDefinition`.
2. **Per-connection opt-in:** Never silently expose saved DripDB connections to AI agents without explicit user opt-in.
3. **Strict `stdout` hygiene in `dist/mcp-server.cjs`:** Reserve `stdout` exclusively for MCP JSON-RPC frames; write all logs to `stderr`.
4. **Database-layer read-only enforcement:** Enforce `multipleStatements: false`, `READ ONLY` session/transaction modes, server-side timeouts backed by query cancellation (`KILL QUERY` / `pg_cancel_backend`), concurrency/rate limits, and workspace-bounded export paths.
5. **Changelog hygiene:** Add a concise user-facing bullet under `## [Unreleased]` in `CHANGELOG.md` for features or bug fixes (skip for CI/docs/test-only changes).
