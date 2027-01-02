# Changelog

All notable changes to **DripDB MCP — MySQL, MariaDB & PostgreSQL MCP Server** (`dripgrep.dripdb-mcp`) will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Server-level MySQL connections (blank default database):** MySQL/MariaDB connections without a default database can now be exposed directly via DripDB MCP; `list_tables` discovers `accessibleSchemas` without requiring a default schema, `describe_table` accepts `schema` or `schema.table`, and guidance prompts instruct callers to qualify table names.
- **Distinct multi-schema MCP identities:** Exposing sibling schemas/databases from DripDB preserves each entry's compound connection ID (`dripdb://<id>/skill`) and display name (`<connection> / <database>`) in MCP prompts and tool descriptions.
- **Foreign keys & view definitions in `describe_table`:** `describe_table` now also returns `foreignKeys` and `viewDefinition` (for views and materialized views) on both MySQL/MariaDB and PostgreSQL, degrading gracefully when optional metadata queries lack privileges.

## [0.1.5] - 2027-01-01

### Fixed
- **Read-only & `dry_run` SQL guardrail bypasses:** Rejected data-modifying CTEs, CTE-prefixed DML, `EXPLAIN ANALYZE` wrapping mutating CTEs, dangerous server-side file/admin functions (`pg_read_file`, `pg_read_binary_file`, `pg_ls_dir`, `pg_stat_file`, `lo_import`, `lo_export`, `pg_terminate_backend`, `pg_cancel_backend`, `pg_reload_conf`, `pg_rotate_logfile`, `dblink*`, and MySQL `LOAD_FILE`), and PostgreSQL `SELECT ... INTO` in read-only paths (and classified `SELECT ... INTO` as DDL). Also rejected non-transactional PostgreSQL statements (`CREATE`/`DROP`/`ALTER SUBSCRIPTION`, `ALTER DATABASE`, leading `SELECT`, and side-effecting function calls like `setval`, `pg_terminate_backend`, and `lo_export`) in `dry_run` mode.
- **Symlinked export directory escape:** Rejected `.dripdb-exports` default directories (and export roots) that are symlinks pointing to the workspace root, an ancestor, or outside the expected directory boundary instead of silently returning the symlinked target.
- **Preserved existing files on failed `overwrite: false` exports:** Avoided deleting pre-existing CSV/TSV or Parquet files when aborting an unstaged export that never created the file (such as after an `EEXIST` failure).
- **HTTP MCP session cap & duplicate `Host` header hardening:** Reserved per-route session slots synchronously across concurrent `initialize` requests so `maxSessionsPerRoute` cannot be exceeded under concurrency, and rejected HTTP requests with duplicate `Host` headers with `400`.

## [0.1.4] - 2026-12-30

### Fixed
- **Idle pool eviction, TCP keepalive & bounded session setup:** Enabled idle connection eviction (`maxIdle` / `idleTimeout`), TCP keepalive, bounded MySQL pool checkout (`acquireConnection`), and moved session setup (`prepareReadOnlySession` / `prepareReadOnlyTx` and write transaction setup) inside the timeout/abort guard so half-open sockets cannot stall MCP queries.

## [0.1.3] - 2026-12-29

### Fixed
- **Parquet duplicate column names:** Deduplicated colliding SQL column names (`id`, `id_2`, …) in Parquet exports instead of crashing Arrow table construction.
- **`getServerInfo` safe connection release:** Used guarded/taint-aware release in PostgreSQL and MySQL `getServerInfo` to prevent double-releasing or returning destroyed connections to the pool after timeout/abort.
- **Already-aborted timeout handling:** Rejected pre-aborted signals immediately in `raceWithCancelGrace` without stalling or sending spurious `KILL`/`pg_cancel_backend` commands.
- **Preset enabling & DB skill cell limits:** Stopped `applyPreset` from silently enabling unconfigured connections, passed dedicated cell/payload limits when reading DB skill tables so rows >4 KiB are not clipped, and bounded HTTP MCP sessions per route (evicting the oldest idle session or returning `429`).
- **Disabled HTTP route revocation & session-init race:** Removed HTTP routes and revoked Bearer tokens immediately when connections are disabled, rejected disabled connections in `resolveMcpServerDefinition`, and added a per-route generation counter so in-flight session initializations cannot race policy invalidations.
- **PostgreSQL `DATE`/`TIMESTAMP` precision & TZ offsets:** Preserved raw PostgreSQL `DATE`, `TIMESTAMP`, and `TIMESTAMPTZ` text via identity OID parsers (preventing UTC+ day shifts and sub-millisecond truncation) and parsed `±HH` and `±HH:MM:SS` timezone offsets.
- **Export timeout/abort cleanup:** Destroyed active database streams and aborted exporters in the outer `catch` path on `export_query` timeouts or cancellations.
- **Non-clobbering disk-spilled staging & worker `.enc` cleanup:** Opened staged `.enc` files with `O_NOFOLLOW`, published non-overwrite disk-spilled exports via `link()` + `unlink()` (refusing to clobber existing targets), and cleaned up staged `.enc` files from the main thread after terminating aborted Parquet workers.
- **Configuration panel draft preservation:** Preserved unsaved per-connection limit and DB skill-table edits across **Test Connection**, **Test Pull**, and **Preview Guidance** refreshes in the Configuration panel.
- **PostgreSQL `pin-cert` handshake EOF/cancel handling:** Failed pinned-certificate PostgreSQL TLS handshakes promptly on unexpected pre-handshake EOF instead of stalling, and cleaned up pending sockets if cancelled mid-handshake.

## [0.1.2] - 2026-12-29

