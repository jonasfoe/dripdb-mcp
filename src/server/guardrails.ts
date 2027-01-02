import * as fs from "fs";
import * as path from "path";
import type { ExportFormat } from "../types";
import {
  tokenizeSql,
  type SqlDialect,
  type SqlToken,
  type TokenizeSqlOptions,
} from "./sqlTokenizer";

export type { SqlDialect };

export class TokenBucketRateLimiter {
  private tokens: number;
  private lastRefillMs: number;
  private readonly unlimited: boolean;
  private readonly capacity: number;
  private readonly refillPerMs: number;

  constructor(
    queriesPerMinute: number,
    private readonly nowFn: () => number = () => Date.now()
  ) {
    if (!Number.isFinite(queriesPerMinute) || queriesPerMinute <= 0) {
      this.unlimited = true;
      this.capacity = Infinity;
      this.tokens = Infinity;
      this.refillPerMs = 0;
    } else {
      this.unlimited = false;
      this.capacity = Math.max(1, queriesPerMinute);
      this.tokens = this.capacity;
      this.refillPerMs = this.capacity / 60_000;
    }
    this.lastRefillMs = this.nowFn();
  }

  public tryAcquire(): boolean {
    if (this.unlimited) {
      return true;
    }
    const now = this.nowFn();
    const elapsed = Math.max(0, now - this.lastRefillMs);
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerMs);
    this.lastRefillMs = now;
    if (this.tokens < 1) {
      return false;
    }
    this.tokens -= 1;
    return true;
  }

  public assertAllowed(): void {
    if (!this.tryAcquire()) {
      throw new Error(
        `Rate limit exceeded (${this.capacity} queries/minute). Wait briefly before retrying.`
      );
    }
  }
}

export class ConcurrencyLimiter {
  private active = 0;
  private readonly maxConcurrent: number;
  private readonly queue: Array<() => void> = [];

  constructor(maxConcurrent: number) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
  }

  public async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

function extensionForFormat(format: ExportFormat): string {
  switch (format) {
    case "tsv":
      return ".tsv";
    case "parquet":
      return ".parquet";
    case "csv":
    default:
      return ".csv";
  }
}

export interface ExportDirectoryResolution {
  path: string;
  fellBackToDefault: boolean;
  reason?: string;
}

/**
 * Resolve `dripdbMcp.exportDirectory` into a dedicated drop-box folder.
 * Rejects filesystem roots, the workspace root (`"."`), and ancestors of the
 * workspace root so `export_query` cannot write into arbitrary project trees
 * when an agent operates under stricter workspace write boundaries.
 */
