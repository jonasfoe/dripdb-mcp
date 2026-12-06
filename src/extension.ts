import * as crypto from "crypto";
import * as path from "path";
import * as vscode from "vscode";
import { DripDbMcpConfigPanel } from "./configPanel";
import { createCredentialRequest, receiveConnectionParams } from "./credentialInbox";
import { computePolicyVersionSuffix } from "./policy";
import { SelectionStore } from "./selectionStore";
import { buildConfigFromConnectionParams, setServerLogger } from "./server/config";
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

function getRuntimeSettings(): McpRuntimeSettings {
  const cfg = vscode.workspace.getConfiguration("dripdbMcp");
  return {
    requireQueryReason: cfg.get<boolean>("requireQueryReason", true),
    queryTimeoutMs: cfg.get<number>("queryTimeoutMs", 15000),
    maxPreviewRows: cfg.get<number>("maxPreviewRows", 100),
    maxPayloadBytes: cfg.get<number>("maxPayloadBytes", 65536),
    maxCellBytes: cfg.get<number>("maxCellBytes", 4096),
    maxExportRows: cfg.get<number>("maxExportRows", 1000000),
    maxConcurrentQueries: cfg.get<number>("maxConcurrentQueries", 2),
    maxQueriesPerMinute: cfg.get<number>("maxQueriesPerMinute", 60),
    exportDirectory: cfg.get<string>("exportDirectory", ".dripdb-exports"),
    dbSkillTable: cfg.get<string>("dbSkillTable", "_dripdb_mcp_skill"),
  };
}

function resolveWorkspaceExportDir(exportDirectory: string): string {
  const trimmed = exportDirectory.trim() || ".dripdb-exports";
  if (path.isAbsolute(trimmed)) {
    return path.resolve(trimmed);
  }
  const firstFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (firstFolder) {
    return path.resolve(firstFolder, trimmed);
  }
  return path.resolve(trimmed);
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
        settings.maxPreviewRows,
        settings.maxPayloadBytes,
        settings.maxCellBytes,
        settings.maxExportRows,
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
  const selectionStore = new SelectionStore(
    context.workspaceState,
    context.globalState
  );
  const changeEmitter = new vscode.EventEmitter<void>();
  const labelToConnection = new Map<string, DripDbConnectionSummary>();
  const blockedByTrust = new Set<string>();
  let promptedTrust = false;
  let lastProxyWarning = "";

  const log = (msg: string) => {
    output.appendLine(`[${new Date().toISOString()}] ${msg}`);
  };

  setServerLogger((level, msg) => log(`[server:${level}] ${msg}`));

  const httpHost = new DripDbMcpHttpHost({
    log: (level, msg) => log(`[http:${level}] ${msg}`),
  });

  const isDripDbTrustConfigured = (): boolean => {
    const trusted = vscode.workspace
      .getConfiguration("dripgrepDb")
      .get<unknown>("trustedCredentialExtensions");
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
      await httpHost.invalidateConnection(connectionId);
    } else {
      await httpHost.invalidateAll();
    }
    changeEmitter.fire();
    void updateStatusBar();
    void configPanel.refresh();
  };

  configPanel = new DripDbMcpConfigPanel({
    extensionUri: context.extensionUri,
    selectionStore,
    getDripDbApi,
    getSettings: getRuntimeSettings,
    isBlockedByTrust: (id) => blockedByTrust.has(id),
    onStateChanged: notifyChanged,
  });

  void getDripDbApi().then((api) => {
    if (api?.onDidChangeConnections) {
      context.subscriptions.push(
        api.onDidChangeConnections(() => {
          void notifyChanged();
        })
      );
    }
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
        currentSettings.exportDirectory
      );
      const policy = selectionStore.getPolicy(
        conn.id,
        currentSettings.requireQueryReason
      );
      return buildConfigFromConnectionParams({
        params: handoff.params,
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
          settings.exportDirectory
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

        await httpHost.start();
        await httpHost.syncConnections(enabledIds);

        const definitions: vscode.McpHttpServerDefinition[] = [];

        for (const conn of allConnections) {
          if (!enabledIds.has(conn.id)) continue;
          blockedByTrust.delete(conn.id);
          const policy = selectionStore.getPolicy(
            conn.id,
            settings.requireQueryReason
          );
          const label = buildServerLabel(conn);
          labelToConnection.set(label, conn);

          const route = httpHost.registerConnection(
            conn.id,
            buildHttpRouteLoader(api, conn)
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
          const version = `${SERVER_VERSION}-${httpHost.instanceId}-${computePolicyVersionSuffix(policy)}-${settingsHash}`;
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
        const api = await getDripDbApi();
        if (!api) {
          throw new Error(
            "DripDB (dripgrep.dripdb) is not available or failed to activate."
          );
        }

        let conn = labelToConnection.get(server.label);
        if (!conn) {
          const allConnections = await api.listConnections();
          conn = allConnections.find(
            (c) => buildServerLabel(c) === server.label
          );
          if (conn) {
            labelToConnection.set(server.label, conn);
          }
        }
        if (!conn) {
          throw new Error(
            `Connection metadata for "${server.label}" is no longer available.`
          );
        }

        if (!isDripDbTrustConfigured()) {
          blockedByTrust.add(conn.id);
          void updateStatusBar();
          void configPanel.refresh();
          throw new Error(
            `DripDB declined credential handoff for "${conn.name}". Run "DripDB MCP: Allow Credential Handoff in DripDB" or add "${EXTENSION_ID}" to "dripgrepDb.trustedCredentialExtensions".`
          );
        }

        await httpHost.start();
        blockedByTrust.delete(conn.id);
        const route = httpHost.registerConnection(
          conn.id,
          buildHttpRouteLoader(api, conn)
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
      await selectionStore.setEnabledIds(
        nextIds,
        getRuntimeSettings().requireQueryReason
      );
      await Promise.all(
        removedIds.map((id) => httpHost.invalidateConnection(id))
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
