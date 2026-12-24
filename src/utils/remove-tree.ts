/**
 * Delete a file or directory tree, trying the whole removal again a few times:
 * Windows can keep a stopped app's files locked for a moment. About 1.5 s of
 * waiting at any depth, unlike `fs.rm`'s own `maxRetries`, which waits again at
 * every directory level.
 */

import * as fs from 'fs/promises';

const WAITS_MS = [100, 200, 300, 400, 500];

/** The errors `fs.rm`'s `maxRetries` would retry. */
const PASSING_ERRORS = ['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM'];

export async function removeTree(target: string): Promise<void> {
  for (const wait of WAITS_MS) {
    try {
      await fs.rm(target, { recursive: true, force: true });
      return;
    } catch (err) {
      if (!PASSING_ERRORS.includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  await fs.rm(target, { recursive: true, force: true });
}
