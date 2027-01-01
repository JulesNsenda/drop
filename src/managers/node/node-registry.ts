/**
 * The workers this server manages (multi-node M2): add, change, remove, and ask
 * each one how it is.
 *
 * A record is tied to one installation: the first successful check stores the
 * `instanceId` the worker reports, and any other id at that address is then
 * `wrong-node`. Rebuilding a worker therefore means removing and adding it again.
 */

import * as crypto from 'crypto';
import * as os from 'os';
import type { IncomingMessage } from 'http';
import { isIP } from 'net';
import type { ManagedNode, ManagedNodeState, ManagedNodeStatus, NodeAppsList } from '../../api/managed-nodes-wire.types';
import { APP_DOMAINS_SURFACE_VERSION, APP_READS_SURFACE_VERSION, APP_WRITES_SURFACE_VERSION } from '../../api/private-surface';
import { NODE_API_COMPAT } from '../../core/node-description';
import type { InterfaceMap } from '../../core/node-interface';
import { canonicalHost, isLinkLocalAddress, isLoopbackHost, isV4MappedV6, isWildcardHost } from '../../utils/ip-address';
import { nodeAppOf } from './node-app';
import { askNode, streamNode, tunnelProblem, type AskOptions } from './node-client';
import { NodeKeyStore, NodeRecordStore, NodeStoreUnreadableError, nodeStoreDir, type NodeRecord } from './node-store';

/** The name this server itself goes by once nodes are listed together. */
export const LOCAL_NODE_NAME = 'local';
export const DEFAULT_NODE_PORT = 3000;

const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$/;
/** How `createApiKey` writes them, loosely. Printable ASCII: it is sent in a header. */
const KEY_RE = /^drop_[\x21-\x7e]{16,250}$/;
/** A reading of the list asks a node at most this often, however many tabs poll it. */
const STATUS_TTL_MS = 10_000;
/** The same for its apps. Shorter than the dashboard's poll, so one viewer always sees a fresh list. */
const APPS_TTL_MS = 3_000;
/** An app list waits for the worker's container stats; logs can be long. */
const READ_TIMEOUT_MS = 10_000;
const MAX_READ_BYTES = 16 * 1024 * 1024;
/** A start waits for the app to come up, and a git deploy for the clone. */
const WRITE_TIMEOUT_MS = 10 * 60_000;

/** A request the registry refuses; the message is safe to show. */
export class NodeRequestError extends Error {
  constructor(
    readonly kind: 'invalid' | 'conflict' | 'not-found',
    message: string
  ) {
    super(message);
    this.name = 'NodeRequestError';
  }
}

/** A worker that cannot be read from right now. The message is safe to show. */
export class NodeUnavailableError extends Error {
  constructor(
    readonly state: ManagedNodeState,
    message: string
  ) {
    super(message);
    this.name = 'NodeUnavailableError';
  }
}

/** The worker understood the request and said no. Its own words, which are safe to show. */
export class NodeRefusedError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'NodeRefusedError';
  }
}

export interface NodeWrite {
  method: 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: AskOptions['body'];
  /** The first surface version that offers this route, when it is not that of the writes. */
  since?: number;
}

export interface NodeInput {
  name?: unknown;
  address?: unknown;
  port?: unknown;
  apiKey?: unknown;
}

export interface NodeRegistryOptions {
  /** This server's own instance id, so that it is not registered as its own worker. */
  ownInstanceId?: () => string | null;
  interfaces?: () => InterfaceMap;
  ask?: typeof askNode;
  openStream?: typeof streamNode;
  now?: () => number;
}

const invalid = (message: string): NodeRequestError => new NodeRequestError('invalid', message);

function nameOf(value: unknown): string {
  if (typeof value !== 'string' || !NAME_RE.test(value)) {
    throw invalid('name must be 1 to 32 lower-case letters, digits or hyphens, and not start or end with a hyphen');
  }
  if (value === LOCAL_NODE_NAME) throw invalid(`'${LOCAL_NODE_NAME}' is this server's own name`);
  return value;
}

