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
import { ApiServer, type ApiPrivateListenerConfig } from './server';
import { notApplicableStatus } from './private-listener';
import { freePort } from '../utils/__testutils__/free-port';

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

  function workerServer(
    port: number,
    gate: () => string[],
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
          gate,
          acceptPeer: () => true,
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

  const NO_LISTENER = notApplicableStatus();

  it('a standalone node has no private listener', async () => {
    const port = await freePort('127.0.0.1');
    server = new ApiServer({ port, listen: { role: 'standalone', hosts: ['127.0.0.1'] }, enableAuth: false });
    await server.start();

    expect(server.getPrivateListenerStatus()).toEqual(NO_LISTENER);
    await expect(server.reevaluate()).resolves.toBeUndefined();
    expect(server.listenAddresses()).toHaveLength(1);
  });

  it('listens on the default address list when given no listen config', async () => {
    server = new ApiServer({ port: 0, enableAuth: false });
    expect(server.getPrivateListenerStatus()).toEqual(NO_LISTENER);
  });

  it('refuses to start a worker whose loopbackHosts holds an address that is not loopback', async () => {
    const port = await freePort('127.0.0.1');
    server = new ApiServer({
      port,
      listen: {
        role: 'worker',
        loopbackHosts: ['127.0.0.1', '10.99.0.2'],
        privateListener: { hosts: [], gate: () => [], acceptPeer: () => true },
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
      listen: { role: 'worker', loopbackHosts: [], privateListener: { hosts: [], gate: () => [], acceptPeer: () => true } },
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
    expect(server.getPrivateListenerStatus().state).toBe('closed');
    expect(await reachable('127.0.0.1', port)).toBe(true);
    expect(await reachable(privateHost, port)).toBe(false);

    await server.reevaluate();
    expect(gate).toHaveBeenCalled();
    expect(server.getPrivateListenerStatus()).toMatchObject({ state: 'open', addresses: [privateHost] });
    expect(await reachable(privateHost, port)).toBe(true);
  });

  itNet('reevaluate() before start() does nothing', async () => {
    const port = await freePort('127.0.0.1');
    const gate = jest.fn(() => []);
    server = workerServer(port, gate);
    await expect(server.reevaluate()).resolves.toBeUndefined();

    expect(gate).not.toHaveBeenCalled();
    expect(server.getPrivateListenerStatus().state).toBe('closed');
  });

  itNet('stays closed while the gate has violations: start resolves and loopback serves', async () => {
    const port = await freePort('127.0.0.1');
    server = workerServer(port, () => ['not on wg0']);
    await expect(server.start()).resolves.toBeUndefined();
    await server.reevaluate();

    expect(server.getPrivateListenerStatus()).toMatchObject({
      state: 'closed',
      addresses: [],
      configured: [privateHost],
      violations: ['not on wg0'],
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
    expect(server.getPrivateListenerStatus()).toMatchObject({ state: 'open', addresses: [privateHost], violations: [] });
    expect(await reachable(privateHost, port)).toBe(true);
    // The loopback listener is not disturbed.
    expect(await reachable('127.0.0.1', port)).toBe(true);

    violations = ['an app has an access gate'];
    await server.reevaluate();
    expect(server.getPrivateListenerStatus().state).toBe('closed');
    expect(await reachable(privateHost, port)).toBe(false);
    expect(await reachable('127.0.0.1', port)).toBe(true);
  });

  itNet('closing on a violation also cuts a connection that is mid-request', async () => {
    const port = await freePort('127.0.0.1');
    let violations: string[] = [];
    server = workerServer(port, () => violations);
    await server.start();
    await server.reevaluate();
    expect(server.getPrivateListenerStatus().state).toBe('open');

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
    expect(server.getPrivateListenerStatus().state).toBe('closed');

    violations = [];
    await until(() => server!.getPrivateListenerStatus().state === 'open');
    expect(await reachable(privateHost, port)).toBe(true);
  });

  itNet('an open listener closes on a violation it was never told about (the slow re-check)', async () => {
    const port = await freePort('127.0.0.1');
    let violations: string[] = [];
    server = workerServer(port, () => violations);
    await server.start();
    await server.reevaluate();
    expect(server.getPrivateListenerStatus().state).toBe('open');

    violations = ['an app has an access gate'];
    await until(() => server!.getPrivateListenerStatus().state === 'closed');
    expect(await reachable(privateHost, port)).toBe(false);
  });

  it('start still resolves when the private address is not on this host, and keeps trying', async () => {
    const port = await freePort('127.0.0.1');
    // 192.0.2.1 is TEST-NET-1 (RFC 5737): never assigned to a real interface.
    server = workerServer(port, () => [], undefined, '192.0.2.1');
    await expect(server.start()).resolves.toBeUndefined();
    await expect(server.reevaluate()).resolves.toBeUndefined();

    const status = server.getPrivateListenerStatus();
    expect(status).toMatchObject({ state: 'binding', addresses: [], configured: ['192.0.2.1'], violations: [] });
    expect(status.bindErrors).toHaveLength(1);
    expect(status.bindErrors[0]).toMatch(/could not listen on 192\.0\.2\.1/);
    expect(await reachable('127.0.0.1', port)).toBe(true);

    await server.stop();
    expect(server.getPrivateListenerStatus().state).toBe('closed');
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
      expect(server.getPrivateListenerStatus().state).toBe('binding');
      expect(server.getPrivateListenerStatus().bindErrors[0]).toMatch(/EADDRINUSE/);
      expect(logs.find(([, m]) => /waiting to bind/.test(m))![0]).toBe('error');

      await new Promise<void>(resolve => squatter.close(() => resolve()));
      await until(() => server!.getPrivateListenerStatus().state === 'open');
      expect(await reachable(privateHost, port)).toBe(true);
    } finally {
      if (squatter.listening) await new Promise<void>(resolve => squatter.close(() => resolve()));
    }
  });

  itNet('an error event on the open private server closes it and the retry reopens it', async () => {
    const port = await freePort('127.0.0.1');
    let bound: net.Server | undefined;
    server = workerServer(port, () => [], { onBound: (_host, privateServer) => (bound = privateServer) });
    await server.start();
    await server.reevaluate();
    expect(server.getPrivateListenerStatus().state).toBe('open');

    expect(() => bound!.emit('error', new Error('read ECONNRESET'))).not.toThrow();
    expect(server.getPrivateListenerStatus().state).toBe('binding');
    expect(logs.some(([level, m]) => level === 'error' && /ECONNRESET/.test(m))).toBe(true);

    await until(() => server!.getPrivateListenerStatus().state === 'open');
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

      // start()'s catch stopped it: a later pass binds nothing.
      await server.reevaluate();
      expect(gate).not.toHaveBeenCalled();
      expect(server.getPrivateListenerStatus().state).toBe('closed');
    } finally {
      await new Promise<void>(resolve => squatter.close(() => resolve()));
    }
  });

  describe('what the private door serves', () => {
    async function openServer(): Promise<number> {
      const port = await freePort('127.0.0.1');
      server = workerServer(port, () => []);
      await server.start();
      await server.reevaluate();
      expect(server.getPrivateListenerStatus().state).toBe('open');
      return port;
    }

    itNet('answers GET and HEAD /api/v1/health', async () => {
      const port = await openServer();
      expect((await fetch(urlOf(privateHost, port))).status).toBe(200);
      expect((await fetch(urlOf(privateHost, port), { method: 'HEAD' })).status).toBe(200);
    });

    itNet.each([
      ['GET', '/api/v1/apps'],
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
        'GET /api/v1/admin/node#x HTTP/1.1',
        'GET /api/v1/health%23x HTTP/1.1',
        'GET /api/v1/health/../apps HTTP/1.1',
        'GET /api/v1/admin/x/%2e%2e/settings HTTP/1.1',
        'GET http://h/api/v1/apps/../health HTTP/1.1',
        'GET http://h/api/v1/apps HTTP/1.1',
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
    itNet('destroys a connection from a peer acceptPeer refuses, before any request is read', async () => {
      const port = await freePort('127.0.0.1');
      const acceptPeer = jest.fn(() => false);
      server = workerServer(port, () => [], { acceptPeer });
      await server.start();
      await server.reevaluate();

      expect(await reachable(privateHost, port)).toBe(false);
      expect(acceptPeer).toHaveBeenCalled();

      const socket = net.connect({ host: privateHost, port });
      const received: Buffer[] = [];
      socket.on('data', chunk => received.push(chunk));
      socket.on('error', () => undefined);
      const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
      socket.on('connect', () => socket.write('GET /api/v1/health HTTP/1.1\r\nHost: x\r\n\r\n'));
      await closed;
      expect(Buffer.concat(received).toString()).toBe('');
    });

    itNet('counts and logs a dropped connection and a refused request in the status', async () => {
      const port = await freePort('127.0.0.1');
      let admit = false;
      server = workerServer(port, () => [], { acceptPeer: () => admit });
      await server.start();
      await server.reevaluate();

      expect(await reachable(privateHost, port)).toBe(false);
      expect(await reachable(privateHost, port)).toBe(false);
      expect(server.getPrivateListenerStatus().refused).toEqual({ requests: 0, connections: 2 });
      // Logged once, not once per connection.
      expect(logs.filter(([, m]) => /dropped a connection/.test(m))).toHaveLength(1);

      admit = true;
      const response = await fetch(urlOf(privateHost, port, '/api/v1/apps'));
      expect(response.status).toBe(404);
      expect(server.getPrivateListenerStatus().refused).toEqual({ requests: 1, connections: 2 });
      expect(logs.filter(([level, m]) => level === 'warn' && /refused GET "\/api\/v1\/apps"/.test(m))).toHaveLength(1);
    });

    itNet('hands acceptPeer the remote address of the connection', async () => {
      const port = await freePort('127.0.0.1');
      const seen: Array<string | undefined> = [];
      server = workerServer(port, () => [], {
        acceptPeer: remote => {
          seen.push(remote);
          return true;
        },
      });
      await server.start();
      await server.reevaluate();
      expect(await reachable(privateHost, port)).toBe(true);

      expect(seen.length).toBeGreaterThan(0);
      expect(seen[0]).toMatch(/^(::1|127\.0\.0\.\d+|::ffff:127\.0\.0\.\d+)$/);
    });

    itNet('refuses the peer, and does not crash, when acceptPeer throws', async () => {
      const port = await freePort('127.0.0.1');
      server = workerServer(port, () => [], {
        acceptPeer: () => {
          throw new Error('interface lookup failed');
        },
      });
      await server.start();
      await server.reevaluate();

      expect(await reachable(privateHost, port)).toBe(false);
      expect(await reachable('127.0.0.1', port)).toBe(true);
    });

    itNet('does not apply to the loopback listener', async () => {
      const port = await freePort('127.0.0.1');
      server = workerServer(port, () => [], { acceptPeer: () => false });
      await server.start();
      await server.reevaluate();

      expect(await reachable('127.0.0.1', port)).toBe(true);
    });
  });
});