export function resolveExportDirectory(
  configuredDir: string,
  workspaceRoot?: string
): ExportDirectoryResolution {
  const defaultPath = workspaceRoot
    ? path.resolve(workspaceRoot, ".dripdb-exports")
    : path.resolve(".dripdb-exports");

  // Resolve symlinks on existing directories (or closest existing ancestor) so a
  // symlink like ".dripdb-exports -> .." cannot bypass workspace/ancestor checks.
  const resolveCanonical = (p: string): string => {
    const abs = path.resolve(p);
    let cur = abs;
    const suffix: string[] = [];
    while (true) {
      try {
        const real = fs.realpathSync(cur);
        return suffix.length > 0 ? path.join(real, ...suffix.reverse()) : real;
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) return abs;
        suffix.push(path.basename(cur));
        cur = parent;
      }
    }
  };

  // Ensure defaultPath itself is not a symlink escaping the workspace (or to
  // workspace root / ancestor / filesystem root) before ever returning it.
  const assertSafeDefaultPath = (): void => {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(defaultPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return;
      }
      throw err;
    }
    if (!stat.isSymbolicLink()) {
      return;
    }
    const canonicalDefault = resolveCanonical(defaultPath);
    if (path.dirname(canonicalDefault) === canonicalDefault) {
      throw new Error(
        `Default export directory "${defaultPath}" is a symlink pointing to a filesystem root.`
      );
    }
    if (workspaceRoot) {
      const wsCanonical = resolveCanonical(path.resolve(workspaceRoot));
      const relToWs = path.relative(wsCanonical, canonicalDefault);
      if (relToWs === "" || relToWs.startsWith("..") || path.isAbsolute(relToWs)) {
        throw new Error(
          `Default export directory "${defaultPath}" is a symlink pointing to the workspace root, an ancestor, or outside the workspace.`
        );
      }
    }
  };

  const trimmed = configuredDir.trim();
  if (!trimmed) {
    assertSafeDefaultPath();
    return { path: defaultPath, fellBackToDefault: false };
  }
  if (!workspaceRoot && trimmed === ".") {
    assertSafeDefaultPath();
    return {
      path: defaultPath,
      fellBackToDefault: true,
      reason:
        'Export directory "." is disallowed; using default ".dripdb-exports" drop directory.',
    };
  }

  const candidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : workspaceRoot
      ? path.resolve(workspaceRoot, trimmed)
      : path.resolve(trimmed);

  const canonicalCandidate = resolveCanonical(candidate);

  if (path.dirname(candidate) === candidate || path.dirname(canonicalCandidate) === canonicalCandidate) {
    assertSafeDefaultPath();
    return {
      path: defaultPath,
      fellBackToDefault: true,
      reason: `Export directory "${candidate}" cannot be a filesystem root; using default "${defaultPath}".`,
    };
  }

  if (workspaceRoot) {
    const wsResolved = path.resolve(workspaceRoot);
    const wsCanonical = resolveCanonical(wsResolved);
    const checkAgainst = (candPath: string, wsPath: string): string | null => {
      const relToWs = path.relative(candPath, wsPath);
      if (relToWs === "") {
        return `Export directory cannot be the workspace root ("."); using default "${defaultPath}".`;
      }
      if (!relToWs.startsWith("..") && !path.isAbsolute(relToWs)) {
        return `Export directory "${candidate}" cannot be an ancestor of the workspace root; using default "${defaultPath}".`;
      }
      return null;
    };
    const reason =
      checkAgainst(candidate, wsResolved) ??
      checkAgainst(canonicalCandidate, wsCanonical);
    if (reason) {
      assertSafeDefaultPath();
      return {
        path: defaultPath,
        fellBackToDefault: true,
        reason,
      };
    }
  }

  if (candidate === defaultPath) {
    assertSafeDefaultPath();
  }

  return { path: candidate, fellBackToDefault: false };
}

/**
 * Resolve a flat export basename strictly inside `exportRootDir`, preventing
 * subdirectories, directory traversal, absolute paths, NUL bytes, reserved
 * staging prefixes, and symlink escapes.
 */
