import type { DbDialect, McpToolName, ToolGatePolicy } from "../types";
import { truncateUtf8String } from "./guardrails";

export interface ElicitationClientLike {
  getClientCapabilities(): { elicitation?: unknown } | undefined;
  elicitInput(params: {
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
  }): Promise<{
    action: "accept" | "decline" | "cancel";
    content?: Record<string, unknown>;
  }>;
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

export function formatBeforeExecutionMessage(opts: {
  toolName: McpToolName;
  connectionName: string;
  dialect: DbDialect;
  reason?: string;
  sql?: string;
  detailLines?: string[];
}): string {
  const lines: string[] = [
    `Approve ${opts.toolName} on "${opts.connectionName}" (${opts.dialect})?`,
  ];
  if (opts.reason?.trim()) {
    lines.push(`Purpose: ${truncateUtf8String(opts.reason.trim(), 280)}`);
  }
  if (opts.detailLines) {
    for (const line of opts.detailLines) {
      lines.push(truncateUtf8String(line, 240));
    }
  }
  if (opts.sql?.trim()) {
    lines.push(`SQL: ${truncateUtf8String(opts.sql.trim(), 600)}`);
  }
  return truncateUtf8String(lines.join("\n"), 1200);
}

export function formatResultReviewMessage(opts: {
  toolName: McpToolName;
  connectionName: string;
  dialect: DbDialect;
  reason?: string;
  sql?: string;
  summaryLine: string;
  previewLines?: string[];
}): string {
  const lines: string[] = [
    `Share ${opts.toolName} results from "${opts.connectionName}" (${opts.dialect}) with the assistant?`,
  ];
  if (opts.reason?.trim()) {
    lines.push(`Purpose: ${truncateUtf8String(opts.reason.trim(), 240)}`);
  }
  if (opts.sql?.trim()) {
    lines.push(`SQL: ${truncateUtf8String(opts.sql.trim(), 360)}`);
  }
  lines.push(truncateUtf8String(opts.summaryLine, 240));
  if (opts.previewLines && opts.previewLines.length > 0) {
    lines.push("Preview:");
    for (const rowLine of opts.previewLines.slice(0, 5)) {
      lines.push(truncateUtf8String(rowLine, 220));
    }
  }
  return truncateUtf8String(lines.join("\n"), 1800);
}

export async function requestUserConfirmation(
  client: ElicitationClientLike,
  toolName: McpToolName,
  message: string,
  approveTitle: string,
  defaultApprove = true
): Promise<{ approved: boolean; action: "accept" | "decline" | "cancel" }> {
  assertElicitationSupported(client, toolName);
  const res = await client.elicitInput({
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
  });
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
  defaultApprove?: boolean;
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
      opts.defaultApprove ?? true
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
    const reviewMsg = opts.formatReviewMessage(result);
    const post = await requestUserConfirmation(
      opts.client,
      opts.toolName,
      reviewMsg,
      `Share ${opts.toolName} results with assistant`,
      opts.defaultApprove ?? true
    );
    if (!post.approved) {
      return {
        declined: true,
        message: "User declined sharing results with the assistant.",
      };
    }
  }

  return { declined: false, result };
}
