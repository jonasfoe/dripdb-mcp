import * as fs from "fs";
import * as path from "path";
import { Worker } from "worker_threads";
import type { ExportColumnMeta, ExporterOptions, RowExporter } from "./types";

type WorkerReply =
  | { type: "ack"; id: number }
  | { type: "error"; id: number; message: string };

interface PendingRequest {
  resolve: () => void;
  reject: (err: Error) => void;
}

const DEFAULT_WORKER_CHUNK_SIZE = 2000;

/**
 * Runs CPU-bound Apache Arrow + parquet-wasm compression inside an isolated
 * Node `worker_threads` worker (with `env: {}` and zero DB credentials) so
 * Extension-Host exports stay non-blocking with child-process-equivalent speed.
 */
export class WorkerParquetExporter implements RowExporter {
  private readonly worker: Worker;
  private readonly exitPromise: Promise<number>;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly chunkSize: number;

  private buffer: unknown[][] = [];
  private nextId = 1;
  private finished = false;
  private fatalError: Error | null = null;

  constructor(
    private readonly outputPath: string,
    columns: ExportColumnMeta[],
    opts?: ExporterOptions
  ) {
    this.chunkSize = Math.max(
      1,
      Math.min(DEFAULT_WORKER_CHUNK_SIZE, opts?.batchSize ?? DEFAULT_WORKER_CHUNK_SIZE)
    );
    const workerScript = path.join(__dirname, "parquet-exporter.cjs");
    this.worker = new Worker(workerScript, {
      env: {},
      workerData: {
        mode: "dripdb-parquet-worker",
        outputPath,
        columns,
        opts,
      },
    });

    this.exitPromise = new Promise<number>((resolve) => {
      this.worker.once("exit", (code) => {
        if (code !== 0 && !this.finished) {
          this.failAll(
            new Error(`Parquet worker exited unexpectedly with code ${code}.`)
          );
        }
        resolve(code);
      });
    });

    this.worker.on("message", (reply: WorkerReply) => {
      const entry = this.pending.get(reply.id);
      if (!entry) return;
      this.pending.delete(reply.id);
      if (reply.type === "error") {
        entry.reject(new Error(reply.message));
      } else {
        entry.resolve();
      }
    });

    this.worker.on("error", (err) => {
      this.failAll(err instanceof Error ? err : new Error(String(err)));
    });
  }

  private failAll(err: Error): void {
    if (!this.fatalError) {
      this.fatalError = err;
    }
    for (const [id, req] of this.pending.entries()) {
      this.pending.delete(id);
      req.reject(err);
    }
  }

  private sendCommand(payload: {
    type: "rows" | "finish" | "abort";
    rows?: unknown[][];
  }): Promise<void> {
    if (this.fatalError) {
      return Promise.reject(this.fatalError);
    }
    const id = this.nextId++;
    return new Promise<void>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.worker.postMessage({ ...payload, id });
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async flushChunk(): Promise<void> {
    if (this.buffer.length === 0) return;
    const rows = this.buffer;
    this.buffer = [];
    await this.sendCommand({ type: "rows", rows });
  }

  public async writeRow(row: unknown[]): Promise<void> {
    if (this.fatalError) {
      throw this.fatalError;
    }
    if (this.finished) {
      throw new Error("Cannot write rows after Parquet export has finished.");
    }
    this.buffer.push(row);
    if (this.buffer.length >= this.chunkSize) {
      await this.flushChunk();
    }
  }

  public async finish(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    await this.flushChunk();
    await this.sendCommand({ type: "finish" });
    await this.exitPromise;
  }

  public async abort(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    this.buffer = [];
    try {
      await Promise.race([
        this.sendCommand({ type: "abort" }),
        new Promise<void>((resolve) => setTimeout(resolve, 1000)),
      ]);
    } catch {
      // Fall through to worker termination & file cleanup.
    }
    await this.worker.terminate().catch(() => {});
    await this.exitPromise;
    await fs.promises.rm(this.outputPath, { force: true }).catch(() => {});
  }
}
