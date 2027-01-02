import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { assertExportTargetAvailable } from "../guardrails";

export function createSiblingTempPath(
  finalPath: string,
  prefix = ".dripdb-tmp-"
): string {
  return path.join(
    path.dirname(finalPath),
    `${prefix}${process.pid}-${crypto.randomBytes(8).toString("hex")}.tmp`
  );
}

async function renameWithRetry(src: string, dest: string): Promise<void> {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fs.promises.rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (
        (code === "EPERM" || code === "EACCES" || code === "EBUSY") &&
        attempt < maxAttempts
      ) {
        await new Promise((r) => setTimeout(r, 25 * attempt));
        continue;
      }
      throw err;
    }
  }
}

export async function commitTempFile(
  tempPath: string,
  finalPath: string,
  overwrite: boolean
): Promise<void> {
  assertExportTargetAvailable(finalPath, overwrite);
  if (overwrite) {
    await renameWithRetry(tempPath, finalPath);
    return;
  }
  try {
    await fs.promises.link(tempPath, finalPath);
    await fs.promises.unlink(tempPath).catch(() => {});
  } catch (linkErr) {
    const code = (linkErr as NodeJS.ErrnoException)?.code;
    if (code === "EEXIST") {
      await fs.promises.rm(tempPath, { force: true }).catch(() => {});
      throw new Error(
        `Export target already exists: "${path.basename(finalPath)}". Pass overwrite=true to replace it.`
      );
    }
    if (code === "EXDEV" || code === "ENOSYS" || code === "EPERM") {
      assertExportTargetAvailable(finalPath, false);
      await renameWithRetry(tempPath, finalPath);
    } else {
      await fs.promises.rm(tempPath, { force: true }).catch(() => {});
      throw linkErr;
    }
  }
}

export async function writeAtomicFile(
  finalPath: string,
  data: string | Uint8Array,
  overwrite: boolean,
  encoding?: BufferEncoding
): Promise<void> {
  assertExportTargetAvailable(finalPath, overwrite);
  await fs.promises.mkdir(path.dirname(finalPath), { recursive: true });
  const tempPath = createSiblingTempPath(finalPath);
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(tempPath, openFlags, 0o600);
    if (typeof data === "string") {
      await handle.writeFile(data, { encoding: encoding ?? "utf8" });
    } else {
      await handle.writeFile(data);
    }
    await handle.close();
    handle = null;
    await commitTempFile(tempPath, finalPath, overwrite);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fs.promises.rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}
