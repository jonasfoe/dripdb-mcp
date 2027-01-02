import * as crypto from "node:crypto";
import * as vscode from "vscode";
import type {
  ConnectionViewModel,
  HostToConfigPanelMessage,
  PanelStateSnapshot,
} from "./configPanelProtocol";
import {
  ALL_TOOL_NAMES,
  ALLOWED_POLICIES_BY_TOOL,
  formatPolicyDescription,
  formatPolicyLabel,
  TOOL_PRESETS,
} from "./policy";
import type { SelectionStore } from "./selectionStore";
import {
  evaluateGuidanceHealth,
  sanitizeDbSkillTableName,
  type DbSkillPullResult,
} from "./server/dbSkill";
import type {
  ConnectionLimitsOverride,
  DbDialect,
  DripDbApiV1,
  DripDbConnectionSummary,
  McpRuntimeSettings,
  McpToolName,
  PolicyScope,
  ToolGatePolicy,
  ToolPresetId,
} from "./types";

export interface DripDbMcpConfigPanelDeps {
  extensionUri: vscode.Uri;
  selectionStore: SelectionStore;
  ensureReady?: () => Promise<void>;
  getDripDbApi: () => Promise<DripDbApiV1 | undefined>;
  getSettings: () => McpRuntimeSettings;
  isBlockedByTrust: (connectionId: string) => boolean;
  onStateChanged: (connectionId?: string) => void | Promise<void>;
  pullDbSkill?: (
    connectionId: string,
    tableName: string
  ) => Promise<DbSkillPullResult>;
}

const TOOL_HINTS: Record<McpToolName, string> = {
  list_tables: "List tables, views, and estimated row counts",
  describe_table: "Inspect columns, types, nullability, indexes, foreign keys, and view definitions",
  explain_query: "Inspect query plan (EXPLAIN) without returning rows",
  run_query: "Run read-only SQL query with bounded inline preview",
  export_query: "Stream results to CSV, TSV, or Parquet in export dir",
  execute_write: "Opt-in single-statement write/DDL (dry_run supported)",
  execute_script: "Opt-in unrestricted multi-statement SQL script (DDL/DML/temp tables)",
};

function hasDefaultDatabaseDetail(detail: string): boolean {
  return /:\d+\/[^/]+$/.test(detail);
}

function buildExampleSkillSql(
  dialect: DbDialect,
  rawTable: string,
  hasDefaultDatabase = true
): string {
  const tableName = sanitizeDbSkillTableName(rawTable) ?? "_dripdb_mcp_skill";
  if (dialect === "postgres") {
    const parts = tableName.split(".");
    const quoted = parts.map((p) => `"${p.replace(/"/g, '""')}"`).join(".");
    return [
      `CREATE TABLE IF NOT EXISTS ${quoted} (`,
      "  id SERIAL PRIMARY KEY,",
      "  title TEXT NOT NULL,",
      "  content TEXT NOT NULL,",
      "  enabled BOOLEAN NOT NULL DEFAULT TRUE,",
      "  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()",
      ");",
      "",
      `INSERT INTO ${quoted} (title, content, enabled) VALUES`,
      `('Domain Conventions', 'State canonical join keys, active-row filters, and timezone assumptions here.', TRUE);`,
    ].join("\n");
  }

  const parts = tableName.split(".");
  const needsSchemaPrefix = !hasDefaultDatabase && parts.length === 1;
  const quoted = parts.map((p) => `\`${p.replace(/`/g, "``")}\``).join(".");
  const qualified = needsSchemaPrefix ? `\`your_schema\`.${quoted}` : quoted;
  const header = needsSchemaPrefix
    ? ["-- Specify a schema name because this MySQL connection has no default database."]
    : [];
  return [
    ...header,
    `CREATE TABLE IF NOT EXISTS ${qualified} (`,
    "  id INT AUTO_INCREMENT PRIMARY KEY,",
    "  title VARCHAR(120) NOT NULL,",
    "  content TEXT NOT NULL,",
    "  enabled TINYINT(1) NOT NULL DEFAULT 1,",
    "  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP",
    ");",
    "",
    `INSERT INTO ${qualified} (title, content, enabled) VALUES`,
    `('Domain Conventions', 'State canonical join keys, active-row filters, and reporting caveats here.', 1);`,
  ].join("\n");
}

function renderHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri,
  nonce: string
): string {
  const styleUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "media", "configPanel.css")
  );
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "dist", "config-panel.js")
  );
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DripDB MCP Configuration</title>
  <link rel="stylesheet" href="${styleUri.toString()}" />
