import * as crypto from "crypto";
import type {
  ConnectionMcpPolicy,
  ConnectionToolPolicies,
  ExportToolGatePolicy,
  McpToolName,
  ToolGatePolicy,
  ToolPresetId,
  WriteToolGatePolicy,
} from "./types";

export const ALL_TOOL_NAMES: readonly McpToolName[] = [
  "list_tables",
  "describe_table",
  "explain_query",
  "run_query",
  "export_query",
  "execute_write",
] as const;

export const TOOL_LABELS: Record<McpToolName, string> = {
  list_tables: "list_tables",
  describe_table: "describe_table",
  explain_query: "explain_query",
  run_query: "run_query",
  export_query: "export_query",
  execute_write: "execute_write",
};

const STANDARD_POLICIES: readonly ToolGatePolicy[] = [
  "off",
  "allow",
  "confirm_before",
  "review_results",
  "confirm_and_review",
] as const;

const EXPORT_POLICIES: readonly ExportToolGatePolicy[] = [
  "off",
  "allow",
  "confirm_before",
] as const;

const WRITE_POLICIES: readonly WriteToolGatePolicy[] = [
  "off",
  "confirm_before",
  "allow",
] as const;

export const ALLOWED_POLICIES_BY_TOOL: {
  list_tables: readonly ToolGatePolicy[];
  describe_table: readonly ToolGatePolicy[];
  explain_query: readonly ToolGatePolicy[];
  run_query: readonly ToolGatePolicy[];
  export_query: readonly ExportToolGatePolicy[];
  execute_write: readonly WriteToolGatePolicy[];
} = {
  list_tables: STANDARD_POLICIES,
  describe_table: STANDARD_POLICIES,
  explain_query: STANDARD_POLICIES,
  run_query: STANDARD_POLICIES,
  export_query: EXPORT_POLICIES,
  execute_write: WRITE_POLICIES,
};

export const DEFAULT_TOOL_POLICIES: ConnectionToolPolicies = {
  list_tables: "allow",
  describe_table: "allow",
  explain_query: "allow",
  run_query: "confirm_before",
  export_query: "confirm_before",
  execute_write: "off",
};

export interface ToolPresetDefinition {
  id: ToolPresetId;
  label: string;
  description: string;
  tools: ConnectionToolPolicies;
}

export const TOOL_PRESETS: Record<ToolPresetId, ToolPresetDefinition> = {
  safe_read: {
    id: "safe_read",
    label: "Safe Read (Confirm Query & Export)",
    description: "Schema/explain allowed; confirm_before on run_query and export_query; writes off",
    tools: {
      list_tables: "allow",
      describe_table: "allow",
      explain_query: "allow",
      run_query: "confirm_before",
      export_query: "confirm_before",
      execute_write: "off",
    },
  },
  review_results: {
    id: "review_results",
    label: "Review Query Results Before Sharing",
    description: "Schema/explain allowed; review_results on run_query; confirm_before on export_query; writes off",
    tools: {
      list_tables: "allow",
      describe_table: "allow",
      explain_query: "allow",
      run_query: "review_results",
      export_query: "confirm_before",
      execute_write: "off",
    },
  },
  schema_only: {
    id: "schema_only",
    label: "Schema Only",
    description: "list_tables, describe_table, explain_query allowed; run_query, export_query, and writes off",
    tools: {
      list_tables: "allow",
      describe_table: "allow",
      explain_query: "allow",
      run_query: "off",
      export_query: "off",
      execute_write: "off",
    },
  },
  unrestricted_read: {
    id: "unrestricted_read",
    label: "Unrestricted Read-Only",
    description: "All 5 read-only tools allowed without server-side elicitation prompts; writes off",
    tools: {
      list_tables: "allow",
      describe_table: "allow",
      explain_query: "allow",
      run_query: "allow",
      export_query: "allow",
      execute_write: "off",
    },
  },
  dev_read_write: {
    id: "dev_read_write",
    label: "Dev Read/Write (Confirm Writes)",
    description: "Schema/explain allowed; confirm_before on run_query, export_query, and execute_write",
    tools: {
      list_tables: "allow",
      describe_table: "allow",
      explain_query: "allow",
      run_query: "confirm_before",
      export_query: "confirm_before",
      execute_write: "confirm_before",
    },
  },
};

export function createDefaultConnectionPolicy(
  defaultRequireReason: boolean,
  enabled = false
): ConnectionMcpPolicy {
  return {
    enabled,
    requireReason: defaultRequireReason,
    tools: { ...DEFAULT_TOOL_POLICIES },
  };
}

