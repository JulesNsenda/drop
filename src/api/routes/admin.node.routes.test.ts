/**
 * GET /api/v1/admin/node (multi-node M1): the whole body on a standalone node
 * and on a worker with its door open and closed, the admin floor, and that a
 * read changes nothing.
 *
 * The body comes from a real `WorkerNode`, the real composition and a real
 * `ApiServer`, wired the way the platform's `nodeStatus()` wires them (that
 * wiring itself is pinned in `core/platform.node-role.test.ts`).
 *
 * As in `core/platform.private-door.test.ts`, the tunnel is stood in by
 * `127.0.0.2/31` on a stubbed `wg0`, with 127.0.0.3 as the peer inside it. macOS
 * binds only 127.0.0.1, so there the open-door tests are reported as skipped.
 */
import * as http from 'http';
import type * as OsModule from 'os';

// `WorkerNode` reads `os.networkInterfaces()` through the real module, so spy on that.
const realOs: typeof OsModule = require('os');

import { createApiKey, createUser } from '../middleware/auth';
import { getTestToken } from '../__testutils__/auth';
import { createTestApiServer, teardownTestApiServer, type TestApiServer } from '../__testutils__/api-server';
import { makePlatformOpsStub } from '../__testutils__/platform-ops';
import type { NodeStatus } from '../node-wire.types';
import { resetPlatformOps, setPlatformOps } from '../platform-ops';
import { PRIVATE_SURFACE_VERSION } from '../private-surface';
import { iface } from '../../core/__testutils__/network-interfaces';
import { describeNode } from '../../core/node-description';
import { WorkerNode, type WorkerNodeSettings } from '../../core/worker-node';
import { freePort } from '../../utils/__testutils__/free-port';
import { getPlatformVersion } from '../../utils/version';

const itNet = process.platform === 'darwin' ? it.skip : it;

const NODE_URL = '/api/v1/admin/node';
const TUNNEL = '127.0.0.2';
const PEER = '127.0.0.3';
const INSTANCE_ID = '0b9f6d5e-3c1a-4f7e-9a51-2d0c8e4b7a13';
const WORKER = { DROP_ROLE: 'worker' };

