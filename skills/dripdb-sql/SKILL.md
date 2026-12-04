---
name: dripdb-sql
description: Workflow and SQL guardrails for exploring, querying, exporting, and safely modifying MySQL, MariaDB, and PostgreSQL databases exposed through DripDB MCP. Use whenever answering questions about live database schemas/data or invoking DripDB MCP tools (list_tables, describe_table, explain_query, run_query, export_query, execute_write, execute_script).
---

# DripDB MCP Database Workflow

Use this workflow when working with MySQL, MariaDB, or PostgreSQL databases exposed via DripDB MCP:

## 1. Check Database-Specific Resources First
- Each DripDB MCP connection provides runtime `instructions` summarizing enabled tools, row/byte limits, and any database-specific domain guidance loaded on startup.
- If the server exposes a `dripdb://<connectionId>/skill` Markdown resource, read it before writing queries to pick up naming conventions, canonical join keys, metric definitions, or table caveats maintained by the database owner.

## 2. Schema-First Exploration Order
1. **`list_tables`** — discover exact table/view names, schemas, and approximate row counts before writing SQL.
2. **`describe_table`** — inspect exact column names, types, nullability, and primary/indexed keys.
3. **`explain_query`** — check query plans (`EXPLAIN`) before running complex joins, wide scans, or aggregations on large tables.
4. **`run_query`** — fetch bounded previews. Always include explicit column lists (avoid `SELECT *` on wide tables) and explicit `LIMIT`.

## 3. Dialect Conventions
- **MySQL & MariaDB:** Use backticks (`` `schema`.`table` ``), standard `LIMIT n`, and note MariaDB metadata nuances (e.g. `JSON` aliased to `LONGTEXT`, `UUID`/`INET6` types). Do not emit optimizer hints specific to Oracle/Postgres.
- **PostgreSQL:** Use double quotes (`"schema"."table"`) when identifiers need quoting, qualify non-`public` schemas explicitly, and cast custom/enum/network/UUID columns explicitly when filtering or formatting.

## 4. Handling Large Result Sets (`export_query`)
- Inline `run_query` responses are strictly capped (`maxPreviewRows` / `maxPayloadBytes`). Never loop dozens of high-offset `run_query` calls to dump thousands of rows into chat context.
- Instead, call **`export_query`** with **`format: "parquet"`** (recommended) or `"csv"` / `"tsv"` using a clean relative filename (e.g., `analysis/orders_2025.parquet`).
- Parquet preserves exact column types (`BIGINT`, `DECIMAL`, `DATE`/`TIMESTAMP`, binary) so the exported file can be opened directly in **DripView**, searched with **DripGrep**, or queried locally via DuckDB / Polars / Python without bloating LLM context.

## 5. Supplying `reason` and Running Writes Safely
- When `reason` is required, keep it concise and specific (e.g., `"Check indexed columns on invoices before joining customers"` or `"Export monthly revenue summary to Parquet for offline aggregation"`).
- **`execute_write` is disabled by default.** When explicitly enabled for development workflows:
  1. Run with **`dry_run: true`** first whenever transactional rollback applies (note: non-transactional DDL on MySQL/MariaDB is rejected under `dry_run`).
  2. Never combine multiple statements (semicolon-chaining is blocked).
  3. Respect interactive confirmation prompts cleanly; do not retry declined approvals automatically with identical arguments.
- **`execute_script` is disabled by default (across all presets).** When explicitly enabled for local multi-statement/temp-table/DDL workflows, pass the full script intentionally and respect confirmation prompts.
