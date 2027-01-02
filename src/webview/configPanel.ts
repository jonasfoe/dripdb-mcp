import {
  CUSTOM_NOTES_MAX_BYTES,
  type ConfigPanelToHostMessage,
  type DbSkillPullResult,
  type GuidancePreviewReport,
  type HostToConfigPanelMessage,
  type PanelStateSnapshot,
} from "../configPanelProtocol";
import type {
  ConnectionLimitsOverride,
  PolicyScope,
  ToolGatePolicy,
  ToolPresetId,
} from "../types";

declare function acquireVsCodeApi(): {
  postMessage(message: ConfigPanelToHostMessage): void;
};

interface TestResultState {
  pending: boolean;
  ok: boolean;
  message: string;
}

interface SkillPullState {
  pending: boolean;
  result?: DbSkillPullResult | null;
}

interface GuidancePreviewState {
  pending: boolean;
  report?: GuidancePreviewReport | null;
}

type LimitFieldKey = keyof ConnectionLimitsOverride;

(function () {
  const vscode = acquireVsCodeApi();
  const app = document.getElementById("app");
  if (!app) return;

  let currentState: PanelStateSnapshot | null = null;
  const testResults = new Map<string, TestResultState>();
  const skillPullResults = new Map<string, SkillPullState>();
  const guidancePreviews = new Map<string, GuidancePreviewState>();
  const draftNotes = new Map<string, string>();
  const draftLimits = new Map<string, Partial<Record<LimitFieldKey, string>>>();
  const draftSkillTable = new Map<string, string>();
  const openDetails = new Set<string>();
  const utf8Encoder = new TextEncoder();

  function getNotesPlaceholder(hasDbSkill: boolean): string {
    if (hasDbSkill) {
      return (
        "Appended after DB-stored guidance under ## User-Provided Connection Notes (plain Markdown, no YAML frontmatter). Example:\n" +
        "### Workspace addenda\n" +
        "- Scope queries to tenant_id = 42\n" +
        "- Prefer reporting.daily_sales over raw event tables"
      );
    }
    return (
      "Plain Markdown only (no YAML frontmatter). Example:\n" +
      "### Domain conventions\n" +
      "- Active rows filter: deleted_at IS NULL\n" +
      "- Canonical join key: account_id"
    );
  }

  function measureUtf8Bytes(text: string): number {
    return utf8Encoder.encode(String(text || "").trim()).length;
  }

  function clearEl(node: HTMLElement): void {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string | null,
    text?: string | number | null
  ): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function post(msg: ConfigPanelToHostMessage): void {
    vscode.postMessage(msg);
  }

  function render(): void {
    if (!currentState || !app) return;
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
    addBtn.addEventListener("click", () => post({ type: "addConnection" }));
    const refreshBtn = el("button", "secondary", "Refresh");
    refreshBtn.addEventListener("click", () => post({ type: "refresh" }));
    const resetBtn = el("button", "secondary", "Reset MCP Cache");
    resetBtn.addEventListener("click", () => post({ type: "resetCachedTools" }));
    const logsBtn = el("button", "secondary", "Output Log");
    logsBtn.addEventListener("click", () => post({ type: "showLogs" }));
    const settingsBtn = el("button", "secondary", "Settings");
    settingsBtn.addEventListener("click", () => post({ type: "openSettings" }));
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
      allowBtn.addEventListener("click", () => post({ type: "grantTrust" }));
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
        el(
          "p",
          null,
          "No saved DripDB connections found yet. Add a MySQL, MariaDB, or PostgreSQL connection in DripDB to expose it here."
        )
      );
      const emptyAddBtn = el("button", null, "+ Add Database Connection");
      emptyAddBtn.addEventListener("click", () => post({ type: "addConnection" }));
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
        post({
          type: "toggleConnection",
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
      const scopeOptions: Array<{ value: PolicyScope; label: string; title: string }> = [
        {
          value: "workspace",
          label: "Scope: Workspace",
          title: "Apply exposure and tool policies to this workspace only",
        },
        {
          value: "user",
          label: "Scope: User (All)",
          title:
            "Save exposure and tool policies in VS Code User state so the Agents window and fresh workspaces inherit them",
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
        post({
          type: "setScope",
          connectionId: conn.id,
          scope: scopeSelect.value as PolicyScope,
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
          post({
            type: "applyPreset",
            connectionId: conn.id,
            presetId: presetSelect.value as ToolPresetId,
          });
        }
      });
      actions.appendChild(presetSelect);

      const testBtn = el("button", "secondary", "Test Connection");
      testBtn.addEventListener("click", () => {
        testResults.set(conn.id, { pending: true, ok: true, message: "Testing…" });
        render();
        post({ type: "testConnection", connectionId: conn.id });
      });
      actions.appendChild(testBtn);

      const testState = testResults.get(conn.id);
      if (testState) {
        const statusSpan = el(
          "span",
          "test-status " +
            (testState.pending ? "muted" : testState.ok ? "test-ok" : "test-err"),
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
          post({
            type: "setToolGate",
            connectionId: conn.id,
            tool: toolDef.name,
            gate: gateSelect.value as ToolGatePolicy,
          })
        );
        gateTd.appendChild(gateSelect);

        const reasonTd = document.createElement("td");
        reasonTd.className = "center";
        const reasonCb = document.createElement("input");
        reasonCb.type = "checkbox";
        reasonCb.checked = Boolean(entry.requireReason);
        reasonCb.addEventListener("change", () =>
          post({
            type: "setToolRequireReason",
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
          post({
            type: "setToolRateLimited",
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
      const digestParts: string[] = [];
      const hasCustomLimits =
        lim.maxQueriesPerMinute !== undefined ||
        lim.maxConcurrentQueries !== undefined ||
        lim.queryTimeoutMs !== undefined ||
        lim.exportTimeoutMs !== undefined ||
        lim.maxExportRows !== undefined ||
        lim.maxExportMb !== undefined;
      if (hasCustomLimits) {
        const parts: string[] = [];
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

      const setLimitDraft = (
        fieldKey: LimitFieldKey,
        rawVal: string,
        savedVal: number | undefined
      ): void => {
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

      const makeNumInput = (
        fieldKey: LimitFieldKey,
        labelText: string,
        value: number | undefined,
        placeholder: string | number,
        min: number,
        max: number | undefined,
        tooltip?: string
      ) => {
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
          input.value = entry[fieldKey] ?? "";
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

      const commitLimits = (): void => {
        const parseOpt = (input: HTMLInputElement): number | undefined => {
          const raw = input.value.trim();
          if (!raw) return undefined;
          const num = Number(raw);
          return Number.isFinite(num) ? num : undefined;
        };
        draftLimits.delete(conn.id);
        post({
          type: "setLimits",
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
        post({ type: "setLimits", connectionId: conn.id, limits: undefined });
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
        ? (draftSkillTable.get(conn.id) ?? "")
        : savedSkillTable;
      skillInput.placeholder = state.settings.dbSkillTable || "_dripdb_mcp_skill";
      skillInput.title =
        "Optional table or view override (leave blank to use global dripdbMcp.dbSkillTable)";
      skillInput.size = 24;
      skillInput.addEventListener("input", () => {
        if (skillInput.value === savedSkillTable) {
          draftSkillTable.delete(conn.id);
        } else {
          draftSkillTable.set(conn.id, skillInput.value);
        }
      });

      const commitSkill = (): void => {
        draftSkillTable.delete(conn.id);
        post({
          type: "setDbSkill",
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
        post({
          type: "testDbSkillPull",
          connectionId: conn.id,
          tableName: skillInput.value || state.settings.dbSkillTable,
          customInstructions: draftNotes.has(conn.id)
            ? (draftNotes.get(conn.id) ?? "")
            : conn.policy.customInstructions || "",
        });
      });
      skillActions.appendChild(testPullBtn);

      const copySqlBtn = el("button", "secondary", "Copy Example SQL");
      copySqlBtn.addEventListener("click", () =>
        post({
          type: "copySkillSql",
          connectionId: conn.id,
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
        } else if (
          pullState.result &&
          pullState.result.status === "ok" &&
          pullState.result.skill
        ) {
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
        ? (draftNotes.get(conn.id) ?? "")
        : conn.policy.customInstructions || "";

      const byteCounter = el("span", "byte-counter");
      const updateByteCounter = (val: string): void => {
        const bytes = measureUtf8Bytes(val);
        byteCounter.textContent =
          bytes.toLocaleString("en-US") +
          " / " +
          CUSTOM_NOTES_MAX_BYTES.toLocaleString("en-US") +
          " B";
        byteCounter.className =
          bytes > CUSTOM_NOTES_MAX_BYTES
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
        post({
          type: "previewGuidance",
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
      const syncSaveButtonState = (val: string): void => {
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
      const commitNotes = (): void => {
        saveNotesBtn.disabled = true;
        draftNotes.delete(conn.id);
        post({
          type: "setCustomInstructions",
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
          previewCard.appendChild(el("div", "muted", "Loading preview…"));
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
            checksList.appendChild(el("div", cls, icon + " " + check.message));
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
    editLimitsBtn.addEventListener("click", () => post({ type: "openSettings" }));
    footer.appendChild(editLimitsBtn);
    app.appendChild(footer);
  }

  window.addEventListener("message", (event: MessageEvent<unknown>) => {
    const msg = event.data as HostToConfigPanelMessage | null | undefined;
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "state") {
      currentState = msg.state;
      const validIds = new Set(
        (msg.state && Array.isArray(msg.state.connections)
          ? msg.state.connections
          : []
        ).map((c) => c.id)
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

  post({ type: "ready" });
})();
