import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "vitest";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function createMiniDom() {
  class MiniElement {
    constructor(tagName) {
      this.tagName = String(tagName).toUpperCase();
      this.className = "";
      this.textContent = "";
      this.value = "";
      this.placeholder = "";
      this.title = "";
      this.type = "";
      this.checked = false;
      this.disabled = false;
      this.open = false;
      this.min = "";
      this.max = "";
      this.rows = 0;
      this.size = 0;
      this.style = {};
      this.children = [];
      this.listeners = new Map();
      this.firstChild = null;
    }

    appendChild(child) {
      this.children.push(child);
      this.firstChild = this.children[0] ?? null;
      return child;
    }

    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    }

    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) this.children.splice(idx, 1);
      this.firstChild = this.children[0] ?? null;
      return child;
    }

    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }

    dispatchEvent(event) {
      const ev = typeof event === "string" ? { type: event } : event;
      for (const fn of this.listeners.get(ev.type) ?? []) {
        fn.call(this, ev);
      }
    }

    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const child of this.children) {
        child.findAll(pred, out);
      }
      return out;
    }
  }

  const app = new MiniElement("div");
  const windowListeners = new Map();
  const posted = [];

  const document = {
    createElement: (tag) => new MiniElement(tag),
    getElementById: (id) => (id === "app" ? app : null),
  };

  const window = {
    addEventListener: (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    dispatchMessage: (data) => {
      for (const fn of windowListeners.get("message") ?? []) {
        fn({ data });
      }
    },
  };

  const acquireVsCodeApi = () => ({
    postMessage: (msg) => posted.push(msg),
  });

  return { app, document, window, acquireVsCodeApi, posted };
}

test("configPanel compiled webview bundle preserves unsaved limit, skill-table, and notes edits across rerenders and prunes deleted connections", () => {
  const script = fs.readFileSync(
    path.join(rootDir, "dist", "config-panel.js"),
    "utf8"
  );
  const dom = createMiniDom();
  vm.runInNewContext(script, {
    document: dom.document,
    window: dom.window,
    acquireVsCodeApi: dom.acquireVsCodeApi,
    TextEncoder,
    Map,
    Set,
    Array,
    Object,
    Number,
    String,
    Boolean,
    encodeURIComponent,
  });

  // Initial ready handshake
  assert.equal(dom.posted[0]?.type, "ready");

  const makeState = (connections) => ({
    type: "state",
    state: {
      hasDripDb: true,
      exposedCount: connections.length,
      blockedCount: 0,
      presets: [],
      tools: [],
      connections,
      settings: {
        queryTimeoutMs: 15000,
        exportTimeoutMs: 120000,
        maxPreviewRows: 100,
        maxExportRows: 100000,
        maxExportMb: 100,
        maxQueriesPerMinute: 5,
        maxConcurrentQueries: 2,
        exportDirectory: "/tmp/exports",
        dbSkillTable: "_dripdb_mcp_skill",
      },
    },
  });

  const conn = {
    id: "c-1",
    name: "Main DB",
    detail: "localhost:5432/app",
    dialect: "postgres",
    host: "localhost",
    port: 5432,
    database: "app",
    enabled: true,
    trusted: true,
    scope: "workspace",
    policy: {
      enabled: true,
      scope: "workspace",
      tools: {},
      limits: { queryTimeoutMs: 15000 },
      loadDbSkill: true,
      dbSkillTable: "saved_skill",
      customInstructions: "",
    },
  };

  dom.window.dispatchMessage(makeState([conn]));

  const findTimeoutInput = () =>
    dom.app.findAll((el) => el.tagName === "INPUT" && el.type === "number" && el.max === "300000")[0];
  const findSkillInput = () =>
    dom.app.findAll((el) => el.tagName === "INPUT" && el.type === "text" && el.size === 24)[0];
  const findNotesArea = () =>
    dom.app.findAll((el) => el.tagName === "TEXTAREA")[0];
  const findByteCounter = () =>
    dom.app.findAll((el) => el.className.startsWith("byte-counter"))[0];

  const timeoutInput = findTimeoutInput();
  const skillInput = findSkillInput();
  const notesArea = findNotesArea();
  assert.ok(timeoutInput);
  assert.ok(skillInput);
  assert.ok(notesArea);
  assert.equal(timeoutInput.value, "15000");
  assert.equal(skillInput.value, "saved_skill");
  assert.match(findByteCounter().textContent, /4,096 B$/);

  // Type unsaved edits without committing (no 'change' event yet)
  timeoutInput.value = "45000";
  timeoutInput.dispatchEvent("input");
  skillInput.value = "draft_skill_tbl";
  skillInput.dispatchEvent("input");
  notesArea.value = "### Unsaved draft notes";
  notesArea.dispatchEvent("input");

  // Re-render triggered by testResult & skillPullResult (calls clearEl(app))
  dom.window.dispatchMessage({
    type: "testResult",
    connectionId: "c-1",
    ok: true,
    message: "Connected",
  });
  dom.window.dispatchMessage({
    type: "skillPullResult",
    connectionId: "c-1",
    result: { status: "empty" },
  });

  assert.equal(findTimeoutInput().value, "45000");
  assert.equal(findSkillInput().value, "draft_skill_tbl");
  assert.equal(findNotesArea().value, "### Unsaved draft notes");

  // Committing via 'change' clears the draft and posts updated values
  findTimeoutInput().dispatchEvent("change");
  assert.equal(
    dom.posted.some((m) => m.type === "setLimits" && m.limits.queryTimeoutMs === 45000),
    true
  );
  findSkillInput().dispatchEvent("change");
  assert.equal(
    dom.posted.some((m) => m.type === "setDbSkill" && m.dbSkillTable === "draft_skill_tbl"),
    true
  );

  // Removing the connection prunes drafts cleanly
  findTimeoutInput().value = "60000";
  findTimeoutInput().dispatchEvent("input");
  findNotesArea().value = "should be pruned";
  findNotesArea().dispatchEvent("input");
  dom.window.dispatchMessage(makeState([]));
  dom.window.dispatchMessage(makeState([conn]));
  assert.equal(findTimeoutInput().value, "15000");
  assert.equal(findSkillInput().value, "saved_skill");
  assert.equal(findNotesArea().value, "");
});