export function resolveExportPath(
  exportRootDir: string,
  requestedFilename: string,
  format: ExportFormat
): string {
  const trimmed = requestedFilename.trim();
  if (!trimmed) {
    throw new Error("Export filename must not be empty.");
  }
  if (trimmed.includes("\0")) {
    throw new Error("Export filename contains invalid NUL byte.");
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error("Export filename contains invalid control characters.");
  }
  if (/[\u202A-\u202E\u2066-\u2069]/.test(trimmed)) {
    throw new Error("Export filename contains disallowed Unicode bidirectional override characters.");
  }
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed)) {
    throw new Error(
      "Export filename must be a plain basename inside the dedicated export directory."
    );
  }
  if (trimmed === "." || trimmed === "..") {
    throw new Error("Export filename must be a valid file basename.");
  }
  if (/[<>:"|?*]/.test(trimmed)) {
    throw new Error(
      "Export filename contains disallowed characters (< > : \" | ? *)."
    );
  }
  if (/[. ]$/.test(trimmed)) {
    throw new Error(
      "Export filename must not end with a trailing dot or space."
    );
  }
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    throw new Error(
      "Export filename must be a plain basename without directory separators (exports always write directly into the dedicated export directory; move the file afterward if needed)."
    );
  }
  if (
    /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|CLOCK\$|COM[0-9¹²³]|LPT[0-9¹²³])(?:\s*(?:\.|$))/i.test(
      trimmed
    )
  ) {
    throw new Error("Export filename uses a reserved operating system device name.");
  }
  if (trimmed.toLowerCase().startsWith(".dripdb-stage-")) {
    throw new Error(
      'Export filename cannot start with the reserved ".dripdb-stage-" staging prefix.'
    );
  }

  const rootResolved = path.resolve(exportRootDir);
  let rootIsSymlink = false;
  try {
    rootIsSymlink = fs.lstatSync(rootResolved).isSymbolicLink();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }
  if (rootIsSymlink) {
    let rootRealCheck: string;
    try {
      rootRealCheck = fs.realpathSync(rootResolved);
    } catch {
      throw new Error("Refusing to use broken symlink as export directory.");
    }
    const parentReal = fs.realpathSync(path.dirname(rootResolved));
    const relRoot = path.relative(parentReal, rootRealCheck);
    if (
      relRoot === "" ||
      relRoot.startsWith("..") ||
      path.isAbsolute(relRoot)
    ) {
      throw new Error(
        "Refusing to use symlinked export directory that escapes its parent directory."
      );
    }
  }
  fs.mkdirSync(rootResolved, { recursive: true });
  const rootReal = fs.realpathSync(rootResolved);

  const ext = extensionForFormat(format);
  const withExt = trimmed.toLowerCase().endsWith(ext)
    ? trimmed
    : `${trimmed}${ext}`;
  if (path.basename(withExt) !== withExt) {
    throw new Error("Export filename must be a plain basename.");
  }

  const candidate = path.join(rootReal, withExt);
  const rel = path.relative(rootReal, candidate);
  if (rel !== withExt) {
    throw new Error("Export path escapes the dedicated export directory.");
  }

  try {
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink()) {
      throw new Error(
        "Refusing to overwrite a symlink inside the export directory."
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }

  return candidate;
}

/**
 * Verify upfront (before running SQL) that `filePath` (and any sidecar target)
 * is safe to create/write: refuse symlinks and directories always, and refuse
 * existing files unless `overwrite` is true.
 */
export function assertExportTargetAvailable(
  filePath: string,
  overwrite: boolean
): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return;
    }
    throw err;
  }
  const label = path.basename(filePath);
  if (stat.isSymbolicLink()) {
    throw new Error(
      `Refusing to overwrite a symlink inside the export directory: "${label}".`
    );
  }
  if (stat.isDirectory()) {
    throw new Error(`Export destination "${label}" is a directory.`);
  }
  if (!overwrite) {
    throw new Error(
      `Export destination "${label}" already exists (pass overwrite: true to replace it).`
    );
  }
}

export function estimateRowBytes(row: unknown[]): number {
  let total = 0;
  for (const val of row) {
    if (val === null || val === undefined) {
      total += 4;
    } else if (typeof val === "string") {
      total += Buffer.byteLength(val, "utf8");
    } else if (Buffer.isBuffer(val) || ArrayBuffer.isView(val)) {
      total += val.byteLength;
    } else if (
      typeof val === "number" ||
      typeof val === "boolean" ||
      typeof val === "bigint"
    ) {
      total += Math.max(8, String(val).length);
    } else if (val instanceof Date) {
      total += 24;
    } else {
      try {
        total += Buffer.byteLength(JSON.stringify(val), "utf8");
      } catch {
        total += Buffer.byteLength(String(val), "utf8");
      }
    }
  }
  return total;
}