function addressOf(value: unknown): string {
  const address = typeof value === 'string' ? canonicalHost(value.trim()) : null;
  if (address === null) throw invalid("address must be the worker's tunnel IP address, e.g. 10.99.0.2");
  if (isLoopbackHost(address) || isWildcardHost(address) || isLinkLocalAddress(address) || isV4MappedV6(address)) {
    throw invalid(`${address} cannot be the address of another server`);
  }
  return address;
}

function portOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw invalid('port must be a whole number from 1 to 65535');
  }
  return value;
}

function keyOf(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!KEY_RE.test(key)) throw invalid('apiKey must be an admin API key made on the worker (it starts with drop_)');
  return key;
}

/** A field a node says about itself, as text to show; undefined for anything else. */
const textOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value.slice(0, 255) : undefined;

export class NodeRegistry {
  private readonly records: NodeRecordStore;
  private readonly keys: NodeKeyStore;
  private readonly interfaces: () => InterfaceMap;
  private readonly ask: typeof askNode;
  private readonly openStream: typeof streamNode;
  private readonly now: () => number;
  private readonly ownInstanceId: () => string | null;
  /** One store operation at a time, so no check reads a new key beside an old address. */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly checks = new Map<string, { at: number; status: Promise<ManagedNodeStatus> }>();
  private readonly appLists = new Map<string, { at: number; answer: Promise<unknown> }>();
  /** The names each node last listed, of apps and of monorepos. Only a cache, kept while a node is away; the node itself decides what runs on it. */
  private readonly placements = new Map<string, Set<string>>();
  /** New apps being created right now, by lower-case name. */
  private readonly reserved = new Set<string>();

  constructor(dropSvcDir: string, options: NodeRegistryOptions = {}) {
    this.records = new NodeRecordStore(dropSvcDir);
    this.keys = new NodeKeyStore(dropSvcDir);
    this.interfaces = options.interfaces ?? (() => os.networkInterfaces());
    this.ask = options.ask ?? askNode;
    this.openStream = options.openStream ?? streamNode;
    this.now = options.now ?? Date.now;
    this.ownInstanceId = options.ownInstanceId ?? (() => null);
  }

  /** Every node with its status; they are asked side by side, so one that hangs delays the list by one timeout. */
  async list(): Promise<ManagedNode[]> {
    const records = await this.locked(() => this.records.read());
    await Promise.all(records.map(r => this.statusOf(r.id)));
    // Read again: a first check may just have tied a record to its installation.
    return this.describe();
  }

  async add(input: NodeInput): Promise<ManagedNode> {
    const record: NodeRecord = {
      id: crypto.randomUUID(),
      name: nameOf(input.name),
      address: addressOf(input.address),
      port: input.port === undefined ? DEFAULT_NODE_PORT : portOf(input.port),
      createdAt: new Date(this.now()).toISOString(),
      instanceId: null,
    };
    const apiKey = keyOf(input.apiKey);
    await this.locked(async () => {
      const nodes = await this.records.read();
      this.assertFree(nodes, record);
      const sealed = await this.keys.seal(apiKey, record);
      // The record first: a key without one would be an orphan nobody sees.
      await this.records.write([...nodes, record]);
      try {
        await this.keys.set(record.id, sealed);
      } catch (err) {
        await this.records.write(nodes);
        throw err;
      }
    });
    return this.describeOne(record.id);
  }

  /** Change what is given. A new address or port needs the key again: the stored one was entrusted to the old address. */
  async update(id: string, input: NodeInput): Promise<ManagedNode> {
    const apiKey = input.apiKey === undefined ? undefined : keyOf(input.apiKey);
    await this.locked(async () => {
      const nodes = await this.records.read();
      const current = nodes.find(n => n.id === id);
      if (!current) throw new NodeRequestError('not-found', 'Node not found');
      const next: NodeRecord = {
        ...current,
        name: input.name === undefined ? current.name : nameOf(input.name),
        address: input.address === undefined ? current.address : addressOf(input.address),
        port: input.port === undefined ? current.port : portOf(input.port),
      };
      const moved = next.address !== current.address || next.port !== current.port;
      if (moved && apiKey === undefined) throw invalid('Changing the address or port needs the apiKey again');
      this.assertFree(nodes, next);
      const sealed = apiKey === undefined ? undefined : await this.keys.seal(apiKey, next);
      // Gone before the move, so a failure part-way leaves no key for the wrong address.
      if (moved) await this.keys.delete(id);
      await this.records.write(nodes.map(n => (n.id === id ? next : n)));
      if (sealed) await this.keys.set(id, sealed);
      this.checks.delete(id);
      this.appLists.delete(id);
    });
    return this.describeOne(id);
  }

