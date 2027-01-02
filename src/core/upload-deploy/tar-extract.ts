/**
 * Hardened tar.gz extraction (PRD-039)
 *
 * Extracts an uploaded gzipped tarball into a destination directory with the
 * defenses a remote, agent-uploaded archive requires: a magic-byte check
 * before any decompression happens, an entry-type allowlist (regular files
 * and directories only — everything else aborts the whole archive), a
 * `.git`-metadata rejection (including Windows path aliases that resolve to
 * the same directory), our own path-containment check on every entry (never
 * trusting node-tar's internal guard alone), case/Unicode-collision rejection
 * within one archive, incremental caps on decompressed bytes and entry count
 * enforced mid-stream, and a wall-clock timeout on the whole extraction. Any
 * rejection cleans up whatever was partially written.
 */

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as zlib from 'zlib';
import { pipeline } from 'stream';
import { Parser as TarParser } from 'tar';
import { isVcsMetadataComponent } from '../../utils/upload-paths';

export interface TarExtractLimits {
  /** Abort once the cumulative decompressed byte count across all entries exceeds this. */
  maxUncompressedBytes: number;
  /** Abort once the archive's entry count exceeds this (files + directories,
   * including parent directories the archive does not list). */
  maxEntries: number;
  /** Wall-clock budget for the whole extraction, in milliseconds. */
  timeoutMs: number;
}

export interface TarExtractResult {
  fileCount: number;
  dirCount: number;
  bytesWritten: number;
}

export type ArchiveRejectReason =
  | 'not_gzip'
  | 'invalid_archive'
  | 'disallowed_entry_type'
  | 'path_escape'
  | 'path_collision'
  | 'vcs_metadata'
  | 'too_many_bytes'
  | 'too_many_entries'
  | 'timeout'
  | 'empty_archive';

/** Thrown whenever an archive is rejected outright (never a partial extraction). */
export class ArchiveRejectedError extends Error {
  constructor(
    public readonly reason: ArchiveRejectReason,
    message?: string
  ) {
    super(message ?? `Archive rejected (${reason})`);
    this.name = 'ArchiveRejectedError';
  }
}

/** tar type names that are safe to materialize on disk. Everything else — symlinks,
 * hardlinks, device/FIFO/socket nodes, GNU long-path meta records that leak through,
 * etc. — aborts the whole archive rather than being silently skipped. */
const REGULAR_FILE_TYPES = new Set(['File', 'OldFile', 'ContiguousFile']);

/** Room for what a tar holds besides file content: headers, padding and long-path
 * records per entry, and the zero blocks that end it. Generous on purpose — this
 * bounds the raw stream, `maxUncompressedBytes` still bounds the content. */
const TAR_OVERHEAD_PER_ENTRY = 4096;
const TAR_TRAILER_ALLOWANCE = 1024 * 1024;

/**
 * Extract a gzipped tarball at `archivePath` into `destDir` (created if it
 * doesn't exist). Rejects (and cleans up `destDir`) on any hardening
 * violation or on an empty archive (zero regular files written).
 */
export async function extractTarball(
  archivePath: string,
  destDir: string,
  limits: TarExtractLimits
): Promise<TarExtractResult> {
  // Magic-byte check happens before any decompression is even created.
  await assertGzipMagicBytes(archivePath);

  await fsp.mkdir(destDir, { recursive: true });

  const result = await runExtraction(archivePath, destDir, limits);

  if (result.fileCount === 0) {
    await fsp.rm(destDir, { recursive: true, force: true });
    throw new ArchiveRejectedError('empty_archive', 'Archive contains no regular files');
  }

  return result;
}

async function assertGzipMagicBytes(archivePath: string): Promise<void> {
  const fh = await fsp.open(archivePath, 'r');
  try {
    const buf = Buffer.alloc(2);
    const { bytesRead } = await fh.read(buf, 0, 2, 0);
    if (bytesRead < 2 || buf[0] !== 0x1f || buf[1] !== 0x8b) {
      throw new ArchiveRejectedError(
        'not_gzip',
        'Archive is not a valid gzip stream (bad magic bytes)'
      );
    }
  } finally {
    await fh.close();
  }
}

/**
 * Resolves an entry's on-disk path and requires it to stay within `destDir`.
 * Computed with `path.resolve` (which itself collapses `..` segments and
 * treats a leading path separator / drive letter as absolute) rather than
 * trusting node-tar's own internal path guard.
 */
function resolveContained(destDir: string, entryPath: string): string {
  const resolved = path.resolve(destDir, entryPath);
  const withSep = destDir.endsWith(path.sep) ? destDir : destDir + path.sep;
  if (resolved !== destDir && !resolved.startsWith(withSep)) {
    throw new ArchiveRejectedError(
      'path_escape',
      `Entry path escapes destination directory: ${entryPath}`
    );
  }
  return resolved;
}

