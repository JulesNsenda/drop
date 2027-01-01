/**
 * What is still kept under an app name: a database entry, a Redis allocation,
 * files in `data/appdata/<name>`, secrets. A source that cannot be read is
 * reported as such, never as empty.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { isValidAppName } from '../../api/middleware/validate';
import { getDatabaseProvisioner } from '../database';
import { getRedisProvisioner, readRedisAllocationNames } from '../redis';
import { getSecretManager } from '../secret';

/** DROP keeps secrets of its own under names that start with this; no app owns them. */
const PLATFORM_SECRETS_PREFIX = '__drop_';

export type KeptSource = 'database' | 'redis' | 'appdata' | 'secrets';

/** Per source, the names that hold something in it; null when it cannot be read. */
type Holders = Record<KeptSource, string[] | null>;

function databaseNames(): string[] | null {
  try {
    const provisioner = getDatabaseProvisioner();
    if (!provisioner || provisioner.isUnreadable()) return null;
    return provisioner.listDatabases().map((db) => db.appName);
  } catch {
    return null;
  }
}

async function redisNames(dataDir: string): Promise<string[] | null> {
  try {
    const provisioner = getRedisProvisioner();
    if (!provisioner) {
      return await readRedisAllocationNames(path.join(dataDir, 'drop-svc', 'redis-allocations.json'));
    }
    return provisioner.isUnreadable() ? null : provisioner.listAllocations().map((a) => a.appName);
  } catch {
    return null;
  }
}

function secretNames(): string[] | null {
  try {
    const secrets = getSecretManager();
    if (secrets.isUnreadable()) return null;
    return secrets.listApps().filter((name) => !name.startsWith(PLATFORM_SECRETS_PREFIX));
  } catch {
    return null;
  }
}

/** How many directories are looked through under one name. */
const MAX_DIRECTORIES = 10_000;

/**
 * Whether there is anything but directories at any depth: every started app has
 * empty ones. Links are not followed. Throws when a directory cannot be listed.
 * With more directories than are looked through, the answer is yes.
 */
async function holdsFiles(dir: string, walk = { left: MAX_DIRECTORIES }): Promise<boolean> {
  if (walk.left-- <= 0) return true;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  if (entries.some((entry) => !entry.isDirectory())) return true;
  for (const entry of entries) {
    if (await holdsFiles(path.join(dir, entry.name), walk)) return true;
  }
  return false;
}

/** Asks about one name by path, so a case-insensitive file system answers for itself. */
async function appDataOf(dataDir: string, name: string): Promise<string[] | null> {
  try {
    return (await holdsFiles(path.join(dataDir, 'appdata', name))) ? [name] : [];
  } catch {
    return null;
  }
}

/** Every app name with appdata. A directory that cannot be listed counts as holding something. */
async function appDataNames(dataDir: string, skip?: (name: string) => boolean): Promise<string[] | null> {
  const root = path.join(dataDir, 'appdata');
  try {
    const names: string[] = [];
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      // An app's own directory may be a link, as `appDataOf` also accepts.
      if (!(entry.isDirectory() || entry.isSymbolicLink()) || !isValidAppName(entry.name)) continue;
      if (skip?.(entry.name)) continue;
      if (await holdsFiles(path.join(root, entry.name)).catch(() => true)) names.push(entry.name);
    }
    return names;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
}

async function holders(dataDir: string, appdata: Promise<string[] | null>): Promise<Holders> {
  return {
    database: databaseNames(),
    redis: await redisNames(dataDir),
    appdata: await appdata,
    secrets: secretNames(),
  };
}

const sourcesOf = (all: Holders): Array<[KeptSource, string[] | null]> =>
  Object.entries(all) as Array<[KeptSource, string[] | null]>;

const unreadableOf = (all: Holders): KeptSource[] =>
  sourcesOf(all)
    .filter(([, names]) => names === null)
    .map(([source]) => source);

/** What is still kept under `name`. */
export async function keptUnder(
  name: string,
  dataDir: string
): Promise<{ kept: KeptSource[]; unreadable: KeptSource[] }> {
  const all = await holders(dataDir, appDataOf(dataDir, name));
  const kept = sourcesOf(all)
    .filter(([, names]) => names?.includes(name))
    .map(([source]) => source);
  return { kept, unreadable: unreadableOf(all) };
}

/** Every name that has something kept under it. The appdata of a name `skip` accepts is not read. */
export async function namesWithKeptData(
  dataDir: string,
  skip?: (name: string) => boolean
): Promise<{ names: string[]; unreadable: KeptSource[] }> {
  const all = await holders(dataDir, appDataNames(dataDir, skip));
  const names = sourcesOf(all).flatMap(([, held]) => held ?? []);
  return { names: [...new Set(names)], unreadable: unreadableOf(all) };
}
