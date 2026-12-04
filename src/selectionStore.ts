import {
  createDefaultConnectionPolicy,
  createDefaultToolPolicies,
  sanitizeToolGate,
  sanitizeToolPolicies,
  TOOL_PRESETS,
} from "./policy";
import type {
  ConnectionMcpPolicy,
  ConnectionToolPolicies,
  McpToolName,
  ToolPresetId,
} from "./types";

const LEGACY_ENABLED_IDS_KEY = "dripdbMcp.enabledConnectionIds.v1";
const POLICIES_KEY = "dripdbMcp.connectionPolicies.v1";

export interface MementoLike {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): PromiseLike<void>;
}

/**
 * Tracks per-connection MCP opt-in status and per-tool `{ gate, requireReason }`
 * policies. Connections are never exposed automatically.
 */
export class SelectionStore {
  constructor(private readonly storage: MementoLike) {}

  private readAllRaw(): Record<string, ConnectionMcpPolicy> {
    const raw = this.storage.get<unknown>(POLICIES_KEY, undefined);
    const result: Record<string, ConnectionMcpPolicy> = {};

    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
        const cleanId = id.trim();
        if (!cleanId || !entry || typeof entry !== "object") continue;
        const obj = entry as Record<string, unknown>;
        const legacyReason =
          typeof obj.requireReason === "boolean" ? obj.requireReason : undefined;
        result[cleanId] = {
          enabled: obj.enabled === true,
          tools: sanitizeToolPolicies(
            obj.tools,
            createDefaultToolPolicies(legacyReason ?? true),
            legacyReason
          ),
          loadDbSkill: obj.loadDbSkill === true,
          dbSkillTable:
            typeof obj.dbSkillTable === "string" ? obj.dbSkillTable.trim() : "",
        };
      }
      return result;
    }

    // Migrate legacy `enabledConnectionIds` list if present.
    const legacy = this.storage.get<unknown>(LEGACY_ENABLED_IDS_KEY, []);
    if (Array.isArray(legacy)) {
      for (const item of legacy) {
        if (typeof item === "string" && item.trim().length > 0) {
          result[item.trim()] = createDefaultConnectionPolicy(true, true);
        }
      }
    }
    return result;
  }

  private async writeAll(
    policies: Record<string, ConnectionMcpPolicy>
  ): Promise<void> {
    await this.storage.update(POLICIES_KEY, policies);
    const enabledIds = Object.entries(policies)
      .filter(([, p]) => p.enabled)
      .map(([id]) => id);
    await this.storage.update(LEGACY_ENABLED_IDS_KEY, enabledIds);
  }

  public getPolicy(
    connectionId: string,
    defaultRequireReason = true
  ): ConnectionMcpPolicy {
    const all = this.readAllRaw();
    const existing = all[connectionId];
    if (existing) {
      return {
        enabled: existing.enabled,
        tools: sanitizeToolPolicies(existing.tools),
        loadDbSkill: existing.loadDbSkill === true,
        dbSkillTable:
          typeof existing.dbSkillTable === "string"
            ? existing.dbSkillTable.trim()
            : "",
      };
    }
    return createDefaultConnectionPolicy(defaultRequireReason, false);
  }

  public listEnabledIds(): string[] {
    const all = this.readAllRaw();
    return Object.entries(all)
      .filter(([, policy]) => policy.enabled)
      .map(([id]) => id);
  }

  public isEnabled(connectionId: string): boolean {
    const all = this.readAllRaw();
    return all[connectionId]?.enabled === true;
  }

  public async setEnabled(
    connectionId: string,
    enabled: boolean,
    defaultRequireReason = true
  ): Promise<ConnectionMcpPolicy> {
    const cleanId = connectionId.trim();
    const all = this.readAllRaw();
    const current =
      all[cleanId] ?? createDefaultConnectionPolicy(defaultRequireReason, false);
    const updated: ConnectionMcpPolicy = {
      ...current,
      enabled,
      tools: sanitizeToolPolicies(current.tools),
    };
    all[cleanId] = updated;
    await this.writeAll(all);
    return updated;
  }

  public async setEnabledIds(
    ids: readonly string[],
    defaultRequireReason = true
  ): Promise<string[]> {
    const enabledSet = new Set(
      ids
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim())
        .filter((id) => id.length > 0)
    );
    const all = this.readAllRaw();

    for (const [id, policy] of Object.entries(all)) {
      all[id] = {
        ...policy,
        enabled: enabledSet.has(id),
      };
    }
    for (const id of enabledSet) {
      if (!all[id]) {
        all[id] = createDefaultConnectionPolicy(defaultRequireReason, true);
      }
    }

    await this.writeAll(all);
    return [...enabledSet];
  }

  public async setToolPolicy<T extends McpToolName>(
    connectionId: string,
    tool: T,
    gate: ConnectionToolPolicies[T]["gate"],
    defaultRequireReason = true
  ): Promise<ConnectionMcpPolicy> {
    const cleanId = connectionId.trim();
    const all = this.readAllRaw();
    const current =
      all[cleanId] ?? createDefaultConnectionPolicy(defaultRequireReason, false);
    const clampedGate = sanitizeToolGate(tool, gate, current.tools[tool].gate);
    const updated: ConnectionMcpPolicy = {
      ...current,
      tools: {
        ...current.tools,
        [tool]: {
          ...current.tools[tool],
          gate: clampedGate,
        },
      },
    };
    all[cleanId] = updated;
    await this.writeAll(all);
    return updated;
  }

  public async setToolRequireReason<T extends McpToolName>(
    connectionId: string,
    tool: T,
    requireReason: boolean,
    defaultRequireReason = true
  ): Promise<ConnectionMcpPolicy> {
    const cleanId = connectionId.trim();
    const all = this.readAllRaw();
    const current =
      all[cleanId] ?? createDefaultConnectionPolicy(defaultRequireReason, false);
    const updated: ConnectionMcpPolicy = {
      ...current,
      tools: {
        ...current.tools,
        [tool]: {
          ...current.tools[tool],
          requireReason,
        },
      },
    };
    all[cleanId] = updated;
    await this.writeAll(all);
    return updated;
  }

  public async setToolRateLimited<T extends McpToolName>(
    connectionId: string,
    tool: T,
    rateLimited: boolean,
    defaultRequireReason = true
  ): Promise<ConnectionMcpPolicy> {
    const cleanId = connectionId.trim();
    const all = this.readAllRaw();
    const current =
      all[cleanId] ?? createDefaultConnectionPolicy(defaultRequireReason, false);
    const updated: ConnectionMcpPolicy = {
      ...current,
      tools: {
        ...current.tools,
        [tool]: {
          ...current.tools[tool],
          rateLimited,
        },
      },
    };
    all[cleanId] = updated;
    await this.writeAll(all);
    return updated;
  }

  public async applyPreset(
    connectionId: string,
    presetId: ToolPresetId,
    defaultRequireReason = true
  ): Promise<ConnectionMcpPolicy> {
    const cleanId = connectionId.trim();
    const preset = TOOL_PRESETS[presetId];
    const all = this.readAllRaw();
    const current =
      all[cleanId] ?? createDefaultConnectionPolicy(defaultRequireReason, true);
    const updated: ConnectionMcpPolicy = {
      ...current,
      tools: {
        list_tables: { ...current.tools.list_tables, gate: preset.gates.list_tables },
        describe_table: {
          ...current.tools.describe_table,
          gate: preset.gates.describe_table,
        },
        explain_query: {
          ...current.tools.explain_query,
          gate: preset.gates.explain_query,
        },
        run_query: { ...current.tools.run_query, gate: preset.gates.run_query },
        export_query: {
          ...current.tools.export_query,
          gate: preset.gates.export_query,
        },
        execute_write: {
          ...current.tools.execute_write,
          gate: preset.gates.execute_write,
        },
        execute_script: {
          ...current.tools.execute_script,
          gate: preset.gates.execute_script,
        },
      },
    };
    all[cleanId] = updated;
    await this.writeAll(all);
    return updated;
  }

  public async setDbSkill(
    connectionId: string,
    loadDbSkill: boolean,
    dbSkillTable: string,
    defaultRequireReason = true
  ): Promise<ConnectionMcpPolicy> {
    const cleanId = connectionId.trim();
    const all = this.readAllRaw();
    const current =
      all[cleanId] ?? createDefaultConnectionPolicy(defaultRequireReason, false);
    const updated: ConnectionMcpPolicy = {
      ...current,
      loadDbSkill: loadDbSkill === true,
      dbSkillTable: dbSkillTable.trim(),
    };
    all[cleanId] = updated;
    await this.writeAll(all);
    return updated;
  }

  public async pruneUnknownIds(knownIds: ReadonlySet<string>): Promise<string[]> {
    const all = this.readAllRaw();
    let changed = false;
    for (const id of Object.keys(all)) {
      if (!knownIds.has(id)) {
        delete all[id];
        changed = true;
      }
    }
    if (changed) {
      await this.writeAll(all);
    }
    return Object.entries(all)
      .filter(([, policy]) => policy.enabled)
      .map(([id]) => id);
  }
}
