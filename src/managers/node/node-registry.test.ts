import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { WG_INTERFACES } from '../../core/__testutils__/network-interfaces';
import type { InterfaceMap } from '../../core/node-interface';
import type { NodeAnswer } from './node-client';
import { NodeRegistry } from './node-registry';

const KEY = `drop_${'a1'.repeat(24)}`;
const OTHER_KEY = `drop_${'b2'.repeat(24)}`;
const B = { name: 'n2', address: '10.99.0.7', apiKey: KEY };
const ID = '0b9f6d5e-3c1a-4f7e-9a51-2d0c8e4b7a13';

const worker = (over: Record<string, unknown> = {}): NodeAnswer => ({
  kind: 'answer',
  statusCode: 200,
  body: {
    success: true,
    data: {
      role: 'worker',
      version: '1.9.0',
      isolation: 'docker',
      domainSuffix: 'n2.example',
      apiCompat: { min: 1, max: 1 },
      instanceId: ID,
      ...over,
    },
  },
});

describe('NodeRegistry', () => {
  let dir: string;
  let now: number;
  let interfaces: InterfaceMap;
  let ask: jest.Mock;
  let registry: NodeRegistry;
  const open = (): NodeRegistry =>
    new NodeRegistry(dir, { ask, now: () => now, interfaces: () => interfaces, ownInstanceId: () => 'own-id' });
  const file = (name: string): string => path.join(dir, name);

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-nodes-'));
    await fs.writeFile(file('encryption.key'), crypto.randomBytes(32).toString('hex'));
    now = Date.parse('2027-01-01T00:00:00Z');
    interfaces = WG_INTERFACES;
    ask = jest.fn().mockResolvedValue(worker());
    registry = open();
  });
  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  it('lists a node as healthy with its version, and keeps it across a restart', async () => {
    const added = await registry.add(B);

    expect(added).toMatchObject({
      name: 'n2',
      address: '10.99.0.7',
      port: 3000,
      instanceId: ID,
      keyConfigured: true,
      status: { state: 'healthy', version: '1.9.0', domainSuffix: 'n2.example' },
    });
    expect(ask).toHaveBeenCalledWith('10.99.0.7', 3000, KEY);
    expect(await open().list()).toEqual([added]);
  });

  it('never returns the key or writes it in clear', async () => {
    const added = await registry.add(B);
    const stored = await Promise.all(['nodes.json', 'node-credentials.json'].map(f => fs.readFile(file(f), 'utf8')));

    expect(JSON.stringify([added, await registry.list(), stored])).not.toContain(KEY);
    if (process.platform !== 'win32') {
      expect((await fs.stat(file('node-credentials.json'))).mode & 0o777).toBe(0o600);
    }
  });

  it.each([
    ['name', { name: 'N 2' }],
    ['name', { name: 'local' }],
    ['address', { address: 'worker.example' }],
    ['address', { address: '127.0.0.1' }],
    ['address', { address: '0.0.0.0' }],
    ['address', { address: '169.254.169.254' }],
    ['port', { port: 70000 }],
    ['port', { port: '3000' }],
    ['apiKey', { apiKey: 'short' }],
    ['apiKey', { apiKey: undefined }],
  ])('refuses a bad %s (%j) and stores nothing', async (_field, over) => {
    await expect(registry.add({ ...B, ...over })).rejects.toMatchObject({ kind: 'invalid' });
    expect(await registry.list()).toEqual([]);
    expect(ask).not.toHaveBeenCalled();
  });

  it('refuses a second node with the same name or the same address', async () => {
    await registry.add(B);
    await expect(registry.add({ ...B, address: '10.99.0.8' })).rejects.toMatchObject({ kind: 'conflict' });
    await expect(registry.add({ ...B, name: 'n3' })).rejects.toMatchObject({ kind: 'conflict' });
  });

  it.each<[string, NodeAnswer]>([
    ['unreachable', { kind: 'failed', reason: 'ECONNREFUSED' }],
    ['unauthorized', { kind: 'answer', statusCode: 401, body: {} }],
    ['unauthorized', { kind: 'answer', statusCode: 403, body: { error: { code: 'MUST_CHANGE_PASSWORD' } } }],
    ['not-a-worker', worker({ role: 'standalone' })],
    ['incompatible', worker({ apiCompat: { min: 2, max: 3 } })],
    ['bad-response', { kind: 'answer', statusCode: 200, body: '<html>' }],
    ['bad-response', { kind: 'answer', statusCode: 302, body: undefined }],
    ['bad-response', { kind: 'answer', statusCode: 200, body: { data: null } }],
    ['bad-response', worker({ instanceId: null })],
    ['wrong-node', worker({ instanceId: 'own-id' })],
  ])('reports %s, and ties the record to nothing', async (state, answer) => {
    ask.mockResolvedValue(answer);

    const node = await registry.add(B);

    expect(node.status).toMatchObject({ state, message: expect.any(String) });
    expect(node.instanceId).toBeNull();
  });

  it('reports another installation at the address as the wrong node, and keeps the first id', async () => {
    await registry.add(B);
    ask.mockResolvedValue(worker({ instanceId: 'another-installation' }));
    now += 11_000;

    expect((await registry.list())[0]).toMatchObject({ instanceId: ID, status: { state: 'wrong-node' } });
  });

  it('does not take one server for two nodes', async () => {
    await registry.add(B);
    const twin = await registry.add({ ...B, name: 'n3', address: '10.99.0.8' });

    expect(twin.status).toMatchObject({ state: 'wrong-node', message: expect.stringContaining("'n2'") });
  });

  it('sends nothing while the address is not on a tunnel', async () => {
    interfaces = { lo: WG_INTERFACES.lo };
    expect((await registry.add(B)).status.state).toBe('no-tunnel');
    expect(ask).not.toHaveBeenCalled();
  });

  it('asks a node once however often the list is read, until the answer is old', async () => {
    await registry.add(B);
    await Promise.all([registry.list(), registry.list()]);
    expect(ask).toHaveBeenCalledTimes(1);
    now += 11_000;
    await registry.list();
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('moves a node only with a key, and never sends the old key to the new address', async () => {
    const { id } = await registry.add(B);

    await expect(registry.update(id, { address: '10.99.0.8' })).rejects.toMatchObject({ kind: 'invalid' });
    await expect(registry.update(id, { port: 3001 })).rejects.toMatchObject({ kind: 'invalid' });
    expect((await registry.list())[0].address).toBe('10.99.0.7');

    const moved = await registry.update(id, { address: '10.99.0.8', apiKey: OTHER_KEY });
    expect(moved).toMatchObject({ address: '10.99.0.8', instanceId: ID, status: { state: 'healthy' } });
    expect(ask.mock.calls).toEqual([
      ['10.99.0.7', 3000, KEY],
      ['10.99.0.8', 3000, OTHER_KEY],
    ]);
  });

  it('renames without asking for the key', async () => {
    const { id } = await registry.add(B);
    expect(await registry.update(id, { name: 'berlin' })).toMatchObject({ name: 'berlin', keyConfigured: true });
  });

  it('forgets the key with the node', async () => {
    const { id } = await registry.add(B);
    await registry.remove(id);
    expect(await registry.list()).toEqual([]);
    expect(JSON.parse(await fs.readFile(file('node-credentials.json'), 'utf8'))).toEqual({ keys: {} });
    await expect(registry.remove(id)).rejects.toMatchObject({ kind: 'not-found' });
    await expect(registry.update(id, { name: 'x' })).rejects.toMatchObject({ kind: 'not-found' });
  });

  it.each(['{', '{"nodes":[{"id":1}]}', 'null'])('refuses to read or write over a damaged nodes.json (%s)', async text => {
    await registry.add(B);
    await fs.writeFile(file('nodes.json'), text);

    await expect(registry.list()).rejects.toThrow(/nodes\.json cannot be read/);
    await expect(registry.add({ ...B, name: 'n3', address: '10.99.0.8' })).rejects.toThrow(/cannot be read/);
    expect(await fs.readFile(file('nodes.json'), 'utf8')).toBe(text);
  });

  it('still lists nodes when the keys are damaged, and overwrites none', async () => {
    await registry.add(B);
    await fs.writeFile(file('node-credentials.json'), '{"keys":{"x":1}}');
    registry = open();

    expect((await registry.list())[0]).toMatchObject({
      keyConfigured: false,
      status: { state: 'no-key', message: expect.stringContaining('node-credentials.json') },
    });
    await expect(registry.add({ ...B, name: 'n3', address: '10.99.0.8' })).rejects.toThrow(/cannot be read/);
    expect(await registry.list()).toHaveLength(1);
    expect(await fs.readFile(file('node-credentials.json'), 'utf8')).toBe('{"keys":{"x":1}}');
  });

  it('asks for the key again after a restore, which brings back the nodes only', async () => {
    const { id } = await registry.add(B);
    await fs.rm(file('node-credentials.json'));
    registry = open();

    expect((await registry.list())[0]).toMatchObject({ keyConfigured: false, status: { state: 'no-key' } });
    expect(await registry.update(id, { apiKey: OTHER_KEY })).toMatchObject({ status: { state: 'healthy' } });
  });

  it('stores nothing without an encryption key', async () => {
    await fs.rm(file('encryption.key'));
    await expect(registry.add(B)).rejects.toThrow(/encryption key/);
    expect(await registry.list()).toEqual([]);
  });
});
