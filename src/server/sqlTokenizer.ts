export type SqlDialect = "mysql" | "postgres";

export type SqlToken =
  | { kind: "word"; value: string }
  | { kind: "semi" }
  | { kind: "paren"; value: "(" | ")" }
  | { kind: "dot" }
  | { kind: "other" };

export interface TokenizeResult {
  tokens: SqlToken[];
  hasExecutableComment: boolean;
}

export function tokenizeSql(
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
        /[ \t\n\r\v\f\x00-\x1f]/.test(sql[i + 2]));
    const isHashComment = dialect === "mysql" && ch === "#";
    if (isDashComment || isHashComment) {
      i += isHashComment ? 1 : 2;
      while (i < len && sql[i] !== "\n" && (dialect === "mysql" || sql[i] !== "\r")) {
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

    if (ch === ".") {
      tokens.push({ kind: "dot" });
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