export function truncateCell(value: unknown, maxCellBytes: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") {
    return Number.MIN_SAFE_INTEGER <= value && value <= Number.MAX_SAFE_INTEGER
      ? Number(value)
      : value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Buffer.isBuffer(value)) {
    const hex = `0x${value.toString("hex")}`;
    return truncateUtf8String(hex, maxCellBytes);
  }
  if (typeof value === "string") {
    return truncateUtf8String(value, maxCellBytes);
  }
  if (typeof value === "object") {
    try {
      return truncateUtf8String(JSON.stringify(value), maxCellBytes);
    } catch {
      return truncateUtf8String(String(value), maxCellBytes);
    }
  }
  return value;
}

export function truncateUtf8String(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const suffix = "…[truncated]";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  let out = "";
  let used = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return `${out}${suffix}`;
}

function assertSingleStatementTokens(tokens: SqlToken[]): SqlToken[] {
  if (tokens.length === 0) {
    throw new Error("SQL statement must not be empty.");
  }
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind === "semi" && i < tokens.length - 1) {
      throw new Error("Multiple SQL statements are not permitted in a single call.");
    }
  }
  if (tokens.length === 1 && tokens[0].kind === "semi") {
    throw new Error("SQL statement must not be empty.");
  }
  return tokens[tokens.length - 1].kind === "semi"
    ? tokens.slice(0, -1)
    : tokens;
}

/**
 * Enforce that `sql` contains exactly one SQL statement (at most one trailing semicolon).
 */
export function assertSingleSqlStatement(
  sql: string,
  dialect: SqlDialect = "postgres"
): void {
  const { tokens } = tokenizeSql(sql, dialect);
  assertSingleStatementTokens(tokens);
}

const READ_ONLY_QUERY_KEYWORDS = new Set([
  "SELECT",
  "WITH",
  "VALUES",
  "TABLE",
  "SHOW",
  "DESCRIBE",
  "DESC",
]);

const EXPLAINABLE_KEYWORDS = new Set(["SELECT", "WITH", "VALUES", "TABLE"]);

const READ_ONLY_FORBIDDEN_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "REPLACE",
  "CREATE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "COPY",
  "DO",
  "CALL",
  "GRANT",
  "REVOKE",
  "SET",
  "LOCK",
]);

const DANGEROUS_READ_ONLY_FUNCTIONS_PG = new Set([
  "PG_READ_FILE",
  "PG_READ_BINARY_FILE",
  "PG_LS_DIR",
  "PG_LS_LOGDIR",
  "PG_LS_WALDIR",
  "PG_LS_ARCHIVE_STATUSDIR",
  "PG_LS_TMPDIR",
  "PG_STAT_FILE",
  "LO_IMPORT",
  "LO_EXPORT",
  "PG_TERMINATE_BACKEND",
  "PG_CANCEL_BACKEND",
  "PG_RELOAD_CONF",
  "PG_ROTATE_LOGFILE",
  "PG_ADVISORY_LOCK",
  "PG_ADVISORY_LOCK_SHARED",
  "PG_TRY_ADVISORY_LOCK",
  "PG_TRY_ADVISORY_LOCK_SHARED",
  "SET_CONFIG",
  "DBLINK",
  "DBLINK_EXEC",
  "DBLINK_CONNECT",
  "DBLINK_CONNECT_U",
  "DBLINK_SEND_QUERY",
  "DBLINK_OPEN",
]);

const DANGEROUS_READ_ONLY_FUNCTIONS_MYSQL = new Set(["LOAD_FILE"]);

function isIdentifierQualifiedMember(tokens: SqlToken[], idx: number): boolean {
  if (idx < 2 || tokens[idx - 1].kind !== "dot") {
    return false;
  }
  const next = tokens[idx + 1];
  if (next?.kind === "paren" && next.value === "(") {
    return false;
  }
  const beforeDot = tokens[idx - 2];
  return (
    beforeDot.kind === "word" ||
    beforeDot.kind === "quoted_ident" ||
    (beforeDot.kind === "paren" && beforeDot.value === ")")
  );
}

