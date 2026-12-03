<div align="center">
  <img src="images/icon.png" alt="DripDB MCP logo" width="80" />
  <h1>DripDB MCP — MySQL, MariaDB &amp; PostgreSQL MCP Server (<code>dripgrep.dripdb-mcp</code>)</h1>
  <p>
    Universal, pure-JS Model Context Protocol (MCP) server extension for VS Code Copilot, reusing <a href="https://github.com/jonasfoe/dripgrep-vscode-db">DripDB</a> connections with zero native binary dependencies.
  </p>
  <p>
    <a href="#features"><img src="https://img.shields.io/badge/MySQL_%2F_MariaDB-4479A1?style=flat-square" alt="MySQL and MariaDB" /></a>
    <a href="#features"><img src="https://img.shields.io/badge/PostgreSQL-4169E1?style=flat-square" alt="PostgreSQL" /></a>
    <a href="#architecture"><img src="https://img.shields.io/badge/DripDB_Companion-EA580C?style=flat-square" alt="DripDB Companion" /></a>
    <a href="#ai-native-development"><img src="https://img.shields.io/badge/development-AI--native-06B6D4?style=flat-square" alt="AI-Native Development" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0F172A?style=flat-square" alt="MIT License" /></a>
  </p>
</div>

## Overview

**DripDB MCP** pairs with **[DripDB](https://github.com/jonasfoe/dripgrep-vscode-db)** (`extensionDependencies: ["dripgrep.dripdb"]`) to expose explicitly opted-in MySQL, MariaDB, and PostgreSQL connections to VS Code Copilot and MCP-compatible agents:

- **No duplicate credential setup:** Add connections once in DripDB (`SecretStorage`); opt individual connections in/out and configure per-tool policies in the **DripDB MCP** Explorer view (or **DripDB MCP: Select Connections to Expose**).
- **Per-connection isolation:** Registers one `McpStdioServerDefinition` per opted-in database and pushes credentials non-interactively in `resolveMcpServerDefinition` via child `env` only (never `argv` or disk).
- **Per-tool MCP elicitation gates & `reason` requirement:** Every tool (`list_tables`, `describe_table`, `explain_query`, `run_query`, `export_query`, and opt-in `execute_write`) can be configured per connection using hard server-side MCP `elicitInput` gates (`off`, `allow`, `confirm_before`, `review_results`, `confirm_and_review` — with `export_query` and `execute_write` capped against post-execution review) plus an optional required `reason` field describing query purpose. Fails closed if the MCP client does not support elicitation.
- **Read-only by default with opt-in writes:** `execute_write` is `off` by default (never registered unless explicitly enabled per connection or via the **Dev Read/Write** preset), enforces single-statement SQL, defaults its confirmation checkbox to `false`, and supports `dry_run=true` rollback previews.
- **Universal `.vsix`:** Pure-JS runtime (`@modelcontextprotocol/sdk`, `mysql2`, `pg`) bundled into `dist/extension.js` and `dist/mcp-server.cjs`, running on VS Code's built-in Node runtime (`ELECTRON_RUN_AS_NODE=1`) or `node`.

## Architecture

```text
DripDB (SecretStorage)
  └─ push-only deliverCredentials ──▶ DripDB MCP Extension Host (resolveMcpServerDefinition)
                                        └─ stdio + env ──▶ dist/mcp-server.cjs (per opted-in DB)
                                                             ├─ list_tables / describe_table / explain_query
                                                             ├─ run_query (row & byte capped preview)
                                                             └─ export_query (allowlisted workspace dumps)
```

## Features & Tools

- **`list_tables`**: Lists tables/views and estimated row counts (`readOnlyHint: true`).
- **`describe_table`**: Inspects column names, data types, nullability, and key/index hints (`readOnlyHint: true`).
- **`explain_query`**: Runs `EXPLAIN` for query plan inspection before executing expensive queries (`readOnlyHint: true`).
- **`run_query`**: Executes read-only SQL previews with hard row/byte caps (`maxPreviewRows`, `maxPayloadBytes`, `maxCellBytes`) and `truncated` metadata.
- **`export_query`**: Streams query results into an allowlisted workspace folder (`dripdbMcp.exportDirectory`), returning only the file path, schema, row count, and a 5-row sample. Supports `csv` (default), `tsv`, and lazy-loaded `parquet` (`apache-arrow` + `parquet-wasm`, loaded on demand only when Parquet is requested) so exported `.parquet` dumps open in one click in **DripView**, are searchable by **DripGrep**, and preserve exact database types for **DuckDB** MCP / Polars / R workflows.
- **`execute_write` *(off by default)*:** Opt-in single-statement write/DDL tool for dev workflows, annotated `destructiveHint: true`, supporting `dry_run=true` transactional rollback (blocked on non-transactional MySQL/MariaDB DDL), defaulting its elicitation approval checkbox to `false`, and resetting pooled MySQL/MariaDB connections back to `transaction_read_only = 1` afterward.

### Guardrails

- **DB-layer read-only enforcement:** Use a dedicated `SELECT`-only database user. The server enforces `multipleStatements: false`, `SET SESSION transaction_read_only = 1` + `START TRANSACTION READ ONLY` (MySQL/MariaDB), and `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY` + `BEGIN TRANSACTION READ ONLY` (PostgreSQL).
- **Timeouts & cancellation:** Server-side execution limits (`max_execution_time` on MySQL, `max_statement_time` on MariaDB, `statement_timeout` on PostgreSQL) paired with client-side `KILL QUERY` / `pg_cancel_backend` on a spare pool connection.
- **Concurrency & rate limits:** Configurable `maxConcurrentQueries` and `maxQueriesPerMinute` token bucket per server process.

## Getting Started

1. Install **DripDB** (`dripgrep.dripdb`) and **DripDB MCP** (`dripgrep.dripdb-mcp`).
2. Add a read-only database connection in DripDB (**DripDB: Add Database Connection** or **DripDB MCP: Add Database Connection (via DripDB)**).
3. Run **DripDB MCP: Select Connections to Expose** from the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) and check the databases you want Copilot to access.