  /** Forget the node and its key. The key keeps working on the worker until it is revoked there. */
  async remove(id: string): Promise<NodeRecord> {
    return this.locked(async () => {
      const nodes = await this.records.read();
      const record = nodes.find(n => n.id === id);
      if (!record) throw new NodeRequestError('not-found', 'Node not found');
      await this.keys.delete(id);
      await this.records.write(nodes.filter(n => n.id !== id));
      this.placements.delete(id);
      this.checks.delete(id);
      this.appLists.delete(id);
      return record;
    });
  }

  /** Every node's apps. A node that cannot be read adds none, and says why; it never fails the others. */
  async apps(): Promise<NodeAppsList> {
    const records = await this.locked(() => this.records.read());
    const parts = await Promise.all(
      records.map(async ({ id, name }) => {
        try {
          const data = await this.appsOf(id);
          const apps = data.map(raw => nodeAppOf(raw, { id, name })).filter(app => app !== null);
          this.placements.set(id, new Set(apps.flatMap(app => (app.group === undefined ? [app.name] : [app.name, app.group]))));
          return { node: { id, name, state: 'healthy' as ManagedNodeState }, apps };
        } catch (err) {
          if (err instanceof NodeUnavailableError) {
            return { node: { id, name, state: err.state, message: err.message }, apps: [] };
          }
          // Removed since the list was read.
          if (err instanceof NodeRequestError) return null;
          throw err;
        }
      })
    );
    const present = parts.filter(part => part !== null);
    return { nodes: present.map(part => part.node), apps: present.flatMap(part => part.apps) };
  }

  private async appsOf(id: string): Promise<unknown[]> {
    const now = this.now();
    let entry = this.appLists.get(id);
    if (!entry || now < entry.at || now - entry.at >= APPS_TTL_MS) {
      const fresh = { at: now, answer: this.read(id, '/api/v1/apps') };
      entry = fresh;
      this.appLists.set(id, fresh);
      fresh.answer.catch(() => {
        if (this.appLists.get(id) === fresh) this.appLists.delete(id);
      });
    }
    const data = await entry.answer;
    if (!Array.isArray(data)) throw new NodeUnavailableError('bad-response', 'The worker sent no usable list of apps.');
    return data;
  }

