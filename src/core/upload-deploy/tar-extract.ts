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
import { Transform } from 'stream';
import { Parser as TarParser, ReadEntry } from 'tar';
import { isVcsMetadataComponent } from '../../utils/upload-paths';

export interface TarExtractLimits {
  /** Abort once the cumulative decompressed byte count across all entries exceeds this. */
  maxUncompressedBytes: number;
  /** Abort once the archive's entry count exceeds this (files + directories). */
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

function runExtraction(
  archivePath: string,
  destDir: string,
  limits: TarExtractLimits
): Promise<TarExtractResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let fileCount = 0;
    let dirCount = 0;
    let entryCount = 0;
    let totalBytes = 0;
    let activeWrites = 0;
    let parserEnded = false;
    const seenKeys = new Set<string>();

    const readStream = fs.createReadStream(archivePath);
    const gunzip = zlib.createGunzip();
    // Left non-strict rather than passing `strict: true` — the 'warn' listener
    // below is the control point instead. node-tar's own defects (a bad
    // checksum, an unrecognized archive format, ...) surface as 'warn' events
    // rather than throwing, and treating any of them as advisory would let the
    // entry that triggered it be silently dropped: `fileCount` would still
    // reflect every OTHER entry, `extractTarball` would resolve, and the
    // caller's `syncTree` would then prune the destination to match this
    // partial tree — deleting files that were never part of the upload.
    // Every warning is therefore fatal (settling with the same cleanup path
    // as any other rejection), with one narrow, deliberate carve-out inside
    // the listener itself — see its own comment.
    //
    // zstd/brotli are off because the gunzip above is the only decompression
    // an upload gets. Left on, the parser would unpack a second zstd layer
    // itself, before any of our limits see the bytes. It has no such option
    // for gzip, so `guard` below refuses that one.
    const parser = new TarParser({ zstd: false, brotli: false });
    parser.on('warn', (code: string, message: string) => {
      // TAR_BAD_ARCHIVE is emitted unconditionally when the parser reaches
      // 'done' having seen no valid entry at all — including a legitimately
      // empty archive, which has nothing to do with a dropped entry. Every
      // other warning means an entry the parser saw was rejected internally
      // (e.g. a bad checksum), which is exactly the case that must not be
      // treated as advisory: letting it through would silently drop that
      // entry, still resolve with a partial tree, and let syncTree's prune
      // treat that partial tree as authoritative. This carve-out is safe
      // specifically because it can only fire when fileCount is also 0 (a
      // real entry would have set the parser's own "saw a valid entry" flag
      // and suppressed TAR_BAD_ARCHIVE), so `extractTarball` still rejects
      // that archive below via `empty_archive` — nothing gets a free pass.
      if (code === 'TAR_BAD_ARCHIVE') return;
      settle(new ArchiveRejectedError('invalid_archive', `${code}: ${message}`));
    });

    const timer = setTimeout(() => {
      settle(new ArchiveRejectedError('timeout', `Extraction exceeded ${limits.timeoutMs}ms wall-clock limit`));
    }, limits.timeoutMs);

    function settle(err?: Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      try {
        readStream.destroy();
      } catch {
        /* ignore */
      }
      try {
        gunzip.destroy();
      } catch {
        /* ignore */
      }
      try {
        parser.abort(err ?? new Error('extraction aborted'));
      } catch {
        /* ignore */
      }

      if (err) {
        fsp
          .rm(destDir, { recursive: true, force: true })
          .catch(() => undefined)
          .finally(() => reject(err));
      } else {
        resolve({ fileCount, dirCount, bytesWritten: totalBytes });
      }
    }

    function maybeFinish(): void {
      if (!settled && parserEnded && activeWrites === 0) {
        settle();
      }
    }

    readStream.on('error', (err) => settle(err));
    gunzip.on('error', (err) => settle(new ArchiveRejectedError('invalid_archive', err.message)));
    parser.on('error', (err) => settle(err));