### Recommended Copilot Permissions & Sandbox

- Enable Copilot's built-in MCP server sandbox in User `settings.json`:
  ```json
  {
    "chat.agent.sandbox.mcpServers": true
  }
  ```
- **Per-tool elicitation gates (`DripDB MCP` Explorer view):** Even under Assisted Permissions, setting a tool to `confirm_before`, `review_results` (executes read-only and previews rows before sharing with the LLM), or `confirm_and_review` forces a native VS Code confirmation dialog (`elicitInput`), failing closed if unsupported. `export_query` only allows `off`, `allow`, or `confirm_before` so files are never written before approval.
- Pair with a Copilot `preToolUse` hook (`.github/hooks/*.json` or `~/.copilot/hooks/*.json`) if you also want client-side tool-argument filtering.

## Settings

- `dripdbMcp.nodeRuntime` (default `"auto"`) — `"auto"` (`process.execPath` + `ELECTRON_RUN_AS_NODE=1`), `"node"`, or `"custom"`.
- `dripdbMcp.customNodePath` (default `""`) — Custom Node.js executable path when `nodeRuntime` is `"custom"`.
- `dripdbMcp.requireQueryReason` (default `true`) — Default for new connections: require agents to supply a `reason` explaining query purpose (toggleable per connection in the **DripDB MCP** view).
- `dripdbMcp.queryTimeoutMs` (default `15000`) — Query execution timeout in milliseconds.
- `dripdbMcp.maxPreviewRows` (default `100`) — Max rows returned inline by `run_query`.
- `dripdbMcp.maxPayloadBytes` (default `65536`) — Max inline UTF-8 payload bytes for `run_query`.
- `dripdbMcp.maxCellBytes` (default `4096`) — Max UTF-8 bytes per cell in `run_query`.
- `dripdbMcp.maxExportRows` (default `1000000`) — Max rows written by `export_query`.
- `dripdbMcp.maxConcurrentQueries` (default `2`) — Max concurrent queries per MCP server process.
- `dripdbMcp.maxQueriesPerMinute` (default `60`) — Rate limit per MCP server process.
- `dripdbMcp.exportDirectory` (default `".dripdb-exports"`) — Allowlisted directory for `export_query` output files.

## Development & Testing

```bash
npm install
npm run typecheck
npm run build
npm test
```

## AI-Native Development

This project is built using an **AI-native workflow**: AI coding agents write a large share of the implementation, while architecture, design decisions, review, and automated verification are human-directed. Every change is still expected to meet normal engineering standards — clean architecture, strict typing, tests, and real verification against actual databases.

**Contributions:** AI-assisted PRs and issues are explicitly welcome (see [CONTRIBUTING.md](CONTRIBUTING.md)). The bar is the same regardless of how the code was written: keep changes focused, make sure tests and checks pass, and be able to explain and stand behind what you submit.

If you prefer software developed strictly without AI assistance, this probably isn't the project for you — no hard feelings.

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
