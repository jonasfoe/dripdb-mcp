# Changelog

All notable changes to **DripDB MCP — MySQL, MariaDB & PostgreSQL MCP Server** (`dripgrep.dripdb-mcp`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Initial extension & MCP server scaffolding:** Companion VS Code extension (`dripgrep.dripdb-mcp`) depending on `dripgrep.dripdb`, registering per-connection `McpStdioServerDefinition` entries via `vscode.lm.registerMcpServerDefinitionProvider`, push-only credential handoff (`receiveConnectionParams`), a **DripDB MCP** Explorer view with per-connection opt-in, presets (including **Dev Read/Write**), per-tool elicitation gates (`off`, `allow`, `confirm_before`, `review_results`, `confirm_and_review`, with `export_query` and `execute_write` capped against post-execution review), optional required `reason` query-purpose parameter (`dripdbMcp.requireQueryReason`), and a bundled pure-JS stdio MCP server (`dist/mcp-server.cjs`) supporting MySQL/MariaDB (`mysql2`) and PostgreSQL (`pg` + `pg-query-stream`) introspection and writes (`list_tables`, `describe_table`, `explain_query`, `run_query`, `export_query` with streaming `csv`, `tsv`, and lazy-loaded `parquet`, plus opt-in `execute_write` with `dry_run` rollback and single-statement enforcement).
