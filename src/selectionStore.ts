import {
  createDefaultConnectionPolicy,
  createDefaultToolPolicies,
  sanitizeConnectionLimits,
  sanitizeCustomInstructions,
  sanitizeToolGate,
  sanitizeToolPolicies,
  TOOL_PRESETS,
} from "./policy";
import type {
  ConnectionLimitsOverride,
  ConnectionMcpPolicy,
  ConnectionToolPolicies,
  McpToolName,
  PolicyScope,
  ToolPresetId,
} from "./types";

const LEGACY_ENABLED_IDS_KEY = "dripdbMcp.enabledConnectionIds.v1";
const POLICIES_KEY = "dripdbMcp.connectionPolicies.v1";

export interface MementoLike {
  get<T>(key: string, defaultValue: T): T;
  update(key: string, value: unknown): PromiseLike<void>;
}

/**
 * Tracks per-connection MCP opt-in status and per-tool policies across
 * workspace storage (`workspaceState`) and optional user storage (`globalState`).
 * Connections are never exposed automatically.
 */
export class SelectionStore {
  constructor(
    private readonly workspaceStorage: MementoLike,
    private readonly userStorage?: MementoLike
  ) {}

  private readAllRaw(
    storage: MementoLike,
    allowLegacyMigration: boolean
  ): Record<string, ConnectionMcpPolicy> {
    const raw = storage.get<unknown>(POLICIES_KEY, undefined);
    const result: Record<string, ConnectionMcpPolicy> = {};

    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [id, entry] of Object.entries(raw as Record<string, unknown>)) {
        const cleanId = id.trim();
        if (!cleanId || !entry || typeof entry !== "object") continue;
        const obj = entry as Record<string, unknown>;
        const legacyReason =
          typeof obj.requireReason === "boolean" ? obj.requireReason : undefined;
        const limits = sanitizeConnectionLimits(obj.limits);
        const customInstructions = sanitizeCustomInstructions(
          obj.customInstructions
        );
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
          customInstructions,
          ...(limits ? { limits } : {}),
        };
      }
      return result;
    }

    if (allowLegacyMigration) {
      const legacy = storage.get<unknown>(LEGACY_ENABLED_IDS_KEY, []);
      if (Array.isArray(legacy)) {
        for (const item of legacy) {
          if (typeof item === "string" && item.trim().length > 0) {
            result[item.trim()] = createDefaultConnectionPolicy(true, true);
          }
        }
      }
    }
    return result;
  }

  private async writeAll(
    storage: MementoLike,
    policies: Record<string, ConnectionMcpPolicy>,
    writeLegacyMirror: boolean
  ): Promise<void> {
    await storage.update(POLICIES_KEY, policies);
    if (writeLegacyMirror) {
      const enabledIds = Object.entries(policies)
        .filter(([, p]) => p.enabled)
        .map(([id]) => id);
      await storage.update(LEGACY_ENABLED_IDS_KEY, enabledIds);
    }
  }

  private readMergedAll(): Record<string, ConnectionMcpPolicy> {
    const userAll = this.userStorage
      ? this.readAllRaw(this.userStorage, false)
      : {};
    const wsAll = this.readAllRaw(this.workspaceStorage, true);
    return { ...userAll, ...wsAll };
  }

  public getScope(connectionId: string): PolicyScope {
    const cleanId = connectionId.trim();
    if (!cleanId) return "workspace";
    const wsAll = this.readAllRaw(this.workspaceStorage, true);
    if (Object.prototype.hasOwnProperty.call(wsAll, cleanId)) {
      return "workspace";
    }
    if (this.userStorage) {
      const userAll = this.readAllRaw(this.userStorage, false);
      if (Object.prototype.hasOwnProperty.call(userAll, cleanId)) {
        return "user";
      }
    }
    return "workspace";
  }

  private async updateConnection(
    connectionId: string,
    defaultRequireReason: boolean,
    fallbackEnabled: boolean,
    updater: (current: ConnectionMcpPolicy) => ConnectionMcpPolicy
  ): Promise<ConnectionMcpPolicy> {
    const cleanId = connectionId.trim();
    const useUser = this.getScope(cleanId) === "user" && Boolean(this.userStorage);
    const storage = useUser ? this.userStorage! : this.workspaceStorage;
    const all = this.readAllRaw(storage, !useUser);
    const current =
      all[cleanId] ??
      createDefaultConnectionPolicy(defaultRequireReason, fallbackEnabled);
    const updated = updater(current);
    all[cleanId] = updated;
    await this.writeAll(storage, all, !useUser);
    return updated;
  }

  public getPolicy(
    connectionId: string,
    defaultRequireReason = true
  ): ConnectionMcpPolicy {
    const all = this.readMergedAll();
    const existing = all[connectionId];
    if (existing) {
      const limits = sanitizeConnectionLimits(existing.limits);
      return {
        enabled: existing.enabled,
        tools: sanitizeToolPolicies(existing.tools),
        loadDbSkill: existing.loadDbSkill === true,
        dbSkillTable:
          typeof existing.dbSkillTable === "string"
            ? existing.dbSkillTable.trim()
            : "",
        customInstructions: sanitizeCustomInstructions(
          existing.customInstructions
        ),
        ...(limits ? { limits } : {}),
      };
    }
    return createDefaultConnectionPolicy(defaultRequireReason, false);
  }

  public listEnabledIds(): string[] {
    const all = this.readMergedAll();
    return Object.entries(all)
      .filter(([, policy]) => policy.enabled)
      .map(([id]) => id);
  }

  public isEnabled(connectionId: string): boolean {
    const all = this.readMergedAll();
    return all[connectionId]?.enabled === true;
  }

  public async setScope(
    connectionId: string,
    scope: PolicyScope,
    defaultRequireReason = true
  ): Promise<{ scope: PolicyScope; policy: ConnectionMcpPolicy }> {
    const cleanId = connectionId.trim();
    const current = this.getPolicy(cleanId, defaultRequireReason);
    if (!this.userStorage) {
      return { scope: "workspace", policy: current };
    }

    const wsAll = this.readAllRaw(this.workspaceStorage, true);
    const userAll = this.readAllRaw(this.userStorage, false);

    if (scope === "user") {
      userAll[cleanId] = current;
      await this.writeAll(this.userStorage, userAll, false);
      if (Object.prototype.hasOwnProperty.call(wsAll, cleanId)) {
        delete wsAll[cleanId];
        await this.writeAll(this.workspaceStorage, wsAll, true);
      }
      return { scope: "user", policy: current };
    }

    wsAll[cleanId] = current;
    await this.writeAll(this.workspaceStorage, wsAll, true);
    if (Object.prototype.hasOwnProperty.call(userAll, cleanId)) {
      delete userAll[cleanId];
      await this.writeAll(this.userStorage, userAll, false);
    }
    return { scope: "workspace", policy: current };
  }

  public async setEnabled(
    connectionId: string,
    enabled: boolean,
    defaultRequireReason = true
  ): Promise<ConnectionMcpPolicy> {
    return this.updateConnection(
      connectionId,
      defaultRequireReason,
      false,
      (current) => ({
        ...current,
        enabled,
        tools: sanitizeToolPolicies(current.tools),
      })
    );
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
    const wsAll = this.readAllRaw(this.workspaceStorage, true);
    const userAll = this.userStorage
      ? this.readAllRaw(this.userStorage, false)
      : null;

    for (const [id, policy] of Object.entries(wsAll)) {
      wsAll[id] = {
        ...policy,
        enabled: enabledSet.has(id),
      };
    }

    if (userAll) {
      let userChanged = false;
      for (const [id, policy] of Object.entries(userAll)) {
        if (!Object.prototype.hasOwnProperty.call(wsAll, id)) {
          const nextEnabled = enabledSet.has(id);
          if (policy.enabled !== nextEnabled) {
            userAll[id] = {
              ...policy,
              enabled: nextEnabled,
            };
            userChanged = true;
          }
        }
      }
      if (userChanged) {
        await this.writeAll(this.userStorage!, userAll, false);
      }
    }

    for (const id of enabledSet) {
      const inWs = Object.prototype.hasOwnProperty.call(wsAll, id);
      const inUser =
        userAll !== null && Object.prototype.hasOwnProperty.call(userAll, id);
      if (!inWs && !inUser) {
        wsAll[id] = createDefaultConnectionPolicy(defaultRequireReason, true);
      }
    }

    await this.writeAll(this.workspaceStorage, wsAll, true);
    return [...enabledSet];
  }

  public async setToolPolicy<T extends McpToolName>(
    connectionId: string,
    tool: T,
    gate: ConnectionToolPolicies[T]["gate"],
    defaultRequireReason = true
  ): Promise<ConnectionMcpPolicy> {
    return this.updateConnection(
      connectionId,
      defaultRequireReason,
      false,
      (current) => {
        const clampedGate = sanitizeToolGate(
          tool,
          gate,
          current.tools[tool].gate
        );
        return {
          ...current,
          tools: {
            ...current.tools,
            [tool]: {
              ...current.tools[tool],
              gate: clampedGate,
            },
          },
        };
      }
    );
  }

  public async setToolRequireReason<T extends McpToolName>(
    connectionId: string,
    tool: T,
    requireReason: boolean,
    defaultRequireReason = true
  ): Promise<ConnectionMcpPolicy> {
    return this.updateConnection(
      connectionId,
      defaultRequireReason,
      false,
      (current) => ({
        ...current,
        tools: {
          ...current.tools,
          [tool]: {
            ...current.tools[tool],
            requireReason,
          },
        },
      })
    );
  }

  public async setToolRateLimited<T extends McpToolName>(
    connectionId: string,
    tool: T,
    rateLimited: boolean,
    defaultRequireReason = true
  ): Promise<ConnectionMcpPolicy> {
    return this.updateConnection(
      connectionId,
      defaultRequireReason,
      false,
      (current) => ({
        ...current,
        tools: {
          ...current.tools,
          [tool]: {
            ...current.tools[tool],
            rateLimited,
          },
        },
      })
    );
  }

  public async applyPreset(
    connectionId: string,
    presetId: ToolPresetId,
    defaultRequireReason = true
  ): Promise<ConnectionMcpPolicy> {
    const preset = TOOL_PRESETS[presetId];
    return this.updateConnection(
      connectionId,
      defaultRequireReason,
      false,
      (current) => ({
        ...current,
        tools: {
          list_tables: {
            ...current.tools.list_tables,
            gate: preset.gates.list_tables,
          },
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
      })
    );
  }

  public async setDbSkill(
    connectionId: string,
    loadDbSkill: boolean,
    dbSkillTable: string,
    defaultRequireReason = true
  ): Promise<ConnectionMcpPolicy> {
    return this.updateConnection(
      connectionId,
      defaultRequireReason,
      false,
      (current) => ({
        ...current,
        loadDbSkill: loadDbSkill === true,
        dbSkillTable: dbSkillTable.trim(),
      })
    );
  }

  public async setCustomInstructions(
    connectionId: string,
    customInstructions: string,
    defaultRequireReason = true
  ): Promise<ConnectionMcpPolicy> {
    const cleanNotes = sanitizeCustomInstructions(customInstructions);
    return this.updateConnection(
      connectionId,
      defaultRequireReason,
      false,
      (current) => ({
        ...current,
        customInstructions: cleanNotes,
      })
    );
  }

  public async setLimits(
    connectionId: string,
    limits: ConnectionLimitsOverride | undefined,
    defaultRequireReason = true
  ): Promise<ConnectionMcpPolicy> {
    const cleanLimits = sanitizeConnectionLimits(limits);
    return this.updateConnection(
      connectionId,
      defaultRequireReason,
      false,
      (current) => {
        const next: ConnectionMcpPolicy = { ...current };
        if (cleanLimits) {
          next.limits = cleanLimits;
        } else {
          delete next.limits;
        }
        return next;
      }
    );
  }

  public async pruneUnknownIds(knownIds: ReadonlySet<string>): Promise<string[]> {
    const all = this.readAllRaw(this.workspaceStorage, true);
    let changed = false;
    for (const id of Object.keys(all)) {
      if (!knownIds.has(id)) {
        delete all[id];
        changed = true;
      }
    }
    if (changed) {
      await this.writeAll(this.workspaceStorage, all, true);
    }
    return this.listEnabledIds().filter((id) => knownIds.has(id));
  }
}
