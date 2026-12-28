import * as fs from "fs";
import * as path from "path";
import type { ExportFormat } from "../types";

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

  const trimmed = configuredDir.trim();
  if (!trimmed) {
    return { path: defaultPath, fellBackToDefault: false };
  }
  if (!workspaceRoot && trimmed === ".") {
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

  const canonicalCandidate = resolveCanonical(candidate);

  if (path.dirname(candidate) === candidate || path.dirname(canonicalCandidate) === canonicalCandidate) {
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
      return {
        path: defaultPath,
        fellBackToDefault: true,
        reason,
      };
    }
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
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    throw new Error(
      "Export filename must be a plain basename without directory separators (exports always write directly into the dedicated export directory; move the file afterward if needed)."
    );
  }
  if (trimmed === "." || trimmed === "..") {
    throw new Error("Export filename must be a valid file basename.");
  }
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(trimmed)) {
    throw new Error("Export filename uses a reserved operating system device name.");
  }
  if (trimmed.toLowerCase().startsWith(".dripdb-stage-")) {
    throw new Error(
      'Export filename cannot start with the reserved ".dripdb-stage-" staging prefix.'
    );
  }

  const rootResolved = path.resolve(exportRootDir);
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

export type SqlDialect = "mysql" | "postgres";

interface SqlToken {
  kind: "word" | "semi" | "paren" | "other";
  value?: string;
}

interface TokenizeResult {
  tokens: SqlToken[];
  hasExecutableComment: boolean;
}

function tokenizeSql(
  sql: string,
  dialect: SqlDialect = "postgres"
): TokenizeResult {
  const tokens: SqlToken[] = [];
  let hasExecutableComment = false;
  let execCommentDepth = 0;
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Close MySQL/MariaDB executable comment when encountered outside strings/line comments.
    if (execCommentDepth > 0 && ch === "*" && sql[i + 1] === "/") {
      execCommentDepth -= 1;
      i += 2;
      continue;
    }

    // Line comments:
    // - PostgreSQL: '--' always starts a comment.
    // - MySQL/MariaDB: '--' starts a comment only when followed by whitespace/control/EOF
    //   ('--1' is two unary minuses, NOT a comment!), and '#' always starts a comment.
    const isDashComment =
      ch === "-" &&
      sql[i + 1] === "-" &&
      (dialect === "postgres" ||
        i + 2 >= len ||
        /[\s\x00-\x1f]/.test(sql[i + 2]));
    const isHashComment = dialect === "mysql" && ch === "#";
    if (isDashComment || isHashComment) {
      i += isHashComment ? 1 : 2;
      while (i < len && sql[i] !== "\n" && sql[i] !== "\r") {
        i += 1;
      }
      continue;
    }

    // Block comment: /* ... */
    if (ch === "/" && sql[i + 1] === "*") {
      // MySQL (/*!...*/) and MariaDB (/*M!...*/ / /*m!...*/) executable comments
      // enter normal SQL lexing where '#', '-- ', and strings take precedence over '*/'.
      if (dialect === "mysql") {
        const isMysqlExec = sql[i + 2] === "!";
        const isMariaExec =
          (sql[i + 2] === "M" || sql[i + 2] === "m") && sql[i + 3] === "!";
        if (isMysqlExec || isMariaExec) {
          hasExecutableComment = true;
          execCommentDepth += 1;
          i += isMariaExec ? 4 : 3;
          while (i < len && /[0-9]/.test(sql[i])) {
            i += 1;
          }
          continue;
        }
      }

      if (dialect === "postgres") {
        // PostgreSQL supports nested /* /* */ */ block comments.
        i += 2;
        let depth = 1;
        while (i < len && depth > 0) {
          if (sql[i] === "/" && sql[i + 1] === "*") {
            depth += 1;
            i += 2;
          } else if (sql[i] === "*" && sql[i + 1] === "/") {
            depth -= 1;
            i += 2;
          } else {
            i += 1;
          }
        }
        if (depth !== 0) {
          throw new Error("Unterminated SQL block comment.");
        }
      } else {
        i += 2;
        let closed = false;
        while (i < len) {
          if (sql[i] === "*" && sql[i + 1] === "/") {
            i += 2;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) {
          throw new Error("Unterminated SQL block comment.");
        }
      }
      continue;
    }

    // PostgreSQL escape string literals: E'...' / e'...'
    if (
      dialect === "postgres" &&
      (ch === "E" || ch === "e") &&
      sql[i + 1] === "'" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))
    ) {
      i += 2;
      let closed = false;
      while (i < len) {
        if (sql[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
          } else {
            i += 1;
            closed = true;
            break;
          }
        } else {
          i += 1;
        }
      }
      if (!closed) {
        throw new Error("Unterminated SQL E' literal.");
      }
      tokens.push({ kind: "other" });
      continue;
    }

    // PostgreSQL dollar-quoted string: $tag$...$tag$ (supports Unicode identifier tags per scan.l)
    if (dialect === "postgres" && ch === "$") {
      const tagMatch = /^\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/.exec(
        sql.slice(i)
      );
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx < 0) {
          throw new Error(`Unterminated PostgreSQL dollar-quoted string (${tag}).`);
        }
        i = endIdx + tag.length;
        tokens.push({ kind: "other" });
        continue;
      }
    }

    // Quoted strings / identifiers: '...', "...", `...`
    if (ch === "'" || ch === '"' || (dialect === "mysql" && ch === "`")) {
      const quote = ch;
      const allowBackslash = dialect === "mysql" && quote !== "`";
      i += 1;
      let closed = false;
      while (i < len) {
        if (allowBackslash && sql[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sql[i] === quote) {
          if (sql[i + 1] === quote) {
            i += 2;
          } else {
            i += 1;
            closed = true;
            break;
          }
        } else {
          i += 1;
        }
      }
      if (!closed) {
        throw new Error(`Unterminated SQL ${quote} literal.`);
      }
      tokens.push({ kind: "other" });
      continue;
    }

    if (ch === ";") {
      tokens.push({ kind: "semi" });
      i += 1;
      continue;
    }

    if (ch === "(" || ch === ")") {
      tokens.push({ kind: "paren", value: ch });
      i += 1;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[A-Za-z0-9_$]/.test(sql[end])) {
        end += 1;
      }
      tokens.push({ kind: "word", value: sql.slice(i, end).toUpperCase() });
      i = end;
      continue;
    }

    i += 1;
    tokens.push({ kind: "other" });
  }

  if (execCommentDepth > 0) {
    throw new Error("Unterminated SQL executable block comment.");
  }

  return { tokens, hasExecutableComment };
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

