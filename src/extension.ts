import * as crypto from "crypto";
import * as vscode from "vscode";
import { DripDbMcpConfigPanel } from "./configPanel";
import { createCredentialRequest, receiveConnectionParams } from "./credentialInbox";
import { computePolicyVersionSuffix } from "./policy";
import { SelectionStore } from "./selectionStore";
import { SharedUserMemento } from "./sharedUserStorage";
import { buildConfigFromConnectionParams, setServerLogger } from "./server/config";
import { MysqlAdapter } from "./server/db/mysqlAdapter";
import { PostgresAdapter } from "./server/db/postgresAdapter";
import {
  inspectDbSkillFromAdapter,
  sanitizeDbSkillTableName,
  type DbSkillPullResult,
} from "./server/dbSkill";
import { resolveExportDirectory } from "./server/guardrails";
import { DripDbMcpHttpHost } from "./server/httpHost";
import { buildServerLabel, detectLoopbackProxyHazard } from "./serverDefinition";
import type {
  DbConnectionParams,
  DripDbApiV1,
  DripDbConnectionSummary,
  McpRuntimeSettings,
} from "./types";

const EXTENSION_ID = "dripgrep.dripdb-mcp";
const DRIPDB_EXTENSION_ID = "dripgrep.dripdb";
const SERVER_VERSION = "0.1.0";
const PREFERRED_PORT_KEY = "dripdbMcp.preferredHttpPort.v1";
const ROUTE_TOKEN_SECRET_PREFIX = "dripdbMcp.httpToken.v1.";
const VALID_ROUTE_TOKEN_RE = /^[0-9a-f]{64}$/;

function getRuntimeSettings(): McpRuntimeSettings {
  const cfg = vscode.workspace.getConfiguration("dripdbMcp");
  const globalOrDefault = <T>(key: string, fallback: T): T =>
    cfg.inspect<T>(key)?.globalValue ?? fallback;
  return {
    queryTimeoutMs: globalOrDefault<number>("queryTimeoutMs", 15000),
    exportTimeoutMs: globalOrDefault<number>("exportTimeoutMs", 120000),
    maxPreviewRows: globalOrDefault<number>("maxPreviewRows", 100),
    maxPayloadBytes: globalOrDefault<number>("maxPayloadBytes", 65536),
    maxCellBytes: globalOrDefault<number>("maxCellBytes", 4096),
    maxExportRows: globalOrDefault<number>("maxExportRows", 1000000),
    maxExportMb: globalOrDefault<number>("maxExportMb", 100),
    exportStageRamMb: globalOrDefault<number>("exportStageRamMb", 100),
    maxConcurrentQueries: globalOrDefault<number>("maxConcurrentQueries", 2),
    maxQueriesPerMinute: globalOrDefault<number>("maxQueriesPerMinute", 5),
    exportDirectory: globalOrDefault<string>("exportDirectory", ".dripdb-exports"),
    dbSkillTable: globalOrDefault<string>("dbSkillTable", "_dripdb_mcp_skill"),
  };
}

function resolveWorkspaceExportDir(
  exportDirectory: string,
  onWarning?: (reason: string) => void
): string {
  const firstFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const resolved = resolveExportDirectory(exportDirectory, firstFolder);
  if (resolved.fellBackToDefault && resolved.reason) {
    onWarning?.(resolved.reason);
  }
  return resolved.path;
}

async function getDripDbApi(): Promise<DripDbApiV1 | undefined> {
  const ext = vscode.extensions.getExtension<DripDbApiV1>(DRIPDB_EXTENSION_ID);
  if (!ext) return undefined;
  return ext.isActive ? ext.exports : await ext.activate();
}

export interface DripDbMcpExports {
  receiveConnectionParams: typeof receiveConnectionParams;
}

function computeSettingsVersionSuffix(
  settings: McpRuntimeSettings,
  resolvedExportDir: string,
  dbSkillTable: string
): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify([
        settings.queryTimeoutMs,
        settings.exportTimeoutMs,
        settings.maxPreviewRows,
        settings.maxPayloadBytes,
        settings.maxCellBytes,
        settings.maxExportRows,
        settings.maxExportMb,
        settings.exportStageRamMb,
        settings.maxConcurrentQueries,
        settings.maxQueriesPerMinute,
        resolvedExportDir,
        dbSkillTable,
      ])
    )
    .digest("hex")
    .slice(0, 8);
}

