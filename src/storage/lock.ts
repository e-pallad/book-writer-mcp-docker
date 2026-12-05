// Serializes work per file path inside this process.
//
// The project's JSON files are all read-modify-written: a tool reads the whole
// document, changes a field, and writes the whole document back. The write
// itself is atomic (temp file + rename), so a reader never sees half a file —
// but that says nothing about two tool calls overlapping. Whenever a handler
// yields between its read and its write, a second call can read the same
// starting state, and whichever writes last silently discards the other's
// change. Any handler that awaits with the document already in hand (an
// async mutate callback, for instance) is exposed this way.
//
// Locking the read and the write separately would not help — each is already
// atomic on its own. What has to be held is the span between them, which is
// why the useful unit here is "run this whole read-modify-write with the file
// to yourself" rather than a lock around each helper.
//
// This is an in-process queue. The one file a second process writes is
// notes.json — the preview server (its own container in docker-compose)
// saves passages marked in the reader there — and that file is additionally
// guarded by withCrossProcessLock below.

import * as fs from "fs";
import * as path from "path";

type Tail = Promise<void>;

const tails = new Map<string, Tail>();

/**
 * Runs `task` once every task queued earlier for `key` has settled. Tasks for
 * one key run in the order they were requested; different keys never wait on
 * each other.
 *
 * A task that throws rejects its own caller and does not break the queue.
 */
export function withFileLock<T>(key: string, task: () => T | Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();

  // The tail is deliberately a promise that never rejects, so one failed task
  // cannot reject every task queued behind it.
  const result = previous.then(() => task());
  const settled: Tail = result.then(
    () => undefined,
    () => undefined
  );

  tails.set(key, settled);

  // Keep the map from growing one entry per file for the process's lifetime.
  void settled.then(() => {
    if (tails.get(key) === settled) tails.delete(key);
  });

  return result;
}

// A lock file older than this is taken to be left over from a process that
// died holding it. Every task under the lock is a read-modify-write of one
// small JSON file, far quicker than this.
const STALE_LOCK_MS = 30_000;
const LOCK_RETRY_MS = 20;
const LOCK_TIMEOUT_MS = 10_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireLockFile(lockPath: string): Promise<void> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      // "wx" fails if the file exists: creating it is the atomic test-and-set.
      fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        // The directory does not exist yet: nothing to contend with.
        fs.mkdirSync(path.dirname(lockPath), { recursive: true });
        continue;
      }
      if (code !== "EEXIST") throw error;
    }
    try {
      if (Date.now() - fs.statSync(lockPath).mtimeMs > STALE_LOCK_MS) {
        fs.rmSync(lockPath, { force: true });
        continue;
      }
    } catch {
      continue; // Released between the two calls; try again at once.
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${lockPath}; another process holds it.`);
    }
    await sleep(LOCK_RETRY_MS);
  }
}

/**
 * withFileLock, and in addition a lock file next to `filePath` that other
 * processes respect: for a file more than one process writes.
 */
export function withCrossProcessLock<T>(filePath: string, task: () => T | Promise<T>): Promise<T> {
  return withFileLock(filePath, async () => {
    const lockPath = `${filePath}.lock`;
    await acquireLockFile(lockPath);
    try {
      return await task();
    } finally {
      fs.rmSync(lockPath, { force: true });
    }
  });
}

/** Number of paths with work queued. Exposed for tests. */
export function pendingLockCount(): number {
  return tails.size;
}
