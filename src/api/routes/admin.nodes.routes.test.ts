/** `/api/v1/admin/nodes` (multi-node M2): who may call it, and that no route gives a key back. */
import * as fs from 'fs/promises';
import * as path from 'path';
import { WG_INTERFACES } from '../../core/__testutils__/network-interfaces';
import { configureNodeRegistry, resetNodeRegistry } from '../../managers/node';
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
});
