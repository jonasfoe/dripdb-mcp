import * as fs from "fs";
import { Writable } from "stream";
import { isMainThread, parentPort, workerData } from "worker_threads";
import * as arrow from "apache-arrow";
import * as parquetWasm from "parquet-wasm/node";
import { commitTempFile, createSiblingTempPath } from "./atomicCommit";
import {
  parseDateToDays,
  parseDecimalToInt128Words,
  parseTimestampToMicros,
} from "./decimal";
import { StagedFileSink } from "./stagedFileSink";
import type { ExportColumnMeta, ExporterOptions, RowExporter } from "./types";

const DEFAULT_BATCH_SIZE = 50_000;
const DEFAULT_BATCH_BYTE_BUDGET = 16 * 1024 * 1024;

function estimateBufferedRowBytes(row: unknown[]): number {
  let bytes = 16;
  for (let i = 0; i < row.length; i += 1) {
    const val = row[i];
    if (val === null || val === undefined) {
      bytes += 4;
    } else if (typeof val === "string") {
      bytes += val.length * 2;
    } else if (Buffer.isBuffer(val) || val instanceof Uint8Array) {
      bytes += val.byteLength;
    } else {
      bytes += 16;
    }
  }
  return bytes;
}

function toArrowDataType(col: ExportColumnMeta): arrow.DataType {
  switch (col.logicalType) {
    case "bool":
      return new arrow.Bool();
    case "int32":
      return new arrow.Int32();
    case "int64":
      return new arrow.Int64();
    case "uint64":
      return new arrow.Uint64();
    case "float64":
      return new arrow.Float64();
    case "decimal": {
      const scale = Math.max(0, Math.min(38, col.scale ?? 0));
      const precision = Math.max(scale || 1, Math.min(38, col.precision ?? 38));
      return new arrow.Decimal(scale, precision, 128);
    }
    case "date":
      return new arrow.DateDay();
    case "timestamp":
      return new arrow.TimestampMicrosecond();
    case "binary":
      return new arrow.Binary();
    case "utf8":
    default:
      return new arrow.Utf8();
  }
}

function coerceStrictBool(colName: string, raw: unknown): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "number") {
    if (raw === 0) return false;
    if (raw === 1) return true;
    throw new Error(
      `Column "${colName}" cannot be exported as boolean: unexpected numeric value ${raw} (expected 0 or 1).`
    );
  }
  if (typeof raw === "bigint") {
    if (raw === 0n) return false;
    if (raw === 1n) return true;
    throw new Error(
      `Column "${colName}" cannot be exported as boolean: unexpected integer value ${raw} (expected 0 or 1).`
    );
  }
  if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
    if (raw.length === 1 && (raw[0] === 0 || raw[0] === 1)) {
      return raw[0] === 1;
    }
    throw new Error(
      `Column "${colName}" cannot be exported as boolean: unexpected binary value 0x${Buffer.from(
        raw
      ).toString("hex")} (expected 1-bit 0x00 or 0x01).`
    );
  }
  if (typeof raw === "string") {
    const s = raw.trim().toLowerCase();
    if (s === "true" || s === "1" || s === "t") return true;
    if (s === "false" || s === "0" || s === "f") return false;
    throw new Error(
      `Column "${colName}" cannot be exported as boolean: unexpected string value ${JSON.stringify(
        raw
      )} (expected true/false, 1/0, or t/f).`
    );
  }
  throw new Error(
    `Column "${colName}" cannot be exported as boolean: unsupported value of type ${typeof raw}.`
  );
}

