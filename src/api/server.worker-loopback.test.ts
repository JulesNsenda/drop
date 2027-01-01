/**
 * A worker's loopback door, on real sockets (multi-node M1).
 *
 * Caddy runs on the same host and dials the API on loopback, so on a worker a
 * request it forwarded is told from a local caller by the forwarding headers it
 * adds and by the public `Host` it passes on, and gets only the forwarded
 * surface. A local caller, and every caller on a standalone node, still reaches
 * the whole app.
 *
 * The exact-set tests ask for every route the app registers by its literal
 * path. The private door is stood in as in `server.private-listener.test.ts`:
 * `::1` where IPv6 loopback exists, else `127.0.0.2`; with neither, its test is
 * reported as skipped, not passed.
 */
import * as fs from 'fs/promises';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { serve } from '@hono/node-server';
import { createTestApiServer, teardownTestApiServer, type TestApiServer } from './__testutils__/api-server';
import { gateVerdict } from './__testutils__/gate-verdict';
import { FORWARDED_SURFACE_PATHS, PRIVATE_SURFACE_PATHS, PRIVATE_SURFACE_WRITES } from './private-surface';
import type { ApiListenConfig } from './server';
import { WorkerNode } from '../core/worker-node';
import type { AppRuntime } from '../managers/runtime';
import { freePort } from '../utils/__testutils__/free-port';

