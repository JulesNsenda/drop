/**
 * The two files behind the node registry (multi-node M2), in `data/drop-svc/`.
 *
 * `nodes.json` holds no secret and is in a backup. `node-credentials.json` holds
 * each worker's admin API key, encrypted under `encryption.key`, and is NOT: that
 * key file is in a backup too, and together they would hand whoever holds the
 * archive every worker. After a restore the keys are entered again.
 *
 * Both fail CLOSED. A file that is there but cannot be read or understood throws,
 * for writes as well: reading it as empty would make the next save drop every
 * other node.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { writeJsonAtomic } from '../../utils/atomic-write';
import { decrypt, encrypt, loadPlatformMasterKey, type EncryptedData } from '../secret/encryption';

export interface NodeRecord {
  id: string;
  name: string;
  address: string;
  port: number;
  createdAt: string;
  instanceId: string | null;
}

/** `code` lets a route tell it from a bug. The message names the file, never its path or content. */
export class NodeStoreUnreadableError extends Error {
  constructor(file: string) {
    super(`data/drop-svc/${file} cannot be read, so nothing in it was used or changed. Repair it, or restore it.`);
    this.name = 'NodeStoreUnreadableError';
  }
}

export class NodeKeyUnavailableError extends Error {
  constructor() {
    super('The encryption key of this server is missing or damaged, so the API key was not stored.');
    this.name = 'NodeKeyUnavailableError';
  }
}

const isString = (v: unknown): v is string => typeof v === 'string' && v !== '';

function isRecord(value: unknown): value is NodeRecord {
  const r = value as Record<string, unknown> | null;
  return (
    !!r &&
    typeof r === 'object' &&
    [r.id, r.name, r.address, r.createdAt].every(isString) &&
    Number.isInteger(r.port) &&
    (r.instanceId === null || isString(r.instanceId))
  );
}

function isEncrypted(value: unknown): value is EncryptedData {
  const v = value as Record<string, unknown> | null;
  return !!v && [v.ciphertext, v.iv, v.tag].every(isString);
}

/** The parsed file, or undefined when there is none. */
async function readStore(dir: string, file: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(dir, file), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new NodeStoreUnreadableError(file);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new NodeStoreUnreadableError(file);
  }
}

/** Where both files live under a platform's root. */
export const nodeStoreDir = (dropRoot: string): string => path.join(dropRoot, 'data', 'drop-svc');

const NODES_FILE = 'nodes.json';
const KEYS_FILE = 'node-credentials.json';

export class NodeRecordStore {
  constructor(private readonly dir: string) {}

  async read(): Promise<NodeRecord[]> {
    const file = (await readStore(this.dir, NODES_FILE)) as { nodes?: unknown } | null | undefined;
    if (file === undefined) return [];
    if (!Array.isArray(file?.nodes) || !file.nodes.every(isRecord)) throw new NodeStoreUnreadableError(NODES_FILE);
    return file.nodes;
  }

  async write(nodes: NodeRecord[]): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeJsonAtomic(path.join(this.dir, NODES_FILE), { nodes }, { mode: 0o600 });
  }
}

export class NodeKeyStore {
  constructor(private readonly dir: string) {}

  /** The ids that have a key, without decrypting one. */
  async ids(): Promise<Set<string>> {
    return new Set((await this.read()).keys());
  }

  /** Encrypt now, so that a missing encryption key is found before anything is changed. */
  async seal(apiKey: string): Promise<EncryptedData> {
    const master = await loadPlatformMasterKey(path.join(this.dir, 'encryption.key'));
    if (!master) throw new NodeKeyUnavailableError();
    return encrypt(apiKey, master);
  }

  async set(id: string, sealed: EncryptedData): Promise<void> {
    const keys = await this.read();
    keys.set(id, sealed);
    await this.write(keys);
  }

  async delete(id: string): Promise<void> {
    const keys = await this.read();
    if (keys.delete(id)) await this.write(keys);
  }

  /** The key to call the node with, or null when there is none that decrypts. NEVER put it in a response or a log. */
  async resolve(id: string): Promise<string | null> {
    const sealed = (await this.read()).get(id);
    const master = sealed && (await loadPlatformMasterKey(path.join(this.dir, 'encryption.key')));
    if (!sealed || !master) return null;
    try {
      return decrypt(sealed, master);
    } catch {
      return null;
    }
  }

  private async read(): Promise<Map<string, EncryptedData>> {
    const file = (await readStore(this.dir, KEYS_FILE)) as { keys?: unknown } | null | undefined;
    if (file === undefined) return new Map();
    const keys = file?.keys;
    if (!keys || typeof keys !== 'object' || !Object.values(keys).every(isEncrypted)) {
      throw new NodeStoreUnreadableError(KEYS_FILE);
    }
    return new Map(Object.entries(keys as Record<string, EncryptedData>));
  }

  private async write(keys: Map<string, EncryptedData>): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeJsonAtomic(path.join(this.dir, KEYS_FILE), { keys: Object.fromEntries(keys) }, { mode: 0o600 });
  }
}
