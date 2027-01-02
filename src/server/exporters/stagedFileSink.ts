import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { Writable } from "stream";
import { assertExportTargetAvailable } from "../guardrails";

export const DEFAULT_STAGE_RAM_THRESHOLD_BYTES = 100 * 1024 * 1024; // 100 MiB
export const DEFAULT_STAGE_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MiB

const STAGE_FILE_RE = /^\.dripdb-stage-(\d+)-[0-9a-f]{16}\.enc$/i;

interface ChunkTagMeta {
  length: number;
  tag: Buffer;
}

export interface StagedFileSinkOptions {
  overwrite?: boolean;
  ramThresholdBytes?: number;
  chunkBytes?: number;
  stagePath?: string;
}

function makeChunkNonce(baseNonce: Buffer, index: number): Buffer {
  const nonce = Buffer.allocUnsafe(12);
  baseNonce.copy(nonce, 0, 0, 8);
  nonce.writeUInt32BE(index >>> 0, 8);
  return nonce;
}

function makeChunkAad(index: number, length: number): Buffer {
  const aad = Buffer.allocUnsafe(8);
  aad.writeUInt32BE(index >>> 0, 0);
  aad.writeUInt32BE(length >>> 0, 4);
  return aad;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the PID exists under another user/permission boundary.
    return code === "EPERM";
  }
}

/**
 * Best-effort cleanup of orphaned `.dripdb-stage-<pid>-<rand>.enc` files left
 * behind by crashed processes without disturbing active sibling MCP instances.
 */
export async function sweepStaleStagingFiles(dir: string): Promise<void> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir(dir);
  } catch {
    return;
  }

  await Promise.all(
    entries.map(async (name) => {
      const m = STAGE_FILE_RE.exec(name);
      if (!m) return;
      const pid = Number.parseInt(m[1], 10);
      if (isProcessAlive(pid)) return;
      await fs.promises.rm(path.join(dir, name), { force: true }).catch(() => {});
    })
  );
}

async function renameWithWindowsRetry(
  srcPath: string,
  destPath: string
): Promise<void> {
  const backoffsMs = [25, 50, 75, 100, 150];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.promises.rename(srcPath, destPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable =
        code === "EACCES" || code === "EBUSY" || code === "EPERM";
      if (!retryable || attempt >= backoffsMs.length) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, backoffsMs[attempt]));
    }
  }
}

/**
 * Stages streamed bytes in RAM up to `ramThresholdBytes` (100 MiB default) and
 * seamlessly spills larger exports to a same-filesystem encrypted staging file
 * using 4 MiB AES-256-GCM chunks with detached in-RAM tags. Plaintext never
 * becomes readable at `finalPath` until `commit()` succeeds.
 */
export class StagedFileSink {
  public readonly writable: Writable;

  private readonly overwrite: boolean;
  private readonly ramThresholdBytes: number;
  private readonly chunkBytes: number;
  private readonly stagePath: string;

  private ramBuffers: Buffer[] = [];
  private totalBytes = 0;
  private spilledToDisk = false;

  private key: Buffer | null = null;
  private baseNonce: Buffer | null = null;
  private writeHandle: fs.promises.FileHandle | null = null;
  private pendingPlainChunks: Buffer[] = [];
  private pendingPlainBytes = 0;
  private diskChunkTags: ChunkTagMeta[] = [];
  private diskWriteOffset = 0;

  private stagingFinished = false;
  private closed = false;