function hasPostgresSelectInto(tokens: SqlToken[]): boolean {
  let sawSelect = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind !== "word") continue;
    if (tok.value === "SELECT") {
      sawSelect = true;
      continue;
    }
    if (!sawSelect || tok.value !== "INTO") continue;
    if (isIdentifierQualifiedMember(tokens, i)) continue;
    const prev = tokens[i - 1];
    if (
      prev?.kind === "word" &&
      (prev.value === "AS" || prev.value === "INSERT" || prev.value === "MERGE")
    ) {
      continue;
    }
    return true;
  }
  return false;
}

function assertNoMysqlFileOutput(tokens: SqlToken[]): void {
  for (let i = 0; i < tokens.length - 1; i++) {
    const cur = tokens[i];
    const next = tokens[i + 1];
    if (
      cur.kind === "word" &&
      cur.value === "INTO" &&
      next.kind === "word" &&
      (next.value === "OUTFILE" || next.value === "DUMPFILE")
    ) {
      throw new Error(
        "SELECT ... INTO OUTFILE / DUMPFILE is not permitted in read-only queries."
      );
    }
  }
}

function assertSafeReadOnlyBody(tokens: SqlToken[], dialect: SqlDialect): void {
  if (dialect === "mysql") {
    assertNoMysqlFileOutput(tokens);
  }
  const dangerousFns =
    dialect === "postgres"
      ? DANGEROUS_READ_ONLY_FUNCTIONS_PG
      : DANGEROUS_READ_ONLY_FUNCTIONS_MYSQL;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.kind !== "word" && tok.kind !== "quoted_ident") continue;
    const next = tokens[i + 1];
    const isCall = next?.kind === "paren" && next.value === "(";

    if (isCall && dangerousFns.has(tok.value)) {
      throw new Error(
        `Function "${tok.value}" is not permitted in read-only queries.`
      );
    }

    if (tok.kind !== "word") continue;

    if (READ_ONLY_FORBIDDEN_KEYWORDS.has(tok.value)) {
      // Allow the standard SQL string function REPLACE(str, from, to).
      if (tok.value === "REPLACE" && isCall) {
        continue;
      }
      if (isIdentifierQualifiedMember(tokens, i)) {
        continue;
      }
      throw new Error(
        `Keyword "${tok.value}" is not permitted inside read-only queries.`
      );
    }
  }

  if (dialect === "postgres" && hasPostgresSelectInto(tokens)) {
    throw new Error(
      "PostgreSQL SELECT ... INTO is not permitted in read-only queries."
    );
  }
}

function assertSafeExplainTokens(
  effective: SqlToken[],
  dialect: SqlDialect
): void {
  let idx = 1;
  // Skip optional PostgreSQL parenthesized option list: EXPLAIN (...)
  const maybeOptParen = effective[idx];
  if (maybeOptParen?.kind === "paren" && maybeOptParen.value === "(") {
    let depth = 1;
    idx += 1;
    while (idx < effective.length && depth > 0) {
      const cur = effective[idx];
      if (cur.kind === "paren" && cur.value === "(") {
        depth += 1;
      } else if (cur.kind === "paren" && cur.value === ")") {
        depth -= 1;
      }
      idx += 1;
    }
    if (depth !== 0) {
      throw new Error("Unterminated EXPLAIN option list.");
    }
  }
  // Skip optional EXPLAIN modifiers (ANALYZE / EXTENDED / PARTITIONS / FORMAT = <fmt>)
  while (idx < effective.length) {
    const tok = effective[idx];
    if (
      tok.kind === "word" &&
      (tok.value === "ANALYZE" ||
        tok.value === "EXTENDED" ||
        tok.value === "PARTITIONS")
    ) {
      idx += 1;
      continue;
    }
    if (tok.kind === "word" && tok.value === "FORMAT") {
      idx += 1;
      if (effective[idx]?.kind === "other") {
        idx += 1;
      }
      if (effective[idx]?.kind === "word") {
        idx += 1;
      }
      continue;
    }
    break;
  }
  const inner = effective[idx];
  if (
    inner?.kind !== "word" ||
    typeof inner.value !== "string" ||
    !EXPLAINABLE_KEYWORDS.has(inner.value)
  ) {
    throw new Error(
      "EXPLAIN in run_query only permits read-only statements (SELECT/WITH/VALUES/TABLE)."
    );
  }
  assertSafeReadOnlyBody(effective.slice(idx), dialect);
}

