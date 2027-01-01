/** `/api/v1/admin/nodes` (multi-node M2): who may call it, and that no route gives a key back. */
import * as fs from 'fs/promises';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import { WG_INTERFACES } from '../../core/__testutils__/network-interfaces';
import { configureNodeRegistry, resetNodeRegistry } from '../../managers/node';
import { askNode, streamNode } from '../../managers/node/node-client';
import { createTestApiServer, teardownTestApiServer, type TestApiServer } from '../__testutils__/api-server';
import { getTestToken } from '../__testutils__/auth';
import { createApiKey, createUser } from '../middleware/auth';

const KEY = `drop_${'a1'.repeat(24)}`;
const B = { name: 'n2', address: '10.99.0.7', apiKey: KEY };

describe('/admin/nodes', () => {
  let t: TestApiServer;
  let admin: string;
  let user: string;
  let apiKey: string;

  beforeEach(async () => {
    t = await createTestApiServer({ port: 3119, tempPrefix: 'drop-admin-nodes-' });
    const dir = path.join(t.tempDir, 'data', 'drop-svc');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'encryption.key'), 'ab'.repeat(32));
    configureNodeRegistry(t.tempDir, {
      interfaces: () => WG_INTERFACES,
      ask: () =>
        Promise.resolve({
          kind: 'answer',
          statusCode: 200,
          body: { data: { role: 'worker', version: '1.9.0', apiCompat: { min: 1, max: 1 }, instanceId: 'b' } },
        }),
    });
    const boss = await createUser({ username: 'boss', role: 'admin', credential: { password: 'password123' } });
    await createUser({ username: 'ann', role: 'user', credential: { password: 'password123' } });
    admin = await getTestToken('boss', 'password123');
    user = await getTestToken('ann', 'password123');
    apiKey = (await createApiKey('ci', 'admin', undefined, undefined, boss.id)).key;
  });

  afterEach(async () => {
    resetNodeRegistry();
    await teardownTestApiServer(t);
  });

  async function call(method: string, url: string, token: string | null, body?: unknown) {
    const res = await t.hono.request(`/api/v1/admin/nodes${url}`, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    expect(text).not.toContain(KEY);
    return { status: res.status, body: JSON.parse(text) };
  }

  it('adds, lists, changes and removes a node', async () => {
    const added = await call('POST', '', admin, B);
    expect(added).toMatchObject({ status: 201, body: { data: { name: 'n2', status: { state: 'healthy', version: '1.9.0' } } } });
    const { id } = added.body.data;

    expect((await call('GET', '', admin)).body.data).toHaveLength(1);
    expect(await call('POST', '', admin, B)).toMatchObject({ status: 409, body: { error: { code: 'CONFLICT' } } });
    expect(await call('PUT', `/${id}`, admin, { name: 'berlin' })).toMatchObject({ status: 200, body: { data: { name: 'berlin' } } });
    expect(await call('PUT', `/${id}`, admin, { address: '10.99.0.8' })).toMatchObject({ status: 400 });
    expect(await call('DELETE', `/${id}`, admin)).toMatchObject({ status: 200, body: { data: { removed: 'berlin' } } });
    expect((await call('DELETE', `/${id}`, admin)).status).toBe(404);
    expect((await call('GET', '', admin)).body.data).toEqual([]);
  });

  it.each([null, [], 'text'])('answers a body that is not an object (%j) with 400', async body => {
    expect((await call('POST', '', admin, body)).status).toBe(400);
  });

  it('is for admins only, and a write needs a person', async () => {
    for (const [method, url] of [['GET', ''], ['POST', ''], ['PUT', '/x'], ['DELETE', '/x']]) {
      const body = method === 'GET' || method === 'DELETE' ? undefined : B;
      expect((await call(method, url, null, body)).status).toBe(401);
      expect((await call(method, url, user, body)).status).toBe(403);
      expect((await call(method, url, apiKey, body)).status).toBe(method === 'GET' ? 200 : 403);
    }
    expect((await call('GET', '', admin)).body.data).toEqual([]);
  });

  it('answers 503, naming the file, when the registry cannot be read', async () => {
    await fs.writeFile(path.join(t.tempDir, 'data', 'drop-svc', 'nodes.json'), '{');
    const res = await call('GET', '', admin);
    expect(res).toMatchObject({ status: 503, body: { error: { message: expect.stringContaining('nodes.json') } } });
    expect(res.body.error.message).not.toContain(t.tempDir);
  });

  describe("a worker's apps", () => {
    let worker: http.Server;
    let id: string;
    let reply: http.RequestListener;
    const asked: string[] = [];

    const json = (status: number, data: unknown): http.RequestListener => (_req, res) =>
      res.writeHead(status, { 'content-type': 'text/html' }).end(JSON.stringify({ success: status === 200, data }));

    /** The real client against a local server; only where it connects is replaced. */
    beforeEach(async () => {
      asked.length = 0;
      worker = http.createServer((req, res) => {
        if (req.url === '/api/v1/admin/node') {
          const apiCompat = { min: 1, max: 1 };
          return json(200, { role: 'worker', apiCompat, instanceId: 'b', surfaceVersion: 4 })(req, res);
        }
        asked.push(req.method === 'GET' ? (req.url ?? '') : `${req.method} ${req.url}`);
        reply(req, res);
      });
      await new Promise<void>(r => worker.listen(0, '127.0.0.1', r));
      const { port } = worker.address() as AddressInfo;
      configureNodeRegistry(t.tempDir, {
        interfaces: () => WG_INTERFACES,
        ask: (_address, _port, key, options) => askNode('127.0.0.1', port, key, options),
        openStream: (_address, _port, key, options) => streamNode('127.0.0.1', port, key, options),
      });
      id = (await call('POST', '', admin, B)).body.data.id;
    });
    afterEach(() => {
      worker.closeAllConnections();
      worker.close();
    });

    it('passes on the list, an app, its logs, its build log and its deploys', async () => {
      const app = { name: 'shop', type: 'nodejs', status: 'running' };
      reply = json(200, [app]);
      expect((await call('GET', '/apps', admin)).body.data.apps).toMatchObject([{ ...app, node: { id, name: 'n2' } }]);
      expect((await call('GET', `/${id}/deploys?app=shop`, admin)).body.data).toEqual([app]);
      reply = json(200, app);
      expect((await call('GET', `/${id}/apps/shop`, admin)).body.data).toMatchObject(app);
      reply = json(200, { logs: ['[out] hi', 7] });
      expect((await call('GET', `/${id}/logs/shop?lines=50`, admin)).body.data.logs).toEqual(['[out] hi']);
      reply = json(200, { log: 'built' });
      expect((await call('GET', `/${id}/logs/shop/build`, admin)).body.data).toEqual({ name: 'shop', log: 'built' });
      expect(asked).toEqual([
        '/api/v1/apps',
        '/api/v1/deploys?app=shop&limit=200',
        '/api/v1/apps/shop',
        '/api/v1/logs/shop?lines=50',
        '/api/v1/logs/shop/build',
      ]);
    });

    it('asks the worker nothing for a name that is not an app name', async () => {
      for (const url of ['/apps/a%2Fb', '/logs/..%2Fadmin', '/logs/a%3Fx/stream', '/deploys?app=a%26b', '/deploys']) {
        expect((await call('GET', `/${id}${url}`, admin)).status).toBe(400);
      }
      expect(asked).toEqual([]);
    });

    it('answers what the worker refuses without ever signing its own user out', async () => {
      for (const [status, expected] of [[404, 404], [401, 503], [403, 503], [429, 503], [500, 503], [302, 503]]) {
        reply = json(status, null);
        expect((await call('GET', `/${id}/apps/shop`, admin)).status).toBe(expected);
      }
      expect((await call('GET', '/nope/apps/shop', admin)).status).toBe(404);
    });

    /** Lists no app, and answers a write with `data`, keeping the body it was sent. */
    const takes = (data: unknown, status = 200): { body: string } => {
      const sent = { body: '' };
      reply = (req, res) => {
        if (req.method === 'GET') return json(200, [])(req, res);
        req.on('data', chunk => (sent.body += chunk));
        req.on('end', () => json(status, data)(req, res));
      };
      return sent;
    };

    it('passes on each action, and answers without the paths of the worker', async () => {
      takes({ acceptedAt: 'now', follow: '/api/v1/deploys/stream' });
      for (const action of ['start', 'stop', 'restart', 'redeploy', 'rollback', 'promote']) {
        const res = await call('POST', `/${id}/apps/shop/${action}`, admin);
        expect(res.status).toBe(action === 'redeploy' ? 202 : 200);
        expect(res.body.data).toEqual({ app: 'shop', action, acceptedAt: 'now' });
        expect(asked.pop()).toBe(`POST /api/v1/apps/shop/${action}`);
      }
      await call('DELETE', `/${id}/apps/shop?keepData=true`, admin);
      expect(asked.pop()).toBe('DELETE /api/v1/apps/shop?keepData=true');
      await call('DELETE', `/${id}/secrets/shop/API_KEY`, admin);
      expect(asked.pop()).toBe('DELETE /api/v1/secrets/shop/API_KEY');
    });

    it('sends a variable on, and never gives its value back', async () => {
      const sent = takes({});
      const res = await call('PUT', `/${id}/secrets/shop`, admin, { key: 'TOKEN', value: 'hunter2' });
      expect(JSON.parse(sent.body)).toEqual({ key: 'TOKEN', value: 'hunter2' });
      expect(res).toMatchObject({ status: 200, body: { data: { key: 'TOKEN' } } });
      expect(JSON.stringify(res.body)).not.toContain('hunter2');
    });

    it('streams an upload larger than the general body limit', async () => {
      const sent = takes({ app: 'shop', acceptedAt: 'now' }, 200);
      const archive = 'x'.repeat(3 * 1024 * 1024);
      const res = await t.hono.request(`/api/v1/admin/nodes/${id}/apps/shop/source`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/gzip', 'Content-Length': String(archive.length) },
        body: archive,
      });
      expect(res.status).toBe(202);
      expect(sent.body).toHaveLength(archive.length);
    });

    it('reports the refusal of an upload that the worker did not read to the end', async () => {
      reply = (req, res) => {
        if (req.method === 'GET') return json(200, [])(req, res);
        res.writeHead(409, { connection: 'close' }).end(JSON.stringify({ error: { code: 'CONFLICT', message: 'stopped' } }));
      };
      const res = await t.hono.request(`/api/v1/admin/nodes/${id}/apps/shop/source`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin}` },
        body: 'x'.repeat(8 * 1024 * 1024),
      });
      expect([res.status, ((await res.json()) as { error: { message: string } }).error.message]).toEqual([409, 'n2: stopped']);
    });

    it('reads an upload it refuses itself to the end, so that the reason reaches the sender', async () => {
      reply = json(200, [{ name: 'shop', type: 'static', status: 'running' }]);
      let sent = 0;
      const body = new ReadableStream({
        pull(controller) {
          if (sent === 20) return controller.close();
          sent++;
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
      });
      const res = await t.hono.request(`/api/v1/admin/nodes/${id}/apps/Shop/source`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${admin}` },
        body,
        duplex: 'half',
      } as RequestInit);
      expect(res.status).toBe(409);
      await new Promise(r => setTimeout(r, 200));
      expect(sent).toBe(20);
    });

    it('deploys from git by name only, and never with a push webhook', async () => {
      const sent = takes({ appName: 'shop' });
      const repoUrl = 'https://github.com/acme/shop';
      expect((await call('POST', `/${id}/git/deploy`, admin, { repoUrl })).status).toBe(400);
      const res = await call('POST', `/${id}/git/deploy`, admin, { repoUrl, name: 'shop', autoRedeploy: true, userId: 'x' });
      expect(res).toMatchObject({ status: 201, body: { data: { appName: 'shop' } } });
      expect(JSON.parse(sent.body)).toEqual({ repoUrl, name: 'shop', autoRedeploy: false });
    });

    it("sets and verifies a custom domain on the worker, and passes on its answer's known fields", async () => {
      const status = {
        domain: 'shop.example.com',
        state: 'pending',
        routed: false,
        records: [{ type: 'A', name: 'shop.example.com', value: '203.0.113.20', use: 'apex' }, { type: 'TXT' }, null],
        dns: { resolves: false, pointsHere: false },
        certificate: null,
        message: 'not yet',
      };
      const shown = { ...status, app: 'shop', records: [status.records[0]] };
      reply = json(200, { ...status, secret: 'x' });
      expect((await call('GET', `/${id}/apps/shop/domain`, admin)).body.data).toEqual(shown);

      const sent = takes({ message: 'set', status });
      const set = await call('PUT', `/${id}/apps/shop/domain`, admin, { domain: 'shop.example.com' });
      expect(set).toMatchObject({ status: 200, body: { data: { status: shown } } });
      expect(JSON.parse(sent.body)).toEqual({ domain: 'shop.example.com' });

      takes({ ...status, state: 'verified', routed: true });
      const verified = await call('POST', `/${id}/apps/shop/domain/verify`, admin);
      expect(verified.body.data).toMatchObject({ state: 'verified', routed: true });
      expect(asked.slice(-1)).toEqual(['POST /api/v1/apps/shop/domain/verify']);

      reply = json(200, { state: 'odd' });
      expect((await call('GET', `/${id}/apps/shop/domain`, admin)).status).toBe(503);
    });

    it('does not take an unusable body for the removal of a domain', async () => {
      const sent = takes({ status: { state: 'none' } });
      for (const body of [[], { domain: 7 }, 'x']) {
        expect((await call('PUT', `/${id}/apps/shop/domain`, admin, body)).status).toBe(400);
      }
      expect((await t.hono.request(`/api/v1/admin/nodes/${id}/apps/shop/domain`, {
        method: 'PUT', headers: { Authorization: `Bearer ${admin}` }, body: '{',
      })).status).toBe(400);
      expect((await call('PUT', `/${id}/apps/shop/domain`, admin, {})).status).toBe(200);
      expect(JSON.parse(sent.body)).toEqual({ domain: '' });
    });

    it('serves an app whose folder name has a dot, and deploys none under such a name', async () => {
      reply = json(200, { name: 'my.app', type: 'static', status: 'running' });
      expect(await call('GET', `/${id}/apps/my.app`, admin)).toMatchObject({ status: 200, body: { data: { name: 'my.app' } } });
      expect((await call('POST', `/${id}/apps/my.app/source`, admin, {})).status).toBe(400);
      expect((await call('GET', `/${id}/apps/my..app`, admin)).status).toBe(400);
    });

    it('lends the key of a worker to nobody while authentication is off', async () => {
      await teardownTestApiServer(t);
      t = await createTestApiServer({ port: 3121, tempPrefix: 'drop-open-nodes-', config: { enableAuth: false } });
      for (const [method, url] of [['POST', '/apps/shop/stop'], ['DELETE', '/apps/shop'], ['GET', '/apps/shop'], ['GET', '/git/tokens']]) {
        expect((await t.hono.request(`/api/v1/admin/nodes/${id}${url}`, { method })).status).toBe(403);
      }
      const list = await t.hono.request('/api/v1/admin/nodes/apps');
      expect([list.status, ((await list.json()) as { data: unknown }).data]).toEqual([200, { nodes: [], apps: [] }]);
      expect(asked).toEqual([]);
    });

    it('lets nobody but an admin change anything', async () => {
      const routes = [
        ['POST', '/apps/shop/start'],
        ['POST', '/apps/shop/source'],
        ['DELETE', '/apps/shop'],
        ['POST', '/git/deploy'],
        ['PUT', '/secrets/shop'],
        ['DELETE', '/secrets/shop/KEY'],
        ['PUT', '/apps/shop/domain'],
        ['POST', '/apps/shop/domain/verify'],
      ];
      for (const [method, url] of routes) expect((await call(method, `/${id}${url}`, user, {})).status).toBe(403);
      expect(asked).toEqual([]);
    });

    it('is for admins only', async () => {
      reply = json(200, []);
      for (const url of ['/apps', `/${id}/apps/shop`, `/${id}/logs/shop`, `/${id}/logs/shop/stream`, `/${id}/deploys?app=shop`]) {
        expect((await call('GET', url, user)).status).toBe(403);
        expect((await call('GET', url, null)).status).toBe(401);
      }
      expect(asked).toEqual([]);
    });

    it('tails the log as an event stream of its own, and hangs up on the worker when the reader leaves', async () => {
      let closed!: () => void;
      const workerSawClose = new Promise<void>(r => (closed = r));
      reply = (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.write('data: {"line":"one"}\n\n');
        res.on('close', closed);
      };
      const reader = new AbortController();
      const res = await t.hono.request(`/api/v1/admin/nodes/${id}/logs/shop/stream`, {
        headers: { Authorization: `Bearer ${admin}` },
        signal: reader.signal,
      });
      expect(res.headers.get('content-type')).toBe('text/event-stream');
      const body = res.body!.getReader();
      expect(Buffer.from((await body.read()).value!).toString()).toContain('one');

      reader.abort();
      await workerSawClose;
      await expect(body.read()).rejects.toThrow();
    });
  });
});
