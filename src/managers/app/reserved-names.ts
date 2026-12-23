/**
 * Reserved app names: a deleted app's name stays reserved for its owner while
 * its data is kept.
 *
 * `data/drop-svc/reserved-names.json` holds `{ name, ownerUserId, at }`, spelled
 * as the app was (plus `reused` once a new app under the name has been logged).
 * A delete writes its record before it removes anything and takes it away again
 * only when its steps succeeded and nothing is kept under the name, so a failed
 * step or a crash leaves the name held. An operator frees a name and keeps its
 * data by adding `"released": true` to its entry, with DROP stopped.
 *
 * A write never blocks a delete: a failed one is logged and the record stays in
 * memory. An unreadable file is set aside as `reserved-names.json.corrupt-<time>`,
 * and while such a file exists every new name is refused to non-admins. An
 * operator moves what is needed from it into `reserved-names.json`, removes it
 * and restarts.
 *
 * Until `load()` has run (tests, early boot) the store touches no file and
 * refuses nothing.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { writeJsonAtomic } from '../../utils/atomic-write';
import { getLogger } from '../../utils/logger';
import { keptUnder } from './kept-data';

export interface ReservedName {
  name: string;
  /** Null when the deleted app had no owner: no account can then claim the name. */
  ownerUserId: string | null;
  /** ISO timestamp of the last write. */
  at: string;
  /** Set once a new app under the name has been logged. */
  reused?: boolean;
  /** Set by an operator, in the file: the next app of this name gets the kept data. */
  released?: boolean;
}

const isWindows = process.platform === 'win32';
const DEFAULT_DROP_ROOT = isWindows ? 'C:\\drop' : '/var/drop';

function defaultFilePath(): string {
  const dropRoot = process.env.DROP_ROOT || DEFAULT_DROP_ROOT;
  return path.join(dropRoot, 'data', 'drop-svc', 'reserved-names.json');
}