function coerceArrowValue(col: ExportColumnMeta, raw: unknown): unknown {
  if (raw === null || raw === undefined) return null;

  switch (col.logicalType) {
    case "bool":
      return coerceStrictBool(col.name, raw);
    case "int32": {
      if (typeof raw === "number") return Math.trunc(raw);
      if (typeof raw === "bigint") return Number(raw);
      return Number.parseInt(String(raw), 10);
    }
    case "int64":
    case "uint64": {
      if (typeof raw === "bigint") return raw;
      if (typeof raw === "number") return BigInt(Math.trunc(raw));
      return BigInt(String(raw).trim());
    }
    case "float64": {
      if (typeof raw === "number") return raw;
      if (typeof raw === "bigint") return Number(raw);
      return Number.parseFloat(String(raw));
    }
    case "decimal": {
      const scale = Math.max(0, Math.min(38, col.scale ?? 0));
      return parseDecimalToInt128Words(raw, scale);
    }
    case "date": {
      const days = parseDateToDays(raw);
      return days === null ? null : days * 86_400_000;
    }
    case "timestamp":
      return parseTimestampToMicros(raw);
    case "binary": {
      if (Buffer.isBuffer(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      if (raw instanceof Uint8Array) return raw;
      return Buffer.from(String(raw), "utf8");
    }
    case "utf8":
    default: {
      if (typeof raw === "string") return raw;
      if (typeof raw === "number" || typeof raw === "boolean" || typeof raw === "bigint") {
        return String(raw);
      }
      if (raw instanceof Date) return raw.toISOString();
      if (Buffer.isBuffer(raw)) return raw.toString("utf8");
      if (raw instanceof Uint8Array) return Buffer.from(raw).toString("utf8");
      try {
        return JSON.stringify(raw);
      } catch {
        return String(raw);
      }
    }
  }
}

function deduplicateColumnNames(
  columns: readonly ExportColumnMeta[]
): string[] {
  const reserved = new Set(columns.map((c) => c.name));
  const used = new Set<string>();
  return columns.map((col) => {
    if (!used.has(col.name)) {
      used.add(col.name);
      return col.name;
    }
    let suffix = 2;
    let candidate = `${col.name}_${suffix}`;
    while (used.has(candidate) || reserved.has(candidate)) {
      suffix += 1;
      candidate = `${col.name}_${suffix}`;
    }
    used.add(candidate);
    return candidate;
  });
}

function buildArrowTableFromRows(
  schema: arrow.Schema,
  columns: ExportColumnMeta[],
  rows: unknown[][]
): arrow.Table {
  const builders = schema.fields.map((field, idx) => {
    // TimestampMicrosecondBuilder in apache-arrow multiplies JS numbers by 1000;
    // use Int64Builder for exact BigInt microseconds and re-tag Data as TimestampMicrosecond.
    const builderType =
      columns[idx].logicalType === "timestamp"
        ? new arrow.Int64()
        : field.type;
    return arrow.makeBuilder({
      type: builderType,
      nullValues: [null, undefined],
    });
  });

  for (const row of rows) {
    for (let c = 0; c < columns.length; c++) {
      const coerced = coerceArrowValue(columns[c], row[c]);
      builders[c].append(coerced);
    }
  }

  const vectors: Record<string, arrow.Vector> = {};
  for (let c = 0; c < columns.length; c++) {
    const colVec = builders[c].finish().toVector();
    const fieldName = schema.fields[c].name;
    if (columns[c].logicalType === "timestamp") {
      const int64Data = colVec.data[0];
      const tsData = arrow.makeData({
        type: schema.fields[c].type as arrow.TimestampMicrosecond,
        length: int64Data.length,
        nullCount: int64Data.nullCount,
        nullBitmap: int64Data.nullBitmap,
        data: int64Data.values,
      });
      vectors[fieldName] = arrow.makeVector(tsData);
    } else {
      vectors[fieldName] = colVec;
    }
  }
  return new arrow.Table(schema, vectors);
}

export class ParquetExporter implements RowExporter {
  private readonly schema: arrow.Schema;
  private readonly batchSize: number;
  private readonly batchByteBudget: number;
  private buffer: unknown[][] = [];
  private bufferedBytes = 0;
  private batchController: ReadableStreamDefaultController<parquetWasm.RecordBatch> | null =
    null;
  private pipePromise: Promise<void> | null = null;
  private pipeError: unknown = null;
  private fileStream: Writable | null = null;
  private sink: StagedFileSink | null = null;
  private tempPath: string | null = null;
  private wroteAnyBatch = false;
  private finished = false;
  private committed = false;
  private aborted = false;
  private bytesWritten = 0;
  private createdTempFile = false;
  private readonly opts: ExporterOptions;

  constructor(
    private readonly outputPath: string,
    private readonly columns: ExportColumnMeta[],
    opts: ExporterOptions = {}
  ) {
    this.opts = opts;
    this.batchSize = Math.max(1, opts.batchSize ?? DEFAULT_BATCH_SIZE);
    this.batchByteBudget =
      typeof opts.ramThresholdBytes === "number" && opts.ramThresholdBytes > 0
        ? Math.min(
            DEFAULT_BATCH_BYTE_BUDGET,
            Math.max(1024 * 1024, Math.floor(opts.ramThresholdBytes / 4))
          )
        : DEFAULT_BATCH_BYTE_BUDGET;
    const uniqueNames = deduplicateColumnNames(columns);
    const fields = columns.map(
      (col, idx) =>
        new arrow.Field(
          uniqueNames[idx],
          toArrowDataType(col),
          col.nullable !== false
        )
    );
    this.schema = new arrow.Schema(fields);
  }

  private ensureStreamStarted(): void {
    if (this.pipePromise) return;

    const batchStream = new ReadableStream<parquetWasm.RecordBatch>({
      start: (controller) => {
        this.batchController = controller;
      },
    });

    const props = new parquetWasm.WriterPropertiesBuilder()
      .setCompression(parquetWasm.Compression.ZSTD)
      .build();

    let fileStream: Writable;
    if (this.opts.staged) {
      this.sink = new StagedFileSink(this.outputPath, {
        overwrite: this.opts.overwrite,
        ramThresholdBytes: this.opts.ramThresholdBytes,
        chunkBytes: this.opts.chunkBytes,
        stagePath: this.opts.stagePath,
      });
      fileStream = this.sink.writable;
    } else {
      const tempPath = createSiblingTempPath(this.outputPath);
      this.tempPath = tempPath;
      const flags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0);
      const fd = fs.openSync(tempPath, flags, 0o600);
      this.createdTempFile = true;
      const ws = fs.createWriteStream(tempPath, {
        fd,
        autoClose: true,
      });
      fileStream = ws;
    }
    this.fileStream = fileStream;
    const webDest = Writable.toWeb(fileStream) as WritableStream<Uint8Array>;

    this.pipePromise = parquetWasm
      .transformParquetStream(batchStream, props)
      .then((parquetReadable) => parquetReadable.pipeTo(webDest))
      .catch((err) => {
        this.pipeError = err;
        throw err;
      });
    // Prevent unhandled rejection before finish() or abort() awaits pipePromise.
    this.pipePromise.catch(() => {});
  }

  private async flushBuffer(): Promise<void> {
    if (this.buffer.length === 0) return;
    if (this.pipeError) {
      throw this.pipeError;
    }
    const rows = this.buffer;
    this.buffer = [];
    this.bufferedBytes = 0;

    this.ensureStreamStarted();
    const arrowTable = buildArrowTableFromRows(this.schema, this.columns, rows);
    const ipcBytes = arrow.tableToIPC(arrowTable, "stream");
    const wasmTable = parquetWasm.Table.fromIPCStream(ipcBytes);
    const batches = wasmTable.recordBatches();
    for (const batch of batches) {
      this.wroteAnyBatch = true;
      this.batchController!.enqueue(batch);
    }
    // Yield a microtask so transformParquetStream can drain enqueued batches.
    await Promise.resolve();
    if (this.pipeError) {
      throw this.pipeError;
    }
  }

  public async writeRow(row: unknown[]): Promise<void> {
    this.buffer.push(row);
    this.bufferedBytes += estimateBufferedRowBytes(row);
    if (
      this.buffer.length >= this.batchSize ||
      this.bufferedBytes >= this.batchByteBudget
    ) {
      await this.flushBuffer();
    }
  }

  public async finish(): Promise<void> {
    if (this.finished) return;
    this.finished = true;

    await this.flushBuffer();

    if (!this.wroteAnyBatch) {
      // 0-row result: write a valid empty Parquet file preserving full Arrow schema.
      const emptyTable = buildArrowTableFromRows(this.schema, this.columns, []);
      const ipcBytes = arrow.tableToIPC(emptyTable, "stream");
      const wasmTable = parquetWasm.Table.fromIPCStream(ipcBytes);
      const props = new parquetWasm.WriterPropertiesBuilder()
        .setCompression(parquetWasm.Compression.ZSTD)
        .build();
      const parquetBytes = parquetWasm.writeParquet(wasmTable, props);
      this.bytesWritten = parquetBytes.byteLength;
      if (this.opts.staged) {
        const sink = new StagedFileSink(this.outputPath, {
          overwrite: this.opts.overwrite,
          ramThresholdBytes: this.opts.ramThresholdBytes,
          chunkBytes: this.opts.chunkBytes,
          stagePath: this.opts.stagePath,
        });
        this.sink = sink;
        await new Promise<void>((resolve, reject) => {
          sink.writable.once("error", (err) =>
            reject(err instanceof Error ? err : new Error(String(err)))
          );
          sink.writable.end(Buffer.from(parquetBytes), () => resolve());
        });
        const { totalBytes } = await sink.finishStaging();
        this.bytesWritten = totalBytes;
      } else {
        const tempPath = createSiblingTempPath(this.outputPath);
        this.tempPath = tempPath;
        const flags =
          fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          (fs.constants.O_NOFOLLOW ?? 0);
        const fh = await fs.promises.open(tempPath, flags, 0o600);
        this.createdTempFile = true;
        try {
          await fh.writeFile(parquetBytes);
        } finally {
          await fh.close().catch(() => {});
        }
        await commitTempFile(
          tempPath,
          this.outputPath,
          this.opts.overwrite === true
        );
        this.createdTempFile = false;
      }
      return;
    }

    this.batchController?.close();
    await this.pipePromise;
    if (this.sink) {
      const { totalBytes } = await this.sink.finishStaging();
      this.bytesWritten = totalBytes;
    } else if (this.tempPath) {
      const st = await fs.promises.stat(this.tempPath).catch(() => null);
      if (st) {
        this.bytesWritten = st.size;
      }
      await commitTempFile(
        this.tempPath,
        this.outputPath,
        this.opts.overwrite === true
      );
      this.createdTempFile = false;
    }
  }

  public async commit(): Promise<void> {
    if (this.committed || this.aborted) return;
    if (!this.sink) {
      this.committed = true;
      return;
    }
    this.bytesWritten = await this.sink.commit();
    this.committed = true;
  }

  public getFileSizeBytes(): number | undefined {
    return this.sink ? this.sink.stagedBytes : this.bytesWritten;
  }

  public async abort(): Promise<void> {
    if (this.aborted || this.committed) return;
    this.aborted = true;
    this.finished = true;
    this.buffer = [];
    this.bufferedBytes = 0;
    try {
      this.batchController?.error(new Error("Export aborted"));
    } catch {
      // Ignore controller state errors.
    }
    this.fileStream?.destroy();
    await this.pipePromise?.catch(() => {});
    if (this.sink) {
      await this.sink.abort();
      return;
    }
    if (this.tempPath && this.createdTempFile) {
      await fs.promises.rm(this.tempPath, { force: true }).catch(() => {});
    }
  }
}

export function createParquetExporter(
  outputPath: string,
  columns: ExportColumnMeta[],
  opts?: ExporterOptions
): RowExporter {
  return new ParquetExporter(outputPath, columns, opts);
}

export function readParquetFile(filePath: string): arrow.Table {
  const bytes = fs.readFileSync(filePath);
  const wasmTable = parquetWasm.readParquet(bytes);
  return arrow.tableFromIPC(wasmTable.intoIPCStream());
}

interface ParquetWorkerInitData {
  mode?: string;
  outputPath: string;
  columns: ExportColumnMeta[];
  opts?: ExporterOptions;
}

type ParquetWorkerMessage =
  | { type: "rows"; id: number; rows: unknown[][] }
  | { type: "finish"; id: number }
  | { type: "commit"; id: number }
  | { type: "abort"; id: number };

if (!isMainThread && parentPort) {
  const init = workerData as ParquetWorkerInitData | undefined;
  if (init?.mode === "dripdb-parquet-worker") {
    const port = parentPort;
    const staged = init.opts?.staged === true;
    const exporter = createParquetExporter(
      init.outputPath,
      init.columns,
      init.opts
    );
    let queue = Promise.resolve();

    port.on("message", (msg: ParquetWorkerMessage) => {
      queue = queue.then(async () => {
        try {
          if (msg.type === "rows") {
            for (const row of msg.rows) {
              await exporter.writeRow(row);
            }
            port.postMessage({ type: "ack", id: msg.id });
          } else if (msg.type === "finish") {
            await exporter.finish();
            port.postMessage({
              type: "ack",
              id: msg.id,
              fileSizeBytes: exporter.getFileSizeBytes?.(),
            });
            if (!staged) {
              port.close();
            }
          } else if (msg.type === "commit") {
            await exporter.commit?.();
            port.postMessage({
              type: "ack",
              id: msg.id,
              fileSizeBytes: exporter.getFileSizeBytes?.(),
            });
            port.close();
          } else if (msg.type === "abort") {
            await exporter.abort();
            port.postMessage({ type: "ack", id: msg.id });
            port.close();
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          port.postMessage({ type: "error", id: msg.id, message });
          if (
            msg.type === "finish" ||
            msg.type === "commit" ||
            msg.type === "abort"
          ) {
            await exporter.abort().catch(() => {});
            port.close();
          }
        }
      });
    });
  }
}
