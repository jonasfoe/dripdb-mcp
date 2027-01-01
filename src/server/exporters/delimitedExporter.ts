import * as fs from "fs";
import type { Writable } from "stream";
import { formatDelimitedRow } from "../db/adapter";
import { StagedFileSink } from "./stagedFileSink";
import type {
  ExportColumnMeta,
  ExporterOptions,
  RowExporter,
} from "./types";

export class DelimitedExporter implements RowExporter {
  private readonly stream: Writable;
  private readonly sink: StagedFileSink | null;
  private streamEnded = false;
  private committed = false;
  private aborted = false;
  private bytesWritten = 0;
  private streamError: Error | null = null;
  private createdOutputFile = false;

  constructor(
    private readonly outputPath: string,
    columns: ExportColumnMeta[],
    private readonly delimiter: "," | "\t",
    opts?: ExporterOptions
  ) {
    if (opts?.staged) {
      this.sink = new StagedFileSink(outputPath, {
        overwrite: opts.overwrite,
        ramThresholdBytes: opts.ramThresholdBytes,
        chunkBytes: opts.chunkBytes,
      });
      this.stream = this.sink.writable;
    } else {
      this.sink = null;
      const stream = fs.createWriteStream(outputPath, {
        encoding: "utf8",
        flags: opts?.overwrite ? "w" : "wx",
      });
      stream.once("open", () => {
        if (this.aborted) {
          void fs.promises.rm(this.outputPath, { force: true }).catch(() => {});
        } else {
          this.createdOutputFile = true;
        }
      });
      this.stream = stream;
    }

    this.stream.on("error", (err) => {
      this.streamError = err instanceof Error ? err : new Error(String(err));
    });

    if (columns.length > 0) {
      const header = formatDelimitedRow(
        columns.map((c) => c.name),
        this.delimiter
      );
      this.bytesWritten += Buffer.byteLength(header, "utf8");
      this.stream.write(header, "utf8");
    }
  }

  public async writeRow(row: unknown[]): Promise<void> {
    if (this.streamError) {
      throw this.streamError;
    }
    const line = formatDelimitedRow(row, this.delimiter);
    this.bytesWritten += Buffer.byteLength(line, "utf8");
    if (!this.stream.write(line, "utf8")) {
      await new Promise<void>((resolve, reject) => {
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onError = (err: unknown) => {
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        };
        const cleanup = () => {
          this.stream.off("drain", onDrain);
          this.stream.off("error", onError);
        };
        this.stream.once("drain", onDrain);
        this.stream.once("error", onError);
      });
    }
  }

  public async finish(): Promise<void> {
    if (this.streamEnded) return;
    this.streamEnded = true;
    if (this.streamError) {
      throw this.streamError;
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onError = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      };
      this.stream.once("error", onError);
      this.stream.end((err?: Error | null) => {
        this.stream.off("error", onError);
        if (settled) return;
        settled = true;
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
    if (this.streamError) {
      throw this.streamError;
    }
    if (this.sink) {
      const { totalBytes } = await this.sink.finishStaging();
      this.bytesWritten = totalBytes;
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
    return this.bytesWritten;
  }

  public async abort(): Promise<void> {
    if (this.aborted || this.committed) return;
    this.aborted = true;
    if (!this.streamEnded) {
      this.streamEnded = true;
      this.stream.destroy();
    }
    if (this.sink) {
      await this.sink.abort();
      return;
    }
    if (this.createdOutputFile) {
      await fs.promises.rm(this.outputPath, { force: true }).catch(() => {});
    }
  }
}
