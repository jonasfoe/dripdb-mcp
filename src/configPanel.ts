import * as crypto from "node:crypto";
import * as vscode from "vscode";
import {
  ALL_TOOL_NAMES,
  ALLOWED_POLICIES_BY_TOOL,
  formatPolicyDescription,
  formatPolicyLabel,
  TOOL_PRESETS,
} from "./policy";
import type { SelectionStore } from "./selectionStore";
import {
  CUSTOM_NOTES_MAX_BYTES,
  evaluateGuidanceHealth,
  sanitizeDbSkillTableName,
  type DbSkillPullResult,
} from "./server/dbSkill";
import type {
  ConnectionLimitsOverride,
  ConnectionMcpPolicy,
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

interface ConnectionViewModel {
  id: string;
  name: string;
  dialect: DbDialect;
  detail: string;
  uri: string;
  scope: PolicyScope;
  policy: ConnectionMcpPolicy;
  blocked: boolean;
}

interface PanelStateSnapshot {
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

const TOOL_HINTS: Record<McpToolName, string> = {
  list_tables: "List tables, views, and estimated row counts",
  describe_table: "Inspect columns, types, nullability, and indexes",
  explain_query: "Inspect query plan (EXPLAIN) without returning rows",
  run_query: "Run read-only SQL query with bounded inline preview",
  export_query: "Stream results to CSV, TSV, or Parquet in export dir",
  execute_write: "Opt-in single-statement write/DDL (dry_run supported)",
  execute_script: "Opt-in unrestricted multi-statement SQL script (DDL/DML/temp tables)",
};

function buildExampleSkillSql(dialect: DbDialect, rawTable: string): string {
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
  const quoted = parts.map((p) => `\`${p.replace(/`/g, "``")}\``).join(".");
  return [
    `CREATE TABLE IF NOT EXISTS ${quoted} (`,
    "  id INT AUTO_INCREMENT PRIMARY KEY,",
    "  title VARCHAR(120) NOT NULL,",
    "  content TEXT NOT NULL,",
    "  enabled TINYINT(1) NOT NULL DEFAULT 1,",
    "  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP",
    ");",
    "",
    `INSERT INTO ${quoted} (title, content, enabled) VALUES`,
    `('Domain Conventions', 'State canonical join keys, active-row filters, and reporting caveats here.', 1);`,
  ].join("\n");
}