  /**
   * Change something on the worker. Throws `NodeRefusedError` with the worker's
   * own reason when it says no. When no answer comes back after the request was
   * sent, nobody here can know whether it took effect, and the message says so.
   */
  async write(id: string, { method, path, body, since = APP_WRITES_SURFACE_VERSION }: NodeWrite): Promise<unknown> {
    const { record, apiKey } = await this.reachable(id, since);
    try {
      const answer = await this.ask(record.address, record.port, apiKey, {
        method,
        path,
        body,
        timeoutMs: WRITE_TIMEOUT_MS,
      });
      if (answer.kind === 'failed') {
        this.checks.delete(id);
        throw new NodeUnavailableError(
          'unreachable',
          `The connection to ${record.name} was lost (${answer.reason}), so it is not known whether this took effect. ` +
            'Look at the app before you try again.'
        );
      }
      if (answer.statusCode >= 200 && answer.statusCode < 300) {
        return (answer.body as { data?: unknown } | undefined)?.data;
      }
      const refusal = (answer.body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
      if (
        answer.statusCode >= 400 &&
        answer.statusCode !== 401 &&
        refusal?.code !== 'MUST_CHANGE_PASSWORD' &&
        typeof refusal?.message === 'string'
      ) {
        const code = typeof refusal.code === 'string' && /^[A-Z_]{1,64}$/.test(refusal.code) ? refusal.code : 'INTERNAL_ERROR';
        throw new NodeRefusedError(answer.statusCode, code, `${record.name}: ${refusal.message.slice(0, 2_000)}`);
      }
      this.assertServed(record, answer.statusCode);
      return undefined;
    } finally {
      // Whatever happened, the list from before it is no longer the truth.
      this.appLists.delete(id);
    }
  }

  /**
   * Deploy an app by name. A name that is new on the node is held until `run`
   * ends, and is refused when this server or another node has it: one name, one
   * place, in any letter case, because host names have none. A node that is away
   * counts with the apps it last listed.
   */
  async place<T>(id: string, app: string, isLocal: (app: string) => boolean, run: () => Promise<T>): Promise<T> {
    const taken = (where: string): NodeRequestError =>
      new NodeRequestError('conflict', `An app named '${app}' already exists on ${where}. Choose another name.`);
    const { nodes } = await this.apps();
    if (this.placements.get(id)?.has(app)) return run();
    if (isLocal(app)) throw taken('this server');
    const wanted = app.toLowerCase();
    const holder = nodes.find(node => [...(this.placements.get(node.id) ?? [])].some(name => name.toLowerCase() === wanted));
    if (holder) throw taken(holder.name);
    if (this.reserved.has(wanted)) {
      throw new NodeRequestError('conflict', `An app named '${app}' is being created already.`);
    }
    this.reserved.add(wanted);
    try {
      return await run();
    } finally {
      this.reserved.delete(wanted);
    }
  }

  /** The name of a node; refuses an id there is none for. */
  async nodeName(id: string): Promise<string> {
    const record = (await this.locked(() => this.records.read())).find(n => n.id === id);
    if (!record) throw new NodeRequestError('not-found', 'Node not found');
    return record.name;
  }

  /**
   * `GET` a path of the worker's private surface and return the envelope's
   * `data`. `path` is built by the caller from validated parts; `since` is the
   * first surface version that offers it.
   */
  async read(id: string, path: string, since = APP_READS_SURFACE_VERSION): Promise<unknown> {
    const { record, apiKey } = await this.reachable(id, since);
    const answer = await this.ask(record.address, record.port, apiKey, {
      path,
      timeoutMs: READ_TIMEOUT_MS,
      maxBytes: MAX_READ_BYTES,
    });
    if (answer.kind === 'failed') throw this.lost(record, answer.reason);
    this.assertServed(record, answer.statusCode);
    return (answer.body as { data?: unknown } | undefined)?.data;
  }

  /** The same for a stream. The caller owns the body, and ends it through `signal`. */
  async stream(id: string, path: string, signal: AbortSignal): Promise<IncomingMessage> {
    const { record, apiKey } = await this.reachable(id, APP_READS_SURFACE_VERSION);
    const answer = await this.openStream(record.address, record.port, apiKey, { path, signal });
    if (answer.kind === 'failed') throw this.lost(record, answer.reason);
    try {
      this.assertServed(record, answer.statusCode);
    } catch (err) {
      answer.body.destroy();
      throw err;
    }
    return answer.body;
  }

  /** The node and its key, once it is known to be the registered worker and to offer that much. */
  private async reachable(id: string, surfaceVersion: number): Promise<{ record: NodeRecord; apiKey: string }> {
    const name = await this.nodeName(id);
    const status = await this.statusOf(id);
    if (status.state !== 'healthy') {
      throw new NodeUnavailableError(status.state, status.message ?? `${name} cannot be used right now.`);
    }
    if ((status.surfaceVersion ?? 0) < surfaceVersion) {
      const what =
        surfaceVersion >= APP_DOMAINS_SURFACE_VERSION
          ? 'have custom domains managed from here'
          : surfaceVersion === APP_READS_SURFACE_VERSION
            ? 'show its apps here'
            : 'be changed from here';
      throw new NodeUnavailableError('incompatible', `DROP on ${name} is too old to ${what}. Upgrade it.`);
    }
    // The tunnel may have gone down since that check.
    const target = await this.targetOf(id);
    if (!target) throw new NodeRequestError('not-found', 'Node not found');
    const { record, apiKey } = target;
    if (apiKey === null) throw new NodeUnavailableError('no-key', `No usable API key is stored for ${name}.`);
    const tunnel = tunnelProblem(record.address, this.interfaces());
    if (tunnel !== null) throw new NodeUnavailableError('no-tunnel', tunnel);
    return { record, apiKey };
  }

  /** The node stopped answering: the next question asks for its status anew. */
  private lost(record: NodeRecord, reason: string): NodeUnavailableError {
    this.checks.delete(record.id);
    return new NodeUnavailableError('unreachable', `${record.name} did not answer (${reason}).`);
  }

  private assertServed(record: NodeRecord, statusCode: number): void {
    if (statusCode === 200) return;
    if (statusCode === 404) throw new NodeRequestError('not-found', `Not found on ${record.name}`);
    if (statusCode === 401 || statusCode === 403) {
      this.checks.delete(record.id);
      throw new NodeUnavailableError('unauthorized', `${record.name} refused the API key.`);
    }
    throw new NodeUnavailableError('bad-response', `${record.name} answered with HTTP ${statusCode}.`);
  }

  private assertFree(nodes: NodeRecord[], record: NodeRecord): void {
    const others = nodes.filter(n => n.id !== record.id);
    if (others.some(n => n.name === record.name)) {
      throw new NodeRequestError('conflict', `A node named '${record.name}' already exists`);
    }
    const twin = others.find(n => n.address === record.address && n.port === record.port);
    if (twin) throw new NodeRequestError('conflict', `'${twin.name}' already has that address and port`);
  }

  private async describeOne(id: string): Promise<ManagedNode> {
    await this.statusOf(id);
    const node = (await this.describe()).find(n => n.id === id);
    if (!node) throw new NodeRequestError('not-found', 'Node not found');
    return node;
  }

  private async describe(): Promise<ManagedNode[]> {
    const { records, withKey } = await this.locked(async () => ({
      records: await this.records.read(),
      // Still listed when the keys cannot be read: the status says why.
      withKey: await this.keys.ids().catch(() => new Set<string>()),
    }));
    return Promise.all(
      records.map(async r => ({
        id: r.id,
        name: r.name,
        address: r.address,
        port: r.port,
        createdAt: r.createdAt,
        instanceId: r.instanceId,
        keyConfigured: withKey.has(r.id),
        status: await this.statusOf(r.id),
      }))
    );
  }

  private statusOf(id: string): Promise<ManagedNodeStatus> {
    const known = this.checks.get(id);
    const now = this.now();
    if (known && now >= known.at && now - known.at < STATUS_TTL_MS) return known.status;
    const status = this.check(id);
    const entry = { at: now, status };
    this.checks.set(id, entry);
    // A check that broke is not an answer to keep.
    status.catch(() => {
      if (this.checks.get(id) === entry) this.checks.delete(id);
    });
    return status;
  }

  /** A node with its key, both in one turn of the queue: the key is only ever used with the address it was given for. */
  private targetOf(id: string): Promise<{ record: NodeRecord; apiKey: string | null; problem?: string } | null> {
    return this.locked(async () => {
      const record = (await this.records.read()).find(n => n.id === id);
      if (!record) return null;
      try {
        return { record, apiKey: await this.keys.resolve(record) };
      } catch (err) {
        if (!(err instanceof NodeStoreUnreadableError)) throw err;
        return { record, apiKey: null, problem: err.message };
      }
    });
  }

  private async check(id: string): Promise<ManagedNodeStatus> {
    const checkedAt = new Date(this.now()).toISOString();
    const verdict = (state: ManagedNodeState, message?: string): ManagedNodeStatus => ({
      state,
      ...(message !== undefined ? { message } : {}),
      checkedAt,
    });

    const target = await this.targetOf(id);
    if (!target) return verdict('unreachable', 'The node was removed.');
    const { record, apiKey } = target;
    if (apiKey === null) {
      return verdict('no-key', target.problem ?? 'No usable API key is stored for this node. Enter one again.');
    }

    const tunnel = tunnelProblem(record.address, this.interfaces());
    if (tunnel !== null) return verdict('no-tunnel', tunnel);

    const answer = await this.ask(record.address, record.port, apiKey);
    if (answer.kind === 'failed') {
      return verdict(
        'unreachable',
        `No usable answer from ${record.address}:${record.port} (${answer.reason}). Check that DROP runs there, that ` +
          'its private listener is open, and the firewall rules on both servers.'
      );
    }
    if (answer.statusCode === 401 || answer.statusCode === 403) {
      const code = (answer.body as { error?: { code?: unknown } } | undefined)?.error?.code;
      return verdict(
        'unauthorized',
        code === 'MUST_CHANGE_PASSWORD'
          ? 'The user who owns this API key must change their password on the worker first.'
          : 'The worker refused the API key. It must be an admin key made on that worker, and not revoked.'
      );
    }

    const data = (answer.body as { success?: unknown; data?: unknown } | undefined)?.data as
      | Record<string, unknown>
      | null
      | undefined;
    const compat = data?.apiCompat as { min?: unknown; max?: unknown } | null | undefined;
    if (
      answer.statusCode !== 200 ||
      !data ||
      typeof data.role !== 'string' ||
      typeof compat?.min !== 'number' ||
      typeof compat.max !== 'number'
    ) {
      return verdict(
        'bad-response',
        `${record.address}:${record.port} answered (HTTP ${answer.statusCode}), but not as a DROP that can be a worker.`
      );
    }

    const about = {
      version: textOf(data.version),
      isolation: textOf(data.isolation),
      domainSuffix: textOf(data.domainSuffix),
      publicAddresses: Array.isArray(data.publicAddresses)
        ? data.publicAddresses.filter((a): a is string => typeof a === 'string' && isIP(a) !== 0).slice(0, 8)
        : undefined,
      surfaceVersion: typeof data.surfaceVersion === 'number' ? data.surfaceVersion : undefined,
    };
    const answered = (state: ManagedNodeState, message?: string): ManagedNodeStatus => ({
      ...verdict(state, message),
      ...about,
    });

    if (compat.min > NODE_API_COMPAT.max || compat.max < NODE_API_COMPAT.min) {
      const older = compat.max < NODE_API_COMPAT.min ? 'the worker' : 'this server';
      return answered('incompatible', `The two DROP versions cannot work together. Upgrade ${older}.`);
    }
    if (data.role !== 'worker') {
      return answered('not-a-worker', 'That DROP does not run as a worker. Set DROP_ROLE=worker there.');
    }
    const instanceId = textOf(data.instanceId);
    if (instanceId === undefined) {
      return answered('bad-response', 'The worker reports no instance id, so it cannot be recognised. Its log says why.');
    }
    const problem = await this.tie(record, instanceId);
    return problem === null ? answered('healthy') : answered('wrong-node', problem);
  }

  /** Tie the record to the installation that answered. Null when it is the right one; else what is wrong. */
  private tie(asked: NodeRecord, instanceId: string): Promise<string | null> {
    return this.locked(async () => {
      if (instanceId === this.ownInstanceId()) return 'That is this server itself.';
      const nodes = await this.records.read();
      const twin = nodes.find(n => n.id !== asked.id && n.instanceId === instanceId);
      if (twin) return `That is the server already registered as '${twin.name}'.`;
      const record = nodes.find(n => n.id === asked.id);
      // Changed or removed while it was asked: this answer ties nothing.
      if (!record || record.address !== asked.address || record.port !== asked.port) return null;
      if (record.instanceId === null) {
        await this.records.write(nodes.map(n => (n.id === record.id ? { ...n, instanceId } : n)));
        return null;
      }
      return record.instanceId === instanceId
        ? null
        : 'Another DROP installation answers at this address. If the worker was rebuilt, remove this node and add it again.';
    });
  }

  private locked<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

let instance: NodeRegistry | null = null;

/** Bind the registry to THIS platform's root. Until then there is none: a default path could be another server's. */
export function configureNodeRegistry(dropRoot: string, options?: NodeRegistryOptions): NodeRegistry {
  instance = new NodeRegistry(nodeStoreDir(dropRoot), options);
  return instance;
}

export function getNodeRegistryOrNull(): NodeRegistry | null {
  return instance;
}

export function resetNodeRegistry(): void {
  instance = null;
}
