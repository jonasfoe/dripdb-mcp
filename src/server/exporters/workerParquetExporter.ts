import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { Worker } from "worker_threads";
import type { ExportColumnMeta, ExporterOptions, RowExporter } from "./types";

type WorkerReply =
  | { type: "ack"; id: number; fileSizeBytes?: number }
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
  private readonly staged: boolean;
  private readonly stagePath: string | undefined;

  private buffer: unknown[][] = [];
  private nextId = 1;
  private finished = false;
  private committed = false;
  private aborted = false;
  private exitingExpected = false;
  private fileSizeBytes: number | undefined;
  private fatalError: Error | null = null;

  constructor(
    outputPath: string,
    columns: ExportColumnMeta[],
    opts?: ExporterOptions
  ) {
    this.staged = opts?.staged === true;
    this.stagePath = this.staged
      ? opts?.stagePath ??
        path.join(
          path.dirname(outputPath),
          `.dripdb-stage-${process.pid}-${crypto.randomBytes(8).toString("hex")}.enc`
        )
      : undefined;
    this.chunkSize = Math.max(
      1,
      Math.min(DEFAULT_WORKER_CHUNK_SIZE, opts?.batchSize ?? DEFAULT_WORKER_CHUNK_SIZE)
    );
    const workerOpts = this.stagePath
      ? { ...opts, stagePath: this.stagePath }
      : opts;
    const localWorkerScript = path.join(__dirname, "parquet-exporter.cjs");
    const workerScript = fs.existsSync(localWorkerScript)
      ? localWorkerScript
      : path.resolve(__dirname, "..", "..", "..", "dist", "parquet-exporter.cjs");
    this.worker = new Worker(workerScript, {
      env: {},
      workerData: {
        mode: "dripdb-parquet-worker",
        outputPath,
        columns,
        opts: workerOpts,
      },
    });

    this.exitPromise = new Promise<number>((resolve) => {
      this.worker.once("exit", (code) => {
        if (!this.exitingExpected) {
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
        if (typeof reply.fileSizeBytes === "number") {
          this.fileSizeBytes = reply.fileSizeBytes;
        }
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
    type: "rows" | "finish" | "commit" | "abort";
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
    if (!this.staged) {
      this.exitingExpected = true;
    }
    await this.flushChunk();
    await this.sendCommand({ type: "finish" });
    if (!this.staged) {
      await this.exitPromise;
    }
  }

  public async commit(): Promise<void> {
    if (this.committed || this.aborted) return;
    this.exitingExpected = true;
    await this.sendCommand({ type: "commit" });
    this.committed = true;
    await this.exitPromise;
  }

  public getFileSizeBytes(): number | undefined {
    return this.fileSizeBytes;
  }

  public async abort(): Promise<void> {
    if (this.aborted || this.committed) return;
    this.aborted = true;
    this.finished = true;
    this.exitingExpected = true;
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
    // Never unlink `this.outputPath` here — the worker writes to a sibling temp
    // file (or `this.stagePath`) and cleans up its own temp file on abort, so a
    // pre-existing destination file is never deleted on `overwrite: false`.
    if (this.staged && this.stagePath) {
      await fs.promises.rm(this.stagePath, { force: true }).catch(() => {});
    }
  }
}
