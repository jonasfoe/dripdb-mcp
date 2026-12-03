import * as path from "path";
import * as vscode from "vscode";
import { createCredentialRequest, receiveConnectionParams } from "./credentialInbox";
import { DripDbMcpTreeProvider, type McpTreeNode } from "./mcpTreeView";
import {
  ALLOWED_POLICIES_BY_TOOL,
  computePolicyVersionSuffix,
  formatPolicyDescription,
  formatPolicyLabel,
  TOOL_PRESETS,
} from "./policy";
import { SelectionStore } from "./selectionStore";
import {
  buildBaseServerEnv,
  buildServerLabel,
  injectCredentialsIntoEnv,
  resolveNodeLaunchCommand,
} from "./serverDefinition";
import type {
  DripDbApiV1,
  DripDbConnectionSummary,
  McpRuntimeSettings,
  NodeRuntimeMode,
  ToolGatePolicy,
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

export async function activate(
  context: vscode.ExtensionContext
): Promise<DripDbMcpExports> {
  const selectionStore = new SelectionStore(context.workspaceState);
  const changeEmitter = new vscode.EventEmitter<void>();
  const labelToConnection = new Map<string, DripDbConnectionSummary>();

  const treeProvider = new DripDbMcpTreeProvider(
    selectionStore,
    getDripDbApi,
    () => getRuntimeSettings().requireQueryReason
  );

  const notifyAllChanged = () => {
    changeEmitter.fire();
    treeProvider.refresh();
  };

  const treeView = vscode.window.createTreeView("dripdbMcp.serversView", {
    treeDataProvider: treeProvider,
    showCollapseAll: true,
  });

  const dripDbApi = await getDripDbApi();
  if (dripDbApi?.onDidChangeConnections) {
    context.subscriptions.push(
      dripDbApi.onDidChangeConnections(() => {
        notifyAllChanged();
      })
    );
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("dripdbMcp")) {
        notifyAllChanged();
      }
    })
  );

  const serverScriptPath = context.asAbsolutePath(
    path.join("dist", "mcp-server.cjs")
  );

  const provider: vscode.McpServerDefinitionProvider<vscode.McpStdioServerDefinition> =
    {
      onDidChangeMcpServerDefinitions: changeEmitter.event,

      async provideMcpServerDefinitions(): Promise<vscode.McpStdioServerDefinition[]> {
        labelToConnection.clear();
        const api = await getDripDbApi();
        if (!api) return [];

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
        for (const conn of allConnections) {
          if (!enabledIds.has(conn.id)) continue;
          const policy = selectionStore.getPolicy(
            conn.id,
            settings.requireQueryReason
          );
          const label = buildServerLabel(conn);
          labelToConnection.set(label, conn);
          const env = buildBaseServerEnv({
            conn,
            settings,
            policy,
            resolvedExportDir,
            baseEnv: launch.env,
          });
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
        return definitions;
      },

      async resolveMcpServerDefinition(
        server: vscode.McpStdioServerDefinition
      ): Promise<vscode.McpStdioServerDefinition> {
        const api = await getDripDbApi();
        if (!api) {
          throw new Error(
            "DripDB (dripgrep.dripdb) is not available or failed to activate."
          );
        }

        const conn = labelToConnection.get(server.label);
        if (!conn) {
          throw new Error(
            `Connection metadata for "${server.label}" is no longer available.`
          );
        }

        const req = createCredentialRequest(5000);
        const delivered = await api.deliverCredentials(
          conn.uri,
          req.requestId,
          EXTENSION_ID
        );
        if (!delivered) {
          req.cancel();
          throw new Error(
            `DripDB declined credential handoff for "${conn.name}". Ensure "${EXTENSION_ID}" is listed in "dripgrepDb.trustedCredentialExtensions".`
          );
        }

        const params = await req.promise;
        if (!params) {
          throw new Error(
            `Timed out waiting for DripDB credentials for "${conn.name}".`
          );
        }

        server.env = injectCredentialsIntoEnv(server.env, params);
        return server;
      },
    };

  const providerDisposable = vscode.lm.registerMcpServerDefinitionProvider(
    "dripdbMcp.databases",
    provider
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
            "Choose which saved DripDB connections should be exposed as read-only MCP servers",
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

  const toggleConnCmd = vscode.commands.registerCommand(
    "dripdbMcp.toggleConnection",
    async (node?: McpTreeNode) => {
      if (!node || node.kind !== "connection") return;
      const defaultReason = getRuntimeSettings().requireQueryReason;
      await selectionStore.setEnabled(
        node.conn.id,
        !node.policy.enabled,
        defaultReason
      );
      notifyAllChanged();
    }
  );

  const applyPresetCmd = vscode.commands.registerCommand(
    "dripdbMcp.applyPreset",
    async (node?: McpTreeNode) => {
      if (!node || !("conn" in node)) return;
      const picked = await vscode.window.showQuickPick(
        Object.values(TOOL_PRESETS).map((preset) => ({
          label: preset.label,
          description: preset.description,
          presetId: preset.id,
        })),
        {
          title: `Apply Tool Preset — ${node.conn.name}`,
          placeHolder: "Choose a tool & elicitation gate preset",
        }
      );
      if (!picked) return;
      const defaultReason = getRuntimeSettings().requireQueryReason;
      await selectionStore.applyPreset(
        node.conn.id,
        picked.presetId,
        defaultReason
      );
      notifyAllChanged();
    }
  );

  const configureToolCmd = vscode.commands.registerCommand(
    "dripdbMcp.configureToolPolicy",
    async (node?: McpTreeNode) => {
      if (!node || node.kind !== "tool") return;
      const allowed = ALLOWED_POLICIES_BY_TOOL[node.tool] as readonly ToolGatePolicy[];
      const current = node.policy.tools[node.tool];

      const picked = await vscode.window.showQuickPick(
        allowed.map((policy) => ({
          label: `${policy === current ? "$(check) " : ""}${formatPolicyLabel(policy)}`,
          description: formatPolicyDescription(policy, node.tool),
          policy,
        })),
        {
          title: `${node.conn.name} — ${node.tool}`,
          placeHolder:
            node.tool === "export_query"
              ? "Select policy for export_query (only off, allow, or confirm_before)"
              : node.tool === "execute_write"
                ? "Select policy for execute_write (off, confirm_before, or allow)"
                : `Select elicitation policy for ${node.tool}`,
        }
      );
      if (!picked) return;
      await selectionStore.setToolPolicy(
        node.conn.id,
        node.tool,
        picked.policy as never,
        getRuntimeSettings().requireQueryReason
      );
      notifyAllChanged();
    }
  );

  const toggleReasonCmd = vscode.commands.registerCommand(
    "dripdbMcp.toggleRequireReason",
    async (node?: McpTreeNode) => {
      if (!node || !("conn" in node)) return;
      await selectionStore.setRequireReason(
        node.conn.id,
        !node.policy.requireReason,
        getRuntimeSettings().requireQueryReason
      );
      notifyAllChanged();
    }
  );

  const refreshCmd = vscode.commands.registerCommand(
    "dripdbMcp.refreshView",
    () => {
      treeProvider.refresh();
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

      if (exposed.length === 0) {
        const action = await vscode.window.showInformationMessage(
          `DripDB MCP: 0 connections exposed (runtime: ${settings.nodeRuntime}).`,
          "Select Connections"
        );
        if (action === "Select Connections") {
          await vscode.commands.executeCommand("dripdbMcp.selectConnections");
        }
        return;
      }

      void vscode.window.showInformationMessage(
        `DripDB MCP: exposing ${exposed.map((c) => c.name).join(", ")} (runtime: ${settings.nodeRuntime}).`
      );
    }
  );

  const addCmd = vscode.commands.registerCommand(
    "dripdbMcp.addConnection",
    async () => {
      await vscode.commands.executeCommand("dripgrepDb.addConnection");
    }
  );

  context.subscriptions.push(
    changeEmitter,
    treeProvider,
    treeView,
    providerDisposable,
    selectCmd,
    toggleConnCmd,
    applyPresetCmd,
    configureToolCmd,
    toggleReasonCmd,
    refreshCmd,
    statusCmd,
    addCmd
  );

  return { receiveConnectionParams };
}

export function deactivate(): void {}
