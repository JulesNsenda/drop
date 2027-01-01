/**
 * ApiServer's worker-role private listener, on real sockets (multi-node M1).
 *
 * A worker's private address is a WireGuard address (10.99.0.2) that does not
 * exist on a test machine, so these tests stand in a second loopback-safe
 * address for it: `::1` where IPv6 loopback exists, else `127.0.0.2`. The fatal
 * listener is always 127.0.0.1. The code under test does not care which
 * address is "private"; it only reads the lists it is given. When no stand-in
 * exists on a machine the network tests are reported as skipped, not passed.
 */
import * as net from 'net';
import * as os from 'os';
import { serve } from '@hono/node-server';
import { gateVerdict } from './__testutils__/gate-verdict';
import { ApiServer, type ApiPrivateListenerConfig } from './server';
import { freePort } from '../utils/__testutils__/free-port';

// The real `serve`, watched: the error-event test needs the server object behind the private door.
jest.mock('@hono/node-server', () => {
  const actual = jest.requireActual('@hono/node-server');
  return { ...actual, serve: jest.fn(actual.serve) };
});

// The module private-listener calls through, not an ES namespace copy of it, so it can be spied on.
const ipAddress: typeof import('../utils/ip-address') = require('../utils/ip-address');

/** Chosen synchronously, so the `it`/`it.skip` split is visible in the report. */
function pickStandIn(): string | null {
  const addresses = Object.values(os.networkInterfaces()).flatMap(entries => (entries ?? []).map(e => e.address));
  if (addresses.includes('::1')) return '::1';
  if (process.platform !== 'darwin') return '127.0.0.2';
  return null;
}

const STAND_IN = pickStandIn();
const itNet = STAND_IN ? it : it.skip;
const privateHost = STAND_IN ?? '::1';
/** Subnets holding whatever source address a test connects from. */
const LOOPBACK_PEERS = ['127.0.0.0/8', '::1/128'];