/**
 * Defense-in-depth validator for read-only query/export paths (layered on top of
 * wire-protocol single-statement enforcement and server READ ONLY transactions).
 */
export function assertReadOnlySql(
  sql: string,
  dialect: SqlDialect,
  opts?: { allowMeta?: boolean; tokenizerOpts?: TokenizeSqlOptions }
): void {
  const { tokens, hasExecutableComment, hasUnicodeEscapeIdent } = tokenizeSql(
    sql,
    dialect,
    opts?.tokenizerOpts
  );
  if (dialect === "mysql" && hasExecutableComment) {
    throw new Error(
      "MySQL/MariaDB executable comments (/*! ... */ / /*M! ... */) are not permitted in read-only queries."
    );
  }
  if (hasUnicodeEscapeIdent) {
    throw new Error(
      "PostgreSQL Unicode-escaped identifiers (U&\"...\") are not permitted in read-only queries."
    );
  }
  const effective = assertSingleStatementTokens(tokens);
  const first = effective[0];
  const allowMeta = opts?.allowMeta !== false;

  if (allowMeta && first?.kind === "word" && first.value === "EXPLAIN") {
    assertSafeExplainTokens(effective, dialect);
    return;
  }

  const allowed = allowMeta ? READ_ONLY_QUERY_KEYWORDS : EXPLAINABLE_KEYWORDS;
  if (
    first?.kind !== "word" ||
    typeof first.value !== "string" ||
    !allowed.has(first.value)
  ) {
    const label = allowMeta
      ? "SELECT/WITH/VALUES/TABLE/SHOW/DESCRIBE/EXPLAIN"
      : "SELECT/WITH/VALUES/TABLE";
    throw new Error(`Only single read-only statements (${label}) are permitted here.`);
  }
  if (EXPLAINABLE_KEYWORDS.has(first.value)) {
    assertSafeReadOnlyBody(effective, dialect);
    return;
  }
  if (
    dialect === "mysql" &&
    (first.value === "DESCRIBE" || first.value === "DESC")
  ) {
    // Plain DESCRIBE [schema.]table [col_or_pattern] has no parens and no query/EXPLAIN modifiers.
    const rest = effective.slice(1);
    const isPlainDescribe =
      rest.length > 0 &&
      rest.every(
        (t) =>
          t.kind !== "paren" &&
          !(
            t.kind === "word" &&
            (t.value === "ANALYZE" ||
              t.value === "EXTENDED" ||
              t.value === "PARTITIONS" ||
              t.value === "FORMAT" ||
              t.value === "SELECT" ||
              t.value === "WITH" ||
              t.value === "VALUES" ||
              t.value === "TABLE" ||
              READ_ONLY_FORBIDDEN_KEYWORDS.has(t.value))
          )
      );
    if (!isPlainDescribe) {
      assertSafeExplainTokens(effective, dialect);
    }
    return;
  }
  if (dialect === "mysql" && first.value === "SHOW") {
    assertNoMysqlFileOutput(effective);
    for (let i = 0; i < effective.length; i++) {
      const tok = effective[i];
      if (tok.kind !== "word" && tok.kind !== "quoted_ident") continue;
      const next = effective[i + 1];
      if (
        next?.kind === "paren" &&
        next.value === "(" &&
        DANGEROUS_READ_ONLY_FUNCTIONS_MYSQL.has(tok.value)
      ) {
        throw new Error(
          `Function "${tok.value}" is not permitted in read-only queries.`
        );
      }
    }
    const whereIdx = effective.findIndex(
      (t) => t.kind === "word" && t.value === "WHERE"
    );
    if (whereIdx >= 0) {
      assertSafeReadOnlyBody(effective.slice(whereIdx + 1), dialect);
    } else if (effective.some((t) => t.kind === "paren")) {
      assertSafeReadOnlyBody(effective.slice(1), dialect);
    }
  }
}

