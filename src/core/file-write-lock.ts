import { mkdir, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const WRITE_LOCK_TIMEOUT_MS = 2_000;

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function hasExited(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errorCode(error) === "ESRCH";
  }
}

async function removeEmptyLock(path: string): Promise<void> {
  await rmdir(path).catch((error: unknown) => {
    if (!["ENOENT", "EEXIST", "ENOTEMPTY", "EPERM"].includes(String(errorCode(error)))) throw error;
  });
}

async function reapAbandonedLock(path: string): Promise<void> {
  const owners = await readdir(path).catch((error: unknown) => {
    if (errorCode(error) !== "ENOENT") throw error;
    return [];
  });
  if (owners.length > 1) return;
  const owner = owners[0];
  if (owner) {
    const pid = /^(\d+)-[0-9a-f-]{36}$/.exec(owner)?.[1];
    if (!pid || !hasExited(Number(pid))) return;
    await rm(join(path, owner), { force: true });
  }
  // A new owner always installs a nonempty directory, so rmdir cannot remove its lock.
  await removeEmptyLock(path);
}

export async function withFileWriteLock<T>(path: string, busyMessage: string, run: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  const owner = `${process.pid}-${crypto.randomUUID()}`;
  const candidate = `${lock}.${owner}`;
  await mkdir(candidate, { mode: 0o700 });
  try {
    await writeFile(join(candidate, owner), "", { flag: "wx", mode: 0o600 });
    const deadline = performance.now() + WRITE_LOCK_TIMEOUT_MS;
    while (true) {
      try {
        // Renaming a nonempty directory fails while another owner's lock is present.
        await rename(candidate, lock);
        break;
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY", "EACCES", "EPERM"].includes(String(errorCode(error)))) throw error;
        await reapAbandonedLock(lock);
        if (performance.now() >= deadline) throw new Error(busyMessage);
        await Bun.sleep(25);
      }
    }
    try {
      return await run();
    } finally {
      await rm(join(lock, owner), { force: true });
      await removeEmptyLock(lock);
    }
  } finally {
    await rm(candidate, { recursive: true, force: true });
  }
}