### Security
- **Dialect-aware SQL guardrails & wire-protocol enforcement:** Made single-statement and DDL tokenization dialect-aware (PostgreSQL `#` operator, literal `\`, nested block comments, `E'...'`, Unicode `$tag$`; MySQL `--` whitespace rule, `\'` escapes, and stateful `/*! ... */` / MariaDB `/*M! ... */` executable-comment lexing), forced PostgreSQL Extended Query Protocol (`values: []`) in `execute_write`, added `assertDryRunSafeWriteSql` (strict MySQL DML allowlist and PG non-transactional checks), and destroyed write-mode connections after `execute_write` so session state cannot poison read-only pools.
- **Blocked `EXPLAIN ANALYZE` & side-effect read-only statements:** Added `assertExplainableSql` (with `EXPLAIN (ANALYZE FALSE)` on PostgreSQL) on `explain_query` (strictly plan-only) and `assertReadOnlySql` defense-in-depth on `run_query` (now permitting read-only `EXPLAIN [ANALYZE] SELECT/WITH/VALUES/TABLE`) and `export_query` to block `COPY ... TO PROGRAM`, `INTO OUTFILE`/`DUMPFILE`, `KILL`, `FLUSH`, `SET`, and executable comments.
- **Application-scoped settings, export/elicitation hardening & fail-closed TLS:** Scoped all 12 runtime/security settings to `application` (reading `globalValue` only, matching DripDB trust checks), canonicalized symlinks in `resolveExportDirectory`, blocked control/BiDi/Windows-device/case-insensitive staging names in `resolveExportPath`, sanitized Markdown/code fences in elicitation prompts, added upper clamps in `buildConfigFromConnectionParams`, cleaned up data files on review-approved `.sql` sidecar failure, and rejected unrecognized `ssl` mode values.

## [0.1.1] - 2026-12-23

### Added
- Optional `boolean_columns` parameter on `export_query` (`format="parquet"`) to export MySQL/MariaDB `TINYINT(1)` flags or computed `0`/`1` expressions as typed Parquet booleans with strict value validation.

### Fixed
- MySQL/MariaDB Parquet exports now map `BIT(1)` to Parquet `bool`, multi-bit `BIT(n)` to Parquet `binary`, and `BLOB`/`BINARY`/`VARBINARY` columns to Parquet `binary` (fixing `mysql2` `characterSet` detection where binary/bit columns were previously written as UTF-8 strings).

## [0.1.0] - 2026-12-21

### Added
- **Initial release — zero-runtime Extension-Host MCP server:** Pure-JS VS Code companion extension (`dripgrep.dripdb-mcp`, depending on `dripgrep.dripdb`) exposing opted-in MySQL, MariaDB, and PostgreSQL connections over loopback Streamable HTTP (`127.0.0.1`, persistent per-workspace port with ephemeral fallback) secured by `SecretStorage`-persisted 256-bit Bearer tokens, strict `Host` / no-`Origin` checks, and push-only credential handoff so passwords never enter `mcp.json`, child `env`, or `argv`.
- **Granular per-tool elicitation gates & Configuration panel:** Opt-in exposure per connection with **DripDB MCP — Server Configuration**, status bar indicator, presets (including **Dev Read/Write**), human-only connection test, per-tool gates (`off`, `allow`, `confirm_before`, `review_results`, `confirm_and_review`, failing closed without elicitation), independent `Require Reason` and `Rate Limited` toggles, complete untruncated SQL in review dialogs, and 24h manual review prompt timeouts.
- **Read-only introspection, queries, exports & opt-in writes:**
  - `list_tables` (with `accessibleSchemas` and optional `schema` cross-database/schema browsing), `describe_table` (columns, types, nullability, and full `indexes` metadata across schemas), and `explain_query`.
  - Single-statement `READ ONLY` `run_query` (bounded by `maxPreviewRows`, `maxPayloadBytes`, and `maxCellBytes`) and `export_query` (streaming `csv`, `tsv`, and lazy isolated `worker_threads` typed `parquet` to flat basenames inside the dedicated drop directory, with `overwrite` guard, optional `.sql` sidecar, and RAM → AES-256-GCM encrypted staging for review gates).
  - Opt-in single-statement `execute_write` (with `dry_run` rollback) and isolated multi-statement `execute_script` (`Off` by default with `defaultApprove: false`).
- **Separate query vs. export timeouts, per-connection limits & upfront limit reporting:** Global and per-connection overrides for `queryTimeoutMs` (default `15000` ms), `exportTimeoutMs` (default `120000` ms), `maxQueriesPerMinute` (default `5`), `maxConcurrentQueries`, `maxExportRows`, and `maxExportMb`. Tool descriptions, timeout errors, and dynamic MCP `instructions` report active envelopes (and conditional throttled vs. unthrottled tool budgets).
- **DB-hosted domain guidance, `Test Pull` & `Preview Guidance`:** Optional startup loading from a DB table/view (`_dripdb_mcp_skill`) plus plain-Markdown user connection notes (with live UTF-8 byte counter, adaptive placeholder, explicit **Save Notes** with `Unsaved` indicator, **Test Pull**, and **Preview Guidance** matching `dripdb://<id>/skill` with checks for YAML frontmatter, `#`/`##` headings, and row/byte budgets).
- **Hardened TLS, certificate pinning & hung-query cancellation:** Fail-secure `require` TLS default with MySQL hostname verification (`verifyIdentity: true`, TLS 1.2+), forwarded SHA-256 certificate pinning (`pin-cert`), server-side statement timeouts paired with bounded `KILL QUERY`/`pg_cancel_backend` grace teardown, normalized error messages, and MCP `notifications/progress` heartbeats.
- **Workspace vs. User scope & VS Code Agents window support:** Per-connection `Scope: Workspace` or `Scope: User (All)` synced live across editor windows and the Agents window via application-scoped `SecretStorage`, with startup diagnostics.