export function activate(
  context: vscode.ExtensionContext
): DripDbMcpExports {
  const output = vscode.window.createOutputChannel("DripDB MCP");
  const changeEmitter = new vscode.EventEmitter<void>();
  const idToConnection = new Map<string, DripDbConnectionSummary>();
  const labelToConnection = new Map<string, DripDbConnectionSummary>();
  const blockedByTrust = new Set<string>();
  let promptedTrust = false;
  let lastProxyWarning = "";
  let lastExportDirWarning = "";

  const log = (msg: string) => {
    output.appendLine(`[${new Date().toISOString()}] ${msg}`);
  };

  let notifyChangedRef: ((connectionId?: string) => Promise<void>) | undefined;
  const sharedUserStorage = new SharedUserMemento(
    context.globalState,
    context.secrets,
    {
      onExternalChange: () => {
        log(
          "Detected User-scoped policy change from another window — refreshing MCP servers."
        );
        void notifyChangedRef?.();
      },
    }
  );
  const selectionStore = new SelectionStore(
    context.workspaceState,
    sharedUserStorage
  );

  const warnExportDir = (reason: string) => {
    if (reason && reason !== lastExportDirWarning) {
      lastExportDirWarning = reason;
      log(`[warn] ${reason}`);
    }
  };

  setServerLogger((level, msg) => log(`[server:${level}] ${msg}`));

  const httpHost = new DripDbMcpHttpHost({
    log: (level, msg) => log(`[http:${level}] ${msg}`),
  });
  const routeTokens = new Map<string, string>();
  let startHostPromise: Promise<{ host: "127.0.0.1"; port: number }> | null =
    null;

  const getOrCreateRouteToken = async (
    connectionId: string
  ): Promise<string> => {
    const cached = routeTokens.get(connectionId);
    if (cached) return cached;
    const secretKey = `${ROUTE_TOKEN_SECRET_PREFIX}${connectionId}`;
    const stored = (await context.secrets.get(secretKey))?.trim();
    if (stored && VALID_ROUTE_TOKEN_RE.test(stored)) {
      routeTokens.set(connectionId, stored);
      return stored;
    }
    const fresh = crypto.randomBytes(32).toString("hex");
    await context.secrets.store(secretKey, fresh);
    routeTokens.set(connectionId, fresh);
    return fresh;
  };

  const revokeRouteToken = async (connectionId: string): Promise<void> => {
    routeTokens.delete(connectionId);
    await context.secrets.delete(`${ROUTE_TOKEN_SECRET_PREFIX}${connectionId}`);
  };

  const ensureHttpHostStarted = async (): Promise<{
    host: "127.0.0.1";
    port: number;
  }> => {
    if (httpHost.port !== null) {
      return { host: "127.0.0.1", port: httpHost.port };
    }
    if (!startHostPromise) {
      startHostPromise = (async () => {
        const preferredPort =
          context.workspaceState.get<number>(PREFERRED_PORT_KEY);
        const res = await httpHost.start(preferredPort);
        if (
          res.port !== preferredPort &&
          res.fallbackReason !== "EADDRINUSE"
        ) {
          await context.workspaceState.update(PREFERRED_PORT_KEY, res.port);
        }
        return { host: res.host, port: res.port };
      })().catch((err) => {
        startHostPromise = null;
        throw err;
      });
    }
    return startHostPromise;
  };

  const isDripDbTrustConfigured = (): boolean => {
    const trusted = vscode.workspace
      .getConfiguration("dripgrepDb")
      .inspect<unknown>("trustedCredentialExtensions")?.globalValue;
    if (!Array.isArray(trusted)) return true;
    return trusted.some(
      (entry) =>
        typeof entry === "string" &&
        entry.trim().toLowerCase() === EXTENSION_ID
    );
  };

  const proxyWarning = detectLoopbackProxyHazard(process.env);
  if (proxyWarning) {
    lastProxyWarning = proxyWarning;
    log(`[warn] ${proxyWarning}`);
  }

  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    90
  );
  statusBarItem.command = "dripdbMcp.configure";

  const updateStatusBar = async () => {
    await sharedUserStorage.ready();
    const api = await getDripDbApi();
    const conns = api ? await api.listConnections() : [];
    const enabled = new Set(selectionStore.listEnabledIds());
    const exposed = conns.filter((c) => enabled.has(c.id));
    const blockedCount = exposed.filter((c) => blockedByTrust.has(c.id)).length;

    if (blockedCount > 0) {
      statusBarItem.text = "$(warning) DripDB MCP: Trust needed";
      statusBarItem.backgroundColor = new vscode.ThemeColor(
        "statusBarItem.warningBackground"
      );
      statusBarItem.tooltip =
        "DripDB declined credential handoff — click to configure DripDB MCP";
    } else if (exposed.length > 0) {
      statusBarItem.text = `$(database) DripDB MCP: ${exposed.length} exposed`;
      statusBarItem.backgroundColor = undefined;
      statusBarItem.tooltip = `Exposing ${exposed.map((c) => c.name).join(", ")} — click to configure`;
    } else {
      statusBarItem.text = "$(database) DripDB MCP: Off";
      statusBarItem.backgroundColor = undefined;
      statusBarItem.tooltip = "No DripDB connections exposed — click to configure";
    }
    statusBarItem.show();
  };

  let configPanel: DripDbMcpConfigPanel;

  const notifyChanged = async (connectionId?: string): Promise<void> => {
    if (connectionId) {
      if (!selectionStore.isEnabled(connectionId)) {
        await httpHost.removeConnection(connectionId);
        await revokeRouteToken(connectionId);
      } else {
        await httpHost.invalidateConnection(connectionId);
      }
    } else {
      await httpHost.invalidateAll();
      await syncEnabledHttpRoutes().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        log(`[warn] Failed syncing HTTP routes: ${msg}`);
      });
    }
    changeEmitter.fire();
    void updateStatusBar();
    void configPanel.refresh();
  };
  notifyChangedRef = notifyChanged;

  const pullDbSkillForConnection = async (
    connectionId: string,
    rawTableName: string
  ): Promise<DbSkillPullResult> => {
    const currentSettings = getRuntimeSettings();
    const effectiveTable =
      rawTableName.trim() ||
      currentSettings.dbSkillTable.trim() ||
      "_dripdb_mcp_skill";
    if (!sanitizeDbSkillTableName(effectiveTable)) {
      return {
        status: "invalid_table",
        tableName: effectiveTable,
        skill: null,
        error: 'Invalid table identifier (expected "table" or "schema.table").',
      };
    }

    const api = await getDripDbApi();
    const allConnections = api ? await api.listConnections() : [];
    const conn = allConnections.find((c) => c.id === connectionId);
    if (!api || !conn) {
      return {
        status: "error",
        tableName: effectiveTable,
        skill: null,
        error: "Connection not found in DripDB.",
      };
    }

    const handoff = await fetchCredentials(api, conn);
    if (!handoff.ok) {
      if (handoff.reason === "declined") {
        blockedByTrust.add(conn.id);
        void updateStatusBar();
        void configPanel.refresh();
        return {
          status: "error",
          tableName: effectiveTable,
          skill: null,
          error: `DripDB declined credential handoff for "${conn.name}". Run "DripDB MCP: Allow Credential Handoff in DripDB".`,
        };
      }
      return {
        status: "error",
        tableName: effectiveTable,
        skill: null,
        error: `Timed out waiting for DripDB credentials for "${conn.name}".`,
      };
    }

    blockedByTrust.delete(conn.id);
    const resolvedExportDir = resolveWorkspaceExportDir(
      currentSettings.exportDirectory,
      warnExportDir
    );
    const policy = selectionStore.getPolicy(conn.id);
    const cfg = buildConfigFromConnectionParams({
      params: { ...handoff.params, id: conn.id, name: conn.name },
      settings: currentSettings,
      policy,
      resolvedExportDir,
    });
    const adapter =
      cfg.dialect === "postgres"
        ? new PostgresAdapter(cfg)
        : new MysqlAdapter(cfg);
    try {
      return await inspectDbSkillFromAdapter(
        adapter,
        cfg.dialect,
        effectiveTable,
        4000,
        cfg.database
      );
    } finally {
      await adapter.close().catch(() => {});
    }
  };

  configPanel = new DripDbMcpConfigPanel({
    extensionUri: context.extensionUri,
    selectionStore,
    ensureReady: () => sharedUserStorage.ready(),
    getDripDbApi,
    getSettings: getRuntimeSettings,
    isBlockedByTrust: (id) => blockedByTrust.has(id),
    onStateChanged: notifyChanged,
    pullDbSkill: pullDbSkillForConnection,
  });

  const syncEnabledHttpRoutes = async (): Promise<void> => {
    await sharedUserStorage.ready();
    const api = await getDripDbApi();
    if (!api) {
      log(
        "[warn] DripDB (dripgrep.dripdb) is unavailable or disabled in this window — ensure both dripgrep.dripdb and dripgrep.dripdb-mcp are enabled for the Agents window."
      );
      return;
    }
    const allConnections = await api.listConnections();
    const knownIds = new Set(allConnections.map((c) => c.id));
    const enabledIds = new Set(
      selectionStore.listEnabledIds().filter((id) => knownIds.has(id))
    );
    if (enabledIds.size === 0 || !isDripDbTrustConfigured()) {
      await httpHost.syncConnections(new Set());
      for (const conn of allConnections) {
        if (!enabledIds.has(conn.id)) {
          await revokeRouteToken(conn.id);
        }
      }
      return;
    }
    await ensureHttpHostStarted();
    await httpHost.syncConnections(enabledIds);
    for (const conn of allConnections) {
      if (!enabledIds.has(conn.id)) {
        await revokeRouteToken(conn.id);
        continue;
      }
      const token = await getOrCreateRouteToken(conn.id);
      httpHost.registerConnection(
        conn.id,
        buildHttpRouteLoader(api, conn),
        token
      );
    }
  };

  void getDripDbApi().then(async (api) => {
    if (api?.onDidChangeConnections) {
      context.subscriptions.push(
        api.onDidChangeConnections(() => {
          void notifyChanged();
        })
      );
    }
    await syncEnabledHttpRoutes().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      log(`[warn] Eager HTTP route warmup skipped: ${msg}`);
    });
    // Emit an initial change on startup so VS Code refreshes any stale cached
    // MCP server definitions carried over from a previous extension install.
    changeEmitter.fire();
    void updateStatusBar();
    void configPanel.refresh();
  });

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("dripdbMcp") ||
        e.affectsConfiguration("dripgrepDb.trustedCredentialExtensions")
      ) {
        blockedByTrust.clear();
        promptedTrust = false;
        void notifyChanged();
      }
    })
  );

  async function fetchCredentials(
    api: DripDbApiV1,
    conn: DripDbConnectionSummary
  ): Promise<
    | { ok: true; params: DbConnectionParams }
    | { ok: false; reason: "declined" | "timeout" }
  > {
    const req = createCredentialRequest(5000);
    const delivered = await api.deliverCredentials(
      conn.uri,
      req.requestId,
      EXTENSION_ID
    );
    if (!delivered) {
      req.cancel();
      return { ok: false, reason: "declined" };
    }
    const params = await req.promise;
    if (!params) {
      return { ok: false, reason: "timeout" };
    }
    return { ok: true, params };
  }

  const buildHttpRouteLoader = (
    api: DripDbApiV1,
    conn: DripDbConnectionSummary
  ) => {
    return async () => {
      if (!selectionStore.isEnabled(conn.id)) {
        throw new Error(`Connection "${conn.name}" is disabled in DripDB MCP.`);
      }
      const handoff = await fetchCredentials(api, conn);
      if (!handoff.ok) {
        if (handoff.reason === "declined") {
          blockedByTrust.add(conn.id);
          void updateStatusBar();
          void configPanel.refresh();
          throw new Error(
            `DripDB declined credential handoff for "${conn.name}". Run "DripDB MCP: Allow Credential Handoff in DripDB" or add "${EXTENSION_ID}" to "dripgrepDb.trustedCredentialExtensions".`
          );
        }
        throw new Error(
          `Timed out waiting for DripDB credentials for "${conn.name}".`
        );
      }
      blockedByTrust.delete(conn.id);
      const currentSettings = getRuntimeSettings();
      const resolvedExportDir = resolveWorkspaceExportDir(
        currentSettings.exportDirectory,
        warnExportDir
      );
      const policy = selectionStore.getPolicy(conn.id);
      return buildConfigFromConnectionParams({
        params: { ...handoff.params, id: conn.id, name: conn.name },
        settings: currentSettings,
        policy,
        resolvedExportDir,
      });
    };
  };

  const provider: vscode.McpServerDefinitionProvider<vscode.McpHttpServerDefinition> =
    {
      onDidChangeMcpServerDefinitions: changeEmitter.event,

      async provideMcpServerDefinitions(): Promise<vscode.McpHttpServerDefinition[]> {
        await sharedUserStorage.ready();
        idToConnection.clear();
        labelToConnection.clear();
        const api = await getDripDbApi();
        if (!api) {
          log("DripDB extension (dripgrep.dripdb) is not installed or failed to activate.");
          await httpHost.syncConnections(new Set());
          return [];
        }

        const allConnections = await api.listConnections();
        const knownIds = new Set(allConnections.map((c) => c.id));
        const enabledIds = new Set(
          selectionStore.listEnabledIds().filter((id) => knownIds.has(id))
        );
        if (enabledIds.size === 0) {
          if (allConnections.length === 0) {
            log(
              "0 DripDB connections found in this window (add a connection in DripDB, or open an editor window with existing connections once to sync them to shared storage)."
            );
          } else {
            log(
              `0 of ${allConnections.length} DripDB connection(s) are exposed in this window (Workspace-scoped opt-ins apply only to that folder; switch to "Scope: User (All)" in DripDB MCP configuration to expose connections in the Agents window and all workspaces).`
            );
          }
          await httpHost.syncConnections(new Set());
          return [];
        }

        const settings = getRuntimeSettings();
        const proxyWarn = detectLoopbackProxyHazard(process.env);
        if (proxyWarn && proxyWarn !== lastProxyWarning) {
          lastProxyWarning = proxyWarn;
          log(`[warn] ${proxyWarn}`);
        }
        const resolvedExportDir = resolveWorkspaceExportDir(
          settings.exportDirectory,
          warnExportDir
        );

        if (!isDripDbTrustConfigured()) {
          for (const id of enabledIds) {
            blockedByTrust.add(id);
          }
          log(
            `DripDB declined credential handoff: ensure "${EXTENSION_ID}" is listed in "dripgrepDb.trustedCredentialExtensions".`
          );
          await httpHost.syncConnections(new Set());
          void updateStatusBar();
          void configPanel.refresh();
          if (!promptedTrust) {
            promptedTrust = true;
            void vscode.window
              .showWarningMessage(
                `DripDB declined credential handoff to "${EXTENSION_ID}". Add "${EXTENSION_ID}" to "dripgrepDb.trustedCredentialExtensions"?`,
                "Allow DripDB MCP",
                "Show Log"
              )
              .then((choice) => {
                if (choice === "Allow DripDB MCP") {
                  void vscode.commands.executeCommand("dripdbMcp.grantDripDbTrust");
                } else if (choice === "Show Log") {
                  output.show(true);
                }
              });
          }
          return [];
        }

        await ensureHttpHostStarted();
        await httpHost.syncConnections(enabledIds);

        const definitions: vscode.McpHttpServerDefinition[] = [];

        for (const conn of allConnections) {
          if (!enabledIds.has(conn.id)) continue;
          blockedByTrust.delete(conn.id);
          const policy = selectionStore.getPolicy(conn.id);
          const label = buildServerLabel(conn);
          idToConnection.set(conn.id, conn);
          labelToConnection.set(label, conn);

          const token = await getOrCreateRouteToken(conn.id);
          const route = httpHost.registerConnection(
            conn.id,
            buildHttpRouteLoader(api, conn),
            token
          );
          const resolvedSkillTable =
            policy.loadDbSkill === true
              ? policy.dbSkillTable?.trim() || settings.dbSkillTable.trim()
              : "";
          const settingsHash = computeSettingsVersionSuffix(
            settings,
            resolvedExportDir,
            resolvedSkillTable
          );
          const version = `${SERVER_VERSION}-${computePolicyVersionSuffix(policy)}-${settingsHash}`;
          log(
            `Prepared HTTP MCP server "${label}" (${route.url}, credentials isolated in Extension Host).`
          );
          definitions.push(
            new vscode.McpHttpServerDefinition(
              label,
              vscode.Uri.parse(route.url),
              route.headers,
              version
            )
          );
        }

        void updateStatusBar();
        void configPanel.refresh();

        return definitions;
      },

      async resolveMcpServerDefinition(
        server: vscode.McpHttpServerDefinition
      ): Promise<vscode.McpHttpServerDefinition> {
        await sharedUserStorage.ready();
        const api = await getDripDbApi();
        if (!api) {
          throw new Error(
            "DripDB (dripgrep.dripdb) is not available or failed to activate."
          );
        }

        let uriPath = server.uri?.path ?? "";
        if (typeof server.uri?.toString === "function") {
          try {
            uriPath = new URL(server.uri.toString()).pathname;
          } catch {
            // Fall back to server.uri.path
          }
        }
        const uriMatch = /^\/mcp\/([^/]+)$/.exec(uriPath);
        let uriConnId: string | undefined;
        if (uriMatch) {
          try {
            uriConnId = decodeURIComponent(uriMatch[1]);
          } catch {
            uriConnId = undefined;
          }
        }
        let conn = uriConnId ? idToConnection.get(uriConnId) : undefined;
        if (!conn && uriConnId) {
          const allConnections = await api.listConnections();
          conn = allConnections.find((c) => c.id === uriConnId);
          if (conn) {
            idToConnection.set(conn.id, conn);
            labelToConnection.set(buildServerLabel(conn), conn);
          }
        }
        if (!conn && !uriConnId) {
          conn = labelToConnection.get(server.label);
        }
        if (!conn && !uriConnId) {
          const allConnections = await api.listConnections();
          conn = allConnections.find(
            (c) => buildServerLabel(c) === server.label
          );
          if (conn) {
            idToConnection.set(conn.id, conn);
            labelToConnection.set(server.label, conn);
          }
        }
        if (!conn) {
          throw new Error(
            `Connection metadata for "${server.label}" is no longer available.`
          );
        }

        if (!selectionStore.isEnabled(conn.id)) {
          await httpHost.removeConnection(conn.id);
          await revokeRouteToken(conn.id);
          throw new Error(`Connection "${conn.name}" is disabled in DripDB MCP.`);
        }

        if (!isDripDbTrustConfigured()) {
          blockedByTrust.add(conn.id);
          void updateStatusBar();
          void configPanel.refresh();
          throw new Error(
            `DripDB declined credential handoff for "${conn.name}". Run "DripDB MCP: Allow Credential Handoff in DripDB" or add "${EXTENSION_ID}" to "dripgrepDb.trustedCredentialExtensions".`
          );
        }

        await ensureHttpHostStarted();
        blockedByTrust.delete(conn.id);
        const token = await getOrCreateRouteToken(conn.id);
        const route = httpHost.registerConnection(
          conn.id,
          buildHttpRouteLoader(api, conn),
          token
        );
        server.uri = vscode.Uri.parse(route.url);
        server.headers = route.headers;
        log(`[resolve] Resolved HTTP MCP "${server.label}" -> ${route.url}`);
        return server;
      },
    };

  const providerDisposable = vscode.lm.registerMcpServerDefinitionProvider(
    "dripdbMcp.databases",
    provider
  );

  const grantTrustCmd = vscode.commands.registerCommand(
    "dripdbMcp.grantDripDbTrust",
    async () => {
      const cfg = vscode.workspace.getConfiguration("dripgrepDb");
      const current = cfg.get<string[]>("trustedCredentialExtensions", []);
      const list = Array.isArray(current) ? [...current] : [];
      const already = list.some(
        (entry) =>
          typeof entry === "string" &&
          entry.trim().toLowerCase() === EXTENSION_ID
      );
      if (!already) {
        list.push(EXTENSION_ID);
        await cfg.update(
          "trustedCredentialExtensions",
          list,
          vscode.ConfigurationTarget.Global
        );
      }
      blockedByTrust.clear();
      promptedTrust = false;
      await notifyChanged();
      void vscode.window.showInformationMessage(
        `Added "${EXTENSION_ID}" to dripgrepDb.trustedCredentialExtensions.`
      );
    }
  );

  const showLogsCmd = vscode.commands.registerCommand(
    "dripdbMcp.showLogs",
    () => {
      output.show(true);
    }
  );

  const selectCmd = vscode.commands.registerCommand(
    "dripdbMcp.selectConnections",
    async () => {
      await sharedUserStorage.ready();
      const api = await getDripDbApi();
      if (!api) {
        void vscode.window.showErrorMessage(
          "DripDB (dripgrep.dripdb) must be installed and active to select connections."
        );
        return;
      }

      const connections = await api.listConnections();
      if (connections.length === 0) {
        const choice = await vscode.window.showInformationMessage(
          "No saved DripDB connections found. Add a connection in DripDB first.",
          "Add Database Connection"
        );
        if (choice === "Add Database Connection") {
          await vscode.commands.executeCommand("dripgrepDb.addConnection");
        }
        return;
      }

      const enabled = new Set(selectionStore.listEnabledIds());
      const picks = await vscode.window.showQuickPick(
        connections.map((conn) => {
          const scopeLabel =
            selectionStore.getScope(conn.id) === "user" ? "User" : "Workspace";
          return {
            label: conn.name,
            description: `${conn.format === "postgres" ? "PostgreSQL" : "MySQL"} · ${conn.detail} · ${scopeLabel}`,
            picked: enabled.has(conn.id),
            connId: conn.id,
          };
        }),
        {
          title: "DripDB MCP: Select Connections to Expose",
          placeHolder:
            "Choose which saved DripDB connections should be exposed as MCP servers",
          canPickMany: true,
          ignoreFocusOut: true,
        }
      );

      if (!picks) return;
      const prevEnabled = new Set(selectionStore.listEnabledIds());
      const nextIds = picks.map((p) => p.connId);
      const nextSet = new Set(nextIds);
      const removedIds = [...prevEnabled].filter((id) => !nextSet.has(id));
      await selectionStore.setEnabledIds(nextIds);
      await Promise.all(
        removedIds.map(async (id) => {
          await httpHost.removeConnection(id);
          await revokeRouteToken(id);
        })
      );
      changeEmitter.fire();
      void updateStatusBar();
      void configPanel.refresh();

      void vscode.window.showInformationMessage(
        nextIds.length === 0
          ? "No DripDB connections are exposed to MCP."
          : `Exposed ${nextIds.length} DripDB connection(s) to MCP.`
      );
    }
  );

  const configureCmd = vscode.commands.registerCommand(
    "dripdbMcp.configure",
    () => {
      configPanel.show();
    }
  );

  const statusCmd = vscode.commands.registerCommand(
    "dripdbMcp.showStatus",
    async () => {
      await sharedUserStorage.ready();
      const api = await getDripDbApi();
      const connections = api ? await api.listConnections() : [];
      const enabled = new Set(selectionStore.listEnabledIds());
      const exposed = connections.filter((c) => enabled.has(c.id));
      const summary =
        exposed.length === 0
          ? "DripDB MCP: 0 connections exposed (Extension-Host HTTP)."
          : `DripDB MCP: exposing ${exposed.map((c) => c.name).join(", ")} (Extension-Host HTTP).`;

      const action = await vscode.window.showInformationMessage(
        summary,
        "Open Configuration"
      );
      if (action === "Open Configuration") {
        await vscode.commands.executeCommand("dripdbMcp.configure");
      }
    }
  );

  const addCmd = vscode.commands.registerCommand(
    "dripdbMcp.addConnection",
    async () => {
      await vscode.commands.executeCommand("dripgrepDb.addConnection");
    }
  );

  context.subscriptions.push(
    output,
    sharedUserStorage,
    changeEmitter,
    statusBarItem,
    configPanel,
    providerDisposable,
    configureCmd,
    grantTrustCmd,
    showLogsCmd,
    selectCmd,
    statusCmd,
    addCmd,
    {
      dispose: () => {
        setServerLogger(null);
        void httpHost.close();
      },
    }
  );

  return { receiveConnectionParams };
}

export function deactivate(): void {}