describe('ApiServer private listener', () => {
  let server: ApiServer | undefined;
  let logs: Array<[string, string]>;

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation();
    logs = [];
  });

  afterEach(async () => {
    await server?.stop();
    server = undefined;
    jest.restoreAllMocks();
  });

  function urlOf(host: string, port: number, path = '/api/v1/health'): string {
    return `http://${host.includes(':') ? `[${host}]` : host}:${port}${path}`;
  }

  async function reachable(host: string, port: number): Promise<boolean> {
    try {
      return (await fetch(urlOf(host, port))).status === 200;
    } catch {
      return false;
    }
  }

  /** A worker whose gate reports `violations()` and admits any loopback peer, unless `privateListener.gate` says otherwise. */
  function workerServer(
    port: number,
    violations: () => string[],
    privateListener?: Partial<ApiPrivateListenerConfig>,
    host = privateHost
  ): ApiServer {
    return new ApiServer({
      port,
      listen: {
        role: 'worker',
        loopbackHosts: ['127.0.0.1'],
        privateListener: {
          hosts: [host],
          gate: () => gateVerdict(violations(), LOOPBACK_PEERS),
          backoff: { initialMs: 20, maxMs: 40 },
          recheckMs: 40,
          log: (level, message) => logs.push([level, message]),
          ...privateListener,
        },
      },
      enableAuth: false,
    });
  }

  async function until(predicate: () => boolean, ms = 3_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('condition not reached in time');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  it('a standalone node has no private listener', async () => {
    const port = await freePort('127.0.0.1');
    server = new ApiServer({ port, listen: { role: 'standalone', hosts: ['127.0.0.1'] }, enableAuth: false });
    await server.start();

    expect(server.getPrivateListenerStatus()).toBeNull();
    expect(server.getRefusalCounts()).toEqual({});
    await expect(server.reevaluate()).resolves.toBeUndefined();
    expect(server.listenAddresses()).toHaveLength(1);
  });

  it('listens on the default address list when given no listen config', async () => {
    server = new ApiServer({ port: 0, enableAuth: false });
    expect(server.getPrivateListenerStatus()).toBeNull();
  });

  it('refuses to start a worker whose loopbackHosts holds an address that is not loopback', async () => {
    const port = await freePort('127.0.0.1');
    server = new ApiServer({
      port,
      listen: {
        role: 'worker',
        loopbackHosts: ['127.0.0.1', '10.99.0.2'],
        privateListener: { hosts: [], gate: () => gateVerdict() },
      },
      enableAuth: false,
    });
    await expect(server.start()).rejects.toThrow(/loopbackHosts must be loopback addresses, got: 10\.99\.0\.2/);
    expect(server.listenAddresses()).toHaveLength(0);
    expect(await reachable('127.0.0.1', port)).toBe(false);
  });

  it('refuses to start a worker with no loopback address', async () => {
    server = new ApiServer({
      port: 0,
      listen: { role: 'worker', loopbackHosts: [], privateListener: { hosts: [], gate: () => gateVerdict() } },
      enableAuth: false,
    });
    await expect(server.start()).rejects.toThrow(/no address to listen on/);
  });

  itNet('start() binds loopback only: the private door is not evaluated until reevaluate()', async () => {
    const port = await freePort('127.0.0.1');
    const gate = jest.fn(() => []);
    server = workerServer(port, gate);
    await expect(server.start()).resolves.toBeUndefined();

    expect(gate).not.toHaveBeenCalled();
    expect(server.getPrivateListenerStatus()!.state).toBe('closed');
    expect(await reachable('127.0.0.1', port)).toBe(true);
    expect(await reachable(privateHost, port)).toBe(false);

    await server.reevaluate();
    expect(gate).toHaveBeenCalled();
    expect(server.getPrivateListenerStatus()).toMatchObject({ state: 'open', addresses: [privateHost] });
    expect(await reachable(privateHost, port)).toBe(true);
  });

  it('a reevaluate() made while start() is still binding loopback never runs the gate', async () => {
    const port = await freePort('127.0.0.1');
    const gate = jest.fn(() => []);
    server = workerServer(port, gate);
    // Initialised first, so start() gets to its bind without yielding.
    await server.initialize();
    const starting = server.start();
    await server.reevaluate();
    expect(server.listenAddresses()).toHaveLength(0); // still binding
    await starting;

    expect(gate).not.toHaveBeenCalled();
    expect(server.getPrivateListenerStatus()!.state).toBe('closed');
  });

  itNet('reevaluate() before start() does nothing', async () => {
    const port = await freePort('127.0.0.1');
    const gate = jest.fn(() => []);
    server = workerServer(port, gate);
    await expect(server.reevaluate()).resolves.toBeUndefined();

    expect(gate).not.toHaveBeenCalled();
    expect(server.getPrivateListenerStatus()!.state).toBe('closed');
  });

  itNet('stays closed while the gate has violations: start resolves and loopback serves', async () => {
    const port = await freePort('127.0.0.1');
    server = workerServer(port, () => ['not on wg0']);
    await expect(server.start()).resolves.toBeUndefined();
    await server.reevaluate();

    expect(server.getPrivateListenerStatus()).toMatchObject({
      state: 'closed',
      addresses: [],
      lastCheck: { violations: ['not on wg0'] },
    });
    expect(await reachable('127.0.0.1', port)).toBe(true);
    expect(await reachable(privateHost, port)).toBe(false);
  });

  itNet('opens when the gate clears, then closes when a violation returns', async () => {
    const port = await freePort('127.0.0.1');
    let violations = ['wg0 is down'];
    server = workerServer(port, () => violations);
    await server.start();
    await server.reevaluate();
    expect(await reachable(privateHost, port)).toBe(false);

    violations = [];
    await server.reevaluate();
    expect(server.getPrivateListenerStatus()).toMatchObject({ state: 'open', addresses: [privateHost], lastCheck: { violations: [] } });
    expect(await reachable(privateHost, port)).toBe(true);
    // The loopback listener is not disturbed.
    expect(await reachable('127.0.0.1', port)).toBe(true);

    violations = ['an app has an access gate'];
    await server.reevaluate();
    expect(server.getPrivateListenerStatus()!.state).toBe('closed');
    expect(await reachable(privateHost, port)).toBe(false);
    expect(await reachable('127.0.0.1', port)).toBe(true);
  });

  itNet('closing on a violation also cuts a connection that is mid-request', async () => {
    const port = await freePort('127.0.0.1');
    let violations: string[] = [];
    server = workerServer(port, () => violations);
    await server.start();
    await server.reevaluate();
    expect(server.getPrivateListenerStatus()!.state).toBe('open');

    // A raw connection through the private door holding a half-sent request:
    // an ACTIVE connection, which `close()` alone (unlike an idle keep-alive
    // one) leaves open until the headers timeout.
    const socket = net.connect({ host: privateHost, port });
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
    socket.on('error', () => undefined);
    await new Promise<void>(resolve => socket.once('connect', () => resolve()));
    socket.write(`GET /api/v1/health HTTP/1.1\r\nHost: x\r\n`);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(socket.destroyed).toBe(false);

    violations = ['an app has an access gate'];
    await server.reevaluate();

    // Without closeAllConnections the server keeps this socket until its headers timeout.
    await expect(
      Promise.race([closed.then(() => 'closed'), new Promise(resolve => setTimeout(() => resolve('still open'), 1_000))])
    ).resolves.toBe('closed');
  });

  itNet('opens by itself when a violation clears, with no reevaluate call', async () => {
    const port = await freePort('127.0.0.1');
    let violations = ['wg0 is down'];
    server = workerServer(port, () => violations);
    await server.start();
    await server.reevaluate();
    expect(server.getPrivateListenerStatus()!.state).toBe('closed');

    violations = [];
    await until(() => server!.getPrivateListenerStatus()!.state === 'open');
    expect(await reachable(privateHost, port)).toBe(true);
  });

  itNet('an open listener closes on a violation it was never told about (the slow re-check)', async () => {
    const port = await freePort('127.0.0.1');
    let violations: string[] = [];
    server = workerServer(port, () => violations);
    await server.start();
    await server.reevaluate();
    expect(server.getPrivateListenerStatus()!.state).toBe('open');

    violations = ['an app has an access gate'];
    await until(() => server!.getPrivateListenerStatus()!.state === 'closed');
    expect(await reachable(privateHost, port)).toBe(false);
  });

  it('start still resolves when the private address is not on this host, and keeps trying', async () => {
    const port = await freePort('127.0.0.1');
    // 192.0.2.1 is TEST-NET-1 (RFC 5737): never assigned to a real interface.
    server = workerServer(port, () => [], undefined, '192.0.2.1');
    await expect(server.start()).resolves.toBeUndefined();
    await expect(server.reevaluate()).resolves.toBeUndefined();

    const status = server.getPrivateListenerStatus()!;
    expect(status).toMatchObject({ state: 'binding', addresses: [], lastCheck: { violations: [] } });
    expect(status.bindErrors).toHaveLength(1);
    expect(status.bindErrors[0].address).toBe('192.0.2.1');
    expect(status.bindErrors[0].error).toMatch(/could not listen on 192\.0\.2\.1/);
    expect(await reachable('127.0.0.1', port)).toBe(true);

    await server.stop();
    expect(server.getPrivateListenerStatus()!.state).toBe('closed');
  });

  itNet('opens late, and logs an address held by another process at error', async () => {
    const port = await freePort('127.0.0.1');
    // Squat the port on the private address, as a second DROP would.
    const squatter = net.createServer();
    await new Promise<void>(resolve => squatter.listen(port, privateHost, resolve));
    try {
      server = workerServer(port, () => []);
      await server.start();
      await server.reevaluate();
      expect(server.getPrivateListenerStatus()!.state).toBe('binding');
      expect(server.getPrivateListenerStatus()!.bindErrors[0].error).toMatch(/EADDRINUSE/);
      expect(logs.find(([, m]) => /waiting to bind/.test(m))![0]).toBe('error');

      await new Promise<void>(resolve => squatter.close(() => resolve()));
      await until(() => server!.getPrivateListenerStatus()!.state === 'open');
      expect(await reachable(privateHost, port)).toBe(true);
    } finally {
      if (squatter.listening) await new Promise<void>(resolve => squatter.close(() => resolve()));
    }
  });

  itNet('an error event on the open private server closes it and the retry reopens it', async () => {
    const port = await freePort('127.0.0.1');
    server = workerServer(port, () => []);
    await server.start();
    (serve as jest.Mock).mockClear();
    await server.reevaluate();
    expect(server.getPrivateListenerStatus()!.state).toBe('open');
    const bound = (serve as jest.Mock).mock.results[0].value as net.Server;

    expect(() => bound.emit('error', new Error('read ECONNRESET'))).not.toThrow();
    expect(server.getPrivateListenerStatus()!.state).toBe('binding');
    expect(logs.some(([level, m]) => level === 'error' && /ECONNRESET/.test(m))).toBe(true);

    await until(() => server!.getPrivateListenerStatus()!.state === 'open');
    expect(await reachable(privateHost, port)).toBe(true);
  });

  itNet('a loopback bind failure is still fatal on a worker, and leaves no private listener behind', async () => {
    const port = await freePort('127.0.0.1');
    const squatter = net.createServer();
    await new Promise<void>(resolve => squatter.listen(port, '127.0.0.1', resolve));
    try {
      const gate = jest.fn(() => []);
      server = workerServer(port, gate);
      await expect(server.start()).rejects.toThrow(/could not listen on 127\.0\.0\.1/);

      await server.reevaluate();
      expect(gate).not.toHaveBeenCalled();
      expect(server.getPrivateListenerStatus()!.state).toBe('closed');

      // The failed start was final: one that now succeeds still never opens the private door.
      await new Promise<void>(resolve => squatter.close(() => resolve()));
      await server.start();
      await server.reevaluate();
      expect(await reachable('127.0.0.1', port)).toBe(true);
      expect(await reachable(privateHost, port)).toBe(false);
      expect(gate).not.toHaveBeenCalled();
      expect(server.getPrivateListenerStatus()!.state).toBe('closed');
    } finally {
      if (squatter.listening) await new Promise<void>(resolve => squatter.close(() => resolve()));
    }
  });

  describe('what the private door serves', () => {
    async function openServer(): Promise<number> {
      const port = await freePort('127.0.0.1');
      server = workerServer(port, () => []);
      await server.start();
      await server.reevaluate();
      expect(server.getPrivateListenerStatus()!.state).toBe('open');
      return port;
    }

    itNet('answers GET and HEAD /api/v1/health', async () => {
      const port = await openServer();
      expect((await fetch(urlOf(privateHost, port))).status).toBe(200);
      expect((await fetch(urlOf(privateHost, port), { method: 'HEAD' })).status).toBe(200);
    });

    itNet.each([
      ['GET', '/api/v1/secrets/demo'],
      ['GET', '/api/v1/apps/demo/source'],
      ['GET', '/api/v1/admin/nodes'],
      ['GET', '/api/v1/admin/settings'],
      ['GET', '/api/v1/openapi.json'],
      ['GET', '/dashboard'],
      ['GET', '/'],
      ['GET', '/api/v1/health/'],
      ['GET', '/api/v1/health/live'],
      ['POST', '/api/v1/health'],
      ['POST', '/api/v1/auth/login'],
      ['DELETE', '/api/v1/apps/x'],
    ])('answers %s %s with a plain 404 though the app has it', async (method, path) => {
      const port = await openServer();
      const response = await fetch(urlOf(privateHost, port, path), { method });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
    });

    describe('hand-written request lines (the door and Hono must read the same path)', () => {
      /** Send the bytes as written and collect everything the server answers until it closes the connection. */
      async function raw(port: number, requestLine: string): Promise<{ status: number; body: string }> {
        const socket = net.connect({ host: privateHost, port });
        socket.setEncoding('utf8');
        let received = '';
        socket.on('data', chunk => (received += chunk));
        socket.on('error', () => undefined);
        const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
        await new Promise<void>(resolve => socket.once('connect', () => resolve()));
        socket.write(`${requestLine}\r\nHost: x\r\nConnection: close\r\n\r\n`);
        await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 2_000))]);
        socket.destroy();
        const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(received)?.[1] ?? 0);
        return { status, body: received.split('\r\n\r\n').slice(1).join('\r\n\r\n') };
      }

      /** Health's answer without its clock fields, so two answers to the same route compare equal. */
      function stable(body: string): unknown {
        const parsed = JSON.parse(body);
        delete parsed?.data?.timestamp;
        delete parsed?.data?.uptime;
        return parsed;
      }

      const NOT_ALLOWLISTED = [
        'GET /dashboard/../api/v1/health HTTP/1.1',
        'GET /api/v1/apps/x/../../health HTTP/1.1',
        'GET /api/v1/%2e%2e/v1/health HTTP/1.1',
        'GET /api/v1/%2E%2E/v1/health HTTP/1.1',
        'GET /api/v1/health%23x HTTP/1.1',
        'GET /api/v1/health/../secrets/x HTTP/1.1',
        'GET /api/v1/apps/x/../../secrets/x HTTP/1.1',
        'GET /api/v1/apps/%2e%2e/secrets HTTP/1.1',
        'GET /api/v1/apps/x%2Fsource HTTP/1.1',
        'GET /api/v1/logs/%2e%2e%2Fsecrets%2Fx HTTP/1.1',
        'GET /api/v1/admin/x/%2e%2e/settings HTTP/1.1',
        'GET http://h/api/v1/apps/../health HTTP/1.1',
        'GET http://h/api/v1/secrets/x HTTP/1.1',
        'GET //api/v1/health HTTP/1.1',
      ];

      itNet.each(NOT_ALLOWLISTED)(
        '%s never reaches a route outside the allowlist: a 404 from the door, a 400 from the parser, or health itself',
        async requestLine => {
          const port = await openServer();
          const health = await raw(port, 'GET /api/v1/health HTTP/1.1');
          expect(health.status).toBe(200);

          const { status, body } = await raw(port, requestLine);
          // Never a 2xx from some other route. Where a spelling normalises to
          // health itself the answer may be health's own body, nothing else.
          if (status >= 200 && status < 300) {
            expect(stable(body)).toEqual(stable(health.body));
          } else {
            expect([400, 404]).toContain(status);
          }
          if (status === 404 && requestLine.startsWith('GET /api/v1/%2e')) {
            expect(JSON.parse(body)).toEqual({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
          }
        }
      );

      // Not in the list above: the door and Hono both drop a fragment, so this
      // spelling is `/admin/node` itself, which the door offers. It must get that
      // route's answer and no other (here a 503: this suite wires no platform).
      itNet('GET /api/v1/admin/node#x reaches the allow-listed route it spells, and nothing else', async () => {
        const port = await openServer();
        const plain = await raw(port, 'GET /api/v1/admin/node HTTP/1.1');
        expect(plain).toEqual({
          status: 503,
          body: JSON.stringify({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Platform not available' } }),
        });

        expect(await raw(port, 'GET /api/v1/admin/node#x HTTP/1.1')).toEqual(plain);
        expect(server!.getRefusalCounts()).toEqual({ private: { requests: 0, connections: 0 }, loopback: { requests: 0, connections: 0 } });
      });

      itNet('a plain /api/v1/health still answers 200 on a raw socket', async () => {
        const port = await openServer();
        expect((await raw(port, 'GET /api/v1/health HTTP/1.1')).status).toBe(200);
      });
    });

    itNet('serves the same paths on loopback, which has no such limit', async () => {
      const port = await openServer();
      const response = await fetch(urlOf('127.0.0.1', port, '/api/v1/health/live'));
      expect(response.status).not.toBe(404);
    });
  });

  describe('which peers may stay connected', () => {
    const OTHER_PEERS = ['10.99.0.0/24'];

    /** A worker whose gate admits `peers()`, read on every pass. */
    async function openWith(peers: () => string[], recheckMs = 60_000): Promise<number> {
      const port = await freePort('127.0.0.1');
      server = workerServer(port, () => [], { gate: () => gateVerdict([], peers()), recheckMs });
      await server.start();
      await server.reevaluate();
      expect(server.getPrivateListenerStatus()!.state).toBe('open');
      return port;
    }

    itNet('destroys a connection from a peer outside the verdict’s subnets, before any request is read', async () => {
      const port = await openWith(() => OTHER_PEERS);

      expect(await reachable(privateHost, port)).toBe(false);
      expect(server!.getRefusalCounts().private!.connections).toBeGreaterThan(0);

      const socket = net.connect({ host: privateHost, port });
      const received: Buffer[] = [];
      socket.on('data', chunk => received.push(chunk));
      socket.on('error', () => undefined);
      const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
      socket.on('connect', () => socket.write('GET /api/v1/health HTTP/1.1\r\nHost: x\r\n\r\n'));
      await closed;
      expect(Buffer.concat(received).toString()).toBe('');
    });

    itNet('counts and logs a dropped connection and a refused request per door', async () => {
      let peers = OTHER_PEERS;
      const port = await openWith(() => peers);

      expect(await reachable(privateHost, port)).toBe(false);
      expect(await reachable(privateHost, port)).toBe(false);
      expect(server!.getRefusalCounts()).toEqual({ private: { requests: 0, connections: 2 }, loopback: { requests: 0, connections: 0 } });
      // Logged once, not once per connection.
      expect(logs.filter(([, m]) => /dropped a connection/.test(m))).toHaveLength(1);

      peers = LOOPBACK_PEERS;
      await server!.reevaluate();
      const response = await fetch(urlOf(privateHost, port, '/api/v1/secrets/x'));
      expect(response.status).toBe(404);
      expect(server!.getRefusalCounts()).toEqual({ private: { requests: 1, connections: 2 }, loopback: { requests: 0, connections: 0 } });
      expect(logs.filter(([level, m]) => level === 'warn' && /refused GET "\/api\/v1\/secrets\/x"/.test(m))).toHaveLength(1);
    });

    itNet('judges a connection by its remote address', async () => {
      const port = await openWith(() => OTHER_PEERS);
      expect(await reachable(privateHost, port)).toBe(false);

      const line = logs.find(([, m]) => /dropped a connection/.test(m))![1];
      expect(line).toMatch(/from "(::1|127\.0\.0\.\d+|::ffff:127\.0\.0\.\d+)"/);
    });

    itNet('refuses the peer, and does not crash, when the check throws', async () => {
      const port = await freePort('127.0.0.1');
      server = workerServer(port, () => [], { recheckMs: 60_000 });
      await server.start();
      await server.reevaluate();
      expect(server.getPrivateListenerStatus()!.state).toBe('open');

      // Sound while the listener opens, broken by the time a connection is judged.
      jest.spyOn(ipAddress, 'subnetSetHas').mockImplementation(() => {
        throw new Error('check failed');
      });
      expect(await reachable(privateHost, port)).toBe(false);
      expect(server.getPrivateListenerStatus()!.state).toBe('open');
      expect(await reachable('127.0.0.1', port)).toBe(true);
    });

    itNet('does not apply to the loopback listener', async () => {
      const port = await openWith(() => []);

      expect(await reachable(privateHost, port)).toBe(false);
      expect(await reachable('127.0.0.1', port)).toBe(true);
    });

    describe('an idle keep-alive connection across a re-check', () => {
      /** Open one, get an answer through it, and hand back the socket and a promise of its close. */
      async function keepAlive(port: number): Promise<{ socket: net.Socket; closed: Promise<string> }> {
        const socket = net.connect({ host: privateHost, port });
        socket.on('error', () => undefined);
        const closed = new Promise<string>(resolve => socket.once('close', () => resolve('closed')));
        const answered = new Promise<void>(resolve => socket.once('data', () => resolve()));
        await new Promise<void>(resolve => socket.once('connect', () => resolve()));
        socket.write('GET /api/v1/health HTTP/1.1\r\nHost: x\r\n\r\n');
        await answered;
        return { socket, closed };
      }

      const within = (closed: Promise<string>, ms: number): Promise<string> =>
        Promise.race([closed, new Promise<string>(resolve => setTimeout(() => resolve('still open'), ms))]);

      itNet('is cut when the peer set narrows, though the listener stays open', async () => {
        let peers = LOOPBACK_PEERS;
        const port = await openWith(() => peers);
        const { closed } = await keepAlive(port);

        // Half of 127/8 is no longer admitted; the test's own source still is.
        peers = ['127.0.0.0/9', '::1/128'];
        await server!.reevaluate();

        await expect(within(closed, 1_000)).resolves.toBe('closed');
        expect(server!.getPrivateListenerStatus()).toMatchObject({ state: 'open', addresses: [privateHost] });
        expect(await reachable(privateHost, port)).toBe(true);
      });

      itNet('survives the set widening', async () => {
        let peers = LOOPBACK_PEERS;
        const port = await openWith(() => peers);
        const { socket, closed } = await keepAlive(port);

        peers = [...LOOPBACK_PEERS, ...OTHER_PEERS];
        await server!.reevaluate();

        await expect(within(closed, 200)).resolves.toBe('still open');
        socket.destroy();
      });

      itNet('is left alone when the set is the same', async () => {
        const port = await openWith(() => [...LOOPBACK_PEERS].reverse());
        const { socket, closed } = await keepAlive(port);

        await server!.reevaluate();
        await server!.reevaluate();

        await expect(within(closed, 200)).resolves.toBe('still open');
        socket.destroy();
      });
    });
  });
});
