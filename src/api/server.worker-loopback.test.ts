/**
 * A worker's loopback door, on real sockets (multi-node M1).
 *
 * Caddy runs on the same host and dials the API on loopback, so on a worker a
 * request it forwarded is told from a local caller by the forwarding headers it
 * adds, and gets only the private surface. A local caller, and every caller on
 * a standalone node, still reaches the whole app.
 *
 * The exact-set tests ask for every route the app registers by its literal
 * path. The private door is stood in as in `server.private-listener.test.ts`:
 * `::1` where IPv6 loopback exists, else `127.0.0.2`; with neither, its test is
 * reported as skipped, not passed.
 */
import * as fs from 'fs/promises';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { createTestApiServer, teardownTestApiServer, type TestApiServer } from './__testutils__/api-server';
import { gateVerdict } from './__testutils__/gate-verdict';
import { PRIVATE_SURFACE_PATHS } from './private-surface';
import type { ApiListenConfig } from './server';
import { WorkerNode } from '../core/worker-node';
import type { AppRuntime } from '../managers/runtime';
import { freePort } from '../utils/__testutils__/free-port';

// Health counts the runtime's apps: the real one opens a PM2 connection nothing here closes.
const runtimes: typeof import('../managers/runtime') = require('../managers/runtime');

function pickStandIn(): string | null {
  const addresses = Object.values(os.networkInterfaces()).flatMap(entries => (entries ?? []).map(e => e.address));
  if (addresses.includes('::1')) return '::1';
  if (process.platform !== 'darwin') return '127.0.0.2';
  return null;
}

const STAND_IN = pickStandIn();
const itNet = STAND_IN ? it : it.skip;
const LOOPBACK = '127.0.0.1';
const DOOR_REFUSAL = { success: false, error: { code: 'NOT_FOUND', message: 'Not found' } };
const FORWARDED = { 'X-Forwarded-For': '203.0.113.7' };
const SWEEP_TIMEOUT_MS = 120_000;

interface RouteRequest {
  method: string;
  path: string;
}