// `isVcsMetadataComponent` (case/alias-aware `.git` component match) now
// lives in `src/utils/upload-paths.ts`, imported above, so the dashboard's
// browser-side archive builder (DROP-141) can share the exact same rule
// without pulling `node:fs`/`node:zlib`/`node:path`/node-tar into its bundle.
// `src/api/mcp/tools.ts`'s `validateStagedRelativePath` imports it from
// there too, rather than from this file.

/** node-tar's own verdict that the archive is damaged, as ours. */
function invalidArchive(detail: string): ArchiveRejectedError {
  return new ArchiveRejectedError('invalid_archive', detail);
}

/**
 * Every check an entry must pass before anything is written for it. Returns
 * the path to write to, and records it in `seenKeys`.
 */
function admitEntry(
  entry: { path: string; type: string },
  destDir: string,
  seenKeys: Set<string>
): { resolved: string; isDir: boolean } {
  const isDir = entry.type === 'Directory';
  if (!isDir && !REGULAR_FILE_TYPES.has(entry.type)) {
    throw new ArchiveRejectedError(
      'disallowed_entry_type',
      `Entry '${entry.path}' has disallowed type '${entry.type}'`
    );
  }

  // Reject any entry with a `.git` path component, at any depth
  // (`vendor/foo/.git/config`, not just a root-level `.git/`), including
  // the case, trailing-dot/space, and Windows-alias variants normalized
  // away by `isVcsMetadataComponent` (see its own doc comment). An
  // uploaded `.git/` can overwrite the app's real one (syncTree's
  // DEFAULT_PRESERVE is `['node_modules']` only), and
  // `POST /git/redeploy/<app>` later runs `git pull` in that directory ON
  // THE HOST as the `drop` user — a poisoned `.git/config` (e.g. an
  // `ext::sh -c ...` remote URL) is then arbitrary command execution.
  // Rejecting the whole archive rather than stripping the entry is
  // deliberate and mirrors this file's stance on REGULAR_FILE_TYPES
  // above: a hostile archive never gets a partial, silently-modified
  // extraction. Adding `.git` to DEFAULT_PRESERVE instead would be wrong
  // — that list is shared with monorepo materialization and has nothing
  // to do with rejecting untrusted input.
  // Read `entry.path`, NEVER the raw header name field: node-tar consumes a
  // PAX extended header (typeflag 'x') internally and applies its `path=`
  // record to the following entry before emitting it, so a header claiming
  // `innocuous.txt` can carry `.git/config`. Measured — with this guard
  // removed, such an archive extracts successfully. `entry.path` is the
  // post-override value and is the only safe thing to check here.
  if (entry.path.split(/[\\/]/).some(isVcsMetadataComponent)) {
    throw new ArchiveRejectedError(
      'vcs_metadata',
      `Entry '${entry.path}' contains a '.git' path component`
    );
  }

  const resolved = resolveContained(destDir, entry.path);
  const key = resolved.normalize('NFC').toLowerCase();
  if (seenKeys.has(key)) {
    throw new ArchiveRejectedError(
      'path_collision',
      `Duplicate entry path within archive (case/Unicode collision): ${entry.path}`
    );
  }
  seenKeys.add(key);
  return { resolved, isDir };
}

/**
 * One sequential loop: take a chunk from gunzip, hand it to the parser, act on
 * each event before asking for the next. Nothing is read ahead, so memory stays
 * at about one chunk whatever the archive holds. The parser never decompresses,
 * so a second compressed layer is just bytes that are not a tar.
 */