describe('GET /admin/node', () => {
  let t: TestApiServer;
  let port: number;
  /** Held by reference by the node, as the platform's config is: a test changes it to change what the node sees. */
  let settings: WorkerNodeSettings;
  let adminToken: string;
  let adminApiKey: string;

  /** A node of the role `env` gives it, behind a real API server that is not listening yet. */
  async function serve(env: NodeJS.ProcessEnv, overrides?: Partial<WorkerNodeSettings>): Promise<void> {
    port = await freePort();
    settings = {
      apiHosts: env.DROP_ROLE ? ['127.0.0.1', TUNNEL] : ['127.0.0.1'],
      apiPort: port,
      isolation: 'docker',
      enableApiAuth: true,
      allowSignup: false,
      ...overrides,
    };
    const node = new WorkerNode(settings, {}, env, () => ({ configs: [], unreadableFiles: [] }));
    t = await createTestApiServer({ port, tempPrefix: 'drop-admin-node-', config: { listen: node.listenConfig() } });
    jest.spyOn(realOs, 'networkInterfaces').mockReturnValue({
      lo: [iface('127.0.0.1', 'IPv4', { cidr: '127.0.0.1/8', internal: true })],
      wg0: [iface(TUNNEL, 'IPv4', { cidr: `${TUNNEL}/31` })],
    });
    setPlatformOps(
      makePlatformOpsStub({
        nodeStatus: () =>
          describeNode(node.status(t.server.getPrivateListenerStatus(), t.server.getRefusalCounts()), {
            isolation: settings.isolation,
            domainSuffix: 'drop.example',
            publicAddresses: [],
            instanceId: INSTANCE_ID,
          }),
      })
    );

    const admin = await createUser({ username: 'boss', role: 'admin', credential: { password: 'password123' } });
    adminToken = await getTestToken('boss', 'password123');
    adminApiKey = (await createApiKey('control-plane', 'admin', undefined, undefined, admin.id)).key;
  }

  /** Listen, and run the private door's first check, as the platform does after wiring its ops. */
  async function listen(): Promise<void> {
    await t.server.start();
    await t.server.reevaluate();
  }

  const get = (headers: Record<string, string> = { Authorization: `Bearer ${adminToken}` }): Promise<Response> =>
    Promise.resolve(t.hono.request(NODE_URL, { headers }));

  async function read(): Promise<NodeStatus> {
    const res = await get();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; data: NodeStatus };
    expect(Object.keys(body)).toEqual(['success', 'data']);
    return body.data;
  }

  /** One request to the private door, from the peer inside the tunnel's subnet. */
  function viaTunnel(path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      // No agent: a kept-alive socket would outlive the test.
      const req = http.request({ host: TUNNEL, port, path, localAddress: PEER, headers, agent: false }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  /** Everything but the door, which each case states for itself. */
  const installation = (role: NodeStatus['role'], isolation: NodeStatus['isolation'] = 'docker'): object => ({
    role,
    roleKnown: true,
    version: getPlatformVersion(),
    isolation,
    domainSuffix: 'drop.example',
    publicAddresses: expect.any(Array),
    apiCompat: { min: 1, max: 1 },
    surfaceVersion: PRIVATE_SURFACE_VERSION,
    instanceId: INSTANCE_ID,
    time: expect.any(String),
  });

  afterEach(async () => {
    await teardownTestApiServer(t);
  });

  describe('the body', () => {
    it('describes a standalone node, which has no private listener', async () => {
      await serve({});
      const before = Date.now();

      const node = await read();

      expect(node).toEqual({
        ...installation('standalone'),
        privateListener: {
          state: 'n/a',
          configured: [],
          addresses: [],
          violations: [],
          lastCheck: null,
          bindErrors: [],
        },
        refused: {},
      });
      expect(node.version).toMatch(/^\d+\.\d+\.\d+/);
      expect(node.time).toBe(new Date(node.time).toISOString());
      expect(Date.parse(node.time)).toBeGreaterThanOrEqual(before);
      expect(Date.parse(node.time)).toBeLessThanOrEqual(Date.now());
    });

    itNet('describes a worker whose door is open', async () => {
      await serve(WORKER);
      await listen();

      expect(await read()).toEqual({
        ...installation('worker'),
        privateListener: {
          state: 'open',
          configured: [TUNNEL],
          addresses: [TUNNEL],
          violations: [],
          lastCheck: { violations: [] },
          bindErrors: [],
        },
        refused: { private: { requests: 0, connections: 0 }, loopback: { requests: 0, connections: 0 } },
      });
    });

    it('describes a worker whose door is closed, and says why', async () => {
      await serve(WORKER, { isolation: 'none' });
      await listen();

      const node = await read();

      expect(node).toEqual({
        ...installation('worker', 'none'),
        privateListener: {
          state: 'closed',
          configured: [TUNNEL],
          addresses: [],
          violations: [expect.stringMatching(/isolation: docker/)],
          lastCheck: { violations: [expect.stringMatching(/isolation: docker/)] },
          bindErrors: [],
        },
        refused: { private: { requests: 0, connections: 0 }, loopback: { requests: 0, connections: 0 } },
      });
      expect(node.privateListener.lastCheck!.violations).toEqual(node.privateListener.violations);
    });

    it('reports an unrecognised DROP_ROLE as a worker of unknown role, with its door closed', async () => {
      await serve({ DROP_ROLE: 'wroker' });
      await listen();

      const node = await read();

      expect(node).toMatchObject({ role: 'worker', roleKnown: false, privateListener: { state: 'closed' } });
      expect(node.privateListener.violations).toEqual([expect.stringMatching(/DROP_ROLE='wroker'/)]);
    });

    it('holds nothing but the documented fields', async () => {
      await serve(WORKER, { isolation: 'none' });
      await listen();

      const node = await read();

      expect(Object.keys(node).sort()).toEqual([
        'apiCompat',
        'domainSuffix',
        'instanceId',
        'isolation',
        'privateListener',
        'publicAddresses',
        'refused',
        'role',
        'roleKnown',
        'surfaceVersion',
        'time',
        'version',
      ]);
      expect(Object.keys(node.privateListener).sort()).toEqual([
        'addresses',
        'bindErrors',
        'configured',
        'lastCheck',
        'state',
        'violations',
      ]);
      // The server's state directory, its credentials file included, is under here.
      expect(JSON.stringify(node)).not.toContain(t.tempDir);
    });
  });

  describe('a read changes nothing', () => {
    it('shows a cleared violation at once, and leaves the door for its own next check', async () => {
      await serve(WORKER, { isolation: 'none' });
      await listen();
      const acted = t.server.getPrivateListenerStatus();
      settings.isolation = 'docker';

      const first = await read();
      const second = await read();

      for (const node of [first, second]) {
        expect(node.privateListener).toMatchObject({
          state: 'closed',
          addresses: [],
          violations: [],
          lastCheck: { violations: [expect.stringMatching(/isolation: docker/)] },
        });
      }
      expect(t.server.getPrivateListenerStatus()).toEqual(acted);
    });

    itNet('shows a new violation at once, and does not close the door itself', async () => {
      await serve(WORKER);
      await listen();
      settings.allowSignup = true;

      const node = await read();

      expect(node.privateListener).toMatchObject({
        state: 'open',
        addresses: [TUNNEL],
        violations: [expect.stringMatching(/signup/i)],
        lastCheck: { violations: [] },
      });
      expect((await viaTunnel('/api/v1/health')).status).toBe(200);
    });
  });

  describe('who may read it', () => {
    beforeEach(async () => {
      await serve({});
    });

    it('answers an admin session and an admin API key', async () => {
      expect((await get()).status).toBe(200);
      expect((await get({ 'X-API-Key': adminApiKey })).status).toBe(200);
    });

    it('answers 401 without a credential, and to one that is not valid', async () => {
      expect((await get({})).status).toBe(401);
      expect((await get({ Authorization: 'Bearer not-a-token' })).status).toBe(401);
      expect((await get({ 'X-API-Key': 'drop_not-a-key' })).status).toBe(401);
    });

    it.each(['user', 'readonly'] as const)('answers 403 to a %s, by session and by API key', async role => {
      const user = await createUser({ username: 'someone', role, credential: { password: 'password123' } });
      const token = await getTestToken('someone', 'password123');
      const apiKey = (await createApiKey('own-key', role, undefined, undefined, user.id)).key;

      const credentials: Array<Record<string, string>> = [{ Authorization: `Bearer ${token}` }, { 'X-API-Key': apiKey }];
      for (const headers of credentials) {
        const res = await get(headers);
        expect(res.status).toBe(403);
        expect(JSON.stringify(await res.json())).not.toContain(INSTANCE_ID);
      }
    });

    it('answers HEAD, which the private door admits too, with no body', async () => {
      const res = await t.hono.request(NODE_URL, { method: 'HEAD', headers: { 'X-API-Key': adminApiKey } });

      expect(res.status).toBe(200);
      expect(await res.text()).toBe('');
    });

    it('answers 503 while no platform is wired', async () => {
      resetPlatformOps();

      expect((await get()).status).toBe(503);
    });
  });

  describe('through the private door', () => {
    beforeEach(async () => {
      await serve(WORKER);
      await listen();
    });

    itNet('answers a peer that holds an admin API key', async () => {
      const res = await viaTunnel(NODE_URL, { 'X-API-Key': adminApiKey });

      expect(res.status).toBe(200);
      expect((JSON.parse(res.body) as { data: NodeStatus }).data).toMatchObject({
        role: 'worker',
        instanceId: INSTANCE_ID,
        privateListener: { state: 'open', violations: [] },
      });
    });

    itNet('keeps the admin floor: a peer without a credential gets 401, and one that is not an admin 403', async () => {
      const user = await createUser({ username: 'someone', role: 'user', credential: { password: 'password123' } });
      const userKey = (await createApiKey('own-key', 'user', undefined, undefined, user.id)).key;

      expect((await viaTunnel(NODE_URL)).status).toBe(401);
      expect((await viaTunnel(NODE_URL, { 'X-API-Key': userKey })).status).toBe(403);
    });

    itNet('counts what the door turned away, and not what it let through', async () => {
      expect((await viaTunnel('/api/v1/admin/settings', { 'X-API-Key': adminApiKey })).status).toBe(404);
      await viaTunnel(NODE_URL, { 'X-API-Key': adminApiKey });

      expect((await read()).refused).toEqual({ private: { requests: 1, connections: 0 }, loopback: { requests: 0, connections: 0 } });
    });
  });
});
