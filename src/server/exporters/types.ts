export type LogicalColumnType =
  | "bool"
  | "int32"
  | "int64"
  | "uint64"
  | "float64"
  | "decimal"
  | "date"
  | "timestamp"
  | "binary"
  | "utf8";

export interface ExportColumnMeta {
  name: string;
  sourceType: string;
  logicalType: LogicalColumnType;
  precision?: number;
  scale?: number;
  nullable?: boolean;
}

export interface RowExporter {
  writeRow(row: unknown[]): Promise<void>;
  finish(): Promise<void>;
  commit?(): Promise<void>;
  abort(): Promise<void>;
  getFileSizeBytes?(): number | undefined;
}

export interface ExporterOptions {
  batchSize?: number;
  staged?: boolean;
  overwrite?: boolean;
  ramThresholdBytes?: number;
  chunkBytes?: number;
  stagePath?: string;
}
