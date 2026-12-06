<div align="center">
  <img src="images/icon.png" alt="DripDB MCP logo" width="80" />
  <h1>DripDB MCP — MySQL, MariaDB &amp; PostgreSQL MCP Server (<code>dripgrep.dripdb-mcp</code>)</h1>
  <p>
    Expose saved <a href="https://github.com/jonasfoe/dripgrep-vscode-db">DripDB</a> MySQL, MariaDB, and PostgreSQL connections to VS Code Copilot &amp; MCP agents — read-only by default, per-tool approval gates, and typed Parquet exports.
  </p>
  <p>
    <strong>Secure &amp; zero-dependency by design:</strong> pure JS + lazy WASM with no Python, Docker, or external DB binaries, no telemetry, passwords stay in VS Code <code>SecretStorage</code> (never in <code>mcp.json</code>), and every connection &amp; tool has granular per-tool approval gates.
  </p>
  <p>
    <a href="#tools--guardrails"><img src="https://img.shields.io/badge/MySQL_%2F_MariaDB-4479A1?style=flat-square" alt="MySQL and MariaDB" /></a>
    <a href="#tools--guardrails"><img src="https://img.shields.io/badge/PostgreSQL-4169E1?style=flat-square" alt="PostgreSQL" /></a>
    <a href="#why-dripdb-mcp"><img src="https://img.shields.io/badge/MCP_Server-10B981?style=flat-square" alt="MCP Server" /></a>
    <a href="#tools--guardrails"><img src="https://img.shields.io/badge/Parquet_Export-50ABF1?style=flat-square" alt="Apache Parquet Export" /></a>
    <a href="https://marketplace.visualstudio.com/items?itemName=dripgrep.dripdb"><img src="https://img.shields.io/badge/DripDB_Companion-EA580C?style=flat-square" alt="DripDB Companion" /></a>
    <a href="#ai-native-development"><img src="https://img.shields.io/badge/development-AI--native-06B6D4?style=flat-square" alt="AI-Native Development" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-0F172A?style=flat-square" alt="MIT License" /></a>
  </p>
</div>

<!-- Placeholder hero screenshot; replace images/screenshot_dripdb_mcp.png in-place with a final cropped showcase capture if desired -->
<p align="center">
  <img src="images/screenshot_dripdb_mcp.png" alt="DripDB MCP Server Configuration panel in VS Code" width="860" />
  <br />
  <sub><em><strong>DripDB MCP — Server Configuration</strong> panel showing per-connection opt-in, presets, human-only connection test, per-tool elicitation gates, <code>Require Reason</code> &amp; <code>Rate Limited</code> toggles, and DB-stored init skills.</em></sub>
</p>

## Why DripDB MCP?

