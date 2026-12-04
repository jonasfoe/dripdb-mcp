# Changelog

All notable changes to **DripDB MCP — MySQL, MariaDB & PostgreSQL MCP Server** (`dripgrep.dripdb-mcp`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Forwarded DripDB TLS certificate pinning:** Forwards `sslCertFingerprint256` (`DRIPDB_MCP_SSL_CERT_SHA256`) during trusted credential handoff and enforces pre-auth SHA-256 certificate pin verification in both `mysql2` (pooled and isolated script connections) and `pg`.
- **Initial extension & MCP server scaffolding:** Companion VS Code extension (`dripgrep.dripdb-mcp`) depending on `dripgrep.dripdb`, registering per-connection `McpStdioServerDefinition` entries via `vscode.lm.registerMcpServerDefinitionProvider` with startup cache refresh and push-only credential handoff (`receiveConnectionParams`) injected non-interactively via child `env` only (never `argv` or disk); a **DripDB MCP — Server Configuration** panel + status bar indicator with per-connection opt-in, presets (including **Dev Read/Write**), human-only connection testing, per-tool elicitation gates (`off`, `allow`, `confirm_before`, `review_results`, `confirm_and_review`, formatted with Markdown SQL fences/tables and extended elicitation timeout so open review prompts never hit the default 60s MCP request timeout, with `export_query` and `execute_write` capped against post-execution review), per-connection per-tool required `reason` and rate-limit inclusion toggles (`dripdbMcp.requireQueryReason` / `dripdbMcp.maxQueriesPerMinute` applied per connection with schema/explain excluded by default), one-click DripDB trust repair (`dripdbMcp.grantDripDbTrust`), diagnostic output log (`dripdbMcp.showLogs`), a bundled SQL workflow Agent Skill (`chatSkills`), MCP-native server instructions detecting the exact backend flavor/version (`MySQL`, `MariaDB`, `PostgreSQL`) plus opt-in DB-sourced skill loading (`dripdbMcp.dbSkillTable` / `dripdb://<id>/skill`), and a bundled pure-JS stdio MCP server (`dist/mcp-server.cjs`) supporting MySQL/MariaDB (`mysql2`) and PostgreSQL (`pg` + `pg-query-stream`) introspection and writes (`list_tables`, `describe_table`, `explain_query`, `run_query`, `export_query` with streaming `csv`, `tsv`, and lazy-loaded `parquet`, opt-in single-statement `execute_write` with `dry_run` rollback, plus opt-in multi-statement `execute_script` isolated from the read-only pool).

### Changed
- **Hardened TLS defaults (`require` default + hostname check):** Unset `DRIPDB_MCP_SSL` now defaults fail-secure to `"require"` (instead of `"disable"`), unrecognized SSL modes or malformed `DRIPDB_MCP_SSL_CERT_SHA256` values fail startup fast, and MySQL `"require"` mode enforces hostname identity verification (`verifyIdentity: true`, TLS 1.2+).
