import type {
  ColumnDescription,
  ExportFormat,
  ExportResult,
  ForeignKeyDescription,
  IndexDescription,
  QueryPreviewResult,
  ScriptResult,
  ServerBackendInfo,
  TableSummary,
  WriteResult,
} from "../../types";
import type { ExportColumnMeta, RowExporter } from "../exporters/types";

export interface StagedExportHandle {
  commit(): Promise<number | undefined>;
  abort(): Promise<void>;
}

export interface ExportQueryOptions {
  staged?: boolean;
  overwrite?: boolean;
  ramThresholdBytes?: number;
  booleanColumns?: string[];
  onStaged?: (handle: StagedExportHandle) => void;
}

export interface RunQueryOptions {
  maxCellBytes?: number;
  maxPayloadBytes?: number;
}

export interface DbAdapter {
  getServerInfo?(signal?: AbortSignal): Promise<ServerBackendInfo | null>;
  listSchemas?(signal?: AbortSignal): Promise<string[]>;
  listTables(schema?: string, signal?: AbortSignal): Promise<TableSummary[]>;
  describeTable(
    table: string,
    schema?: string,
    signal?: AbortSignal
  ): Promise<ColumnDescription[]>;
  listIndexes?(
    table: string,
    schema?: string,
    signal?: AbortSignal
  ): Promise<IndexDescription[]>;
  listForeignKeys?(
    table: string,
    schema?: string,
    signal?: AbortSignal
  ): Promise<ForeignKeyDescription[]>;
  getViewDefinition?(
    table: string,
    schema?: string,
    signal?: AbortSignal
  ): Promise<string | null>;
  explainQuery(sql: string, signal?: AbortSignal): Promise<QueryPreviewResult>;
  runQuery(
    sql: string,
    maxRows: number,
    signal?: AbortSignal,
    options?: RunQueryOptions
  ): Promise<QueryPreviewResult>;
  exportQuery(
    sql: string,
    format: ExportFormat,
    outputPath: string,
    maxRows: number,
    signal?: AbortSignal,
    options?: ExportQueryOptions
  ): Promise<ExportResult>;
  executeWrite(
    sql: string,
    dryRun: boolean,
    signal?: AbortSignal
  ): Promise<WriteResult>;
  executeScript(sql: string, signal?: AbortSignal): Promise<ScriptResult>;
  close(): Promise<void>;
}

export interface RawIndexRow {
  name: string;
  column: string | null | undefined;
  unique: boolean;
  primary: boolean;
  type: string | null | undefined;
}

export interface RawForeignKeyRow {
  name: string;
  column: string;
  referencedSchema: string;
  referencedTable: string;
  referencedColumn: string;
  onUpdate?: string | null;
  onDelete?: string | null;
}

export function groupForeignKeyRows(
  rows: readonly RawForeignKeyRow[]
): ForeignKeyDescription[] {
  const byName = new Map<string, ForeignKeyDescription>();
  for (const r of rows) {
    let entry = byName.get(r.name);
    if (!entry) {
      entry = {
        name: r.name,
        columns: [],
        referencedSchema: r.referencedSchema,
        referencedTable: r.referencedTable,
        referencedColumns: [],
        onUpdate: r.onUpdate ?? null,
        onDelete: r.onDelete ?? null,
      };
      byName.set(r.name, entry);
    }
    entry.columns.push(r.column);
    entry.referencedColumns.push(r.referencedColumn);
  }
  return Array.from(byName.values());
}

export function groupIndexRows(rows: readonly RawIndexRow[]): IndexDescription[] {
  const byName = new Map<string, IndexDescription>();
  for (const r of rows) {
    let entry = byName.get(r.name);
    if (!entry) {
      entry = {
        name: r.name,
        columns: [],
        unique: r.unique,
        primary: r.primary,
        type: r.type && r.type.trim() ? r.type : null,
      };
      byName.set(r.name, entry);
    }
    entry.columns.push(r.column && r.column.trim() ? r.column : "(expr)");
  }
  return Array.from(byName.values());
}

export function createStagedExportHandle(
  exporter: RowExporter
): StagedExportHandle {
  return {
    commit: async () => {
      await exporter.commit?.();
      return exporter.getFileSizeBytes?.();
    },
    abort: () => exporter.abort(),
  };
}

export function applyBooleanColumnOverrides(
  columns: ExportColumnMeta[],
  booleanColumns?: readonly string[]
): ExportColumnMeta[] {
  if (!booleanColumns || booleanColumns.length === 0) {
    return columns;
  }
  const requested: string[] = [];
  const seen = new Set<string>();
  for (const raw of booleanColumns) {
    const name = raw.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    requested.push(name);
  }
  if (requested.length === 0) {
    return columns;
  }

  const available = new Set(columns.map((c) => c.name));
  const missing = requested.filter((name) => !available.has(name));
  if (missing.length > 0) {
    throw new Error(
      `Unknown boolean_columns entry: ${missing.join(", ")}. Available columns: ${
        columns.map((c) => c.name).join(", ") || "(none)"
      }.`
    );
  }

  return columns.map((col) =>
    seen.has(col.name)
      ? {
          ...col,
          logicalType: "bool" as const,
          precision: undefined,
          scale: undefined,
        }
      : col
  );
}

export function resolveEffectiveExportRowCap(
  requestedMaxRows: number,
  configuredMaxRows: number
): number {
  if (configuredMaxRows > 0) {
    return requestedMaxRows > 0
      ? Math.min(requestedMaxRows, configuredMaxRows)
      : configuredMaxRows;
  }
  return requestedMaxRows > 0 ? requestedMaxRows : Infinity;
}

export function formatDelimitedRow(
  values: unknown[],
  delimiter: "," | "\t"
): string {
  const cells = values.map((val) => {
    if (val === null || val === undefined) return "";
    let str: string;
    if (typeof val === "string") {
      str = val;
    } else if (
      typeof val === "number" ||
      typeof val === "boolean" ||
      typeof val === "bigint"
    ) {
      str = String(val);
    } else if (val instanceof Date) {
      str = val.toISOString();
    } else if (Buffer.isBuffer(val)) {
      str = `0x${val.toString("hex")}`;
    } else {
      try {
        str = JSON.stringify(val);
      } catch {
        str = String(val);
      }
    }
    if (
      str.includes(delimiter) ||
      str.includes('"') ||
      str.includes("\n") ||
      str.includes("\r")
    ) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  });
  return `${cells.join(delimiter)}\n`;
}
