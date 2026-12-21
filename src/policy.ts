import * as crypto from "crypto";
import type {
  ConnectionLimitsOverride,
  ConnectionMcpPolicy,
  ConnectionToolPolicies,
  ExportToolGatePolicy,
  McpToolName,
  ScriptToolGatePolicy,
  ToolGatePolicy,
  ToolPolicyEntry,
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
  "execute_script",
] as const;

const STANDARD_POLICIES: readonly ToolGatePolicy[] = [
  "off",
  "allow",
  "confirm_before",
  "review_results",
  "confirm_and_review",
] as const;

const EXPORT_POLICIES: readonly ExportToolGatePolicy[] = STANDARD_POLICIES;

const WRITE_POLICIES: readonly WriteToolGatePolicy[] = [
  "off",
  "confirm_before",
  "allow",
] as const;

const SCRIPT_POLICIES: readonly ScriptToolGatePolicy[] = [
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
  execute_script: readonly ScriptToolGatePolicy[];
} = {
  list_tables: STANDARD_POLICIES,
  describe_table: STANDARD_POLICIES,
  explain_query: STANDARD_POLICIES,
  run_query: STANDARD_POLICIES,
  export_query: EXPORT_POLICIES,
  execute_write: WRITE_POLICIES,
  execute_script: SCRIPT_POLICIES,
};

export function createDefaultToolPolicies(
  defaultRequireReason = true
): ConnectionToolPolicies {
  return {
    list_tables: { gate: "allow", requireReason: false, rateLimited: false },
    describe_table: { gate: "allow", requireReason: false, rateLimited: false },
    explain_query: { gate: "allow", requireReason: false, rateLimited: false },
    run_query: {
      gate: "confirm_before",
      requireReason: defaultRequireReason,
      rateLimited: true,
    },
    export_query: {
      gate: "confirm_before",
      requireReason: defaultRequireReason,
      rateLimited: true,
    },
    execute_write: {
      gate: "off",
      requireReason: defaultRequireReason,
      rateLimited: true,
    },
    execute_script: {
      gate: "off",
      requireReason: defaultRequireReason,
      rateLimited: true,
    },
  };
}

export const DEFAULT_TOOL_POLICIES: ConnectionToolPolicies =
  createDefaultToolPolicies(true);

export interface ToolGateMap {
  list_tables: ToolGatePolicy;
  describe_table: ToolGatePolicy;
  explain_query: ToolGatePolicy;
  run_query: ToolGatePolicy;
  export_query: ExportToolGatePolicy;
  execute_write: WriteToolGatePolicy;
  execute_script: ScriptToolGatePolicy;
}

export interface ToolPresetDefinition {
  id: ToolPresetId;
  label: string;
  description: string;
  gates: ToolGateMap;
}

export const TOOL_PRESETS: Record<ToolPresetId, ToolPresetDefinition> = {
  safe_read: {
    id: "safe_read",
    label: "Safe Read (Confirm Query & Export)",
    description:
      "Schema/explain allowed; confirm_before on run_query and export_query; writes/scripts off",
    gates: {
      list_tables: "allow",
      describe_table: "allow",
      explain_query: "allow",
      run_query: "confirm_before",
      export_query: "confirm_before",
      execute_write: "off",
      execute_script: "off",
    },
  },
  review_results: {
    id: "review_results",
    label: "Review Query Results Before Sharing",
    description:
      "Schema/explain allowed; review_results on run_query and export_query; writes/scripts off",
    gates: {
      list_tables: "allow",
      describe_table: "allow",
      explain_query: "allow",
      run_query: "review_results",
      export_query: "review_results",
      execute_write: "off",
      execute_script: "off",
    },
  },
  schema_only: {
    id: "schema_only",
    label: "Schema Only",
    description:
      "list_tables, describe_table, explain_query allowed; run_query, export_query, and writes/scripts off",
    gates: {
      list_tables: "allow",
      describe_table: "allow",
      explain_query: "allow",
      run_query: "off",
      export_query: "off",
      execute_write: "off",
      execute_script: "off",
    },
  },
  unrestricted_read: {
    id: "unrestricted_read",
    label: "Unrestricted Read-Only",
    description:
      "All 5 read-only tools allowed without server-side elicitation prompts; writes/scripts off",
    gates: {
      list_tables: "allow",
      describe_table: "allow",
      explain_query: "allow",
      run_query: "allow",
      export_query: "allow",
      execute_write: "off",
      execute_script: "off",
    },
  },
  dev_read_write: {
    id: "dev_read_write",
    label: "Dev Read/Write (Confirm Writes)",
    description:
      "Schema/explain allowed; confirm_before on run_query, export_query, and execute_write; execute_script off",
    gates: {
      list_tables: "allow",
      describe_table: "allow",
      explain_query: "allow",
      run_query: "confirm_before",
      export_query: "confirm_before",
      execute_write: "confirm_before",
      execute_script: "off",
    },
  },
};

export const MAX_CUSTOM_INSTRUCTIONS_CHARS = 8192;

export function sanitizeCustomInstructions(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return trimmed.length > MAX_CUSTOM_INSTRUCTIONS_CHARS
    ? trimmed.slice(0, MAX_CUSTOM_INSTRUCTIONS_CHARS).trimEnd()
    : trimmed;
}

function clampOverrideInt(
  raw: unknown,
  min: number,
  max?: number
): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const floored = Math.floor(raw);
  if (floored < min) return undefined;
  return typeof max === "number" ? Math.min(max, floored) : floored;
}