function assertNoMysqlFileOutput(tokens: SqlToken[]): void {
  for (let i = 0; i < tokens.length - 1; i++) {
    if (
      tokens[i].kind === "word" &&
      tokens[i].value === "INTO" &&
      tokens[i + 1].kind === "word" &&
      (tokens[i + 1].value === "OUTFILE" || tokens[i + 1].value === "DUMPFILE")
    ) {
      throw new Error(
        "SELECT ... INTO OUTFILE / DUMPFILE is not permitted in read-only queries."
      );
    }
  }
}

/**
 * Defense-in-depth validator for read-only query/export paths (layered on top of
 * wire-protocol single-statement enforcement and server READ ONLY transactions).
 */
export function assertReadOnlySql(
  sql: string,
  dialect: SqlDialect,
  opts?: { allowMeta?: boolean }
): void {
  const { tokens, hasExecutableComment } = tokenizeSql(sql, dialect);
  if (dialect === "mysql" && hasExecutableComment) {
    throw new Error(
      "MySQL/MariaDB executable comments (/*! ... */ / /*M! ... */) are not permitted in read-only queries."
    );
  }
  const effective = assertSingleStatementTokens(tokens);
  const first = effective[0];
  const allowMeta = opts?.allowMeta !== false;

  if (allowMeta && first?.kind === "word" && first.value === "EXPLAIN") {
    let idx = 1;
    // Skip optional PostgreSQL parenthesized option list: EXPLAIN (...)
    if (effective[idx]?.kind === "paren" && effective[idx]?.value === "(") {
      let depth = 1;
      idx += 1;
      while (idx < effective.length && depth > 0) {
        if (effective[idx].kind === "paren" && effective[idx].value === "(") {
          depth += 1;
        } else if (effective[idx].kind === "paren" && effective[idx].value === ")") {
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
        (tok.value === "ANALYZE" || tok.value === "EXTENDED" || tok.value === "PARTITIONS")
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
    if (dialect === "mysql") {
      assertNoMysqlFileOutput(effective);
    }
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
  if (dialect === "mysql") {
    assertNoMysqlFileOutput(effective);
  }
}

/**
 * Validate SQL passed to `explain_query` so `EXPLAIN ANALYZE` or option lists
 * cannot execute arbitrary queries or exfiltrate data under `schema_only`.
 */
export function assertExplainableSql(sql: string, dialect: SqlDialect): void {
  const { tokens, hasExecutableComment } = tokenizeSql(sql, dialect);
  if (dialect === "mysql" && hasExecutableComment) {
    throw new Error(
      "MySQL/MariaDB executable comments (/*! ... */ / /*M! ... */) are not permitted in explain_query."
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
  if (dialect === "mysql") {
    assertNoMysqlFileOutput(effective);
  }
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
]);

/**
 * Validate that a write statement can be safely executed in `dry_run=true` mode
 * and rolled back cleanly without implicit commits or non-transactional side effects.
 */
export function assertDryRunSafeWriteSql(sql: string, dialect: SqlDialect): void {
  const { tokens, hasExecutableComment } = tokenizeSql(sql, dialect);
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
    (firstWord === "ALTER" && secondWord === "SYSTEM") ||
    ((firstWord === "CREATE" || firstWord === "DROP") &&
      (secondWord === "DATABASE" || secondWord === "TABLESPACE"))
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
