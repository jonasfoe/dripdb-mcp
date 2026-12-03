import * as vscode from "vscode";
import {
  ALL_TOOL_NAMES,
  formatPolicyLabel,
  summarizeToolPolicies,
} from "./policy";
import { SelectionStore } from "./selectionStore";
import type {
  ConnectionMcpPolicy,
  DripDbApiV1,
  DripDbConnectionSummary,
  McpToolName,
} from "./types";

export type McpTreeNode =
  | {
      kind: "connection";
      conn: DripDbConnectionSummary;
      policy: ConnectionMcpPolicy;
    }
  | {
      kind: "tool";
      conn: DripDbConnectionSummary;
      tool: McpToolName;
      policy: ConnectionMcpPolicy;
    }
  | {
      kind: "reason";
      conn: DripDbConnectionSummary;
      policy: ConnectionMcpPolicy;
    }
  | {
      kind: "empty";
    };

export class DripDbMcpTreeProvider
  implements vscode.TreeDataProvider<McpTreeNode>, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<
    McpTreeNode | undefined | void
  >();
  public readonly onDidChangeTreeData = this.changeEmitter.event;

  constructor(
    private readonly selectionStore: SelectionStore,
    private readonly getDripDbApi: () => Promise<DripDbApiV1 | undefined>,
    private readonly getDefaultRequireReason: () => boolean
  ) {}

  public refresh(node?: McpTreeNode): void {
    this.changeEmitter.fire(node);
  }

  public getTreeItem(element: McpTreeNode): vscode.TreeItem {
    if (element.kind === "empty") {
      const item = new vscode.TreeItem(
        "No DripDB connections found",
        vscode.TreeItemCollapsibleState.None
      );
      item.description = "Click to add one in DripDB";
      item.iconPath = new vscode.ThemeIcon("add");
      item.command = {
        command: "dripdbMcp.addConnection",
        title: "Add Database Connection",
      };
      return item;
    }

    if (element.kind === "connection") {
      const { conn, policy } = element;
      const dialectTag = conn.format === "postgres" ? "PostgreSQL" : "MySQL";
      const item = new vscode.TreeItem(
        conn.name,
        policy.enabled
          ? vscode.TreeItemCollapsibleState.Collapsed
          : vscode.TreeItemCollapsibleState.None
      );
      item.contextValue = policy.enabled
        ? "mcpConnectionEnabled"
        : "mcpConnectionDisabled";
      item.iconPath = new vscode.ThemeIcon(
        policy.enabled ? "plug" : "circle-outline"
      );
      item.description = policy.enabled
        ? `${dialectTag} · ${summarizeToolPolicies(policy.tools)}${policy.requireReason ? " · Reason" : ""}`
        : `${dialectTag} · Off`;
      item.tooltip = new vscode.MarkdownString(
        `**${conn.name}** (${dialectTag})\n\n` +
          `Status: ${policy.enabled ? "Exposed to MCP" : "Off"}\n\n` +
          `Detail: \`${conn.detail}\``
      );
      return item;
    }

    if (element.kind === "tool") {
      const gate = element.policy.tools[element.tool];
      const item = new vscode.TreeItem(
        element.tool,
        vscode.TreeItemCollapsibleState.None
      );
      item.contextValue = "mcpTool";
      item.description = formatPolicyLabel(gate);
      item.iconPath = new vscode.ThemeIcon(
        gate === "off"
          ? "circle-slash"
          : element.tool === "execute_write"
            ? gate === "allow"
              ? "warning"
              : "edit"
            : gate === "allow"
              ? "check"
              : "shield"
      );
      item.command = {
        command: "dripdbMcp.configureToolPolicy",
        title: "Configure Tool Policy",
        arguments: [element],
      };
      return item;
    }

    const item = new vscode.TreeItem(
      "Require query reason",
      vscode.TreeItemCollapsibleState.None
    );
    item.contextValue = "mcpRequireReason";
    item.description = element.policy.requireReason ? "On" : "Off";
    item.iconPath = new vscode.ThemeIcon(
      element.policy.requireReason ? "comment-discussion" : "circle-outline"
    );
    item.command = {
      command: "dripdbMcp.toggleRequireReason",
      title: "Toggle Require Query Reason",
      arguments: [element],
    };
    return item;
  }

  public async getChildren(element?: McpTreeNode): Promise<McpTreeNode[]> {
    if (!element) {
      const api = await this.getDripDbApi();
      if (!api) return [{ kind: "empty" }];
      const connections = await api.listConnections();
      if (connections.length === 0) return [{ kind: "empty" }];
      const knownIds = new Set(connections.map((c) => c.id));
      await this.selectionStore.pruneUnknownIds(knownIds);
      const defaultReason = this.getDefaultRequireReason();
      return connections.map((conn) => ({
        kind: "connection",
        conn,
        policy: this.selectionStore.getPolicy(conn.id, defaultReason),
      }));
    }

    if (element.kind === "connection" && element.policy.enabled) {
      const nodes: McpTreeNode[] = ALL_TOOL_NAMES.map((tool) => ({
        kind: "tool",
        conn: element.conn,
        tool,
        policy: element.policy,
      }));
      nodes.push({
        kind: "reason",
        conn: element.conn,
        policy: element.policy,
      });
      return nodes;
    }

    return [];
  }

  public dispose(): void {
    this.changeEmitter.dispose();
  }
}