// The real `serve`, watched: one test needs the server objects behind the doors.
jest.mock('@hono/node-server', () => {
  const actual = jest.requireActual('@hono/node-server');
  return { ...actual, serve: jest.fn(actual.serve) };
});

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
/** What Caddy passes on as `Host`: the public name the visitor asked for. */
const PUBLIC_HOST = { Host: 'worker.example.com' };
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
    (serve as jest.Mock).mockClear();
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

  const named = (path: string): string => path.replace(':name', 'demo').replace(':key', 'API_KEY');

  /** Every route and middleware the app registers, once each, by its path with `:name` filled in. */
  function registeredRoutes(): RouteRequest[] {
    const seen = new Map<string, RouteRequest>();
    for (const route of t!.hono.routes) {
      const method = route.method === 'ALL' ? 'GET' : route.method;
      // With a real name in it: the private door admits no other.
      const path = named(route.path);
      seen.set(`${method} ${path}`, { method, path });
    }
    return [...seen.values()];
  }

  /**
   * One request, with the `Host` the caller names (`fetch` cannot set it) or,
   * given none, the address it dials. Resolves to whether the door answered: its
   * 404, with its body. The app's own 404 names the route.
   */
  function refusedByDoor(
    host: string,
    port: number,
    route: RouteRequest,
    headers: Record<string, string>
  ): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const request = http.request({ host, port, method: route.method, path: route.path, headers, agent: false });
      request.setTimeout(10_000, () => request.destroy(new Error(`${route.method} ${route.path} timed out`)));
      request.on('error', reject);
      request.on('response', response => {
        if (response.statusCode !== 404) {
          // The app answered; a stream is not read to its end.
          resolve(false);
          response.destroy();
          return;
        }
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => (body += chunk));
        response.on('end', () => resolve(body === JSON.stringify(DOOR_REFUSAL)));
      });
      request.end();
    });
  }

  /** Ask for every registered route and return the ones the door let through. */
  async function admitted(host: string, port: number, headers: Record<string, string>): Promise<string[]> {
    const passed: string[] = [];
    for (const route of registeredRoutes()) {
      if (!(await refusedByDoor(host, port, route, headers))) passed.push(`${route.method} ${route.path}`);
    }
    return passed.sort();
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
      '/api/v1/admin/node',
      '/api/v1/mcp-gateway/verify',
      '/api/v1/app-access/',
      '/api/v1/mcp',
      '/.well-known/oauth-authorization-server',
    ]) {
      expect(paths.some(p => p.startsWith(prefix))).toBe(true);
    }
  });

  describe('every registered route, by its literal path', () => {
    it(
      'a forwarded request gets the 404 on all of them except health',
      async () => {
        const port = await start(workerListen());

        const passed = await admitted(LOOPBACK, port, { ...PUBLIC_HOST, ...FORWARDED });

        expect(passed).toEqual(['GET /api/v1/health']);
        expect(passed).toEqual(FORWARDED_SURFACE_PATHS.map(p => `GET ${p}`));
        const refused = registeredRoutes().length - passed.length;
        expect(t!.server.getRefusalCounts().loopback).toEqual({ requests: refused, connections: 0 });
      },
      SWEEP_TIMEOUT_MS
    );

    it(
      'a request a host file stripped the forwarding headers from gets the same: its Host is still the public name',
      async () => {
        const port = await start(workerListen());

        expect(await admitted(LOOPBACK, port, PUBLIC_HOST)).toEqual(['GET /api/v1/health']);
      },
      SWEEP_TIMEOUT_MS
    );

    it(
      'a forwarded request that names a loopback Host gets the same: the forwarding header is enough',
      async () => {
        const port = await start(workerListen());

        expect(await admitted(LOOPBACK, port, FORWARDED)).toEqual(['GET /api/v1/health']);
      },
      SWEEP_TIMEOUT_MS
    );

    itNet(
      'a mesh peer at the private door gets what is listed, and no others',
      async () => {
        const port = await start(workerListen([STAND_IN!]));
        expect(t!.server.getPrivateListenerStatus()!.state).toBe('open');

        const passed = await admitted(STAND_IN!, port, {});

        const listed = [...PRIVATE_SURFACE_PATHS.map(path => ({ method: 'GET', path })), ...PRIVATE_SURFACE_WRITES];
        expect(passed).toEqual(listed.map(({ method, path }) => `${method} ${named(path)}`).sort());
      },
      SWEEP_TIMEOUT_MS
    );

    it(
      'a local request (loopback Host, no forwarding header) reaches all of them',
      async () => {
        const port = await start(workerListen());

        const passed = await admitted(LOOPBACK, port, {});

        expect(passed).toHaveLength(registeredRoutes().length);
        expect(t!.server.getRefusalCounts().loopback).toEqual({ requests: 0, connections: 0 });
      },
      SWEEP_TIMEOUT_MS
    );

    it(
      'a standalone node is unchanged: a forwarded request with a public Host reaches all of them',
      async () => {
        const port = await start({ role: 'standalone', hosts: [LOOPBACK] });
        const fromCaddy = { ...FORWARDED, 'X-Forwarded-Host': 'drop.example', Forwarded: 'for=203.0.113.7' };

        // The dashboard and an authenticated route answer as themselves.
        const dashboard = await fetch(urlOf(LOOPBACK, port, '/dashboard'), { headers: fromCaddy });
        expect(await dashboard.text()).toContain('DASHBOARD-SHELL');
        expect((await fetch(urlOf(LOOPBACK, port, '/api/v1/apps'), { headers: fromCaddy })).status).toBe(401);

        const passed = await admitted(LOOPBACK, port, { ...PUBLIC_HOST, ...fromCaddy });

        expect(passed).toHaveLength(registeredRoutes().length);
        expect(t!.server.getRefusalCounts()).toEqual({});
      },
      SWEEP_TIMEOUT_MS
    );
  });

  describe('what counts as local, as the bytes arrive', () => {
    const requestLine = 'GET /api/v1/apps HTTP/1.1';
    const LOCAL = `${requestLine}\r\nHost: localhost\r\nConnection: close`;

    it.each([
      ['localhost, as the CLI and the deploy script send it', 'Host: localhost:3000'],
      ['localhost on another port, as through an ssh -L tunnel', 'Host: localhost:8080'],
      ['localhost in capitals, with no port', 'Host: LOCALHOST'],
      ['127.0.0.1', 'Host: 127.0.0.1:3000'],
      ['the IPv6 loopback', 'Host: [::1]:3000'],
    ])('%s, with no forwarding header, reaches the app', async (_label, hostLine) => {
      const port = await start(workerListen());

      const { status } = await raw(port, `${requestLine}\r\n${hostLine}\r\nConnection: close`);

      expect(status).toBe(401);
      expect(t!.server.getRefusalCounts().loopback!.requests).toBe(0);
    });

    it.each([
      ['a public name', 'Host: worker.example.com'],
      ['a public name with a port', 'Host: worker.example.com:443'],
      ['a name that only starts like one', 'Host: localhost.example.com'],
      ['a name with a trailing dot', 'Host: localhost.'],
      ['the rest of 127/8', 'Host: 127.0.0.2:3000'],
      ['a container name for the host', 'Host: drop-host:3000'],
    ])('a Host that is %s gets the 404, with no forwarding header at all', async (_label, hostLine) => {
      const port = await start(workerListen());

      const { status, body } = await raw(port, `${requestLine}\r\n${hostLine}\r\nConnection: close`);

      expect(status).toBe(404);
      expect(JSON.parse(body)).toEqual(DOOR_REFUSAL);
      expect(t!.server.getRefusalCounts().loopback).toEqual({ requests: 1, connections: 0 });
    });

    it.each([
      ['no Host at all (HTTP/1.0)', 'GET /api/v1/apps HTTP/1.0'],
      ['an empty Host', `${requestLine}\r\nHost:\r\nConnection: close`],
      ['another spelling of the IPv6 loopback', `${requestLine}\r\nHost: [0:0:0:0:0:0:0:1]:3000\r\nConnection: close`],
      ['a Host sent twice', `${requestLine}\r\nHost: localhost\r\nHost: localhost\r\nConnection: close`],
      ['a second Host that is public', `${requestLine}\r\nHost: localhost\r\nHost: worker.example.com\r\nConnection: close`],
    ])('%s never reaches the app: the door refuses it, or the server does before it', async (_label, head) => {
      const port = await start(workerListen());

      const { status } = await raw(port, head);

      expect([400, 404]).toContain(status);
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
    ])('%s gets the 404, though the Host is localhost', async (_label, headerLines) => {
      const port = await start(workerListen());

      const { status, body } = await raw(port, `${LOCAL}\r\n${headerLines}`);

      expect(status).toBe(404);
      expect(JSON.parse(body)).toEqual(DOOR_REFUSAL);
      expect(t!.server.getRefusalCounts().loopback).toEqual({ requests: 1, connections: 0 });
    });

    it('a forwarded request reads health by GET and HEAD, and nothing else', async () => {
      const port = await start(workerListen());
      const health = urlOf(LOOPBACK, port, '/api/v1/health');

      expect((await fetch(health, { headers: FORWARDED })).status).toBe(200);
      expect((await fetch(health, { method: 'HEAD', headers: FORWARDED })).status).toBe(200);
      expect((await fetch(health, { method: 'POST', headers: FORWARDED })).status).toBe(404);
      expect((await fetch(`${health}/live`, { headers: FORWARDED })).status).toBe(404);
    });

    it('the node description is for a local caller, not for a forwarded request', async () => {
      const port = await start(workerListen());
      const node = urlOf(LOOPBACK, port, '/api/v1/admin/node');

      // Local: the app answers, and asks for a credential.
      expect((await fetch(node)).status).toBe(401);
      const forwarded = await fetch(node, { headers: FORWARDED });
      expect(forwarded.status).toBe(404);
      expect(await forwarded.json()).toEqual(DOOR_REFUSAL);
    });

    it('an upgrade request is answered by the door like any other', async () => {
      const port = await start(workerListen());

      const upgrade = `${requestLine}\r\nHost: worker.example.com\r\nConnection: Upgrade\r\nUpgrade: websocket`;
      const { status, body } = await raw(port, upgrade);

      expect(status).toBe(404);
      expect(JSON.parse(body)).toEqual(DOOR_REFUSAL);
    });
  });

  it('no listener behind a restricted door has an upgrade or connect handler, which would be handed the socket past the door', async () => {
    await start(workerListen(STAND_IN ? [STAND_IN] : []));

    const servers = (serve as jest.Mock).mock.results.map(result => result.value as net.Server);
    const addresses = servers.map(server => (server.address() as net.AddressInfo).address);

    expect(addresses.sort()).toEqual([LOOPBACK, ...(STAND_IN ? [STAND_IN] : [])].sort());
    for (const server of servers) {
      expect(server.listenerCount('upgrade')).toBe(0);
      expect(server.listenerCount('connect')).toBe(0);
    }
  });

  it('counts its refusals apart from those of the private door, logs them, and the node reports them as `loopback`', async () => {
    const settings = { apiHosts: [LOOPBACK], apiPort: 3000, isolation: 'docker' as const, enableApiAuth: true, allowSignup: false };
    const node = new WorkerNode(settings, {}, { DROP_ROLE: 'worker' }, () => ({ configs: [], unreadableFiles: [] }));
    const port = await start(node.listenConfig((_level, message) => logs.push(message)));

    await fetch(urlOf(LOOPBACK, port, '/api/v1/apps'), { headers: FORWARDED });
    await fetch(urlOf(LOOPBACK, port, '/api/v1/apps'), { headers: { 'X-Forwarded-For': '198.51.100.1, 198.51.100.2' } });
    await fetch(urlOf(LOOPBACK, port, '/dashboard'), { headers: FORWARDED });
    await raw(port, 'GET /api/v1/admin/settings HTTP/1.1\r\nHost: worker.example.com\r\nConnection: close');

    const counts = t!.server.getRefusalCounts();
    expect(counts).toEqual({
      private: { requests: 0, connections: 0 },
      loopback: { requests: 4, connections: 0 },
    });
    expect(node.status(t!.server.getPrivateListenerStatus(), counts).refused).toEqual(counts);
    expect(logs.filter(line => line.startsWith('Worker loopback door refused'))).toEqual([
      'Worker loopback door refused GET "/api/v1/apps" from "127.0.0.1" (forwarded for "203.0.113.7")',
      'Worker loopback door refused GET "/dashboard" from "127.0.0.1" (forwarded for "203.0.113.7")',
      'Worker loopback door refused GET "/api/v1/admin/settings" from "127.0.0.1"',
    ]);
  });
});
