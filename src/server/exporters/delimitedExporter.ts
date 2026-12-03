import * as fs from "fs";
import { formatDelimitedRow } from "../db/adapter";
import type { ExportColumnMeta, RowExporter } from "./types";

export class DelimitedExporter implements RowExporter {
  private readonly stream: fs.WriteStream;
  private finished = false;
  private streamError: Error | null = null;

  constructor(
    private readonly outputPath: string,
    columns: ExportColumnMeta[],
    private readonly delimiter: "," | "\t"
  ) {
    this.stream = fs.createWriteStream(outputPath, { encoding: "utf8" });
    this.stream.on("error", (err) => {
      this.streamError = err instanceof Error ? err : new Error(String(err));
    });

    if (columns.length > 0) {
      this.stream.write(
        formatDelimitedRow(
          columns.map((c) => c.name),
          this.delimiter
        )
      );
    }
  }

  public async writeRow(row: unknown[]): Promise<void> {
    if (this.streamError) {
      throw this.streamError;
    }
    const line = formatDelimitedRow(row, this.delimiter);
    if (!this.stream.write(line)) {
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
    if (this.finished) return;
    this.finished = true;
    if (this.streamError) {
      throw this.streamError;
    }
    await new Promise<void>((resolve, reject) => {
      this.stream.once("error", (err) =>
        reject(err instanceof Error ? err : new Error(String(err)))
      );
      this.stream.end(() => resolve());
    });
  }

  public async abort(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    this.stream.destroy();
    await fs.promises.rm(this.outputPath, { force: true }).catch(() => {});
  }
}
