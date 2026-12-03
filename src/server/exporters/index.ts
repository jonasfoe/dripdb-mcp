import { createRequire } from "module";
import * as path from "path";
import type { ExportFormat } from "../../types";
import { DelimitedExporter } from "./delimitedExporter";
import type { ExportColumnMeta, ExporterOptions, RowExporter } from "./types";

interface ParquetExporterModule {
  createParquetExporter(
    outputPath: string,
    columns: ExportColumnMeta[],
    opts?: ExporterOptions
  ): RowExporter;
}

let cachedParquetModule: ParquetExporterModule | null = null;

function loadParquetExporterModule(): ParquetExporterModule {
  if (!cachedParquetModule) {
    const req = createRequire(__filename);
    const exporterPath = path.join(__dirname, "parquet-exporter.cjs");
    cachedParquetModule = req(exporterPath) as ParquetExporterModule;
  }
  return cachedParquetModule;
}

export function createRowExporter(
  format: ExportFormat,
  outputPath: string,
  columns: ExportColumnMeta[],
  opts?: ExporterOptions
): RowExporter {
  if (format === "parquet") {
    return loadParquetExporterModule().createParquetExporter(
      outputPath,
      columns,
      opts
    );
  }
  return new DelimitedExporter(
    outputPath,
    columns,
    format === "tsv" ? "\t" : ","
  );
}
