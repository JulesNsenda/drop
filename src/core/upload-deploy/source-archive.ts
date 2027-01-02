/**
 * Source download (#315): the app's SOURCE folder as a gzipped tarball, so an
 * app that only ever existed on DROP (deployed by an agent with deploy_files,
 * or uploaded from a laptop that is gone) can be saved elsewhere — a git
 * repository, a backup, another host.
 *
 * WHAT IS IN IT. The source folder (`webapps/<app>`, never a release directory
 * or a build work dir), minus what can be reinstalled or must not leave:
 *  - `node_modules`, `.venv` — reinstalled by any build;
 *  - `.git` — a git-deployed app's `.git/config` can carry the credential the
 *    clone used, embedded in the remote URL.
 * Entries sit at the archive ROOT, the same shape `POST /apps/:name/source`
 * and `deploy_files` accept, so a download can be edited and uploaded back.
 *
 * LINKS ARE NEVER FOLLOWED. A git-deployed tree can contain a symlink to any
 * path on the host (`leak -> /etc/shadow`, `-> ../other-app/.env`); following
 * it would turn a download into an arbitrary file read. A symlink is archived
 * AS a link, its target never read. The upload path refuses symlinks
 * outright, so an archive that contains one downloads fine but will not
 * upload back as-is.
 *
 * Anything that is not a regular file, directory or symlink (a FIFO, a socket,
 * a device node) is left out: reading a FIFO would block the stream forever.
 */

import * as path from 'path';
import * as fs from 'fs/promises';
import { Readable } from 'stream';
import * as tar from 'tar';

/** Path segments never archived, at any depth. See the file header. */
export const SOURCE_ARCHIVE_EXCLUDED: ReadonlySet<string> = new Set(['.git', 'node_modules', '.venv']);

/** Whether a path (relative to the source root) is excluded by segment. */
export function isExcludedFromSourceArchive(relativePath: string): boolean {
  return relativePath
    .split(/[\\/]/)
    .some((segment) => SOURCE_ARCHIVE_EXCLUDED.has(segment));
}

export class EmptySourceError extends Error {
  constructor(appName: string) {
    super(`Application '${appName}' has no source files to download`);
    this.name = 'EmptySourceError';
  }
}

/**
 * A gzipped tar stream of `sourceDir`. Resolves once the top level has been
 * listed; throws EmptySourceError when there is nothing to archive, and lets a
 * missing directory's ENOENT through for the caller to map.
 */
export async function createSourceArchive(
  appName: string,
  sourceDir: string
): Promise<Readable> {
  const topLevel = (await fs.readdir(sourceDir)).filter((name) => !isExcludedFromSourceArchive(name));
  if (topLevel.length === 0) throw new EmptySourceError(appName);

  // tar only warns when a file vanishes, changes while it is read, or has to be
  // renamed. The download must fail then, not arrive whole-looking without it.
  let incomplete: Error | undefined;
  const pack = tar.create(
    {
      gzip: true,
      cwd: sourceDir,
      // No uid/gid/uname or mtime beyond what a reader needs.
      portable: true,
      // Explicit, though it is tar's default: archive links as links.
      follow: false,
      onwarn: (code: string, message: string) => {
        if (code !== 'TAR_ENTRY_UNSUPPORTED') incomplete ??= new Error(message);
      },
      onWriteEntry: (entry) => {
        entry.path = entry.path.replace(/^\.\//, '');
      },
      filter: (entryPath, stat) => {
        if (isExcludedFromSourceArchive(path.normalize(entryPath))) return false;
        if (!('isFile' in stat)) return true;
        return stat.isFile() || stat.isDirectory() || stat.isSymbolicLink();
      },
    },
    // tar reads a name that starts with `@` as "add the entries of that
    // archive", and opens it through a symlink. `./` makes it a plain name;
    // onWriteEntry takes it off again.
    topLevel.map((name) => `./${name}`)
  );
  // An error rejects the iteration and so errors the Readable, which the route
  // converts to a web stream: the response is aborted.
  return Readable.from(
    (async function* (): AsyncGenerator<Uint8Array> {
      for await (const chunk of pack as unknown as AsyncIterable<Uint8Array>) {
        // Before the yield, so the gzip trailer of a bad archive is never sent.
        if (incomplete) throw incomplete;
        yield chunk;
      }
    })()
  );
}
