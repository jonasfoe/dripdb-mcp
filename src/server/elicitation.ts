import type { DbDialect, McpToolName, ToolGatePolicy } from "../types";
import { truncateUtf8String } from "./guardrails";

/**
 * Interactive confirmation / result-review prompts wait on a human, not the DB.
 * Override MCP SDK's default 60s request timeout cleanly below Node's 32-bit
 * signed `setTimeout` max (2^31 - 1 ms) so open review dialogs do not expire.
 */
export const ELICITATION_TIMEOUT_MS = 24 * 60 * 60 * 1000;

export interface ElicitationClientLike {
  getClientCapabilities(): { elicitation?: unknown } | undefined;
  elicitInput(
    params: {
      mode?: "form";
      message: string;
      requestedSchema: {
        type: "object";
        properties: Record<
          string,
          {
            type: "boolean";
            title?: string;
            description?: string;
            default?: boolean;
          }
        >;
        required?: string[];
      };
    },
    options?: {
      timeout?: number;
      signal?: AbortSignal;
    }
  ): Promise<{
    action: "accept" | "decline" | "cancel";
    content?: Record<string, unknown>;
  }>;
}

export interface PreviewTableInput {
  columns: string[];
  rows: unknown[][];
  totalRows?: number;
}

export function assertElicitationSupported(
  client: ElicitationClientLike,
  toolName: McpToolName
): void {
  const caps = client.getClientCapabilities();
  if (!caps?.elicitation) {
    throw new Error(
      `Tool "${toolName}" requires user confirmation via MCP elicitation, but this MCP client does not advertise elicitation support (failing closed).`
    );
  }
}

const TOP_LEVEL_SQL_CLAUSE_RE =
  /^(LEFT\s+OUTER\s+JOIN|RIGHT\s+OUTER\s+JOIN|FULL\s+OUTER\s+JOIN|INNER\s+JOIN|LEFT\s+JOIN|RIGHT\s+JOIN|FULL\s+JOIN|CROSS\s+JOIN|GROUP\s+BY|ORDER\s+BY|UNION\s+ALL|FROM|WHERE|JOIN|HAVING|LIMIT|UNION|EXCEPT|INTERSECT|SET|VALUES|RETURNING)(?=[\s(;]|$)/i;

/**
 * Format single-line SQL with readable top-level clause line breaks for review
 * dialogs while preserving multi-line SQL, string literals, and subqueries.
 */
export function formatSqlForDisplay(sql: string): string {
  const trimmed = sql.trim();
  if (!trimmed || trimmed.includes("\n")) {
    return trimmed;
  }

  let out = "";
  let i = 0;
  let depth = 0;
  const len = trimmed.length;

  while (i < len) {
    const ch = trimmed[i];

    // Comments
    if ((ch === "-" && trimmed[i + 1] === "-") || ch === "#") {
      out += trimmed.slice(i);
      break;
    }
    if (ch === "/" && trimmed[i + 1] === "*") {
      const closeIdx = trimmed.indexOf("*/", i + 2);
      const endIdx = closeIdx >= 0 ? closeIdx + 2 : len;
      out += trimmed.slice(i, endIdx);
      i = endIdx;
      continue;
    }

    // Quoted strings / identifiers
    if (ch === "'" || ch === '"' || ch === "`") {
      const start = i;
      const quote = ch;
      i += 1;
      while (i < len) {
        if (trimmed[i] === "\\" && quote !== "`" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (trimmed[i] === quote) {
          if (trimmed[i + 1] === quote) {
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          i += 1;
        }
      }
      out += trimmed.slice(start, i);
      continue;
    }

    if (ch === "(") {
      depth += 1;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      out += ch;
      i += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      let wsEnd = i + 1;
      while (wsEnd < len && /\s/.test(trimmed[wsEnd])) {
        wsEnd += 1;
      }
      if (depth === 0 && out.length > 0) {
        const match = TOP_LEVEL_SQL_CLAUSE_RE.exec(trimmed.slice(wsEnd));
        if (match) {
          out += `\n${match[1]}`;
          i = wsEnd + match[1].length;
          continue;
        }
      }
      out += trimmed.slice(i, wsEnd);
      i = wsEnd;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function formatSqlFence(sql: string, maxBytes: number): string {
  const formatted = formatSqlForDisplay(sql);
  const truncated = truncateUtf8String(formatted, maxBytes);
  const fence = truncated.includes("```") ? "````" : "```";
  return `${fence}sql\n${truncated}\n${fence}`;
}

function escapePipe(text: string): string {
  return text.replace(/\|/g, "\\|");
}

function formatTableCell(value: unknown, maxCellChars: number): string {
  if (value === null || value === undefined) return "*NULL*";
  let raw: string;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    raw = String(value);
  } else if (value instanceof Date) {
    raw = value.toISOString();
  } else if (Buffer.isBuffer(value)) {
    raw = `0x${value.toString("hex")}`;
  } else {
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = String(value);
    }
  }

  const normalized = raw.replace(/\s+/g, " ").trim();
  const clipped =
    normalized.length > maxCellChars
      ? `${normalized.slice(0, Math.max(1, maxCellChars - 1))}…`
      : normalized;
  return escapePipe(clipped);
}

function formatOmittedColumnsFootnote(
  omittedCols: string[],
  startIndex: number
): string {
  const maxListedCols = 12;
  const shownOmitted = omittedCols
    .slice(0, maxListedCols)
    .map(
      (c, idx) =>
        `\`${escapePipe(c.replace(/[`\s]+/g, " ").trim() || `col_${startIndex + idx + 1}`)}\``
    );
  const moreCount = omittedCols.length - shownOmitted.length;
  const moreSuffix = moreCount > 0 ? `, … (+${moreCount} more)` : "";
  return `_\\* Additional columns (${omittedCols.length}): ${shownOmitted.join(", ")}${moreSuffix}._`;
}