export function sanitizeConnectionLimits(
  raw: unknown
): ConnectionLimitsOverride | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const out: ConnectionLimitsOverride = {};
  const queryTimeoutMs = clampOverrideInt(obj.queryTimeoutMs, 1000, 300000);
  if (queryTimeoutMs !== undefined) out.queryTimeoutMs = queryTimeoutMs;
  const exportTimeoutMs = clampOverrideInt(obj.exportTimeoutMs, 1000, 1800000);
  if (exportTimeoutMs !== undefined) out.exportTimeoutMs = exportTimeoutMs;
  const maxConcurrentQueries = clampOverrideInt(
    obj.maxConcurrentQueries,
    1,
    8
  );
  if (maxConcurrentQueries !== undefined) {
    out.maxConcurrentQueries = maxConcurrentQueries;
  }
  const maxQueriesPerMinute = clampOverrideInt(obj.maxQueriesPerMinute, 0);
  if (maxQueriesPerMinute !== undefined) {
    out.maxQueriesPerMinute = maxQueriesPerMinute;
  }
  const maxExportRows = clampOverrideInt(obj.maxExportRows, 0);
  if (maxExportRows !== undefined) {
    out.maxExportRows = maxExportRows;
  }
  const maxExportMb = clampOverrideInt(obj.maxExportMb, 0);
  if (maxExportMb !== undefined) {
    out.maxExportMb = maxExportMb;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function createDefaultConnectionPolicy(
  defaultRequireReason = true,
  enabled = false
): ConnectionMcpPolicy {
  return {
    enabled,
    tools: createDefaultToolPolicies(defaultRequireReason),
    loadDbSkill: false,
    dbSkillTable: "",
    customInstructions: "",
  };
}

/**
 * Clamp and validate a gate policy value for a given tool.
 * `execute_write` and `execute_script` strictly forbid `review_results` and
 * `confirm_and_review`, coercing any such input to `confirm_before`.
 */
export function sanitizeToolGate<T extends McpToolName>(
  tool: T,
  raw: unknown,
  fallback: ConnectionToolPolicies[T]["gate"] = DEFAULT_TOOL_POLICIES[tool].gate
): ConnectionToolPolicies[T]["gate"] {
  if (tool === "execute_write" || tool === "execute_script") {
    if (raw === "off" || raw === "allow" || raw === "confirm_before") {
      return raw as ConnectionToolPolicies[T]["gate"];
    }
    if (raw === "review_results" || raw === "confirm_and_review") {
      return "confirm_before" as ConnectionToolPolicies[T]["gate"];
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
    return raw as ConnectionToolPolicies[T]["gate"];
  }
  return fallback;
}

function sanitizeToolEntry<T extends McpToolName>(
  tool: T,
  raw: unknown,
  fallback: ToolPolicyEntry<ConnectionToolPolicies[T]["gate"]>,
  legacyRequireReason?: boolean
): ToolPolicyEntry<ConnectionToolPolicies[T]["gate"]> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    return {
      gate: sanitizeToolGate(tool, obj.gate, fallback.gate),
      requireReason:
        typeof obj.requireReason === "boolean"
          ? obj.requireReason
          : fallback.requireReason,
      rateLimited:
        typeof obj.rateLimited === "boolean"
          ? obj.rateLimited
          : fallback.rateLimited,
    };
  }
  if (typeof raw === "string") {
    return {
      gate: sanitizeToolGate(tool, raw, fallback.gate),
      requireReason:
        typeof legacyRequireReason === "boolean"
          ? legacyRequireReason
          : fallback.requireReason,
      rateLimited: fallback.rateLimited,
    };
  }
  return { ...fallback };
}

export function sanitizeToolPolicies(
  raw: unknown,
  fallback: ConnectionToolPolicies = DEFAULT_TOOL_POLICIES,
  legacyRequireReason?: boolean
): ConnectionToolPolicies {
  const obj =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    list_tables: sanitizeToolEntry(
      "list_tables",
      obj.list_tables,
      fallback.list_tables,
      legacyRequireReason
    ),
    describe_table: sanitizeToolEntry(
      "describe_table",
      obj.describe_table,
      fallback.describe_table,
      legacyRequireReason
    ),
    explain_query: sanitizeToolEntry(
      "explain_query",
      obj.explain_query,
      fallback.explain_query,
      legacyRequireReason
    ),
    run_query: sanitizeToolEntry(
      "run_query",
      obj.run_query,
      fallback.run_query,
      legacyRequireReason
    ),
    export_query: sanitizeToolEntry(
      "export_query",
      obj.export_query,
      fallback.export_query,
      legacyRequireReason
    ),
    execute_write: sanitizeToolEntry(
      "execute_write",
      obj.execute_write,
      fallback.execute_write,
      legacyRequireReason
    ),
    execute_script: sanitizeToolEntry(
      "execute_script",
      obj.execute_script,
      fallback.execute_script,
      legacyRequireReason
    ),
  };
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
  if (tool === "execute_script" && policy === "allow") {
    return "Executes unrestricted multi-statement SQL without server-side confirmation (dangerous — local dev only)";
  }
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
      (name) => tools[name].gate === preset.gates[name]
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
  const activeCount = ALL_TOOL_NAMES.filter((t) => tools[t].gate !== "off").length;
  return `Custom (${activeCount}/${ALL_TOOL_NAMES.length} tools)`;
}

export function computePolicyVersionSuffix(policy: ConnectionMcpPolicy): string {
  const canonical = JSON.stringify({
    tools: sanitizeToolPolicies(policy.tools),
    loadDbSkill: policy.loadDbSkill === true,
    dbSkillTable: (policy.dbSkillTable ?? "").trim(),
    customInstructions: sanitizeCustomInstructions(policy.customInstructions),
    limits: sanitizeConnectionLimits(policy.limits) ?? null,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 8);
}