</head>
<body>
  <div id="app" class="container">
    <div class="muted">Loading DripDB MCP configuration...</div>
  </div>
  <script nonce="${nonce}" src="${scriptUri.toString()}"></script>
</body>
</html>`;
}

export class DripDbMcpConfigPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;

  constructor(private readonly deps: DripDbMcpConfigPanelDeps) {}

  public show(): void {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active);
      void this.refresh();
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      "dripdbMcp.configPanel",
      "DripDB MCP — Server Configuration",
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(this.deps.extensionUri, "dist"),
          vscode.Uri.joinPath(this.deps.extensionUri, "media"),
        ],
      }
    );
    panel.iconPath = vscode.Uri.joinPath(
      this.deps.extensionUri,
      "images",
      "icon.png"
    );

    const nonce = crypto.randomBytes(16).toString("hex");
    panel.webview.html = renderHtml(panel.webview, this.deps.extensionUri, nonce);

    panel.webview.onDidReceiveMessage((msg: unknown) => {
      void this.handleMessage(msg).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`DripDB MCP config panel message error: ${message}`);
      });
    });

    panel.onDidDispose(() => {
      this.panel = undefined;
    });

    this.panel = panel;
  }

  private async postMessage(msg: HostToConfigPanelMessage): Promise<void> {
    await this.panel?.webview.postMessage(msg);
  }

  public async refresh(): Promise<void> {
    if (!this.panel) return;
    const state = await this.buildStateSnapshot();
    await this.postMessage({ type: "state", state });
  }

  private async buildStateSnapshot(): Promise<PanelStateSnapshot> {
    await this.deps.ensureReady?.();
    const settings = this.deps.getSettings();
    const api = await this.deps.getDripDbApi();
    const rawConnections: DripDbConnectionSummary[] = api
      ? await api.listConnections()
      : [];

    const connections: ConnectionViewModel[] = rawConnections.map((conn) => {
      const policy = this.deps.selectionStore.getPolicy(conn.id);
      return {
        id: conn.id,
        name: conn.name,
        dialect: conn.format,
        detail: conn.detail,
        uri: conn.uri,
        scope: this.deps.selectionStore.getScope(conn.id),
        policy,
        blocked: policy.enabled && this.deps.isBlockedByTrust(conn.id),
      };
    });

    return {
      hasDripDb: Boolean(api),
      connections,
      blockedCount: connections.filter((c) => c.blocked).length,
      exposedCount: connections.filter((c) => c.policy.enabled).length,
      settings,
      tools: ALL_TOOL_NAMES.map((name) => ({
        name,
        hint: TOOL_HINTS[name],
        allowedGates: (ALLOWED_POLICIES_BY_TOOL[name] as readonly ToolGatePolicy[]).map(
          (gate) => ({
            value: gate,
            label: formatPolicyLabel(gate),
            description: formatPolicyDescription(gate, name),
          })
        ),
      })),
      presets: Object.values(TOOL_PRESETS).map((p) => ({
        id: p.id,
        label: p.label,
        description: p.description,
      })),
    };
  }

  private async handleMessage(raw: unknown): Promise<void> {
    if (!raw || typeof raw !== "object") return;
    await this.deps.ensureReady?.();
    const msg = raw as Record<string, unknown>;
    const type = typeof msg.type === "string" ? msg.type : "";

    switch (type) {
      case "ready":
      case "refresh":
        await this.refresh();
        break;

      case "toggleConnection": {
        if (typeof msg.connectionId !== "string") return;
        await this.deps.selectionStore.setEnabled(
          msg.connectionId,
          msg.enabled === true
        );
        await this.deps.onStateChanged(msg.connectionId);
        break;
      }

      case "setScope": {
        if (
          typeof msg.connectionId !== "string" ||
          (msg.scope !== "workspace" && msg.scope !== "user")
        ) {
          return;
        }
        await this.deps.selectionStore.setScope(
          msg.connectionId,
          msg.scope as PolicyScope
        );
        await this.deps.onStateChanged(msg.connectionId);
        break;
      }

      case "applyPreset": {
        if (
          typeof msg.connectionId !== "string" ||
          typeof msg.presetId !== "string" ||
          !(msg.presetId in TOOL_PRESETS)
        ) {
          return;
        }
        await this.deps.selectionStore.applyPreset(
          msg.connectionId,
          msg.presetId as ToolPresetId
        );
        await this.deps.onStateChanged(msg.connectionId);
        break;
      }

      case "setToolGate": {
        if (
          typeof msg.connectionId !== "string" ||
          typeof msg.tool !== "string" ||
          !(ALL_TOOL_NAMES as readonly string[]).includes(msg.tool) ||
          typeof msg.gate !== "string"
        ) {
          return;
        }
        await this.deps.selectionStore.setToolPolicy(
          msg.connectionId,
          msg.tool as McpToolName,
          msg.gate as never
        );
        await this.deps.onStateChanged(msg.connectionId);
        break;
      }

      case "setToolRequireReason": {
        if (
          typeof msg.connectionId !== "string" ||
          typeof msg.tool !== "string" ||
          !(ALL_TOOL_NAMES as readonly string[]).includes(msg.tool)
        ) {
          return;
        }
        await this.deps.selectionStore.setToolRequireReason(
          msg.connectionId,
          msg.tool as McpToolName,
          msg.requireReason === true
        );
        await this.deps.onStateChanged(msg.connectionId);
        break;
      }

      case "setToolRateLimited": {
        if (
          typeof msg.connectionId !== "string" ||
          typeof msg.tool !== "string" ||
          !(ALL_TOOL_NAMES as readonly string[]).includes(msg.tool)
        ) {
          return;
        }
        await this.deps.selectionStore.setToolRateLimited(
          msg.connectionId,
          msg.tool as McpToolName,
          msg.rateLimited === true
        );
        await this.deps.onStateChanged(msg.connectionId);
        break;
      }

      case "setDbSkill": {
        if (typeof msg.connectionId !== "string") return;
        const table =
          typeof msg.dbSkillTable === "string" ? msg.dbSkillTable : "";
        await this.deps.selectionStore.setDbSkill(
          msg.connectionId,
          msg.loadDbSkill === true,
          table
        );
        await this.deps.onStateChanged(msg.connectionId);
        break;
      }

      case "setCustomInstructions": {
        if (typeof msg.connectionId !== "string") return;
        const customInstructions =
          typeof msg.customInstructions === "string"
            ? msg.customInstructions
            : "";
        await this.deps.selectionStore.setCustomInstructions(
          msg.connectionId,
          customInstructions
        );
        await this.deps.onStateChanged(msg.connectionId);
        break;
      }

      case "setLimits": {
        if (typeof msg.connectionId !== "string") return;
        const rawLimits =
          msg.limits && typeof msg.limits === "object"
            ? (msg.limits as ConnectionLimitsOverride)
            : undefined;
        await this.deps.selectionStore.setLimits(msg.connectionId, rawLimits);
        await this.deps.onStateChanged(msg.connectionId);
        break;
      }

      case "testConnection": {
        if (typeof msg.connectionId !== "string") return;
        const api = await this.deps.getDripDbApi();
        const conns = api ? await api.listConnections() : [];
        const conn = conns.find((c) => c.id === msg.connectionId);
        if (!api || !conn) {
          await this.postMessage({
            type: "testResult",
            connectionId: msg.connectionId,
            ok: false,
            message: "Connection not found in DripDB.",
          });
          return;
        }
        if (typeof api.getSchema !== "function") {
          await this.postMessage({
            type: "testResult",
            connectionId: msg.connectionId,
            ok: false,
            message: "Installed DripDB version does not expose getSchema().",
          });
          return;
        }
        try {
          const isBlankMysql =
            conn.format === "mysql" && !hasDefaultDatabaseDetail(conn.detail);
          if (isBlankMysql) {
            if (typeof api.listDatabases !== "function") {
              await this.postMessage({
                type: "testResult",
                connectionId: msg.connectionId,
                ok: false,
                message:
                  "Installed DripDB version does not support testing server-level MySQL connections (update DripDB).",
              });
              return;
            }
            const dbs = await api.listDatabases(conn.uri);
            await this.postMessage({
              type: "testResult",
              connectionId: msg.connectionId,
              ok: true,
              message: `OK (${dbs.length} schemas)`,
            });
            return;
          }
          const schema = await api.getSchema(conn.uri);
          const count = Array.isArray(schema?.tables) ? schema.tables.length : 0;
          await this.postMessage({
            type: "testResult",
            connectionId: msg.connectionId,
            ok: true,
            message: `OK (${count} tables)`,
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          await this.postMessage({
            type: "testResult",
            connectionId: msg.connectionId,
            ok: false,
            message: errMsg,
          });
        }
        break;
      }

      case "testDbSkillPull": {
        if (typeof msg.connectionId !== "string") return;
        const settings = this.deps.getSettings();
        const policy = this.deps.selectionStore.getPolicy(msg.connectionId);
        const rawTable =
          typeof msg.tableName === "string" && msg.tableName.trim()
            ? msg.tableName.trim()
            : policy.dbSkillTable?.trim() ||
              settings.dbSkillTable.trim() ||
              "_dripdb_mcp_skill";
        const notes =
          typeof msg.customInstructions === "string"
            ? msg.customInstructions
            : policy.customInstructions || "";

        let result: DbSkillPullResult;
        if (!this.deps.pullDbSkill) {
          result = {
            status: "error",
            tableName: rawTable,
            skill: null,
            error: "DB guidance pull testing is not available.",
          };
        } else {
          try {
            result = await this.deps.pullDbSkill(msg.connectionId, rawTable);
          } catch (err) {
            result = {
              status: "error",
              tableName: rawTable,
              skill: null,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }
        const report = evaluateGuidanceHealth({
          loadDbSkill: true,
          dbTableName: rawTable,
          dbPull: result,
          customInstructions: notes,
        });
        await this.postMessage({
          type: "skillPullResult",
          connectionId: msg.connectionId,
          result,
          report,
        });
        break;
      }

      case "previewGuidance": {
        if (typeof msg.connectionId !== "string") return;
        const settings = this.deps.getSettings();
        const policy = this.deps.selectionStore.getPolicy(msg.connectionId);
        const loadDbSkill =
          typeof msg.loadDbSkill === "boolean"
            ? msg.loadDbSkill
            : Boolean(policy.loadDbSkill);
        const rawTable =
          typeof msg.dbSkillTable === "string" && msg.dbSkillTable.trim()
            ? msg.dbSkillTable.trim()
            : policy.dbSkillTable?.trim() ||
              settings.dbSkillTable.trim() ||
              "_dripdb_mcp_skill";
        const notes =
          typeof msg.customInstructions === "string"
            ? msg.customInstructions
            : policy.customInstructions || "";

        let dbPull: DbSkillPullResult | null = null;
        if (loadDbSkill) {
          if (!this.deps.pullDbSkill) {
            dbPull = {
              status: "error",
              tableName: rawTable,
              skill: null,
              error: "DB guidance pull testing is not available.",
            };
          } else {
            try {
              dbPull = await this.deps.pullDbSkill(msg.connectionId, rawTable);
            } catch (err) {
              dbPull = {
                status: "error",
                tableName: rawTable,
                skill: null,
                error: err instanceof Error ? err.message : String(err),
              };
            }
          }
        }

        const report = evaluateGuidanceHealth({
          loadDbSkill,
          dbTableName: rawTable,
          dbPull,
          customInstructions: notes,
        });
        await this.postMessage({
          type: "guidancePreview",
          connectionId: msg.connectionId,
          report,
        });
        break;
      }

      case "copySkillSql": {
        const dialect: DbDialect =
          msg.dialect === "postgres" ? "postgres" : "mysql";
        const tableName =
          typeof msg.tableName === "string" ? msg.tableName : "";
        let hasDefaultDatabase = true;
        if (typeof msg.connectionId === "string" && dialect === "mysql") {
          const api = await this.deps.getDripDbApi();
          const conns = api ? await api.listConnections() : [];
          const conn = conns.find((c) => c.id === msg.connectionId);
          if (conn) {
            hasDefaultDatabase = hasDefaultDatabaseDetail(conn.detail);
          }
        }
        const sql = buildExampleSkillSql(dialect, tableName, hasDefaultDatabase);
        await vscode.env.clipboard.writeText(sql);
        void vscode.window.showInformationMessage(
          `Copied example ${dialect === "postgres" ? "PostgreSQL" : "MySQL/MariaDB"} skill table SQL to clipboard.`
        );
        break;
      }

      case "addConnection":
        await vscode.commands.executeCommand("dripdbMcp.addConnection");
        break;

      case "grantTrust":
        await vscode.commands.executeCommand("dripdbMcp.grantDripDbTrust");
        break;

      case "showLogs":
        await vscode.commands.executeCommand("dripdbMcp.showLogs");
        break;

      case "openSettings":
        await vscode.commands.executeCommand(
          "workbench.action.openSettings",
          "@ext:dripgrep.dripdb-mcp"
        );
        break;

      case "resetCachedTools": {
        const commands = await vscode.commands.getCommands(true);
        if (commands.includes("workbench.mcp.resetCachedTools")) {
          await vscode.commands.executeCommand("workbench.mcp.resetCachedTools");
        } else {
          void vscode.window.showInformationMessage(
            'Run "MCP: Reset Cached Tools" from the Command Palette if your VS Code version exposes it under another name.'
          );
        }
        break;
      }
    }
  }

  public dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
  }
}