/**
 * Format tabular results as a clean GFM Markdown table. Uses a vertical
 * Column/Value layout for single-row wide results (>= 3 columns) and a compact
 * horizontal grid for multi-row or narrow results.
 */
export function formatMarkdownTable(
  table: PreviewTableInput,
  opts?: { maxRows?: number; maxCols?: number; maxCellChars?: number }
): string {
  const maxRows = opts?.maxRows ?? 5;
  const maxCols = opts?.maxCols ?? 6;
  const maxCellChars = opts?.maxCellChars ?? 48;

  if (table.rows.length === 0) {
    return "_No rows returned._";
  }

  if (table.columns.length === 0) {
    return "_Result contains no columns._";
  }

  // Single-row wide results read far more clearly as vertical key/value pairs.
  if (table.rows.length === 1 && table.columns.length >= 3) {
    const row = table.rows[0] ?? [];
    const maxVerticalCols = 12;
    const shownCount = Math.min(table.columns.length, maxVerticalCols);
    const lines: string[] = ["| Column | Value |", "| --- | --- |"];
    for (let i = 0; i < shownCount; i += 1) {
      const colName = escapePipe(
        table.columns[i].replace(/[`\s]+/g, " ").trim() || `col_${i + 1}`
      );
      lines.push(`| \`${colName}\` | ${formatTableCell(row[i], maxCellChars)} |`);
    }
    if (table.columns.length > shownCount) {
      const omittedCols = table.columns.slice(shownCount);
      lines.push(`| _… (+${omittedCols.length} more cols)*_ | |`);
      lines.push("", formatOmittedColumnsFootnote(omittedCols, shownCount));
    }
    return lines.join("\n");
  }

  const extraCols = Math.max(0, table.columns.length - maxCols);
  const shownColCount = Math.min(table.columns.length, maxCols);
  const headerCells = table.columns
    .slice(0, shownColCount)
    .map((c, idx) => escapePipe(c.replace(/\s+/g, " ").trim() || `col_${idx + 1}`));
  if (extraCols > 0) {
    headerCells.push(`… (+${extraCols} cols)*`);
  }

  const lines: string[] = [
    `| ${headerCells.join(" | ")} |`,
    `| ${headerCells.map(() => "---").join(" | ")} |`,
  ];

  const shownRows = table.rows.slice(0, maxRows);
  for (const row of shownRows) {
    const cells: string[] = [];
    for (let i = 0; i < shownColCount; i += 1) {
      cells.push(formatTableCell(row[i], maxCellChars));
    }
    if (extraCols > 0) {
      cells.push("…");
    }
    lines.push(`| ${cells.join(" | ")} |`);
  }

  const totalRows = table.totalRows ?? table.rows.length;
  const extraRows = Math.max(0, totalRows - shownRows.length);
  if (extraRows > 0) {
    const filler = Array(headerCells.length - 1).fill("").join(" | ");
    lines.push(`| _… (+${extraRows} more rows)_ |${filler ? ` ${filler}` : ""} |`);
  }

  if (extraCols > 0) {
    lines.push(
      "",
      formatOmittedColumnsFootnote(table.columns.slice(shownColCount), shownColCount)
    );
  }

  return lines.join("\n");
}

function boundMarkdownMessage(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const suffix = "\n…[truncated]";
  const clipped = truncateUtf8String(
    text,
    Math.max(64, maxBytes - Buffer.byteLength(suffix, "utf8"))
  );
  // Close any dangling triple/quadruple code fence introduced by truncation.
  const fenceMatches = clipped.match(/^`{3,4}/gm);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    const opener = fenceMatches[fenceMatches.length - 1];
    return truncateUtf8String(`${clipped}\n${opener}`, maxBytes);
  }
  return clipped;
}

export function formatBeforeExecutionMessage(opts: {
  toolName: McpToolName;
  connectionName: string;
  dialect: DbDialect;
  reason?: string;
  sql?: string;
  detailLines?: string[];
}): string {
  const blocks: string[] = [
    `Approve **\`${opts.toolName}\`** on **"${opts.connectionName}"** (\`${opts.dialect}\`)?`,
  ];
  if (opts.reason?.trim()) {
    blocks.push(`**Purpose:** ${truncateUtf8String(opts.reason.trim(), 280)}`);
  }
  if (opts.detailLines && opts.detailLines.length > 0) {
    blocks.push(
      opts.detailLines
        .map((line) => `- ${truncateUtf8String(line, 240)}`)
        .join("\n")
    );
  }
  if (opts.sql?.trim()) {
    blocks.push(formatSqlFence(opts.sql, 700));
  }
  return boundMarkdownMessage(blocks.join("\n\n"), 1800);
}

export function formatResultReviewMessage(opts: {
  toolName: McpToolName;
  connectionName: string;
  dialect: DbDialect;
  reason?: string;
  sql?: string;
  summaryLine: string;
  previewTable?: PreviewTableInput;
  previewLines?: string[];
}): string {
  const blocks: string[] = [
    `Share **\`${opts.toolName}\`** results from **"${opts.connectionName}"** (\`${opts.dialect}\`) with the assistant?`,
  ];
  if (opts.reason?.trim()) {
    blocks.push(`**Purpose:** ${truncateUtf8String(opts.reason.trim(), 240)}`);
  }
  if (opts.sql?.trim()) {
    blocks.push(formatSqlFence(opts.sql, 500));
  }
  blocks.push(`**Result:** ${truncateUtf8String(opts.summaryLine, 240)}`);

  if (opts.previewTable) {
    blocks.push(formatMarkdownTable(opts.previewTable));
  } else if (opts.previewLines && opts.previewLines.length > 0) {
    blocks.push(
      opts.previewLines
        .slice(0, 5)
        .map((rowLine) => `- ${truncateUtf8String(rowLine, 220)}`)
        .join("\n")
    );
  }

  return boundMarkdownMessage(blocks.join("\n\n"), 2600);
}

export async function requestUserConfirmation(
  client: ElicitationClientLike,
  toolName: McpToolName,
  message: string,
  approveTitle: string,
  defaultApprove = true,
  signal?: AbortSignal
): Promise<{ approved: boolean; action: "accept" | "decline" | "cancel" }> {
  assertElicitationSupported(client, toolName);
  const res = await client.elicitInput(
    {
      mode: "form",
      message,
      requestedSchema: {
        type: "object",
        properties: {
          approve: {
            type: "boolean",
            title: approveTitle,
            default: defaultApprove,
          },
        },
        required: ["approve"],
      },
    },
    {
      timeout: ELICITATION_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    }
  );
  const approved = res.action === "accept" && res.content?.approve === true;
  return { approved, action: res.action };
}

export type PolicyOutcome<T> =
  | { declined: true; message: string }
  | { declined: false; result: T };

export async function executeWithPolicy<T>(opts: {
  client: ElicitationClientLike;
  toolName: McpToolName;
  policy: ToolGatePolicy;
  beforeMessage: string;
  execute: () => Promise<T>;
  formatReviewMessage: (result: T) => string;
  onReviewApproved?: (result: T) => Promise<void> | void;
  onReviewDeclined?: (result: T) => Promise<void> | void;
  defaultApprove?: boolean;
  signal?: AbortSignal;
}): Promise<PolicyOutcome<T>> {
  if (opts.policy === "off") {
    return {
      declined: true,
      message: `Tool "${opts.toolName}" is disabled for this connection.`,
    };
  }

  if (
    opts.policy === "confirm_before" ||
    opts.policy === "confirm_and_review"
  ) {
    const pre = await requestUserConfirmation(
      opts.client,
      opts.toolName,
      opts.beforeMessage,
      `Approve executing ${opts.toolName}`,
      opts.defaultApprove ?? true,
      opts.signal
    );
    if (!pre.approved) {
      return {
        declined: true,
        message: "Action declined by user before execution.",
      };
    }
  }

  const result = await opts.execute();

  if (
    opts.policy === "review_results" ||
    opts.policy === "confirm_and_review"
  ) {
    try {
      const reviewMsg = opts.formatReviewMessage(result);
      const post = await requestUserConfirmation(
        opts.client,
        opts.toolName,
        reviewMsg,
        `Share ${opts.toolName} results with assistant`,
        opts.defaultApprove ?? true,
        opts.signal
      );
      if (!post.approved) {
        await opts.onReviewDeclined?.(result);
        return {
          declined: true,
          message: "User declined sharing results with the assistant.",
        };
      }
      await opts.onReviewApproved?.(result);
    } catch (err) {
      await Promise.resolve(opts.onReviewDeclined?.(result)).catch(() => {});
      throw err;
    }
  }

  return { declined: false, result };
}