  constructor(
    private readonly finalPath: string,
    opts: StagedFileSinkOptions = {}
  ) {
    this.overwrite = opts.overwrite === true;
    this.ramThresholdBytes = Math.max(
      0,
      opts.ramThresholdBytes ?? DEFAULT_STAGE_RAM_THRESHOLD_BYTES
    );
    this.chunkBytes = Math.max(
      1024,
      opts.chunkBytes ?? DEFAULT_STAGE_CHUNK_BYTES
    );

    const rand = crypto.randomBytes(8).toString("hex");
    this.stagePath =
      opts.stagePath ??
      path.join(
        path.dirname(finalPath),
        `.dripdb-stage-${process.pid}-${rand}.enc`
      );

    this.writable = new Writable({
      write: (chunk, encoding, callback) => {
        const buf = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk as string, encoding);
        void this.handleIncomingChunk(buf).then(
          () => callback(),
          (err) =>
            callback(err instanceof Error ? err : new Error(String(err)))
        );
      },
      final: (callback) => {
        void this.flushTrailingStaging().then(
          () => callback(),
          (err) =>
            callback(err instanceof Error ? err : new Error(String(err)))
        );
      },
    });
  }

  public get stagedBytes(): number {
    return this.totalBytes;
  }

  public get isSpilledToDisk(): boolean {
    return this.spilledToDisk;
  }

  public get stageFilePath(): string {
    return this.stagePath;
  }

  private async ensureDiskSpillInitialized(): Promise<void> {
    if (this.spilledToDisk) return;
    this.spilledToDisk = true;
    this.key = crypto.randomBytes(32);
    this.baseNonce = crypto.randomBytes(8);
    await fs.promises.mkdir(path.dirname(this.stagePath), { recursive: true });
    this.writeHandle = await fs.promises.open(this.stagePath, "wx", 0o600);

    const existing = this.ramBuffers;
    this.ramBuffers = [];
    for (const buf of existing) {
      if (buf.length > 0) {
        this.pendingPlainChunks.push(buf);
        this.pendingPlainBytes += buf.length;
      }
    }
    await this.drainFullDiskChunks();
  }

  private async writeEncryptedChunk(plainChunk: Buffer): Promise<void> {
    if (!this.writeHandle || !this.key || !this.baseNonce) {
      throw new Error("Encrypted staging state is not initialized.");
    }
    const index = this.diskChunkTags.length;
    const nonce = makeChunkNonce(this.baseNonce, index);
    const aad = makeChunkAad(index, plainChunk.length);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(aad);
    const encrypted = Buffer.concat([cipher.update(plainChunk), cipher.final()]);
    const tag = cipher.getAuthTag();

    let written = 0;
    while (written < encrypted.length) {
      const res = await this.writeHandle.write(
        encrypted,
        written,
        encrypted.length - written,
        this.diskWriteOffset + written
      );
      written += res.bytesWritten;
    }
    this.diskWriteOffset += encrypted.length;
    this.diskChunkTags.push({ length: plainChunk.length, tag });
  }

  private takePendingBytes(length: number): Buffer {
    const out = Buffer.allocUnsafe(length);
    let copied = 0;
    while (copied < length && this.pendingPlainChunks.length > 0) {
      const head = this.pendingPlainChunks[0];
      const take = Math.min(head.length, length - copied);
      head.copy(out, copied, 0, take);
      copied += take;
      if (take === head.length) {
        this.pendingPlainChunks.shift();
      } else {
        this.pendingPlainChunks[0] = head.subarray(take);
      }
    }
    this.pendingPlainBytes -= length;
    return out;
  }

  private async drainFullDiskChunks(): Promise<void> {
    while (this.pendingPlainBytes >= this.chunkBytes) {
      const chunk = this.takePendingBytes(this.chunkBytes);
      await this.writeEncryptedChunk(chunk);
    }
  }

  private async handleIncomingChunk(buf: Buffer): Promise<void> {
    if (this.closed) {
      throw new Error("Cannot write to closed StagedFileSink.");
    }
    if (buf.length === 0) return;

    this.totalBytes += buf.length;
    if (!this.spilledToDisk) {
      if (this.totalBytes <= this.ramThresholdBytes) {
        this.ramBuffers.push(Buffer.from(buf));
        return;
      }
      await this.ensureDiskSpillInitialized();
    }

    this.pendingPlainChunks.push(Buffer.from(buf));
    this.pendingPlainBytes += buf.length;
    await this.drainFullDiskChunks();
  }

  private async flushTrailingStaging(): Promise<void> {
    if (!this.spilledToDisk) return;
    await this.drainFullDiskChunks();
    if (this.pendingPlainBytes > 0) {
      const tail = this.takePendingBytes(this.pendingPlainBytes);
      await this.writeEncryptedChunk(tail);
    }
    if (this.writeHandle) {
      await this.writeHandle.close();
      this.writeHandle = null;
    }
  }

  public async finishStaging(): Promise<{
    totalBytes: number;
    spilledToDisk: boolean;
  }> {
    if (!this.stagingFinished) {
      await new Promise<void>((resolve, reject) => {
        if (this.writable.writableFinished) {
          resolve();
          return;
        }
        const onFinish = () => {
          cleanup();
          resolve();
        };
        const onError = (err: unknown) => {
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        };
        const cleanup = () => {
          this.writable.off("finish", onFinish);
          this.writable.off("error", onError);
        };
        this.writable.once("finish", onFinish);
        this.writable.once("error", onError);
        if (!this.writable.writableEnded) {
          this.writable.end();
        }
      });
      this.stagingFinished = true;
    }
    return {
      totalBytes: this.totalBytes,
      spilledToDisk: this.spilledToDisk,
    };
  }

  private assertDestinationReady(): void {
    assertExportTargetAvailable(this.finalPath, this.overwrite);
  }

  public async commit(): Promise<number> {
    if (this.closed) {
      throw new Error("Cannot commit an already closed StagedFileSink.");
    }
    await this.finishStaging();

    try {
      this.assertDestinationReady();
      await fs.promises.mkdir(path.dirname(this.finalPath), { recursive: true });

      if (!this.spilledToDisk) {
        const buffers = this.ramBuffers;
        this.ramBuffers = [];
        const tempPath = path.join(
          path.dirname(this.finalPath),
          `.dripdb-stage-${process.pid}-${crypto.randomBytes(8).toString("hex")}.tmp`
        );
        const openFlags =
          fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_EXCL |
          (fs.constants.O_NOFOLLOW ?? 0);
        let handle: fs.promises.FileHandle | null = null;
        try {
          handle = await fs.promises.open(tempPath, openFlags, 0o600);
          for (const buf of buffers) {
            let written = 0;
            while (written < buf.length) {
              const res = await handle.write(
                buf,
                written,
                buf.length - written
              );
              written += res.bytesWritten;
            }
            buf.fill(0);
          }
          await handle.close();
          handle = null;
          if (this.overwrite) {
            this.assertDestinationReady();
            await renameWithWindowsRetry(tempPath, this.finalPath);
          } else {
            this.assertDestinationReady();
            try {
              await fs.promises.link(tempPath, this.finalPath);
              await fs.promises.unlink(tempPath).catch(() => {});
            } catch (linkErr) {
              const code = (linkErr as NodeJS.ErrnoException)?.code;
              if (code === "EEXIST") {
                throw new Error(
                  `Export target already exists: "${path.basename(this.finalPath)}". Pass overwrite=true to replace it.`
                );
              }
              if (code === "EXDEV" || code === "ENOSYS" || code === "EPERM") {
                this.assertDestinationReady();
                await renameWithWindowsRetry(tempPath, this.finalPath);
              } else {
                throw linkErr;
              }
            }
          }
        } catch (err) {
          for (const buf of buffers) {
            buf.fill(0);
          }
          await fs.promises.rm(tempPath, { force: true }).catch(() => {});
          throw err;
        } finally {
          if (handle) {
            await handle.close().catch(() => {});
          }
        }
        this.closed = true;
        return this.totalBytes;
      }

      if (!this.key || !this.baseNonce) {
        throw new Error("Missing ephemeral decryption key for staged file.");
      }

      let rwHandle: fs.promises.FileHandle | null = null;
      try {
        const openFlags = fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0);
        rwHandle = await fs.promises.open(this.stagePath, openFlags);
        const stat = await rwHandle.stat();
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new Error(
            "Staged export file was replaced with a symlink; aborting reveal for safety."
          );
        }
        if (stat.size !== this.totalBytes || stat.size !== this.diskWriteOffset) {
          throw new Error(
            "Staged export file size mismatch detected; aborting reveal for safety."
          );
        }
        let offset = 0;
        for (let i = 0; i < this.diskChunkTags.length; i += 1) {
          const meta = this.diskChunkTags[i];
          const cipherBuf = Buffer.allocUnsafe(meta.length);
          let readTotal = 0;
          while (readTotal < meta.length) {
            const r = await rwHandle.read(
              cipherBuf,
              readTotal,
              meta.length - readTotal,
              offset + readTotal
            );
            if (r.bytesRead === 0) {
              throw new Error(
                "Unexpected EOF while decrypting staged export chunk."
              );
            }
            readTotal += r.bytesRead;
          }

          const nonce = makeChunkNonce(this.baseNonce, i);
          const aad = makeChunkAad(i, meta.length);
          const decipher = crypto.createDecipheriv("aes-256-gcm", this.key, nonce);
          decipher.setAAD(aad);
          decipher.setAuthTag(meta.tag);
          const plainBuf = Buffer.concat([
            decipher.update(cipherBuf),
            decipher.final(),
          ]);

          let writeTotal = 0;
          while (writeTotal < plainBuf.length) {
            const w = await rwHandle.write(
              plainBuf,
              writeTotal,
              plainBuf.length - writeTotal,
              offset + writeTotal
            );
            writeTotal += w.bytesWritten;
          }
          offset += meta.length;
        }
        await rwHandle.close();
        rwHandle = null;
      } catch (err) {
        if (rwHandle) {
          await rwHandle.close().catch(() => {});
        }
        throw err;
      }

      if (this.overwrite) {
        this.assertDestinationReady();
        await renameWithWindowsRetry(this.stagePath, this.finalPath);
      } else {
        this.assertDestinationReady();
        try {
          await fs.promises.link(this.stagePath, this.finalPath);
          await fs.promises.unlink(this.stagePath).catch(() => {});
        } catch (linkErr) {
          const code = (linkErr as NodeJS.ErrnoException)?.code;
          if (code === "EEXIST") {
            throw new Error(
              `Export target already exists: "${path.basename(this.finalPath)}". Pass overwrite=true to replace it.`
            );
          }
          if (code === "EXDEV" || code === "ENOSYS" || code === "EPERM") {
            this.assertDestinationReady();
            await renameWithWindowsRetry(this.stagePath, this.finalPath);
          } else {
            throw linkErr;
          }
        }
      }
      this.closed = true;
      return this.totalBytes;
    } catch (err) {
      await this.abort();
      throw err;
    } finally {
      this.zeroSecrets();
    }
  }

  private zeroSecrets(): void {
    if (this.key) {
      this.key.fill(0);
      this.key = null;
    }
    if (this.baseNonce) {
      this.baseNonce.fill(0);
      this.baseNonce = null;
    }
    for (const meta of this.diskChunkTags) {
      meta.tag.fill(0);
    }
    this.diskChunkTags = [];
    for (const buf of this.ramBuffers) {
      buf.fill(0);
    }
    this.ramBuffers = [];
    for (const buf of this.pendingPlainChunks) {
      buf.fill(0);
    }
    this.pendingPlainChunks = [];
    this.pendingPlainBytes = 0;
  }

  public async abort(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.writable.destroy();
    } catch {
      // Ignore destroy errors during abort.
    }
    if (this.writeHandle) {
      await this.writeHandle.close().catch(() => {});
      this.writeHandle = null;
    }
    this.zeroSecrets();
    if (this.spilledToDisk) {
      await fs.promises.rm(this.stagePath, { force: true }).catch(() => {});
    }
  }
}