function renderHtml(nonce: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DripDB MCP Configuration</title>
  <style nonce="${nonce}">
    :root {
      color-scheme: light dark;
    }
    * {
      box-sizing: border-box;
    }
    body {
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      margin: 0;
      padding: 20px 24px 36px;
      line-height: 1.45;
    }
    .container {
      max-width: 1040px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }
    .title-group {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    h1 {
      margin: 0;
      font-size: 1.3rem;
      font-weight: 600;
    }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 500;
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
    .badge-ok {
      border: 1px solid var(--vscode-testing-iconPassed, #2ea043);
    }
    .badge-warn {
      border: 1px solid var(--vscode-inputValidation-warningBorder, #d29922);
    }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    button {
      font-family: inherit;
      font-size: 0.85rem;
      padding: 5px 11px;
      border-radius: 4px;
      border: 1px solid transparent;
      cursor: pointer;
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    button:hover {
      background: var(--vscode-button-hoverBackground);
    }
    button.secondary {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
      border-color: var(--vscode-panel-border);
    }
    button.secondary:hover {
      background: var(--vscode-button-secondaryHoverBackground, var(--vscode-button-secondaryBackground));
    }
    button:disabled {
      opacity: 0.55;
      cursor: default;
    }
    .banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 14px;
      border-radius: 6px;
      border: 1px solid var(--vscode-inputValidation-warningBorder, #d29922);
      background: var(--vscode-inputValidation-warningBackground, rgba(210, 153, 34, 0.12));
    }
    .empty-state {
      padding: 28px 20px;
      text-align: center;
      border: 1px dashed var(--vscode-panel-border);
      border-radius: 8px;
      background: var(--vscode-editorWidget-background);
    }
    .card {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      background: var(--vscode-editorWidget-background);
      overflow: hidden;
    }
    .card-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 16px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }
    .conn-main {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .conn-name {
      font-weight: 600;
      font-size: 1rem;
    }
    .muted {
      color: var(--vscode-descriptionForeground);
      font-size: 0.84rem;
    }
    .conn-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    select, input[type="text"], input[type="number"], textarea {
      font-family: inherit;
      font-size: 0.85rem;
      padding: 4px 8px;
      border-radius: 4px;
      color: var(--vscode-input-foreground);
      background: var(--vscode-input-background);
      border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th, td {
      padding: 8px 14px;
      text-align: left;
      border-bottom: 1px solid var(--vscode-panel-border);
      vertical-align: middle;
    }
    th {
      font-size: 0.78rem;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      color: var(--vscode-descriptionForeground);
      font-weight: 600;
    }
    tr:last-child td {
      border-bottom: none;
    }
    .tool-name {
      font-family: var(--vscode-editor-font-family, monospace);
      font-weight: 600;
      font-size: 0.86rem;
    }
    .center {
      text-align: center;
    }
    .card-details {
      border-top: 1px solid var(--vscode-panel-border);
    }
    .card-details > summary {
      padding: 9px 16px;
      cursor: pointer;
      user-select: none;
      font-size: 0.85rem;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      list-style-position: inside;
    }
    .card-details > summary:hover {
      background: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.08));
    }
    .details-summary-title {
      font-weight: 600;
    }
    .details-body {
      padding: 12px 16px 14px;
      border-top: 1px solid var(--vscode-panel-border);
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .details-section {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .limits-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 10px 16px;
      align-items: flex-end;
    }
    .limit-field {
      display: flex;
      flex-direction: column;
      gap: 3px;
      font-size: 0.82rem;
    }
    .limit-field input {
      width: 132px;
    }
    .skill-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .skill-controls {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .notes-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .notes-box {
      width: 100%;
      resize: vertical;
      min-height: 62px;
      line-height: 1.4;
    }
    .checkbox-label {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
      user-select: none;
    }
    .skill-actions, .notes-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .byte-counter {
      font-size: 0.78rem;
      color: var(--vscode-descriptionForeground);
      font-variant-numeric: tabular-nums;
      margin-right: 4px;
    }
    .byte-counter.over-limit {
      color: var(--vscode-editorWarning-foreground, #cca700);
      font-weight: 600;
    }
    .unsaved-badge {
      font-size: 0.78rem;
      font-weight: 600;
      color: var(--vscode-editorWarning-foreground, #cca700);
      margin-right: 4px;
    }
    .guidance-preview {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 6px;
      padding: 10px 12px;
      background: var(--vscode-editor-background);
      display: flex;
      flex-direction: column;
      gap: 8px;
      margin-top: 2px;
    }
    .guidance-preview-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 0.82rem;
      font-weight: 600;
    }
    .guidance-checks {
      display: flex;
      flex-direction: column;
      gap: 3px;
      font-size: 0.8rem;
    }
    .check-ok {
      color: var(--vscode-testing-iconPassed, #2ea043);
    }
    .check-warn {
      color: var(--vscode-editorWarning-foreground, #cca700);
    }
    .check-error {
      color: var(--vscode-testing-iconFailed, #f14c4c);
    }
    .guidance-preview-code {
      margin: 0;
      padding: 8px 10px;
      border-radius: 4px;
      background: var(--vscode-textCodeBlock-background, var(--vscode-editorWidget-background));
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 0.8rem;
      line-height: 1.45;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 260px;
      overflow: auto;
      border: 1px solid var(--vscode-panel-border);
    }
    .test-status {
      font-size: 0.82rem;
      margin-left: 4px;
    }
    .test-ok {
      color: var(--vscode-testing-iconPassed, #2ea043);
    }
    .test-err {
      color: var(--vscode-testing-iconFailed, #f14c4c);
    }
    .footer {
      border: 1px solid var(--vscode-panel-border);
      border-radius: 8px;
      padding: 12px 16px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background: var(--vscode-editorWidget-background);
    }
    .limits-list {
      display: flex;
      flex-wrap: wrap;
      gap: 8px 16px;
      font-size: 0.84rem;
    }
    .card.disabled table,
    .card.disabled .card-details {
      opacity: 0.7;
    }
  </style>
</head>
<body>
  <div id="app" class="container">
    <div class="muted">Loading DripDB MCP configuration...</div>
  </div>

  <script nonce="${nonce}">
    (function () {
      const vscode = acquireVsCodeApi();
      const app = document.getElementById("app");
      let currentState = null;
      const testResults = new Map();
      const skillPullResults = new Map();
      const guidancePreviews = new Map();
      const draftNotes = new Map();
      const draftLimits = new Map();
      const draftSkillTable = new Map();
      const openDetails = new Set();
      const utf8Encoder = new TextEncoder();
      const NOTES_MAX_BYTES = ${CUSTOM_NOTES_MAX_BYTES};

      function getNotesPlaceholder(hasDbSkill) {
        if (hasDbSkill) {
          return (
            "Appended after DB-stored guidance under ## User-Provided Connection Notes (plain Markdown, no YAML frontmatter). Example:\\n" +
            "### Workspace addenda\\n" +
            "- Scope queries to tenant_id = 42\\n" +
            "- Prefer reporting.daily_sales over raw event tables"
          );
        }
        return (
          "Plain Markdown only (no YAML frontmatter). Example:\\n" +
          "### Domain conventions\\n" +
          "- Active rows filter: deleted_at IS NULL\\n" +
          "- Canonical join key: account_id"
        );
      }

      function measureUtf8Bytes(text) {
        return utf8Encoder.encode(String(text || "").trim()).length;
      }

      function clearEl(el) {
        while (el.firstChild) el.removeChild(el.firstChild);
      }

      function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = String(text);
        return node;
      }

      function post(type, payload) {
        vscode.postMessage({ type, ...(payload || {}) });
      }

      function render() {
        if (!currentState) return;
        clearEl(app);

        const state = currentState;

        // Header
        const header = el("div", "header");
        const titleGroup = el("div", "title-group");
        titleGroup.appendChild(el("h1", null, "DripDB MCP — Server Configuration"));
        titleGroup.appendChild(
          el(
            "span",
            "badge " + (state.exposedCount > 0 ? "badge-ok" : ""),
            state.exposedCount + " exposed"
          )
        );
        header.appendChild(titleGroup);

        const toolbar = el("div", "toolbar");
        const addBtn = el("button", null, "+ Add Connection");
        addBtn.addEventListener("click", () => post("addConnection"));
        const refreshBtn = el("button", "secondary", "Refresh");
        refreshBtn.addEventListener("click", () => post("refresh"));
        const resetBtn = el("button", "secondary", "Reset MCP Cache");
        resetBtn.addEventListener("click", () => post("resetCachedTools"));
        const logsBtn = el("button", "secondary", "Output Log");
        logsBtn.addEventListener("click", () => post("showLogs"));
        const settingsBtn = el("button", "secondary", "Settings");
        settingsBtn.addEventListener("click", () => post("openSettings"));
        toolbar.append(addBtn, refreshBtn, resetBtn, logsBtn, settingsBtn);
        header.appendChild(toolbar);
        app.appendChild(header);

        // Trust warning banner
        if (state.blockedCount > 0) {
          const banner = el("div", "banner");
          banner.appendChild(
            el(
              "span",
              null,
              "DripDB declined credential handoff for " +
                state.blockedCount +
                " enabled connection(s). Grant trust so MCP servers can receive saved credentials."
            )
          );
          const allowBtn = el("button", null, "Allow DripDB MCP in DripDB");
          allowBtn.addEventListener("click", () => post("grantTrust"));
          banner.appendChild(allowBtn);
          app.appendChild(banner);
        }

        // Empty states
        if (!state.hasDripDb) {
          const empty = el("div", "empty-state");
          empty.appendChild(
            el("p", null, "DripDB extension (dripgrep.dripdb) is not installed or active.")
          );
          app.appendChild(empty);
          return;
        }

        if (state.connections.length === 0) {
          const empty = el("div", "empty-state");
          empty.appendChild(
            el("p", null, "No saved DripDB connections found yet. Add a MySQL, MariaDB, or PostgreSQL connection in DripDB to expose it here.")
          );
          const emptyAddBtn = el("button", null, "+ Add Database Connection");
          emptyAddBtn.addEventListener("click", () => post("addConnection"));
          empty.appendChild(emptyAddBtn);
          app.appendChild(empty);
        }

        // Per-connection cards
        for (const conn of state.connections) {
          const card = el(
            "div",
            "card" + (conn.policy.enabled ? "" : " disabled")
          );

          const cardHeader = el("div", "card-header");
          const left = el("div", "conn-main");

          const exposeLabel = el("label", "checkbox-label");
          const exposeCb = document.createElement("input");
          exposeCb.type = "checkbox";
          exposeCb.checked = Boolean(conn.policy.enabled);
          exposeCb.addEventListener("change", () =>
            post("toggleConnection", {
              connectionId: conn.id,
              enabled: exposeCb.checked,
            })
          );
          exposeLabel.appendChild(exposeCb);
          exposeLabel.appendChild(el("span", "conn-name", conn.name));
          left.appendChild(exposeLabel);

          left.appendChild(
            el(
              "span",
              "badge",
              conn.dialect === "postgres" ? "PostgreSQL" : "MySQL / MariaDB"
            )
          );

          if (conn.policy.enabled && conn.blocked) {
            left.appendChild(el("span", "badge badge-warn", "Trust needed"));
          } else {
            left.appendChild(
              el(
                "span",
                "badge " + (conn.policy.enabled ? "badge-ok" : ""),
                conn.policy.enabled ? "Exposed" : "Off"
              )
            );
          }

          left.appendChild(el("span", "muted", conn.detail));
          cardHeader.appendChild(left);

          const actions = el("div", "conn-actions");
          const scopeSelect = document.createElement("select");
          scopeSelect.title = "Where exposure and tool policies for this connection are saved";
          const scopeOptions = [
            {
              value: "workspace",
              label: "Scope: Workspace",
              title: "Apply exposure and tool policies to this workspace only",
            },
            {
              value: "user",
              label: "Scope: User (All)",
              title: "Save exposure and tool policies in VS Code User state so the Agents window and fresh workspaces inherit them",
            },
          ];
          for (const optDef of scopeOptions) {
            const opt = document.createElement("option");
            opt.value = optDef.value;
            opt.textContent = optDef.label;
            opt.title = optDef.title;
            if ((conn.scope || "workspace") === optDef.value) opt.selected = true;
            scopeSelect.appendChild(opt);
          }
          scopeSelect.addEventListener("change", () =>
            post("setScope", {
              connectionId: conn.id,
              scope: scopeSelect.value,
            })
          );
          actions.appendChild(scopeSelect);

          const presetSelect = document.createElement("select");
          presetSelect.title = "Apply a tool policy preset to this connection";
          const placeholderOpt = document.createElement("option");
          placeholderOpt.value = "";
          placeholderOpt.textContent = "Apply Preset…";
          placeholderOpt.selected = true;
          placeholderOpt.disabled = true;
          presetSelect.appendChild(placeholderOpt);
          for (const preset of state.presets) {
            const opt = document.createElement("option");
            opt.value = preset.id;
            opt.textContent = preset.label;
            opt.title = preset.description;
            presetSelect.appendChild(opt);
          }
          presetSelect.addEventListener("change", () => {
            if (presetSelect.value) {
              post("applyPreset", {
                connectionId: conn.id,
                presetId: presetSelect.value,
              });
            }
          });
          actions.appendChild(presetSelect);

          const testBtn = el("button", "secondary", "Test Connection");
          testBtn.addEventListener("click", () => {
            testResults.set(conn.id, { pending: true, ok: true, message: "Testing…" });
            render();
            post("testConnection", { connectionId: conn.id });
          });
          actions.appendChild(testBtn);

          const testState = testResults.get(conn.id);
          if (testState) {
            const statusSpan = el(
              "span",
              "test-status " + (testState.pending ? "muted" : testState.ok ? "test-ok" : "test-err"),
              testState.message
            );
            actions.appendChild(statusSpan);
          }

          cardHeader.appendChild(actions);
          card.appendChild(cardHeader);

          // Tool matrix
          const table = document.createElement("table");
          const thead = document.createElement("thead");
          const headRow = document.createElement("tr");
          headRow.append(
            el("th", null, "Tool"),
            el("th", null, "Gate Policy"),
            el("th", "center", "Require Reason"),
            el("th", "center", "Rate Limited")
          );
          thead.appendChild(headRow);
          table.appendChild(thead);

          const tbody = document.createElement("tbody");
          for (const toolDef of state.tools) {
            const entry = conn.policy.tools[toolDef.name];
            const row = document.createElement("tr");

            const nameTd = document.createElement("td");
            nameTd.appendChild(el("div", "tool-name", toolDef.name));
            nameTd.appendChild(el("div", "muted", toolDef.hint));

            const gateTd = document.createElement("td");
            const gateSelect = document.createElement("select");
            for (const optDef of toolDef.allowedGates) {
              const opt = document.createElement("option");
              opt.value = optDef.value;
              opt.textContent = optDef.label;
              opt.title = optDef.description;
              if (entry.gate === optDef.value) opt.selected = true;
              gateSelect.appendChild(opt);
            }
            gateSelect.addEventListener("change", () =>
              post("setToolGate", {
                connectionId: conn.id,
                tool: toolDef.name,
                gate: gateSelect.value,
              })
            );
            gateTd.appendChild(gateSelect);

            const reasonTd = document.createElement("td");
            reasonTd.className = "center";
            const reasonCb = document.createElement("input");
            reasonCb.type = "checkbox";
            reasonCb.checked = Boolean(entry.requireReason);
            reasonCb.addEventListener("change", () =>
              post("setToolRequireReason", {
                connectionId: conn.id,
                tool: toolDef.name,
                requireReason: reasonCb.checked,
              })
            );
            reasonTd.appendChild(reasonCb);

            const rateTd = document.createElement("td");
            rateTd.className = "center";
            const rateCb = document.createElement("input");
            rateCb.type = "checkbox";
            rateCb.checked = Boolean(entry.rateLimited);
            rateCb.addEventListener("change", () =>
              post("setToolRateLimited", {
                connectionId: conn.id,
                tool: toolDef.name,
                rateLimited: rateCb.checked,
              })
            );
            rateTd.appendChild(rateCb);

            row.append(nameTd, gateTd, reasonTd, rateTd);
            tbody.appendChild(row);
          }
          table.appendChild(tbody);
          card.appendChild(table);

          // Collapsible per-connection limits, DB-stored skill, and user connection notes
          const details = document.createElement("details");
          details.className = "card-details";
          if (openDetails.has(conn.id)) {
            details.open = true;
          }
          details.addEventListener("toggle", () => {
            if (details.open) {
              openDetails.add(conn.id);
            } else {
              openDetails.delete(conn.id);
            }
          });

          const lim = conn.policy.limits || {};
          const digestParts = [];
          const hasCustomLimits =
            lim.maxQueriesPerMinute !== undefined ||
            lim.maxConcurrentQueries !== undefined ||
            lim.queryTimeoutMs !== undefined ||
            lim.exportTimeoutMs !== undefined ||
            lim.maxExportRows !== undefined ||
            lim.maxExportMb !== undefined;
          if (hasCustomLimits) {
            const parts = [];
            if (lim.maxQueriesPerMinute !== undefined) {
              parts.push(
                lim.maxQueriesPerMinute === 0
                  ? "unlimited req/min"
                  : lim.maxQueriesPerMinute + " req/min"
              );
            }
            if (lim.maxConcurrentQueries !== undefined) {
              parts.push(lim.maxConcurrentQueries + " concurrent");
            }
            if (lim.queryTimeoutMs !== undefined) {
              parts.push(lim.queryTimeoutMs + " ms query timeout");
            }
            if (lim.exportTimeoutMs !== undefined) {
              parts.push(lim.exportTimeoutMs + " ms export timeout");
            }
            if (lim.maxExportRows !== undefined) {
              parts.push(
                lim.maxExportRows === 0
                  ? "unlimited export rows"
                  : lim.maxExportRows.toLocaleString() + " export rows"
              );
            }
            if (lim.maxExportMb !== undefined) {
              parts.push(
                lim.maxExportMb === 0
                  ? "unlimited export MB"
                  : lim.maxExportMb + " MB export"
              );
            }
            digestParts.push("Limits: " + parts.join(", "));
          } else {
            digestParts.push("Limits: global defaults");
          }
          digestParts.push(conn.policy.loadDbSkill ? "DB skill: on" : "DB skill: off");
          if (conn.policy.customInstructions && conn.policy.customInstructions.trim()) {
            digestParts.push("User notes: set");
          }

          const summary = document.createElement("summary");
          const summaryLeft = el("span", "details-summary-title", "Limits & Context");
          const summaryRight = el("span", "muted", digestParts.join(" · "));
          summary.append(summaryLeft, summaryRight);
          details.appendChild(summary);

          const body = el("div", "details-body");

          // 1. Per-connection server-load and export limit overrides
          const limitsSec = el("div", "details-section");
          limitsSec.appendChild(
            el(
              "div",
              "muted",
              "Server-load & export limits for this connection (leave blank for global default; 0 = unlimited for rate limit / export caps):"
            )
          );
          const limitsGrid = el("div", "limits-grid");

          const setLimitDraft = (fieldKey, rawVal, savedVal) => {
            const savedStr =
              savedVal === undefined || savedVal === null ? "" : String(savedVal);
            let entry = draftLimits.get(conn.id);
            if (rawVal === savedStr) {
              if (entry) {
                delete entry[fieldKey];
                if (Object.keys(entry).length === 0) {
                  draftLimits.delete(conn.id);
                }
              }
            } else {
              if (!entry) {
                entry = {};
                draftLimits.set(conn.id, entry);
              }
              entry[fieldKey] = rawVal;
            }
          };

          const makeNumInput = (fieldKey, labelText, value, placeholder, min, max, tooltip) => {
            const wrap = el("label", "limit-field");
            if (tooltip) wrap.title = tooltip;
            wrap.appendChild(el("span", null, labelText));
            const input = document.createElement("input");
            input.type = "number";
            input.min = String(min);
            if (max !== undefined) input.max = String(max);
            input.placeholder = String(placeholder);
            if (tooltip) input.title = tooltip;
            const entry = draftLimits.get(conn.id);
            if (entry && Object.prototype.hasOwnProperty.call(entry, fieldKey)) {
              input.value = entry[fieldKey];
            } else if (value !== undefined && value !== null) {
              input.value = String(value);
            }
            input.addEventListener("input", () => {
              setLimitDraft(fieldKey, input.value, value);
            });
            wrap.appendChild(input);
            return { wrap, input };
          };

          const rateField = makeNumInput(
            "maxQueriesPerMinute",
            "Rate limit (req/min)",
            lim.maxQueriesPerMinute,
            state.settings.maxQueriesPerMinute === 0
              ? "0 (unlimited)"
              : state.settings.maxQueriesPerMinute,
            0,
            undefined,
            "Queries per minute allowed for rate-limited tools on this connection (0 = unlimited)."
          );
          const concField = makeNumInput(
            "maxConcurrentQueries",
            "Max concurrent",
            lim.maxConcurrentQueries,
            state.settings.maxConcurrentQueries,
            1,
            8,
            "Maximum simultaneous database queries running on this connection (1-8)."
          );
          const timeoutField = makeNumInput(
            "queryTimeoutMs",
            "Query timeout (ms)",
            lim.queryTimeoutMs,
            state.settings.queryTimeoutMs,
            1000,
            300000,
            "Execution timeout in milliseconds for non-export queries (1000-300000)."
          );
          const exportTimeoutField = makeNumInput(
            "exportTimeoutMs",
            "Export timeout (ms)",
            lim.exportTimeoutMs,
            state.settings.exportTimeoutMs,
            1000,
            1800000,
            "Execution timeout in milliseconds for export_query (1000-1800000)."
          );
          const exportRowsField = makeNumInput(
            "maxExportRows",
            "Max export rows",
            lim.maxExportRows,
            state.settings.maxExportRows === 0
              ? "0 (unlimited)"
              : state.settings.maxExportRows,
            0,
            undefined,
            "Maximum rows written by export_query (0 = unlimited). Leave blank for global default."
          );
          const exportMbField = makeNumInput(
            "maxExportMb",
            "Max export (MB)",
            lim.maxExportMb,
            state.settings.maxExportMb === 0
              ? "0 (unlimited)"
              : state.settings.maxExportMb,
            0,
            undefined,
            "Approximate raw data volume budget in megabytes (MB) for export_query across CSV, TSV, and Parquet (0 = unlimited). Leave blank for global default."
          );

          const commitLimits = () => {
            const parseOpt = (input) => {
              const raw = input.value.trim();
              if (!raw) return undefined;
              const num = Number(raw);
              return Number.isFinite(num) ? num : undefined;
            };
            draftLimits.delete(conn.id);
            post("setLimits", {
              connectionId: conn.id,
              limits: {
                maxQueriesPerMinute: parseOpt(rateField.input),
                maxConcurrentQueries: parseOpt(concField.input),
                queryTimeoutMs: parseOpt(timeoutField.input),
                exportTimeoutMs: parseOpt(exportTimeoutField.input),
                maxExportRows: parseOpt(exportRowsField.input),
                maxExportMb: parseOpt(exportMbField.input),
              },
            });
          };
          rateField.input.addEventListener("change", commitLimits);
          concField.input.addEventListener("change", commitLimits);
          timeoutField.input.addEventListener("change", commitLimits);
          exportTimeoutField.input.addEventListener("change", commitLimits);
          exportRowsField.input.addEventListener("change", commitLimits);
          exportMbField.input.addEventListener("change", commitLimits);

          limitsGrid.append(
            rateField.wrap,
            concField.wrap,
            timeoutField.wrap,
            exportTimeoutField.wrap,
            exportRowsField.wrap,
            exportMbField.wrap
          );
          const resetLimitsBtn = el("button", "secondary", "Reset to Defaults");
          resetLimitsBtn.disabled = !hasCustomLimits;
          resetLimitsBtn.addEventListener("click", () => {
            draftLimits.delete(conn.id);
            post("setLimits", { connectionId: conn.id, limits: undefined });
          });
          limitsGrid.appendChild(resetLimitsBtn);
          limitsSec.appendChild(limitsGrid);
          body.appendChild(limitsSec);

          // 2. DB-sourced skill row
          const skillSec = el("div", "details-section");
          const skillRow = el("div", "skill-row");
          const skillControls = el("div", "skill-controls");

          const skillLabel = el("label", "checkbox-label");
          const skillCb = document.createElement("input");
          skillCb.type = "checkbox";
          skillCb.checked = Boolean(conn.policy.loadDbSkill);
          skillLabel.appendChild(skillCb);
          skillLabel.appendChild(
            el("span", null, "Load DB-stored skill/context table on MCP init")
          );
          skillControls.appendChild(skillLabel);

          const skillInput = document.createElement("input");
          skillInput.type = "text";
          const savedSkillTable = conn.policy.dbSkillTable || "";
          skillInput.value = draftSkillTable.has(conn.id)
            ? draftSkillTable.get(conn.id)
            : savedSkillTable;
          skillInput.placeholder = state.settings.dbSkillTable || "_dripdb_mcp_skill";
          skillInput.title = "Optional table or view override (leave blank to use global dripdbMcp.dbSkillTable)";
          skillInput.size = 24;
          skillInput.addEventListener("input", () => {
            if (skillInput.value === savedSkillTable) {
              draftSkillTable.delete(conn.id);
            } else {
              draftSkillTable.set(conn.id, skillInput.value);
            }
          });

          const commitSkill = () => {
            draftSkillTable.delete(conn.id);
            post("setDbSkill", {
              connectionId: conn.id,
              loadDbSkill: skillCb.checked,
              dbSkillTable: skillInput.value,
            });
          };
          skillCb.addEventListener("change", commitSkill);
          skillInput.addEventListener("change", commitSkill);

          skillControls.appendChild(skillInput);
          skillRow.appendChild(skillControls);

          const skillActions = el("div", "skill-actions");
          const testPullBtn = el("button", "secondary", "Test Pull");
          testPullBtn.title =
            "Run a read-only test query against this DB guidance table and preview the pulled Markdown.";
          const pullState = skillPullResults.get(conn.id);
          testPullBtn.disabled = Boolean(pullState && pullState.pending);
          testPullBtn.addEventListener("click", () => {
            openDetails.add(conn.id);
            skillPullResults.set(conn.id, { pending: true });
            guidancePreviews.set(conn.id, { pending: true });
            render();
            post("testDbSkillPull", {
              connectionId: conn.id,
              tableName: skillInput.value || state.settings.dbSkillTable,
              customInstructions: draftNotes.has(conn.id)
                ? draftNotes.get(conn.id)
                : conn.policy.customInstructions || "",
            });
          });
          skillActions.appendChild(testPullBtn);

          const copySqlBtn = el("button", "secondary", "Copy Example SQL");
          copySqlBtn.addEventListener("click", () =>
            post("copySkillSql", {
              dialect: conn.dialect,
              tableName: skillInput.value || state.settings.dbSkillTable,
            })
          );
          skillActions.appendChild(copySqlBtn);

          if (pullState) {
            const pullSpan = el("span", "test-status");
            if (pullState.pending) {
              pullSpan.className = "test-status muted";
              pullSpan.textContent = "Pulling…";
            } else if (pullState.result && pullState.result.status === "ok" && pullState.result.skill) {
              pullSpan.className = "test-status test-ok";
              const bytes = Number(pullState.result.rawBytes || 0);
              pullSpan.textContent =
                "OK (" +
                pullState.result.skill.rowCount +
                " section(s), " +
                bytes.toLocaleString("en-US") +
                " B)";
            } else if (pullState.result && pullState.result.status === "empty") {
              pullSpan.className = "test-status check-warn";
              pullSpan.textContent = "0 enabled rows";
            } else {
              pullSpan.className = "test-status test-err";
              pullSpan.textContent =
                (pullState.result && pullState.result.error) || "Pull failed";
            }
            skillActions.appendChild(pullSpan);
          }

          skillRow.appendChild(skillActions);
          skillSec.appendChild(skillRow);
          body.appendChild(skillSec);

          // 3. User-provided connection notes
          const notesSec = el("div", "details-section");
          const notesHeader = el("div", "notes-header");
          notesHeader.appendChild(
            el(
              "span",
              "muted",
              "User-provided connection notes — plain Markdown (no YAML frontmatter), appended under ## User-Provided Connection Notes after any DB-stored guidance:"
            )
          );
          const notesActions = el("div", "notes-actions");
          const notesInitialValue = draftNotes.has(conn.id)
            ? draftNotes.get(conn.id)
            : conn.policy.customInstructions || "";

          const byteCounter = el("span", "byte-counter");
          const updateByteCounter = (val) => {
            const bytes = measureUtf8Bytes(val);
            byteCounter.textContent =
              bytes.toLocaleString("en-US") +
              " / " +
              NOTES_MAX_BYTES.toLocaleString("en-US") +
              " B";
            byteCounter.className =
              bytes > NOTES_MAX_BYTES
                ? "byte-counter over-limit"
                : "byte-counter";
          };
          updateByteCounter(notesInitialValue);
          notesActions.appendChild(byteCounter);

          const previewBtn = el("button", "secondary", "Preview Guidance");
          previewBtn.title =
            "Preview the exact composed domain guidance (DB table + draft notes) matching dripdb://<id>/skill and run standards checks.";
          previewBtn.addEventListener("click", () => {
            openDetails.add(conn.id);
            guidancePreviews.set(conn.id, { pending: true });
            render();
            post("previewGuidance", {
              connectionId: conn.id,
              loadDbSkill: skillCb.checked,
              dbSkillTable: skillInput.value || state.settings.dbSkillTable,
              customInstructions: notesArea.value,
            });
          });
          notesActions.appendChild(previewBtn);

          const unsavedBadge = el("span", "unsaved-badge", "Unsaved");
          notesActions.appendChild(unsavedBadge);

          const saveNotesBtn = el("button", "secondary", "Save Notes");
          const syncSaveButtonState = (val) => {
            const savedVal = conn.policy.customInstructions || "";
            const isDirty = val !== savedVal;
            unsavedBadge.style.display = isDirty ? "" : "none";
            saveNotesBtn.disabled = !isDirty;
            saveNotesBtn.className = isDirty ? "" : "secondary";
            saveNotesBtn.title = isDirty
              ? "Save notes and refresh the MCP server"
              : "No unsaved changes";
          };
          syncSaveButtonState(notesInitialValue);
          notesActions.appendChild(saveNotesBtn);
          notesHeader.appendChild(notesActions);
          notesSec.appendChild(notesHeader);

          const notesArea = document.createElement("textarea");
          notesArea.className = "notes-box";
          notesArea.rows = 4;
          notesArea.value = notesInitialValue;
          notesArea.placeholder = getNotesPlaceholder(skillCb.checked);
          skillCb.addEventListener("change", () => {
            notesArea.placeholder = getNotesPlaceholder(skillCb.checked);
          });
          notesArea.addEventListener("input", () => {
            const savedVal = conn.policy.customInstructions || "";
            if (notesArea.value === savedVal) {
              draftNotes.delete(conn.id);
            } else {
              draftNotes.set(conn.id, notesArea.value);
            }
            updateByteCounter(notesArea.value);
            syncSaveButtonState(notesArea.value);
          });
          const commitNotes = () => {
            saveNotesBtn.disabled = true;
            draftNotes.delete(conn.id);
            post("setCustomInstructions", {
              connectionId: conn.id,
              customInstructions: notesArea.value,
            });
          };
          saveNotesBtn.addEventListener("click", commitNotes);
          notesSec.appendChild(notesArea);

          const previewState = guidancePreviews.get(conn.id);
          if (previewState) {
            const previewCard = el("div", "guidance-preview");
            const previewHeader = el("div", "guidance-preview-header");
            previewHeader.appendChild(
              el(
                "span",
                null,
                "Composed Domain Guidance Preview (dripdb://" +
                  encodeURIComponent(conn.id) +
                  "/skill)"
              )
            );
            const hideBtn = el("button", "secondary", "Hide");
            hideBtn.addEventListener("click", () => {
              guidancePreviews.delete(conn.id);
              render();
            });
            previewHeader.appendChild(hideBtn);
            previewCard.appendChild(previewHeader);

            if (previewState.pending) {
              previewCard.appendChild(
                el("div", "muted", "Loading preview…")
              );
            } else if (previewState.report) {
              const checksList = el("div", "guidance-checks");
              for (const check of previewState.report.checks || []) {
                const icon =
                  check.level === "error"
                    ? "✗"
                    : check.level === "warn"
                      ? "⚠"
                      : "✓";
                const cls =
                  check.level === "error"
                    ? "check-error"
                    : check.level === "warn"
                      ? "check-warn"
                      : "check-ok";
                checksList.appendChild(
                  el("div", cls, icon + " " + check.message)
                );
              }
              previewCard.appendChild(checksList);

              const pre = document.createElement("pre");
              pre.className = "guidance-preview-code";
              pre.textContent =
                previewState.report.composedMarkdown ||
                "(empty — no DB guidance or user notes configured)";
              previewCard.appendChild(pre);
            }
            notesSec.appendChild(previewCard);
          }

          body.appendChild(notesSec);

          details.appendChild(body);
          card.appendChild(details);

          app.appendChild(card);
        }

        // Global limits footer
        const footer = el("div", "footer");
        const limits = el("div", "limits-list");
        const s = state.settings;
        const rateSummary =
          s.maxQueriesPerMinute <= 0
            ? "Rate limit: Unlimited (default)"
            : "Rate limit: " + s.maxQueriesPerMinute + " req/min (default)";
        const exportRowsSummary =
          s.maxExportRows <= 0
            ? "Export max rows: Unlimited (default)"
            : "Export max rows: " + s.maxExportRows.toLocaleString() + " (default)";
        const exportMbSummary =
          s.maxExportMb <= 0
            ? "Export max size: Unlimited (default)"
            : "Export max size: " + s.maxExportMb + " MB (default)";
        const summaryItems = [
          "Transport: Extension-Host HTTP (credentials isolated)",
          "Query timeout: " + s.queryTimeoutMs + " ms (default)",
          "Export timeout: " + s.exportTimeoutMs + " ms (default)",
          "Preview rows: " + s.maxPreviewRows,
          exportRowsSummary,
          exportMbSummary,
          rateSummary,
          "Max concurrent: " + s.maxConcurrentQueries + " (default)",
          "Export dir: " + s.exportDirectory,
          "Default skill table: " + s.dbSkillTable,
        ];
        for (const text of summaryItems) {
          limits.appendChild(el("span", "muted", text));
        }
        footer.appendChild(limits);

        const editLimitsBtn = el("button", "secondary", "Edit Global Settings");
        editLimitsBtn.addEventListener("click", () => post("openSettings"));
        footer.appendChild(editLimitsBtn);
        app.appendChild(footer);
      }

      window.addEventListener("message", (event) => {
        const msg = event.data;
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "state") {
          currentState = msg.state;
          const validIds = new Set(
            (msg.state && Array.isArray(msg.state.connections) ? msg.state.connections : []).map(
              (c) => c.id
            )
          );
          for (const id of Array.from(draftNotes.keys())) {
            if (!validIds.has(id)) draftNotes.delete(id);
          }
          for (const id of Array.from(draftLimits.keys())) {
            if (!validIds.has(id)) draftLimits.delete(id);
          }
          for (const id of Array.from(draftSkillTable.keys())) {
            if (!validIds.has(id)) draftSkillTable.delete(id);
          }
          for (const id of Array.from(openDetails)) {
            if (!validIds.has(id)) openDetails.delete(id);
          }
          render();
        } else if (msg.type === "testResult") {
          testResults.set(msg.connectionId, {
            pending: false,
            ok: Boolean(msg.ok),
            message: String(msg.message || ""),
          });
          render();
        } else if (msg.type === "skillPullResult") {
          skillPullResults.set(msg.connectionId, {
            pending: false,
            result: msg.result || null,
          });
          if (msg.report) {
            guidancePreviews.set(msg.connectionId, {
              pending: false,
              report: msg.report,
            });
          }
          render();
        } else if (msg.type === "guidancePreview") {
          guidancePreviews.set(msg.connectionId, {
            pending: false,
            report: msg.report || null,
          });
          render();
        }
      });

      post("ready");
    })();
  </script>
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
        localResourceRoots: [],
      }
    );
    panel.iconPath = vscode.Uri.joinPath(
      this.deps.extensionUri,
      "images",
      "icon.png"
    );

    const nonce = crypto.randomBytes(16).toString("hex");
    panel.webview.html = renderHtml(nonce);

    panel.webview.onDidReceiveMessage((msg: unknown) => {
      void this.handleMessage(msg);
    });

    panel.onDidDispose(() => {
      this.panel = undefined;
    });

    this.panel = panel;
  }

  public async refresh(): Promise<void> {
    if (!this.panel) return;
    const state = await this.buildStateSnapshot();
    await this.panel.webview.postMessage({ type: "state", state });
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
        const raw =
          msg.limits && typeof msg.limits === "object"
            ? (msg.limits as ConnectionLimitsOverride)
            : undefined;
        await this.deps.selectionStore.setLimits(msg.connectionId, raw);
        await this.deps.onStateChanged(msg.connectionId);
        break;
      }

      case "testConnection": {
        if (typeof msg.connectionId !== "string") return;
        const api = await this.deps.getDripDbApi();
        const conns = api ? await api.listConnections() : [];
        const conn = conns.find((c) => c.id === msg.connectionId);
        if (!api || !conn) {
          await this.panel?.webview.postMessage({
            type: "testResult",
            connectionId: msg.connectionId,
            ok: false,
            message: "Connection not found in DripDB.",
          });
          return;
        }
        if (typeof api.getSchema !== "function") {
          await this.panel?.webview.postMessage({
            type: "testResult",
            connectionId: msg.connectionId,
            ok: false,
            message: "Installed DripDB version does not expose getSchema().",
          });
          return;
        }
        try {
          const schema = await api.getSchema(conn.uri);
          const count = Array.isArray(schema?.tables) ? schema.tables.length : 0;
          await this.panel?.webview.postMessage({
            type: "testResult",
            connectionId: msg.connectionId,
            ok: true,
            message: `OK (${count} tables)`,
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          await this.panel?.webview.postMessage({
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
        await this.panel?.webview.postMessage({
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
        await this.panel?.webview.postMessage({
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
        const sql = buildExampleSkillSql(dialect, tableName);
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