/**
 * Validate SQL passed to `explain_query` so `EXPLAIN ANALYZE` or option lists
 * cannot execute arbitrary queries or exfiltrate data under `schema_only`.
 */
export function assertExplainableSql(
  sql: string,
  dialect: SqlDialect,
  tokenizerOpts?: TokenizeSqlOptions
): void {
  const { tokens, hasExecutableComment, hasUnicodeEscapeIdent } = tokenizeSql(
    sql,
    dialect,
    tokenizerOpts
  );
  if (dialect === "mysql" && hasExecutableComment) {
    throw new Error(
      "MySQL/MariaDB executable comments (/*! ... */ / /*M! ... */) are not permitted in explain_query."
    );
  }
  if (hasUnicodeEscapeIdent) {
    throw new Error(
      "PostgreSQL Unicode-escaped identifiers (U&\"...\") are not permitted in explain_query."
    );
  }
  const effective = assertSingleStatementTokens(tokens);
  const first = effective[0];
  if (
    first?.kind !== "word" ||
    typeof first.value !== "string" ||
    !EXPLAINABLE_KEYWORDS.has(first.value)
  ) {
    throw new Error(
      "explain_query only accepts a single SELECT, WITH, VALUES, or TABLE statement (do not include EXPLAIN or ANALYZE)."
    );
  }
  assertSafeReadOnlyBody(effective, dialect);
}

const MYSQL_DRY_RUN_SAFE_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "WITH",
]);

const PG_DRY_RUN_FORBIDDEN_LEADING = new Set([
  "BEGIN",
  "START",
  "COMMIT",
  "END",
  "ROLLBACK",
  "ABORT",
  "PREPARE",
  "EXECUTE",
  "DEALLOCATE",
  "SAVEPOINT",
  "RELEASE",
  "VACUUM",
  "CLUSTER",
  "REINDEX",
  "DISCARD",
  "COPY",
  "DO",
  "CALL",
  "SET",
  "RESET",
  "LISTEN",
  "UNLISTEN",
  "NOTIFY",
  "LOAD",
  "CHECKPOINT",
  "SECURITY",
  "SELECT",
]);

const PG_DRY_RUN_FORBIDDEN_FUNCTIONS = new Set([
  "SETVAL",
  "PG_TERMINATE_BACKEND",
  "PG_CANCEL_BACKEND",
  "PG_RELOAD_CONF",
  "PG_ROTATE_LOGFILE",
  "PG_SWITCH_WAL",
  "PG_CREATE_RESTORE_POINT",
  "PG_CREATE_PHYSICAL_REPLICATION_SLOT",
  "PG_CREATE_LOGICAL_REPLICATION_SLOT",
  "PG_DROP_REPLICATION_SLOT",
  "PG_ADVISORY_LOCK",
  "PG_ADVISORY_LOCK_SHARED",
  "PG_TRY_ADVISORY_LOCK",
  "PG_TRY_ADVISORY_LOCK_SHARED",
  "LO_IMPORT",
  "LO_EXPORT",
  "DBLINK",
  "DBLINK_EXEC",
  "DBLINK_CONNECT",
  "DBLINK_CONNECT_U",
  "DBLINK_SEND_QUERY",
  "DBLINK_OPEN",
]);

/**
 * Validate that a write statement can be safely executed in `dry_run=true` mode
 * and rolled back cleanly without implicit commits or non-transactional side effects.
 */