describe('the worker loopback door', () => {
  let t: TestApiServer | undefined;
  let dashboardDir: string;
  let logs: string[];

  beforeEach(async () => {
    dashboardDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-loopback-door-dashboard-'));
    await fs.writeFile(path.join(dashboardDir, 'index.html'), '<html><body>DASHBOARD-SHELL</body></html>', 'utf-8');
    logs = [];
    jest.spyOn(runtimes, 'getAppRuntime').mockReturnValue({ countManaged: async () => 0 } as unknown as AppRuntime);
  });

  afterEach(async () => {
    if (t) await teardownTestApiServer(t);
    t = undefined;
    jest.restoreAllMocks();
    await fs.rm(dashboardDir, { recursive: true, force: true });
  });

  function workerListen(privateHosts: string[] = []): ApiListenConfig {
    return {
      role: 'worker',
      loopbackHosts: [LOOPBACK],
      privateListener: {
        hosts: privateHosts,
        gate: () => gateVerdict([], ['127.0.0.0/8', '::1/128']),
        log: (_level, message) => logs.push(message),
      },
    };
  }

  /** A started server with auth on and a dashboard to serve, so every kind of route is registered. */
  async function start(listen: ApiListenConfig): Promise<number> {
    const port = await freePort(LOOPBACK);
    t = await createTestApiServer({
      port,
      tempPrefix: 'drop-loopback-door-',
      config: { listen, dashboardPath: dashboardDir, isolation: 'docker' },
    });
    jest.spyOn(console, 'error').mockImplementation();
    await t.server.start();
    await t.server.reevaluate();
    return port;
  }

  function urlOf(host: string, port: number, requestPath: string): string {
    return `http://${host.includes(':') ? `[${host}]` : host}:${port}${requestPath}`;
  }

  /** Every route and middleware the app registers, once each, by its literal path. */
  function registeredRoutes(): RouteRequest[] {
    const seen = new Map<string, RouteRequest>();
    for (const route of t!.hono.routes) {
      const method = route.method === 'ALL' ? 'GET' : route.method;
      seen.set(`${method} ${route.path}`, { method, path: route.path });
    }
    return [...seen.values()];
  }

  /** Whether the door answered: its 404, with its body. The app's own 404 names the route. */
  async function refusedByDoor(response: Response): Promise<boolean> {
    if (response.status !== 404) return false;
    const body = await response.text();
    return body === JSON.stringify(DOOR_REFUSAL);
  }

  /** Ask for every registered route and return the ones the door let through. */
  async function admitted(host: string, port: number, headers: Record<string, string>): Promise<string[]> {
    const passed: string[] = [];
    for (const { method, path: routePath } of registeredRoutes()) {
      const response = await fetch(urlOf(host, port, routePath), {
        method,
        headers,
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });
      if (!(await refusedByDoor(response))) passed.push(`${method} ${routePath}`);
      // A stream is not read to its end.
      await response.body?.cancel().catch(() => undefined);
    }
    return passed.sort();
  }

  /** The registered routes the private surface names: all a network caller may reach. */
  function privateSurfaceRoutes(): string[] {
    return registeredRoutes()
      .filter(route => route.method === 'GET' && PRIVATE_SURFACE_PATHS.includes(route.path))
      .map(route => `${route.method} ${route.path}`)
      .sort();
  }

  /** Send the bytes as written and resolve to the status and body that came back. */
  async function raw(port: number, head: string): Promise<{ status: number; body: string }> {
    const socket = net.connect({ host: LOOPBACK, port });
    socket.setEncoding('utf8');
    let received = '';
    socket.on('data', chunk => (received += chunk));
    socket.on('error', () => undefined);
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
    socket.on('connect', () => socket.write(`${head}\r\n\r\n`));
    await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 2_000).unref())]);
    socket.destroy();
    const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(received)?.[1] ?? 0);
    return { status, body: received.split('\r\n\r\n').slice(1).join('\r\n\r\n') };
  }

  it('the app registers the routes Caddy forwards to, so the sweeps below cover them', async () => {
    await start(workerListen());
    const paths = registeredRoutes().map(route => route.path);

    expect(paths.length).toBeGreaterThan(150);
    for (const prefix of [
      '/dashboard',
      '/api/v1/auth/login',
      '/api/v1/webhooks/',
      '/api/v1/git/',
      '/api/v1/mcp-gateway/verify',
      '/api/v1/app-access/',
      '/api/v1/mcp',
      '/.well-known/oauth-authorization-server',
    ]) {
      expect(paths.some(p => p.startsWith(prefix))).toBe(true);
    }
  });

  it(
    'gives a forwarded request the 404 on every registered route except the private surface',
    async () => {
      const port = await start(workerListen());

      const passed = await admitted(LOOPBACK, port, FORWARDED);

      expect(passed).toEqual(privateSurfaceRoutes());
      expect(passed).toContain('GET /api/v1/health');
      const refused = registeredRoutes().length - passed.length;
      expect(t!.server.getRefusalCounts().loopback).toEqual({ requests: refused, connections: 0 });
    },
    SWEEP_TIMEOUT_MS
  );

  itNet(
    'the private door admits the same routes, and no others',
    async () => {
      const port = await start(workerListen([STAND_IN!]));
      expect(t!.server.getPrivateListenerStatus()!.state).toBe('open');

      expect(await admitted(STAND_IN!, port, {})).toEqual(privateSurfaceRoutes());
    },
    SWEEP_TIMEOUT_MS
  );

  it(
    'a local request with no forwarding header reaches every registered route',
    async () => {
      const port = await start(workerListen());

      const passed = await admitted(LOOPBACK, port, {});

      expect(passed).toHaveLength(registeredRoutes().length);
      expect(t!.server.getRefusalCounts().loopback).toEqual({ requests: 0, connections: 0 });
    },
    SWEEP_TIMEOUT_MS
  );

  it(
    'a standalone node is unchanged: a forwarded request reaches every registered route',
    async () => {
      const port = await start({ role: 'standalone', hosts: [LOOPBACK] });
      const everyForwardingHeader = { ...FORWARDED, 'X-Forwarded-Host': 'drop.example', Forwarded: 'for=203.0.113.7' };

      // The dashboard and an authenticated route answer as themselves.
      const dashboard = await fetch(urlOf(LOOPBACK, port, '/dashboard'), { headers: everyForwardingHeader });
      expect(await dashboard.text()).toContain('DASHBOARD-SHELL');
      expect((await fetch(urlOf(LOOPBACK, port, '/api/v1/apps'), { headers: everyForwardingHeader })).status).toBe(401);

      const passed = await admitted(LOOPBACK, port, everyForwardingHeader);

      expect(passed).toHaveLength(registeredRoutes().length);
      expect(t!.server.getRefusalCounts()).toEqual({});
    },
    SWEEP_TIMEOUT_MS
  );

  describe('what counts as forwarded, as the bytes arrive', () => {
    const GET_APPS = 'GET /api/v1/apps HTTP/1.1\r\nHost: x\r\nConnection: close';

    it('a request with none of the headers reaches the app', async () => {
      const port = await start(workerListen());
      const { status } = await raw(port, GET_APPS);
      expect(status).toBe(401);
      expect(t!.server.getRefusalCounts().loopback!.requests).toBe(0);
    });

    it.each([
      ['X-Forwarded-For', 'X-Forwarded-For: 203.0.113.7'],
      ['X-Forwarded-Host', 'X-Forwarded-Host: drop.example'],
      ['Forwarded', 'Forwarded: for=203.0.113.7'],
      ['an empty X-Forwarded-For', 'X-Forwarded-For:'],
      ['an empty X-Forwarded-Host, as Caddy sends for a request with no Host', 'X-Forwarded-Host:'],
      ['an empty Forwarded', 'Forwarded: '],
      ['a value of whitespace only', 'X-Forwarded-For: \t '],
      ['odd casing', 'x-FORWARDED-for: 203.0.113.7'],
      ['odd casing of Forwarded', 'fOrWaRdEd: for=203.0.113.7'],
      ['the header sent twice', 'X-Forwarded-For: 1.1.1.1\r\nX-Forwarded-For: 2.2.2.2'],
      ['the header sent twice, once empty', 'X-Forwarded-Host:\r\nX-Forwarded-Host: drop.example'],
      ['the header named in Connection', 'X-Forwarded-For: 203.0.113.7\r\nConnection: X-Forwarded-For'],
      ['a value that is not an address', 'X-Forwarded-For: unknown, ;;'],
    ])('%s gets the 404', async (_label, headerLines) => {
      const port = await start(workerListen());

      const { status, body } = await raw(port, `${GET_APPS}\r\n${headerLines}`);

      expect(status).toBe(404);
      expect(JSON.parse(body)).toEqual(DOOR_REFUSAL);
      expect(t!.server.getRefusalCounts().loopback).toEqual({ requests: 1, connections: 0 });
    });

    it('a forwarded request still reads health, by GET and HEAD only', async () => {
      const port = await start(workerListen());
      const health = urlOf(LOOPBACK, port, '/api/v1/health');

      expect((await fetch(health, { headers: FORWARDED })).status).toBe(200);
      expect((await fetch(health, { method: 'HEAD', headers: FORWARDED })).status).toBe(200);
      expect((await fetch(health, { method: 'POST', headers: FORWARDED })).status).toBe(404);
      expect((await fetch(`${health}/live`, { headers: FORWARDED })).status).toBe(404);
    });
  });

  it('counts its refusals apart from those of the private door, logs them, and the node reports them as `loopback`', async () => {
    const settings = { apiHosts: [LOOPBACK], apiPort: 3000, isolation: 'docker' as const, enableApiAuth: true, allowSignup: false };
    const node = new WorkerNode(settings, {}, { DROP_ROLE: 'worker' }, () => ({ configs: [], unreadableFiles: [] }));
    const port = await start(node.listenConfig((_level, message) => logs.push(message)));

    await fetch(urlOf(LOOPBACK, port, '/api/v1/apps'), { headers: FORWARDED });
    await fetch(urlOf(LOOPBACK, port, '/api/v1/apps'), { headers: FORWARDED });
    await fetch(urlOf(LOOPBACK, port, '/dashboard'), { headers: FORWARDED });

    const counts = t!.server.getRefusalCounts();
    expect(counts).toEqual({
      private: { requests: 0, connections: 0 },
      loopback: { requests: 3, connections: 0 },
    });
    expect(node.status(t!.server.getPrivateListenerStatus(), counts).privateListener.refused).toEqual(counts);
    expect(logs.filter(line => line.startsWith('Worker loopback door refused'))).toEqual([
      'Worker loopback door refused GET "/api/v1/apps" from "127.0.0.1"',
      'Worker loopback door refused GET "/dashboard" from "127.0.0.1"',
    ]);
  });
});
