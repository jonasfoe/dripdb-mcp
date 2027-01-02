import type {
  ConnectionLimitsOverride,
  ConnectionMcpPolicy,
  DbDialect,
  McpRuntimeSettings,
  McpToolName,
  PolicyScope,
  ToolGatePolicy,
  ToolPresetId,
} from "./types";

export const CUSTOM_NOTES_MAX_BYTES = 4096;

export interface LoadedDbSkill {
  tableName: string;
  markdown: string;
  rowCount: number;
  truncated: boolean;
}

export interface DbSkillPullResult {
  status: "ok" | "empty" | "invalid_table" | "error";
  tableName: string;
  skill: LoadedDbSkill | null;
  totalRowsReturned?: number;
  rawBytes?: number;
  error?: string;
}

export interface GuidanceHealthCheck {
  id: string;
  level: "ok" | "warn" | "error";
  message: string;
}

export interface GuidancePreviewReport {
  checks: GuidanceHealthCheck[];
  composedMarkdown: string | null;
  dbBytes: number;
  notesBytes: number;
  dbMaxBytes: number;
  notesMaxBytes: number;
  dbPull: DbSkillPullResult | null;
}

export interface ConnectionViewModel {
  id: string;
  name: string;
  dialect: DbDialect;
  detail: string;
  uri: string;
  scope: PolicyScope;
  policy: ConnectionMcpPolicy;
  blocked: boolean;
}

export interface PanelStateSnapshot {
  hasDripDb: boolean;
  connections: ConnectionViewModel[];
  blockedCount: number;
  exposedCount: number;
  settings: McpRuntimeSettings;
  tools: Array<{
    name: McpToolName;
    hint: string;
    allowedGates: Array<{ value: ToolGatePolicy; label: string; description: string }>;
  }>;
  presets: Array<{ id: ToolPresetId; label: string; description: string }>;
}

export type HostToConfigPanelMessage =
  | { type: "state"; state: PanelStateSnapshot }
  | { type: "testResult"; connectionId: string; ok: boolean; message: string }
  | {
      type: "skillPullResult";
      connectionId: string;
      result: DbSkillPullResult | null;
      report?: GuidancePreviewReport | null;
    }
  | {
      type: "guidancePreview";
      connectionId: string;
      report: GuidancePreviewReport | null;
    };

export type ConfigPanelToHostMessage =
  | { type: "ready" }
  | { type: "refresh" }
  | { type: "toggleConnection"; connectionId: string; enabled: boolean }
  | { type: "setScope"; connectionId: string; scope: PolicyScope }
  | { type: "applyPreset"; connectionId: string; presetId: ToolPresetId }
  | { type: "setToolGate"; connectionId: string; tool: McpToolName; gate: ToolGatePolicy }
  | { type: "setToolRequireReason"; connectionId: string; tool: McpToolName; requireReason: boolean }
  | { type: "setToolRateLimited"; connectionId: string; tool: McpToolName; rateLimited: boolean }
  | { type: "setDbSkill"; connectionId: string; loadDbSkill: boolean; dbSkillTable: string }
  | { type: "setCustomInstructions"; connectionId: string; customInstructions: string }
  | { type: "setLimits"; connectionId: string; limits: ConnectionLimitsOverride | undefined }
  | { type: "testConnection"; connectionId: string }
  | {
      type: "testDbSkillPull";
      connectionId: string;
      tableName: string;
      customInstructions: string;
    }
  | {
      type: "previewGuidance";
      connectionId: string;
      loadDbSkill: boolean;
      dbSkillTable: string;
      customInstructions: string;
    }
  | { type: "copySkillSql"; connectionId?: string; dialect: DbDialect; tableName: string }
  | { type: "addConnection" }
  | { type: "grantTrust" }
  | { type: "showLogs" }
  | { type: "openSettings" }
  | { type: "resetCachedTools" };
