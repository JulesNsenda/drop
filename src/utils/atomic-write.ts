/**
 * Atomic file writes.
 *
 * Plain fs.writeFile is a single syscall that leaves a truncated/zero-byte
 * file if the process dies mid-write — fatal for our JSON state stores
 * (api-credentials.json, secrets.json, apps.json, ...). This writes to a
 * sibling temp file, fsyncs it, then renames over the target (atomic on POSIX;
 * MoveFileEx replace on Windows). The temp file is created with the final mode
 * so 0600 stores stay 0600 after the rename. A write that fails at any step
 * removes its temp file.
 */

import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';

const RENAME_RETRIES = 3;
const RENAME_RETRY_DELAY_MS = 50;

// Not unref'd: a caller is waiting for what is retried, so the process must not exit first.
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Run a file operation, and run it again a few times, briefly, while it fails in a
 * way `mayPass` accepts. Throws what the last attempt threw.
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  mayPass: (error: unknown) => boolean = () => true
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= RENAME_RETRIES || !mayPass(error)) throw error;
      await delay(RENAME_RETRY_DELAY_MS * attempt);
    }
  }
}

/** Write `data` to `filePath` atomically, preserving `mode` on the final file. */
export async function writeFileAtomic(
  filePath: string,
  data: string | Buffer,
  options: { mode?: number } = {}
): Promise<void> {
  const dir = path.dirname(filePath);
  // Sibling temp file — must be on the same volume as the target, or rename
  // would fail with EXDEV. The suffix includes the pid AND a per-call random
  // token so two concurrent writers targeting the same filePath (e.g. two
  // in-flight writeJsonAtomic calls in the same process) never share a temp
  // file and clobber each other before either rename lands.
  const uniqueSuffix = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${uniqueSuffix}.tmp`);

  try {
    await writeAndSync(tmpPath, data, options.mode ?? 0o644);
    // On Windows an antivirus/indexer can briefly hold the target open; retry.
    await withRetry(() => fs.rename(tmpPath, filePath));
  } catch (error) {
    // Whichever step failed (a full disk fails the write, not the rename), no
    // temp file is left: a store written at every boot would add one each time.
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function writeAndSync(tmpPath: string, data: string | Buffer, mode: number): Promise<void> {
  const handle = await fs.open(tmpPath, 'w', mode);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Serialize JSON (pretty) and write it atomically. */
export async function writeJsonAtomic(
  filePath: string,
  value: unknown,
  options: { mode?: number } = {}
): Promise<void> {
  await writeFileAtomic(filePath, JSON.stringify(value, null, 2), options);
}