export function assertDryRunSafeWriteSql(
  sql: string,
  dialect: SqlDialect,
  tokenizerOpts?: TokenizeSqlOptions
): void {
  const { tokens, hasExecutableComment, hasUnicodeEscapeIdent } = tokenizeSql(
    sql,
    dialect,
    tokenizerOpts
  );
  if (hasUnicodeEscapeIdent) {
    throw new Error(
      'PostgreSQL Unicode-escaped identifiers (U&"...") are not permitted in dry_run mode.'
    );
  }
  const effective = assertSingleStatementTokens(tokens);
  const first = effective[0];
  const firstWord = first?.kind === "word" ? first.value : undefined;

  if (dialect === "mysql") {
    if (hasExecutableComment) {
      throw new Error(
        "MySQL/MariaDB executable comments (/*! ... */ / /*M! ... */) are not permitted in dry_run mode."
      );
    }
    if (!firstWord || !MYSQL_DRY_RUN_SAFE_KEYWORDS.has(firstWord)) {
      throw new Error(
        "MySQL/MariaDB dry_run mode only permits transactional DML statements (INSERT, UPDATE, DELETE, REPLACE, WITH)."
      );
    }
    assertNoMysqlFileOutput(effective);
    return;
  }

  if (!firstWord || PG_DRY_RUN_FORBIDDEN_LEADING.has(firstWord)) {
    throw new Error(
      `PostgreSQL statement "${firstWord ?? "unknown"}" cannot be safely executed in dry_run mode.`
    );
  }
  const secondWord = effective[1]?.kind === "word" ? effective[1].value : undefined;
  if (
    (firstWord === "ALTER" &&
      (secondWord === "SYSTEM" ||
        secondWord === "DATABASE" ||
        secondWord === "SUBSCRIPTION")) ||
    ((firstWord === "CREATE" || firstWord === "DROP") &&
      (secondWord === "DATABASE" ||
        secondWord === "TABLESPACE" ||
        secondWord === "SUBSCRIPTION"))
  ) {
    throw new Error(
      `PostgreSQL ${firstWord} ${secondWord} cannot run inside a transaction block (dry_run mode).`
    );
  }
  if (effective.some((t) => t.kind === "word" && t.value === "CONCURRENTLY")) {
    throw new Error(
      "PostgreSQL CONCURRENTLY statements cannot run inside a transaction block (dry_run mode)."
    );
  }
  for (let i = 0; i < effective.length - 1; i++) {
    const tok = effective[i];
    const next = effective[i + 1];
    if (
      (tok.kind === "word" || tok.kind === "quoted_ident") &&
      next.kind === "paren" &&
      next.value === "(" &&
      PG_DRY_RUN_FORBIDDEN_FUNCTIONS.has(tok.value)
    ) {
      throw new Error(
        `PostgreSQL function "${tok.value}" has non-transactional side effects and cannot run in dry_run mode.`
      );
    }
  }
}

const DDL_KEYWORDS = new Set([
  "CREATE",
  "ALTER",
  "DROP",
  "TRUNCATE",
  "RENAME",
  "LOCK",
  "UNLOCK",
  "GRANT",
  "REVOKE",
]);

export function isDdlSqlStatement(
  sql: string,
  dialect: SqlDialect = "postgres"
): boolean {
  const { tokens, hasExecutableComment } = tokenizeSql(sql, dialect);
  const first = tokens[0];
  if (
    first?.kind === "word" &&
    typeof first.value === "string" &&
    DDL_KEYWORDS.has(first.value)
  ) {
    return true;
  }
  if (
    dialect === "postgres" &&
    first?.kind === "word" &&
    (first.value === "SELECT" || first.value === "WITH") &&
    hasPostgresSelectInto(tokens)
  ) {
    return true;
  }
  return (
    dialect === "mysql" &&
    hasExecutableComment &&
    tokens.some(
      (t) =>
        t.kind === "word" &&
        typeof t.value === "string" &&
        DDL_KEYWORDS.has(t.value)
    )
  );
}