    parser.on('entry', (entry: ReadEntry) => {
      if (settled) {
        entry.resume();
        return;
      }

      entryCount++;
      if (entryCount > limits.maxEntries) {
        entry.resume();
        settle(
          new ArchiveRejectedError(
            'too_many_entries',
            `Archive exceeds the maximum of ${limits.maxEntries} entries`
          )
        );
        return;
      }

      const isFile = REGULAR_FILE_TYPES.has(entry.type);
      const isDir = entry.type === 'Directory';
      if (!isFile && !isDir) {
        entry.resume();
        settle(
          new ArchiveRejectedError(
            'disallowed_entry_type',
            `Entry '${entry.path}' has disallowed type '${entry.type}'`
          )
        );
        return;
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
      const pathComponents = entry.path.split(/[\\/]/);
      if (pathComponents.some(isVcsMetadataComponent)) {
        entry.resume();
        settle(
          new ArchiveRejectedError(
            'vcs_metadata',
            `Entry '${entry.path}' contains a '.git' path component`
          )
        );
        return;
      }

      let resolved: string;
      try {
        resolved = resolveContained(destDir, entry.path);
      } catch (err) {
        entry.resume();
        settle(err as Error);
        return;
      }

      const key = resolved.normalize('NFC').toLowerCase();
      if (seenKeys.has(key)) {
        entry.resume();
        settle(
          new ArchiveRejectedError(
            'path_collision',
            `Duplicate entry path within archive (case/Unicode collision): ${entry.path}`
          )
        );
        return;
      }
      seenKeys.add(key);

      if (isDir) {
        try {
          fs.mkdirSync(resolved, { recursive: true });
        } catch (err) {
          entry.resume();
          settle(err as Error);
          return;
        }
        dirCount++;
        entry.resume();
        return;
      }

      // Regular file. Directories are created synchronously so there's no
      // async gap between validating an entry and writing it — the next
      // 'entry' event can't race a still-in-flight mkdir.
      try {
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
      } catch (err) {
        entry.resume();
        settle(err as Error);
        return;
      }

      activeWrites++;
      const ws = fs.createWriteStream(resolved);

      // Byte accounting lives INSIDE the pipeline, as a Transform between the
      // entry and the file, rather than on a side `entry.on('data')` listener.
      // That is not a style choice — a side listener is wrong in both possible
      // orderings, and each ordering fails in a different, silent way:
      //
      //   listener BEFORE pipe()  ->  DATA LOSS. Attaching a 'data' handler is
      //     what puts the stream into flowing mode, so the entry starts
      //     emitting before pipe() has wired up the write stream. Every chunk
      //     in that window is counted and then DROPPED. The file lands on disk
      //     missing a whole number of leading 512-byte tar blocks and the
      //     archive still extracts "successfully" — no warning, no error, and
      //     fileCount/bytesWritten both look right, because totalBytes counted
      //     precisely the bytes that were lost. Observed on a real 164-file
      //     upload: 12 files truncated by 512-10240 bytes, one 2044-byte file
      //     written as 0 bytes. The damage only surfaces much later, as a
      //     nonsense parse error inside the uploaded app's own source (a .ts
      //     file starting mid-token), naming a different file on each deploy
      //     depending on chunk scheduling — which reads as a bug in the
      //     customer's code rather than in this extractor.
      //
      //   listener AFTER pipe()   ->  UNDER-COUNTING. Content is written
      //     correctly, but the chunks pipe() already consumed never reach the
      //     listener, so totalBytes lands short (measured ~7% low on the test
      //     archive below). maxUncompressedBytes is the decompression-bomb
      //     control, so under-counting silently raises the real ceiling.
      //
      // A Transform sees exactly the bytes that reach the file, exactly once,
      // and still allows the mid-stream abort below. Both failure modes are
      // covered by "writes every entry byte-for-byte across a many-file
      // archive" in tar-extract.test.ts, which asserts content integrity AND
      // that bytesWritten matches what is actually on disk.
      const counter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          if (!settled) {
            totalBytes += chunk.length;
            if (totalBytes > limits.maxUncompressedBytes) {
              // Abort mid-stream as soon as the cap is crossed, not after the
              // entry (or the archive) finishes.
              settle(
                new ArchiveRejectedError(
                  'too_many_bytes',
                  `Archive exceeds the maximum of ${limits.maxUncompressedBytes} uncompressed bytes`
                )
              );
            }
          }
          cb(null, chunk);
        },
      });

      entry.on('error', (err) => settle(err as Error));
      counter.on('error', (err) => settle(err));
      ws.on('error', (err) => settle(err));
      ws.on('finish', () => {
        fileCount++;
        activeWrites--;
        maybeFinish();
      });

      entry.pipe(counter).pipe(ws);
    });

    parser.on('end', () => {
      parserEnded = true;
      maybeFinish();
    });

    // Everything the parser is given passes through here first. The per-entry
    // counter above cannot see bytes that belong to no entry, and the parser
    // keeps whatever follows the end-of-archive marker in memory.
    const maxRawBytes = limits.maxUncompressedBytes + limits.maxEntries * TAR_OVERHEAD_PER_ENTRY + TAR_TRAILER_ALLOWANCE;
    let rawBytes = 0;
    let magic = Buffer.alloc(0);
    let sawEof = false;
    parser.on('eof', () => {
      sawEof = true;
    });
    const guard = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        if (settled) return cb();

        if (magic.length < 2) {
          magic = Buffer.concat([magic, chunk.subarray(0, 2 - magic.length)]);
          if (magic.length === 2 && magic[0] === 0x1f && magic[1] === 0x8b) {
            settle(new ArchiveRejectedError('invalid_archive', 'Archive is compressed more than once'));
            return cb();
          }
        }

        rawBytes += chunk.length;
        if (rawBytes > maxRawBytes) {
          settle(
            new ArchiveRejectedError(
              'too_many_bytes',
              `Archive exceeds the maximum of ${limits.maxUncompressedBytes} uncompressed bytes`
            )
          );
          return cb();
        }

        // After the marker, drain and count but feed nothing: gunzip still
        // gets to report a corrupt stream.
        if (sawEof) return cb();
        cb(null, chunk);
      },
    });
    guard.on('error', (err) => settle(err));

    readStream.pipe(gunzip).pipe(guard).pipe(parser as unknown as NodeJS.WritableStream);
  });
}
