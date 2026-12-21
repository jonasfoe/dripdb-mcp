import type { ExportFormat } from "../../types";
import { DelimitedExporter } from "./delimitedExporter";
import type { ExportColumnMeta, ExporterOptions, RowExporter } from "./types";
import { WorkerParquetExporter } from "./workerParquetExporter";

export function createRowExporter(
  format: ExportFormat,
  outputPath: string,
  columns: ExportColumnMeta[],
  opts?: ExporterOptions
): RowExporter {
  if (format === "parquet") {
    return new WorkerParquetExporter(outputPath, columns, opts);
  }
  return new DelimitedExporter(
    outputPath,
    columns,
    format === "tsv" ? "\t" : ",",
    opts
  );
}
