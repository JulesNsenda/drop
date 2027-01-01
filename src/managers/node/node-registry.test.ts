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

  it('sends no key to an address it was not entered for, as after a restore of an older list', async () => {
    const { id } = await registry.add(B);
    const older = await fs.readFile(file('nodes.json'), 'utf8');
    await registry.update(id, { address: '10.99.0.8', apiKey: OTHER_KEY });
    await fs.writeFile(file('nodes.json'), older);
    ask.mockClear();

    expect((await open().list())[0]).toMatchObject({ address: '10.99.0.7', status: { state: 'no-key' } });
    expect(ask).not.toHaveBeenCalled();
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

  describe('reading apps', () => {
    const data = (body: unknown, statusCode = 200): NodeAnswer => ({ kind: 'answer', statusCode, body: { success: true, data: body } });
    const APP = { name: 'shop', type: 'nodejs', status: 'running', url: 'https://shop.n2.example' };
    /** Answers the status as a current worker, and everything else with `reply`. */
    const serve = (reply: NodeAnswer, surfaceVersion = 2): void => {
      ask.mockImplementation((_a, _p, _k, options?: { path: string }) =>
        Promise.resolve(options ? reply : worker({ surfaceVersion }))
      );
    };

    it('lists the apps of a node under its name, and asks it once for viewers that come together', async () => {
      serve(data([APP]));
      const { id } = await registry.add(B);
      ask.mockClear();

      const [first, second] = await Promise.all([registry.apps(), registry.apps()]);

      expect(first).toEqual(second);
      expect(first.nodes).toEqual([{ id, name: 'n2', state: 'healthy' }]);
      expect(first.apps).toMatchObject([{ ...APP, node: { id, name: 'n2' } }]);
      expect(ask).toHaveBeenCalledTimes(1);
      now += 3_001;
      await registry.apps();
      expect(ask).toHaveBeenCalledTimes(2);
    });

    it('keeps one node that does not answer out of the way of the others', async () => {
      serve(data([APP]));
      await registry.add(B);
      await registry.add({ ...B, name: 'n3', address: '10.99.0.8' });
      const both = ask.getMockImplementation()!;
      ask.mockImplementation((address, ...rest) =>
        address === '10.99.0.8' ? Promise.resolve({ kind: 'failed', reason: 'ECONNREFUSED' }) : both(address, ...rest)
      );
      now += 11_000;

      const list = await registry.apps();

      expect(list.apps.map(a => a.node.name)).toEqual(['n2']);
      expect(list.nodes).toMatchObject([
        { name: 'n2', state: 'healthy' },
        { name: 'n3', state: 'unreachable', message: expect.stringContaining('ECONNREFUSED') },
      ]);
    });

    it('asks for the status again once a read got no answer', async () => {
      serve({ kind: 'failed', reason: 'ECONNRESET' });
      await registry.add(B);
      expect((await registry.apps()).nodes[0].state).toBe('unreachable');
      ask.mockResolvedValue({ kind: 'failed', reason: 'ECONNREFUSED' });
      expect((await registry.list())[0].status.state).toBe('unreachable');
    });

    it('reads nothing from a worker that is too old, not the registered one, or off the tunnel', async () => {
      serve(data([APP]), 1);
      const { id } = await registry.add(B);
      const reads = () => ask.mock.calls.filter(call => call[3] !== undefined);

      await expect(registry.read(id, '/api/v1/apps')).rejects.toMatchObject({ state: 'incompatible' });
      now += 11_000;
      ask.mockResolvedValue(worker({ instanceId: 'another', surfaceVersion: 2 }));
      await expect(registry.read(id, '/api/v1/apps')).rejects.toMatchObject({ state: 'wrong-node' });
      now += 11_000;
      serve(data([APP]));
      await registry.list();
      interfaces = { lo: WG_INTERFACES.lo };
      // The status is still the cached healthy one: the tunnel is looked at again for this request.
      await expect(registry.read(id, '/api/v1/apps')).rejects.toMatchObject({ state: 'no-tunnel' });
      expect(reads()).toEqual([]);
    });

    it('shows nothing of an app but known fields, and no link that is not http(s)', async () => {
      serve(data([{ ...APP, url: 'javascript:alert(1)', error: { a: 1 }, path: '/srv', secret: 'x' }, { name: '../x' }, null]));
      await registry.add(B);

      const { apps } = await registry.apps();

      expect(apps).toHaveLength(1);
      expect(JSON.parse(JSON.stringify(apps[0]))).toEqual({
        node: expect.anything(),
        name: 'shop',
        type: 'nodejs',
        status: 'running',
        gitBacked: false,
      });
    });
  });

  describe('changing apps', () => {
    const START = { method: 'POST' as const, path: '/api/v1/apps/shop/start' };
    /** Workers by address, each with the apps it lists; `reply` answers every write. */
    const serve = (apps: Record<string, (string | { name: string; group: string })[]>, reply: () => Promise<NodeAnswer> = () => Promise.resolve(ok)): void => {
      ask.mockImplementation((address, _p, _k, options?: { method?: string }) => {
        if (!options) return Promise.resolve(worker({ surfaceVersion: 3, instanceId: address }));
        if (options.method) return reply();
        const data = apps[address].map(app => ({ ...(typeof app === 'string' ? { name: app } : app), type: 'nodejs', status: 'running' }));
        return Promise.resolve({ kind: 'answer', statusCode: 200, body: { data } });
      });
    };
    const ok: NodeAnswer = { kind: 'answer', statusCode: 200, body: { data: { done: true } } };
    const no = (): boolean => false;

    it('passes on a refusal in the words of the worker, and marks nothing as down', async () => {
      const body = { error: { code: 'CONFLICT', message: 'busy' } };
      serve({ '10.99.0.7': [] }, () => Promise.resolve({ kind: 'answer', statusCode: 409, body }));
      const { id } = await registry.add(B);

      await expect(registry.write(id, START)).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT', message: 'n2: busy' });
      expect((await registry.list())[0].status.state).toBe('healthy');
    });

    it('says that the outcome is unknown when no answer came back', async () => {
      serve({ '10.99.0.7': [] }, () => Promise.resolve({ kind: 'failed', reason: 'ECONNRESET' }));
      const { id } = await registry.add(B);

      await expect(registry.write(id, START)).rejects.toThrow(/not known whether this took effect/);
    });

    it('sends no write to a worker that only offers reads', async () => {
      ask.mockResolvedValue(worker({ surfaceVersion: 2 }));
      const { id } = await registry.add(B);
      ask.mockClear();

      await expect(registry.write(id, START)).rejects.toMatchObject({ state: 'incompatible' });
      expect(ask).not.toHaveBeenCalled();
    });

    it('manages no domain on a worker that does not offer it yet, and says so', async () => {
      ask.mockResolvedValue(worker({ surfaceVersion: 3 }));
      const { id } = await registry.add(B);
      await expect(registry.read(id, '/api/v1/apps/shop/domain', 4)).rejects.toThrow(/too old to have custom domains/);
      await expect(registry.write(id, { ...START, since: 4 })).rejects.toThrow(/too old to have custom domains/);
    });

    it('lists the public addresses a worker reports, and nothing that is not one', async () => {
      ask.mockResolvedValue(worker({ publicAddresses: ['203.0.113.20', '<b>', 7] }));
      await registry.add(B);
      expect((await registry.list())[0].status.publicAddresses).toEqual(['203.0.113.20']);
    });

    it('places a new name once across all servers, and lets an app be deployed again where it is', async () => {
      const apps: Record<string, string[]> = { '10.99.0.7': ['shop'], '10.99.0.8': [] };
      serve(apps);
      const { id } = await registry.add(B);
      const { id: other } = await registry.add({ ...B, name: 'n3', address: '10.99.0.8' });
      const run = jest.fn().mockResolvedValue('ran');

      await expect(registry.place(id, 'shop', no, run)).resolves.toBe('ran');
      await expect(registry.place(other, 'shop', no, run)).rejects.toThrow("already exists on n2");
      await expect(registry.place(other, 'blog', name => name === 'blog', run)).rejects.toThrow('already exists on this server');
      expect(run).toHaveBeenCalledTimes(1);

      // n2 goes away: what it listed last still counts.
      apps['10.99.0.7'] = [];
      const up = ask.getMockImplementation()!;
      ask.mockImplementation((address, ...rest) =>
        address === '10.99.0.7' ? Promise.resolve({ kind: 'failed', reason: 'ETIMEDOUT' }) : up(address, ...rest)
      );
      now += 11_000;
      await expect(registry.place(other, 'shop', no, run)).rejects.toThrow('already exists on n2');
    });

    it('takes a name in another case, and the name of a monorepo, as the same name', async () => {
      serve({ '10.99.0.7': ['shop', 'my.app', { name: 'web', group: 'suite' }], '10.99.0.8': [] });
      const { id } = await registry.add(B);
      const { id: other } = await registry.add({ ...B, name: 'n3', address: '10.99.0.8' });
      const run = jest.fn().mockResolvedValue('ran');

      for (const name of ['Shop', 'suite', 'My.App']) {
        await expect(registry.place(other, name, no, run)).rejects.toThrow('already exists on n2');
      }
      await expect(registry.place(id, 'Shop', no, run)).rejects.toThrow('already exists on n2');
      expect(run).not.toHaveBeenCalled();
      await expect(registry.place(id, 'suite', no, run)).resolves.toBe('ran');
    });

    it('holds a new name while its first deploy runs', async () => {
      serve({ '10.99.0.7': [] });
      const { id } = await registry.add(B);
      let end!: () => void;
      const first = registry.place(id, 'new', no, () => new Promise<void>(r => (end = r)));
      await new Promise(r => setTimeout(r, 50));

      await expect(registry.place(id, 'New', no, jest.fn())).rejects.toMatchObject({ kind: 'conflict' });
      end();
      await first;
      await expect(registry.place(id, 'new', no, () => Promise.resolve(1))).resolves.toBe(1);
    });
  });
});