- **VS Code `SecretStorage` — never plaintext `mcp.json` or child `env`:** Reuses connections stored in **[DripDB](https://github.com/jonasfoe/dripgrep-vscode-db)** via push-only trusted-recipient credential handoff (`dripgrepDb.trustedCredentialExtensions`). Each opted-in database is served directly from an Extension-Host loopback endpoint (`http://127.0.0.1:<ephemeral>/mcp/<id>` via `McpHttpServerDefinition`) secured with a per-connection 256-bit Bearer token plus strict `Host` and no-`Origin` checks — so database passwords stay strictly in Extension Host memory, never enter child process `env` or `argv`, stay compatible with `chat.agent.sandbox.mcpServers: true`, and execute 100% workspace-side under Remote SSH / WSL. Forwards DripDB's TLS policy (`require` strict CA + hostname verification by default, or `pin-cert` SHA-256 certificate pinning enforced pre-auth before credentials are sent).
- **Full granular per-connection, per-tool permissions:** Nothing is exposed until you opt in. Configure every tool (`list_tables`, `describe_table`, `explain_query`, `run_query`, `export_query`, and opt-in `execute_write` / `execute_script`) in one matrix with hard server-side MCP `elicitInput` gates (`Off`, `Allow`, `Confirm before`, `Review results`, `Confirm + Review` — failing closed if the client lacks elicitation), independent `Require Reason` toggles, and per-tool `Rate Limited` toggles. Confirmation and `review_results` dialogs render clean fenced ```` ```sql ```` blocks, bold metadata, and adaptive Markdown preview tables (vertical `Column | Value` cards for single-row results, horizontal tables for multi-row results); DB `queryTimeoutMs` applies strictly to database execution while open manual review/confirmation prompts stay open (24h cap, overriding the MCP SDK's 60s request timeout) until you respond or cancel. `export_query` writes only to an allowlisted directory, while `execute_write` (single-statement + `dry_run`) and `execute_script` (multi-statement, isolated off the read-only pool) are `Off` by default with `defaultApprove: false`.
- **Zero external runtimes or native binaries:** Universal pure-JS `.vsix` running directly inside VS Code's Extension Host — no child MCP runtimes, Python, `uv`/`npx`, Docker, or system ODBC/database binaries required. Parquet export (`apache-arrow` + `parquet-wasm`) loads lazily on demand in an isolated `worker_threads` worker (with `env: {}`, zero DB credentials) only when Parquet is requested.
- **Exact backend awareness, gate-aware guidance & DB/user context:** Auto-detects the exact backend engine and version on startup (`MySQL`, `MariaDB`, or `PostgreSQL`) for dynamic MCP `instructions` alongside each tool's active gate policy and read-only/single-statement rules, optionally loads domain guidance from a designated DB table or view (`_dripdb_mcp_skill`), and lets you append per-connection user notes (`Scope: Workspace` or `Scope: User`) — surfaced cleanly in `instructions` and the `dripdb://<connectionId>/skill` MCP resource.

## Getting Started

1. **Install the extensions** — Install **[DripDB](https://marketplace.visualstudio.com/items?itemName=dripgrep.dripdb)** (`dripgrep.dripdb`) and **DripDB MCP** (`dripgrep.dripdb-mcp`).
2. **Add a connection once in DripDB** — Open **Explorer → DripDB Connections → `+`** (or run **DripDB: Add Database Connection**) to save a MySQL, MariaDB, or PostgreSQL connection in VS Code `SecretStorage`.
3. **Configure exposure & gates** — Click **`DripDB MCP`** in the bottom-right status bar (or run **DripDB MCP: Configure MCP Servers**) to open the configuration panel:
   - Toggle connections on/off, choose **Scope: Workspace** (default, per folder) or **Scope: User (All)** (persists exposure and tool policies across fresh workspaces), pick a preset, or set each tool's **Gate Policy**, **Require Reason**, and **Rate Limited** flags per connection.
   - Open **Limits & Context** on a connection card to override server-load limits (`maxQueriesPerMinute` with `0 = unlimited`, `maxConcurrentQueries`, `queryTimeoutMs`), toggle **Load DB-stored skill/context table on MCP init** (default `_dripdb_mcp_skill` + **Copy Example SQL**), or save **User-provided connection notes**.
   - Use **Test Connection** to verify connectivity without spending LLM turns, and **Allow DripDB MCP in DripDB** if credential handoff is declined.
4. **Use in Copilot Chat** — Open Copilot Chat → **Tools** (`Configure Tools`) and enable the `DripDB: <name>` server(s). Use **Output Log** (`DripDB MCP: Show Output Log`) or **Reset MCP Cache** if a server fails to start.

## Tools & Guardrails

| Tool | Default Gate | Scope & Guardrails |
| --- | --- | --- |
| **`list_tables`** | `Allow` (`Rate Limited: Off`) | Lists tables/views and estimated row counts (`readOnlyHint: true`). |
| **`describe_table`** | `Allow` (`Rate Limited: Off`) | Inspects columns, types, nullability, and keys/indexes (`readOnlyHint: true`). |
| **`explain_query`** | `Allow` (`Rate Limited: Off`) | Runs `EXPLAIN` on query plans without returning table rows (`readOnlyHint: true`). |
| **`run_query`** | `Confirm before` (`Reason` & `Rate Limited: On`) | Single-statement `READ ONLY` preview capped by `maxPreviewRows`, `maxPayloadBytes`, and `maxCellBytes`. Supports `review_results` preview gating. |
| **`export_query`** | `Confirm before` (`Reason` & `Rate Limited: On`) | Streams `csv` (default), `tsv`, or lazy-loaded typed `parquet` (for compatible local pipelines like DuckDB, Polars, Arrow Python/R, or **DripView**) as a flat basename directly into the dedicated `dripdbMcp.exportDirectory` drop-box (workspace root `"."` disallowed; move files out via sandboxed workspace tools if needed), returning only path, size, schema, row count, and a 5-row sample. Reserved for genuine local file exports (not bypassing `run_query` row caps). Supports `overwrite` (default `false`, fail-fast precheck) and `write_sql` (`<outputPath>.sql` sidecar), plus full `review_results` / `confirm_and_review` gating via RAM → AES-256-GCM encrypted staging before reveal. |
| **`execute_write`** | `Off` *(opt-in)* | Single-statement write/DDL with `dry_run=true` rollback (rejects non-transactional MySQL/MariaDB DDL), `defaultApprove: false`, and automatic reset back to `transaction_read_only = 1`. |
| **`execute_script`** | `Off` *(omitted from all presets)* | Unrestricted multi-statement SQL script (DDL/DML/temp tables) running outside the read-only pool on an isolated `multipleStatements: true` MySQL/MariaDB connection or discarded PostgreSQL session, with `defaultApprove: false`. |

### Architecture

```text
DripDB (SecretStorage)
  └─ push-only deliverCredentials (in-memory) ──▶ DripDB MCP Extension Host (McpHttpServerDefinition)
                                                      └─ 127.0.0.1 Streamable HTTP + 256-bit Bearer token (no passwords in env/argv)
                                                           ├─ list_tables / describe_table / explain_query
                                                           ├─ run_query (READ ONLY, row & byte capped preview)
                                                           ├─ export_query (allowlisted CSV / TSV / worker_threads Parquet)
                                                           └─ execute_write / execute_script (opt-in, defaultApprove: false)
```

### Guardrails & Recommended Copilot Sandbox

- **DB-layer read-only enforcement:** Prefer a dedicated `SELECT`-only database account for read-only workflows. Read queries enforce `multipleStatements: false`, `SET SESSION transaction_read_only = 1` + `START TRANSACTION READ ONLY` (MySQL/MariaDB), and `BEGIN TRANSACTION READ ONLY` (PostgreSQL).
- **Timeouts & cancellation:** Enforces `max_execution_time` (MySQL), `max_statement_time` (MariaDB), and `statement_timeout` (PostgreSQL), backed by client-side `KILL QUERY` / `pg_cancel_backend` on a spare pool connection.
- **Per-connection rate, concurrency & export limits:** `maxConcurrentQueries`, `maxQueriesPerMinute` (`0` = unlimited), `queryTimeoutMs`, `maxExportRows` (`0` = unlimited), and `maxExportMb` (`0` = unlimited) can all be overridden per exposed connection (inside **Limits & Context**), with per-tool rate-limit checkboxes so schema/explain calls don't burn query budget by default.
- **Copilot sandbox + hooks:** Keep Copilot's MCP sandbox enabled in User `settings.json` — it isolates third-party stdio MCPs while DripDB MCP serves over Extension-Host loopback HTTP so DB passwords stay out of the sandbox. Optionally pair with a Copilot `preToolUse` hook (`.github/hooks/*.json` or `~/.copilot/hooks/*.json`) for client-side SQL filtering:
  ```json
  {
    "chat.agent.sandbox.mcpServers": true
  }
  ```

## Drip Ecosystem

Each tool works standalone and integrates seamlessly when installed together (`code --install-extension dripgrep.<id>`):

| Project | Role | Links |
| --- | --- | --- |
| **DripDB MCP** *(this extension)* | Secure MySQL, MariaDB & PostgreSQL MCP server (`dripgrep.dripdb-mcp`) | [GitHub](https://github.com/jonasfoe/dripdb-mcp) |
| **DripDB** *(required dependency)* | MySQL, MariaDB & PostgreSQL connection provider (`dripgrep.dripdb`) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=dripgrep.dripdb) · [Open VSX](https://open-vsx.org/extension/dripgrep/dripdb) · [GitHub](https://github.com/jonasfoe/dripgrep-vscode-db) |
| **DripGrep** | `Ctrl+Shift+F`-style Data Search sidebar (`dripgrep.dripgrep`) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=dripgrep.dripgrep) · [Open VSX](https://open-vsx.org/extension/dripgrep/dripgrep) · [GitHub](https://github.com/jonasfoe/dripgrep-vscode) |
| **DripView** | DuckDB, Parquet, Arrow, SQLite, Excel & CSV/TSV viewer + `@dripview` AI (`dripgrep.dripview`) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=dripgrep.dripview) · [Open VSX](https://open-vsx.org/extension/dripgrep/dripview) · [GitHub](https://github.com/jonasfoe/dripview) |
| **`dripgrep` CLI** | Standalone Rust CLI & Python (`uvx dripgrep`) search engine | [GitHub](https://github.com/jonasfoe/dripgrep) |

## Settings

- `dripdbMcp.queryTimeoutMs` (default `15000`) — Default query execution timeout in milliseconds (overridable per connection).
- `dripdbMcp.maxPreviewRows` (default `100`) — Max rows returned inline by `run_query`.
- `dripdbMcp.maxPayloadBytes` (default `65536`) — Max inline UTF-8 payload bytes for `run_query`.
- `dripdbMcp.maxCellBytes` (default `4096`) — Max UTF-8 bytes per cell in `run_query`.
- `dripdbMcp.maxExportRows` (default `1000000`) — Default max rows written by `export_query` (`0` = unlimited; overridable per connection).
- `dripdbMcp.maxExportMb` (default `100`) — Default approximate raw data volume budget in megabytes (MB) for `export_query` across CSV, TSV, and Parquet (`0` = unlimited; overridable per connection).
- `dripdbMcp.exportStageRamMb` (default `100`, max `2048`) — Maximum in-RAM buffer size in megabytes (MB) for review-gated `export_query` results before spilling to encrypted disk staging (`0` = always spill directly to encrypted disk).
- `dripdbMcp.maxConcurrentQueries` (default `2`) — Default max concurrent queries per exposed connection (overridable per connection).
- `dripdbMcp.maxQueriesPerMinute` (default `5`) — Default rate limit per exposed connection (`0` = unlimited; overridable per connection and toggleable per tool in **DripDB MCP: Configure MCP Servers**).
- `dripdbMcp.exportDirectory` (default `".dripdb-exports"`) — Dedicated drop-box directory for flat `export_query` output files (workspace root `"."` and ancestors are disallowed and fall back to `".dripdb-exports"`).
- `dripdbMcp.dbSkillTable` (default `"_dripdb_mcp_skill"`) — Default table/view queried on MCP startup when DB-sourced skill loading is enabled for a connection.

## Development & Testing

```bash
npm install
npm run typecheck
npm run build
npm test
```

To run the optional live MySQL, MariaDB, or PostgreSQL integration tests (e.g., against Chinook):

```bash
DRIPDB_MCP_TEST_MYSQL_HOST=127.0.0.1 DRIPDB_MCP_TEST_MYSQL_DB=chinook DRIPDB_MCP_TEST_MYSQL_USER=test DRIPDB_MCP_TEST_MYSQL_PASSWORD=test npm test
DRIPDB_MCP_TEST_PG_HOST=127.0.0.1 DRIPDB_MCP_TEST_PG_DB=chinook DRIPDB_MCP_TEST_PG_USER=test DRIPDB_MCP_TEST_PG_PASSWORD=test npm test
```

## AI-Native Development

This project is built using an **AI-native workflow**: AI coding agents write a large share of the implementation, while architecture, design decisions, review, and automated verification are human-directed. Every change is still expected to meet normal engineering standards — clean architecture, strict typing, tests, and real verification against actual databases.

**Contributions:** AI-assisted PRs and issues are explicitly welcome (see [CONTRIBUTING.md](CONTRIBUTING.md)). The bar is the same regardless of how the code was written: keep changes focused, make sure tests and checks pass, and be able to explain and stand behind what you submit.

If you prefer software developed strictly without AI assistance, this probably isn't the project for you — no hard feelings.

## Acknowledgments & Licenses

- **[@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk)** — Official Model Context Protocol TypeScript SDK (`MIT`).
- **[mysql2](https://github.com/sidorares/node-mysql2)** — Pure-JS MySQL & MariaDB client driver for Node.js (`MIT`).
- **[node-postgres (`pg`)](https://github.com/brianc/node-postgres)** & **[pg-query-stream](https://github.com/brianc/node-postgres)** — Pure-JS PostgreSQL client & streaming query cursor (`MIT`).
- **[Apache Arrow®](https://arrow.apache.org/)** & **[parquet-wasm](https://github.com/kylebarron/parquet-wasm)** — Lazy-loaded columnar Parquet writer (`Apache-2.0` / `MIT`).
- **[DripDB](https://github.com/jonasfoe/dripgrep-vscode-db)**, **[DripGrep](https://github.com/jonasfoe/dripgrep-vscode)** & **[DripView](https://github.com/jonasfoe/dripview)** — Companion database store, search, and viewer extensions.

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
