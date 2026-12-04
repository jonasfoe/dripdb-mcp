import * as path from "path";
import * as vscode from "vscode";
import { DripDbMcpConfigPanel } from "./configPanel";
import { createCredentialRequest, receiveConnectionParams } from "./credentialInbox";
import { computePolicyVersionSuffix } from "./policy";
import { SelectionStore } from "./selectionStore";
import {
  buildBaseServerEnv,
  buildServerLabel,
  injectCredentialsIntoEnv,
  redactEnvForDiagnostics,
  resolveNodeLaunchCommand,
} from "./serverDefinition";
import type {
  DbConnectionParams,
  DripDbApiV1,
  DripDbConnectionSummary,
  McpRuntimeSettings,
  NodeRuntimeMode,
} from "./types";

const EXTENSION_ID = "dripgrep.dripdb-mcp";
const DRIPDB_EXTENSION_ID = "dripgrep.dripdb";
const SERVER_VERSION = "0.1.0";

function getRuntimeSettings(): McpRuntimeSettings {
  const cfg = vscode.workspace.getConfiguration("dripdbMcp");
  return {
    nodeRuntime: cfg.get<NodeRuntimeMode>("nodeRuntime", "auto"),
    customNodePath: cfg.get<string>("customNodePath", ""),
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

export function activate(
  context: vscode.ExtensionContext
): DripDbMcpExports {
  const output = vscode.window.createOutputChannel("DripDB MCP");
  const selectionStore = new SelectionStore(context.workspaceState);
  const changeEmitter = new vscode.EventEmitter<void>();
  const labelToConnection = new Map<string, DripDbConnectionSummary>();
  const blockedByTrust = new Set<string>();
  let promptedTrust = false;

  const log = (msg: string) => {
    output.appendLine(`[${new Date().toISOString()}] ${msg}`);
  };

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

  const notifyAllChanged = () => {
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
    onStateChanged: notifyAllChanged,
  });

  void getDripDbApi().then((api) => {
    if (api?.onDidChangeConnections) {
      context.subscriptions.push(
        api.onDidChangeConnections(() => {
          notifyAllChanged();
        })
      );
    }
    // Emit an initial change on startup so VS Code invalidates any stale cached
    // McpStdioServerDefinition carried over from a previous extension install.
    notifyAllChanged();
  });

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration("dripdbMcp") ||
        e.affectsConfiguration("dripgrepDb.trustedCredentialExtensions")
      ) {
        blockedByTrust.clear();
        promptedTrust = false;
        notifyAllChanged();
      }
    })
  );

  const serverScriptPath = context.asAbsolutePath(
    path.join("dist", "mcp-server.cjs")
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

  function stripBootstrapArg(args: readonly string[]): string[] {
    const cleaned: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === "--bootstrap-url") {
        i += 1;
        continue;
      }
      if (arg.startsWith("--bootstrap-url=")) {
        continue;
      }
      cleaned.push(arg);
    }
    return cleaned;
  }

  const provider: vscode.McpServerDefinitionProvider<vscode.McpStdioServerDefinition> =
    {
      onDidChangeMcpServerDefinitions: changeEmitter.event,

      async provideMcpServerDefinitions(): Promise<vscode.McpStdioServerDefinition[]> {
        labelToConnection.clear();
        const api = await getDripDbApi();
        if (!api) {
          log("DripDB extension (dripgrep.dripdb) is not installed or failed to activate.");
          return [];
        }

        const allConnections = await api.listConnections();
        const knownIds = new Set(allConnections.map((c) => c.id));
        const enabledIds = new Set(await selectionStore.pruneUnknownIds(knownIds));
        if (enabledIds.size === 0) return [];

        const settings = getRuntimeSettings();
        const launch = resolveNodeLaunchCommand({
          mode: settings.nodeRuntime,
          customNodePath: settings.customNodePath,
          processExecPath: process.execPath,
          serverScriptPath,
        });
        const resolvedExportDir = resolveWorkspaceExportDir(
          settings.exportDirectory
        );
        const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri;

        const definitions: vscode.McpStdioServerDefinition[] = [];
        let sawDecline = false;

        for (const conn of allConnections) {
          if (!enabledIds.has(conn.id)) continue;
          const policy = selectionStore.getPolicy(
            conn.id,
            settings.requireQueryReason
          );
          const label = buildServerLabel(conn);
          labelToConnection.set(label, conn);

          const baseEnv = buildBaseServerEnv({
            conn,
            settings,
            policy,
            resolvedExportDir,
            baseEnv: launch.env,
          });

          const handoff = await fetchCredentials(api, conn);
          if (!handoff.ok) {
            if (handoff.reason === "declined") {
              blockedByTrust.add(conn.id);
              sawDecline = true;
              log(
                `DripDB declined credential handoff for "${conn.name}". Ensure "${EXTENSION_ID}" is listed in "dripgrepDb.trustedCredentialExtensions".`
              );
            } else {
              log(`Timed out waiting for DripDB credentials for "${conn.name}".`);
            }
            continue;
          }

          blockedByTrust.delete(conn.id);
          const env = injectCredentialsIntoEnv(baseEnv, handoff.params);
          log(
            `Prepared MCP server "${label}" (${launch.command}, env=${JSON.stringify(
              redactEnvForDiagnostics(env)
            )}).`
          );

          const version = `${SERVER_VERSION}-${computePolicyVersionSuffix(policy)}`;
          const def = new vscode.McpStdioServerDefinition(
            label,
            launch.command,
            [...launch.args],
            env,
            version
          );
          if (workspaceRoot) {
            def.cwd = workspaceRoot;
          }
          definitions.push(def);
        }

        void updateStatusBar();
        void configPanel.refresh();

        if (sawDecline && !promptedTrust) {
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

        return definitions;
      },

      async resolveMcpServerDefinition(
        server: vscode.McpStdioServerDefinition
      ): Promise<vscode.McpStdioServerDefinition> {
        if (!server.env) {
          server.env = {};
        }
        delete server.env.DRIPDB_MCP_BOOTSTRAP_URL;
        delete server.env.DRIPDB_MCP_BOOTSTRAP_TOKEN;
        server.args = stripBootstrapArg(server.args ?? []);

        const diagEnvKeys = Object.keys(server.env)
          .filter((k) => k.startsWith("DRIPDB_MCP_") || k === "ELECTRON_RUN_AS_NODE")
          .sort();
        log(
          `[resolve] Resolving "${server.label}" (env keys: ${JSON.stringify(
            diagEnvKeys
          )}).`
        );

        if (
          typeof server.env.DRIPDB_MCP_HOST === "string" &&
          server.env.DRIPDB_MCP_HOST.trim().length > 0
        ) {
          return server;
        }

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
        const settings = getRuntimeSettings();
        const launch = resolveNodeLaunchCommand({
          mode: settings.nodeRuntime,
          customNodePath: settings.customNodePath,
          processExecPath: process.execPath,
          serverScriptPath,
        });
        const resolvedExportDir = resolveWorkspaceExportDir(
          settings.exportDirectory
        );
        const policy = selectionStore.getPolicy(
          conn.id,
          settings.requireQueryReason
        );
        const baseEnv = buildBaseServerEnv({
          conn,
          settings,
          policy,
          resolvedExportDir,
          baseEnv: launch.env,
        });
        Object.assign(
          server.env,
          injectCredentialsIntoEnv(baseEnv, handoff.params)
        );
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
      notifyAllChanged();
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
        connections.map((conn) => ({
          label: conn.name,
          description: `${conn.format === "postgres" ? "PostgreSQL" : "MySQL"} · ${conn.detail}`,
          picked: enabled.has(conn.id),
          connId: conn.id,
        })),
        {
          title: "DripDB MCP: Select Connections to Expose",
          placeHolder:
            "Choose which saved DripDB connections should be exposed as MCP servers",
          canPickMany: true,
          ignoreFocusOut: true,
        }
      );

      if (!picks) return;
      const nextIds = picks.map((p) => p.connId);
      await selectionStore.setEnabledIds(
        nextIds,
        getRuntimeSettings().requireQueryReason
      );
      notifyAllChanged();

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
      const settings = getRuntimeSettings();

      const summary =
        exposed.length === 0
          ? `DripDB MCP: 0 connections exposed (runtime: ${settings.nodeRuntime}).`
          : `DripDB MCP: exposing ${exposed.map((c) => c.name).join(", ")} (runtime: ${settings.nodeRuntime}).`;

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
    addCmd
  );

  return { receiveConnectionParams };
}

export function deactivate(): void {}