async function runExtraction(
  archivePath: string,
  destDir: string,
  limits: TarExtractLimits
): Promise<TarExtractResult> {
  let fileCount = 0;
  let dirCount = 0;
  let entryCount = 0;
  let fileEntries = 0;
  const folders = new Set<string>();
  let totalBytes = 0;
  let rawBytes = 0;
  /** The end-of-archive marker was seen in the input. */
  let ended = false;
  let inputOpen = true;
  let file: fsp.FileHandle | undefined;
  let failure: ArchiveRejectedError | undefined;
  const seenKeys = new Set<string>();
  const maxRawBytes =
    limits.maxUncompressedBytes + limits.maxEntries * TAR_OVERHEAD_PER_ENTRY + TAR_TRAILER_ALLOWANCE;
  const tooManyBytes = (): ArchiveRejectedError =>
    new ArchiveRejectedError(
      'too_many_bytes',
      `Archive exceeds the maximum of ${limits.maxUncompressedBytes} uncompressed bytes`
    );

  const tooManyEntries = (): ArchiveRejectedError =>
    new ArchiveRejectedError(
      'too_many_entries',
      `Archive exceeds the maximum of ${limits.maxEntries} files and folders`
    );

  // A warning means node-tar skipped something it could not read, or that the
  // archive is cut off. Treating one as advisory would resolve with a partial
  // tree, and the caller's `syncTree` would then prune the destination to match
  // it — deleting files that were never part of the upload. So every warning is
  // fatal, except the one for an archive with no entries at all, which
  // `extractTarball` reports as `empty_archive`.
  const parser = new TarParser({
    onwarn: (code: string, message: string) => {
      if (code === 'TAR_BAD_ARCHIVE' && entryCount === 0) return;
      failure ??= invalidArchive(`${code}: ${message}`);
    },
  });

  const gunzip = zlib.createGunzip({ chunkSize: 64 * 1024 });
  // The loop below sees a failure of either stream as a rejected read.
  pipeline(fs.createReadStream(archivePath), gunzip, () => undefined);
  const timer = setTimeout(() => {
    failure ??= new ArchiveRejectedError('timeout', `Extraction exceeded ${limits.timeoutMs}ms wall-clock limit`);
    gunzip.destroy(failure);
  }, limits.timeoutMs);

  const handleEvents = async (): Promise<void> => {
    for (;;) {
      const event = parser.next();
      if (failure) throw failure;
      if (!event) return;

      switch (event.type) {
        case 'entry': {
          if (++entryCount > limits.maxEntries) throw tooManyEntries();
          const { resolved, isDir } = admitEntry(event.entry, destDir, seenKeys);
          if (!isDir) fileEntries++;
          // Every folder this entry makes counts too, once: a few entries with
          // very deep paths would otherwise create any number of them.
          for (
            let dir = isDir ? resolved : path.dirname(resolved);
            dir !== destDir && !folders.has(dir);
            dir = path.dirname(dir)
          ) {
            folders.add(dir);
            if (fileEntries + folders.size > limits.maxEntries) throw tooManyEntries();
          }
          if (fileEntries + folders.size > limits.maxEntries) throw tooManyEntries();
          if (isDir) {
            await fsp.mkdir(resolved, { recursive: true });
            dirCount++;
          } else {
            await fsp.mkdir(path.dirname(resolved), { recursive: true });
            file = await fsp.open(resolved, 'w');
          }
          break;
        }
        case 'body':
          // Counted before the write, so the cap stops it mid-entry.
          totalBytes += event.data.length;
          if (totalBytes > limits.maxUncompressedBytes) throw tooManyBytes();
          // writeFile, not write: write() may store only part of the chunk.
          await file?.writeFile(event.data);
          break;
        case 'entryEnd':
          if (file) {
            await file.close();
            file = undefined;
            fileCount++;
          }
          break;
        case 'end':
          // Also the answer to `parser.end()`, where no marker was seen.
          ended = inputOpen;
          return;
      }
    }
  };

  try {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      // Bytes that belong to no entry (headers, padding, anything after the end
      // of the archive) count here; `totalBytes` only sees file content.
      rawBytes += chunk.length;
      if (rawBytes > maxRawBytes) throw tooManyBytes();
      if (!ended) {
        parser.push(chunk);
        await handleEvents();
      }
      // The parser stops at the first zero block and says nothing about what
      // follows. Only zeros may: anything else is entries it did not read (a
      // stray zero block, two archives joined), so the tree would be partial.
      if (ended) {
        const tail = chunk.subarray(Math.max(0, parser.position - (rawBytes - chunk.length)));
        if (!tail.equals(Buffer.alloc(tail.length))) {
          throw invalidArchive('Archive has more data after its end marker');
        }
      }
    }
    if (!ended) {
      inputOpen = false;
      parser.end();
      await handleEvents();
      if (failure) throw failure;
      // Every tar ends with a zero block. Without one the archive was cut off,
      // and files may be missing even when the cut falls between two entries.
      if (entryCount > 0) throw invalidArchive('Archive is cut off: it has no end marker');
    }
    return { fileCount, dirCount, bytesWritten: totalBytes };
  } catch (err) {
    // First, so a slow cleanup cannot turn the real reason into a timeout.
    clearTimeout(timer);
    await file?.close().catch(() => undefined);
    await fsp.rm(destDir, { recursive: true, force: true }).catch(() => undefined);
    if (failure) throw failure;
    if (err instanceof ArchiveRejectedError) throw err;
    const { code, tarCode, message } = err as Error & { code?: string; tarCode?: string };
    if (tarCode) throw invalidArchive(`${tarCode}: ${message}`);
    if (code?.startsWith('Z_')) throw invalidArchive(message);
    throw err;
  } finally {
    clearTimeout(timer);
    gunzip.destroy();
  }
}