/**
 * Clamp and validate a policy value for a given tool.
 * `export_query` and `execute_write` strictly forbid `review_results` and
 * `confirm_and_review`, coercing any such input to `confirm_before`.
 */
export function sanitizeToolPolicy<T extends McpToolName>(
  tool: T,
  raw: unknown,
  fallback: ConnectionToolPolicies[T] = DEFAULT_TOOL_POLICIES[tool]
): ConnectionToolPolicies[T] {
  if (tool === "export_query" || tool === "execute_write") {
    if (raw === "off" || raw === "allow" || raw === "confirm_before") {
      return raw as ConnectionToolPolicies[T];
    }
    if (raw === "review_results" || raw === "confirm_and_review") {
      return "confirm_before" as ConnectionToolPolicies[T];
    }
    return fallback;
  }

  if (
    raw === "off" ||
    raw === "allow" ||
    raw === "confirm_before" ||
    raw === "review_results" ||
    raw === "confirm_and_review"
  ) {
    return raw as ConnectionToolPolicies[T];
  }
  return fallback;
}

export function sanitizeToolPolicies(
  raw: unknown,
  fallback: ConnectionToolPolicies = DEFAULT_TOOL_POLICIES
): ConnectionToolPolicies {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    list_tables: sanitizeToolPolicy("list_tables", obj.list_tables, fallback.list_tables),
    describe_table: sanitizeToolPolicy(
      "describe_table",
      obj.describe_table,
      fallback.describe_table
    ),
    explain_query: sanitizeToolPolicy(
      "explain_query",
      obj.explain_query,
      fallback.explain_query
    ),
    run_query: sanitizeToolPolicy("run_query", obj.run_query, fallback.run_query),
    export_query: sanitizeToolPolicy(
      "export_query",
      obj.export_query,
      fallback.export_query
    ),
    execute_write: sanitizeToolPolicy(
      "execute_write",
      obj.execute_write,
      fallback.execute_write
    ),
  };
}

export function serializeToolPolicies(policies: ConnectionToolPolicies): string {
  return JSON.stringify(sanitizeToolPolicies(policies));
}

export function parseToolPolicies(
  rawJson: string | undefined
): ConnectionToolPolicies {
  if (!rawJson || !rawJson.trim()) {
    return { ...DEFAULT_TOOL_POLICIES };
  }
  try {
    const parsed: unknown = JSON.parse(rawJson);
    return sanitizeToolPolicies(parsed);
  } catch {
    return { ...DEFAULT_TOOL_POLICIES };
  }
}

export function formatPolicyLabel(policy: ToolGatePolicy): string {
  switch (policy) {
    case "off":
      return "Off";
    case "allow":
      return "Allow";
    case "confirm_before":
      return "Confirm before";
    case "review_results":
      return "Review results";
    case "confirm_and_review":
      return "Confirm + Review";
  }
}

export function formatPolicyDescription(
  policy: ToolGatePolicy,
  tool?: McpToolName
): string {
  if (tool === "execute_write" && policy === "allow") {
    return "Executes writes without server-side confirmation (local dev only)";
  }
  switch (policy) {
    case "off":
      return "Tool is hidden and not registered on the MCP server";
    case "allow":
      return "Runs without server-side elicitation (governed by Copilot permissions)";
    case "confirm_before":
      return "Requires explicit user confirmation before executing";
    case "review_results":
      return "Executes read-only query, then prompts with result preview before sharing";
    case "confirm_and_review":
      return "Requires confirmation before execution and again before sharing results";
  }
}

export function summarizeToolPolicies(tools: ConnectionToolPolicies): string {
  for (const preset of Object.values(TOOL_PRESETS)) {
    const matches = ALL_TOOL_NAMES.every(
      (name) => tools[name] === preset.tools[name]
    );
    if (matches) {
      switch (preset.id) {
        case "safe_read":
          return "Safe Read";
        case "review_results":
          return "Review Results";
        case "schema_only":
          return "Schema Only";
        case "unrestricted_read":
          return "Unrestricted Read";
        case "dev_read_write":
          return "Dev Read/Write";
      }
    }
  }
  const activeCount = ALL_TOOL_NAMES.filter((t) => tools[t] !== "off").length;
  return `Custom (${activeCount}/${ALL_TOOL_NAMES.length} tools)`;
}

export function computePolicyVersionSuffix(policy: ConnectionMcpPolicy): string {
  const canonical = JSON.stringify({
    requireReason: policy.requireReason,
    tools: sanitizeToolPolicies(policy.tools),
  });
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 8);
}