function isValidRecord(raw: unknown): raw is ReservedName {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.name === 'string' &&
    (r.ownerUserId === null || typeof r.ownerUserId === 'string') &&
    typeof r.at === 'string'
  );
}

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class ReservedNameStore {
  private readonly filePath: string;
  /** Keyed by the exact spelling: only that spelling's delete releases it. */
  private records: Map<string, ReservedName> = new Map();
  private loaded = false;
  private unreadable = false;
  /** An unreadable file that could not be set aside: never write over it. */
  private keepFile = false;
  /** Serialises writes. */
  private chain: Promise<void> = Promise.resolve();

  constructor(filePath?: string) {
    this.filePath = filePath || defaultFilePath();
  }

  /** (Re)load from disk. Never throws: an unreadable file is reflected in `isUnreadable()`. */
  async load(): Promise<void> {
    this.records = new Map();
    this.keepFile = false;
    try {
      const text = await fs.readFile(this.filePath, 'utf-8');
      const parsed: unknown = JSON.parse(text.replace(/^\uFEFF/, ''));
      if (!Array.isArray(parsed) || !parsed.every(isValidRecord)) throw new Error('not a list of records');
      for (const record of parsed) {
        // Listed twice: the record with an owner wins over one without.
        if (record.ownerUserId === null && this.records.get(record.name)?.ownerUserId) continue;
        this.records.set(record.name, record);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') await this.setAside(err);
    }
    this.unreadable = this.keepFile || (await this.hasSetAsideFile());
    this.loaded = true;
    if (this.unreadable) {
      const fix = this.keepFile
        ? `repairs ${this.filePath}`
        : `has moved what is needed from ${this.filePath}.corrupt-* into it and removed that file`;
      getLogger().error(
        `Reserved app names could not be read; new app names are refused to non-admins until an operator ` +
          `${fix}, then restarts`,
        'NAMES'
      );
    }
  }

  private async setAside(err: unknown): Promise<void> {
    const aside = `${this.filePath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    getLogger().error(`${this.filePath} is unreadable (${reasonOf(err)}); setting it aside`, 'NAMES');
    try {
      await fs.rename(this.filePath, aside);
    } catch (renameError) {
      this.keepFile = true;
      getLogger().error(`Could not set it aside (${reasonOf(renameError)}); leaving it as it is`, 'NAMES');
    }
  }

  private async hasSetAsideFile(): Promise<boolean> {
    try {
      const prefix = `${path.basename(this.filePath)}.corrupt-`;
      const files = await fs.readdir(path.dirname(this.filePath));
      return files.some((file) => file.startsWith(prefix));
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }

  isUnreadable(): boolean {
    return this.unreadable;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  /** The `data` directory the store file sits in (`data/drop-svc/reserved-names.json`). */
  get dataDir(): string {
    return path.dirname(path.dirname(this.filePath));
  }

  /** The record of exactly this spelling. */
  get(name: string): ReservedName | undefined {
    return this.records.get(name);
  }

  list(): ReservedName[] {
    return [...this.records.values()];
  }

  /**
   * The record that reserves `name` against `owner` (`null` is nobody). A record
   * of exactly this spelling decides alone; other spellings count only when
   * there is none. One an operator released reserves nothing.
   */
  private reservationAgainst(name: string, owner: string | null): ReservedName | undefined {
    const wanted = name.toLowerCase();
    const exact = this.records.get(name);
    const matches = exact ? [exact] : this.list().filter((record) => record.name.toLowerCase() === wanted);
    return matches.find((record) => record.released !== true && (owner === null || record.ownerUserId !== owner));
  }

  /** Whether the name is reserved for someone other than `owner`. */
  heldForAnother(name: string, owner: string | null): boolean {
    return this.reservationAgainst(name, owner) !== undefined;
  }

  /** True the first time a new app is seen under a name reserved for someone else. */
  noteReuse(name: string, owner: string | null): boolean {
    const record = this.reservationAgainst(name, owner);
    if (!record || record.reused) return false;
    record.reused = true;
    void this.save();
    return true;
  }

  /** Whether a new app called `name` must be refused to `forOwner`. */
  refusesNewName(name: string, forOwner: string | null): boolean {
    return this.unreadable || this.heldForAnother(name, forOwner);
  }

  /** Record that `name` belongs to the owner of the app being deleted. Never throws. */
  async reserve(name: string, ownerUserId: string | null | undefined): Promise<void> {
    this.records.set(name, { name, ownerUserId: ownerUserId ?? null, at: new Date().toISOString() });
    await this.save();
  }

  /** Forget the record of exactly this spelling. Never throws. */
  async release(name: string): Promise<void> {
    if (this.records.delete(name)) await this.save();
  }

  private save(): Promise<void> {
    const run = this.chain.then(async () => {
      try {
        if (!this.loaded || this.keepFile) throw new Error('the store is not loaded, or its file is unreadable');
        await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
        await writeJsonAtomic(this.filePath, this.list(), { mode: 0o600 });
      } catch (err) {
        getLogger().error(`Reserved app names were not saved: ${reasonOf(err)}`, 'NAMES');
      }
    });
    this.chain = run;
    return run;
  }
}

let instance: ReservedNameStore | null = null;

/** The singleton. `filePath` binds it on first use; the platform resets then binds to its own root. */
export function getReservedNameStore(filePath?: string): ReservedNameStore {
  if (!instance) instance = new ReservedNameStore(filePath);
  return instance;
}

export function resetReservedNameStore(): void {
  instance = null;
}

/**
 * The one wrapper of every delete path. Call it before anything is removed, set
 * each `cleared` entry once that step has succeeded, and call `finish` last: the
 * name is released only when the steps succeeded and nothing is kept under it
 * (see kept-data). A delete that dies on the way never reaches `finish`.
 */
export async function reserveForDelete(name: string, ownerUserId: string | null | undefined) {
  const store = getReservedNameStore();
  await store.reserve(name, ownerUserId);
  const cleared = { runtime: false, database: false, redis: false, folder: false, artifacts: false };
  return {
    cleared,
    async finish(keepData: boolean): Promise<void> {
      if (!store.isLoaded()) return;
      // With keepData the database and Redis steps do not run.
      const failed = Object.entries(cleared)
        .filter(([step, done]) => !done && !(keepData && (step === 'database' || step === 'redis')))
        .map(([step]) => `${step} not cleared`);
      const { kept, unreadable } = await keptUnder(name, store.dataDir);
      const left = [
        ...failed,
        ...kept.map((source) => `${source} kept`),
        ...unreadable.map((source) => `${source} unreadable`),
      ];
      if (left.length === 0) {
        await store.release(name);
      } else {
        getLogger().info(`'${name}' stays reserved: ${left.join(', ')}`, 'NAMES');
      }
    },
  };
}
