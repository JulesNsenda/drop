/**
 * The private surface: the allowlist, the refusal log, and the two doors a
 * worker binds its listeners with.
 */
import {
  FORWARDING_HEADERS,
  PRIVATE_SURFACE_PATHS,
  RefusalLog,
  createPrivateFetch,
  createWorkerLoopbackFetch,
  isNetworkRequest,
  privateSurfaceAllows,
  requestAllowed,
} from './private-surface';

describe('private surface', () => {
  it('is exactly health and the node description', () => {
    expect([...PRIVATE_SURFACE_PATHS].sort()).toEqual(['/api/v1/admin/node', '/api/v1/health']);
  });

  it.each(['GET', 'HEAD'])('allows %s on each allowed path', method => {
    for (const path of PRIVATE_SURFACE_PATHS) expect(privateSurfaceAllows(method, path)).toBe(true);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'get'])('refuses %s even on an allowed path', method => {
    for (const path of PRIVATE_SURFACE_PATHS) expect(privateSurfaceAllows(method, path)).toBe(false);
  });

  it.each([
    '/api/v1/apps',
    '/api/v1/health/',
    '/api/v1/health/live',
    '/api/v1/health/../apps',
    '/api/v1/%68ealth',
    '/API/V1/HEALTH',
    '//api/v1/health',
    '/api/v1/admin/node/',
    '/api/v1/admin/settings',
    '/dashboard',
    '/',
    '',
  ])('refuses %j', path => {
    expect(privateSurfaceAllows('GET', path)).toBe(false);
  });
});

describe('requestAllowed (both path parsers must agree)', () => {
  it.each(['/api/v1/health', '/api/v1/health?verbose=1', '/api/v1/admin/node'])('admits GET %s', path => {
    expect(requestAllowed(new Request(`http://x${path}`))).toBe(true);
  });

  it('admits HEAD but not POST', () => {
    expect(requestAllowed(new Request('http://x/api/v1/health', { method: 'HEAD' }))).toBe(true);
    expect(requestAllowed(new Request('http://x/api/v1/health', { method: 'POST' }))).toBe(false);
  });

  it.each([
    ['an encoded letter, which Hono decodes and the URL parser keeps', '/api/v1/%68ealth'],
    ['an encoded slash', '/api/v1/health%2F'],
    ['a trailing slash', '/api/v1/health/'],
    ['a double slash', '//api/v1/health'],
    ['a path parameter', '/api/v1/health;a'],
  ])('refuses %s', (_label, path) => {
    expect(requestAllowed(new Request(`http://x${path}`))).toBe(false);
  });

  it.each(['http://x/a/../api/v1/health', 'http://x/api/v1/%2e%2e/v1/health', 'http://x/api/v1/admin/x/%2E%2E/node'])(
    'refuses a url the two parsers read differently: %s',
    url => {
      // The node server's request.url is already normalised, but a url that was
      // not would split the parsers: URL collapses the dot segments (encoded
      // too) into an allowed path, while Hono's getPath keeps them.
      expect(requestAllowed({ url, method: 'GET' } as unknown as Request)).toBe(false);
    }
  );

  it('refuses a request whose url cannot be parsed, without throwing', () => {
    expect(requestAllowed({ url: 'not a url', method: 'GET' } as unknown as Request)).toBe(false);
    expect(requestAllowed({} as unknown as Request)).toBe(false);
  });
});

describe('RefusalLog', () => {
  let now: number;
  let lines: Array<[string, string]>;
  const make = (options?: { intervalMs?: number; maxKeys?: number }): RefusalLog =>
    new RefusalLog('Private API', (level, message) => lines.push([level, message]), { ...options, now: () => now });

  beforeEach(() => {
    now = 1_000_000;
    lines = [];
  });

  it('counts every refusal but logs the first of each kind per interval', () => {
    const log = make();
    log.request('GET', '/api/v1/apps', '10.99.0.9');
    log.request('GET', '/api/v1/apps', '10.99.0.9');
    log.request('GET', '/api/v1/apps', '10.99.0.8');
    log.connection('172.17.0.9');
    log.connection('172.17.0.9');

    expect(log.counts()).toEqual({ requests: 3, connections: 2 });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual(['warn', 'Private API door refused GET "/api/v1/apps" from "10.99.0.9"']);
    expect(lines[1][1]).toMatch(/dropped a connection from "172\.17\.0\.9"/);
  });

  it('keeps logging after the clock steps backwards, with a full key table', () => {
    const log = make({ intervalMs: 60_000, maxKeys: 4 });
    for (let i = 0; i < 4; i++) log.request('GET', `/k${i}`, undefined);
    expect(lines).toHaveLength(4);

    now -= 3_600_000; // stepped back an hour
    log.request('GET', '/k0', undefined); // a known key: logged, not taken as "inside its interval"
    log.request('GET', '/new', undefined); // the table was full: stale entries are reclaimed
    expect(lines).toHaveLength(6);
  });

  it('uses a monotonic clock by default', () => {
    const spy = jest.spyOn(performance, 'now');
    const log = new RefusalLog('Private API', () => undefined);
    log.request('GET', '/a', undefined);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('logs again once the interval has passed, and a different method or path at once', () => {
    const log = make({ intervalMs: 60_000 });
    log.request('GET', '/a', undefined);
    log.request('POST', '/a', undefined);
    log.request('GET', '/b', undefined);
    expect(lines).toHaveLength(3);

    now += 59_999;
    log.request('GET', '/a', undefined);
    expect(lines).toHaveLength(3);
    now += 1;
    log.request('GET', '/a', undefined);
    expect(lines).toHaveLength(4);
    expect(lines[3][1]).toMatch(/from "unknown"/);
  });

  it('caps the number of distinct keys it remembers, but never the counters', () => {
    const log = make({ maxKeys: 3 });
    for (let i = 0; i < 10; i++) log.request('GET', `/path-${i}`, undefined);
    expect(lines).toHaveLength(3);
    expect(log.counts().requests).toBe(10);

    // Expired keys are reclaimed, so logging resumes after the interval.
    now += 60_000;
    log.request('GET', '/path-new', undefined);
    expect(lines).toHaveLength(4);
  });

  it('quotes and length-caps what an attacker controls', () => {
    const log = make();
    log.request('GET', `/x\n[ERROR] forged ${'a'.repeat(500)}`, `1.2.3.4${'9'.repeat(200)}`);
    const [, message] = lines[0];
    expect(message).not.toMatch(/\n/);
    expect(message).toMatch(/\\n\[ERROR\] forged/);
    expect(message.length).toBeLessThan(320);
  });

  it('counts and budgets each door on its own, and names it in the line', () => {
    const sink = (_level: string, message: string): number => lines.push(['warn', message]);
    const first = new RefusalLog('Private API', sink, { maxKeys: 1, now: () => now });
    const second = new RefusalLog('Worker loopback', sink, { maxKeys: 1, now: () => now });

    first.request('GET', '/a', undefined);
    first.request('GET', '/b', undefined); // the first door's key table is full
    second.request('GET', '/a', undefined);

    expect(first.counts()).toEqual({ requests: 2, connections: 0 });
    expect(second.counts()).toEqual({ requests: 1, connections: 0 });
    expect(lines.map(([, m]) => m)).toEqual([
      'Private API door refused GET "/a" from "unknown"',
      'Worker loopback door refused GET "/a" from "unknown"',
    ]);
  });

  it('survives a throwing sink', () => {
    const log = new RefusalLog('Private API', () => {
      throw new Error('sink is broken');
    });
    expect(() => log.request('GET', '/a', undefined)).not.toThrow();
    expect(log.counts().requests).toBe(1);
  });
});

describe('createPrivateFetch', () => {
  const inner = jest.fn((_request: Request, _env: unknown) => new Response('inner', { status: 200 }));
  const wrapped = createPrivateFetch(inner);

  beforeEach(() => inner.mockClear());

  it('passes an allowed request through with its env untouched', async () => {
    const env = { incoming: { socket: {} } };
    const response = await wrapped(new Request('http://x/api/v1/health?verbose=1'), env);
    expect(response.status).toBe(200);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(inner.mock.calls[0][1]).toBe(env);
  });

  it('answers anything else with a not-found shaped like containerOriginGate, without calling the app', async () => {
    const response = await wrapped(new Request('http://x/api/v1/apps'), {});
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toMatch(/application\/json/);
    expect(await response.json()).toEqual({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
    expect(inner).not.toHaveBeenCalled();
  });

  it('refuses a POST to an allowed path', async () => {
    const response = await wrapped(new Request('http://x/api/v1/health', { method: 'POST' }), {});
    expect(response.status).toBe(404);
    expect(inner).not.toHaveBeenCalled();
  });

  it('refuses a request whose url cannot be parsed instead of throwing', async () => {
    const response = await wrapped({ url: 'not a url', method: 'GET' } as unknown as Request, {});
    expect(response.status).toBe(404);
    expect(inner).not.toHaveBeenCalled();
  });

  it('refuses a path the two parsers read differently', async () => {
    const response = await wrapped({ url: 'http://x/api/v1/%2e%2e/v1/health', method: 'GET' } as unknown as Request, {});
    expect(response.status).toBe(404);
    expect(inner).not.toHaveBeenCalled();
  });

  it('counts and logs each refusal, naming the peer from the runtime bindings', async () => {
    const lines: string[] = [];
    const refusals = new RefusalLog('Private API', (_level, message) => lines.push(message));
    const fetch = createPrivateFetch(inner, refusals);
    const env = { incoming: { socket: { remoteAddress: '10.99.0.9' } } };

    await fetch(new Request('http://x/api/v1/apps'), env);
    await fetch(new Request('http://x/api/v1/apps'), env);
    await fetch(new Request('http://x/api/v1/health'), env);

    expect(refusals.counts()).toEqual({ requests: 2, connections: 0 });
    expect(lines).toEqual(['Private API door refused GET "/api/v1/apps" from "10.99.0.9"']);
  });
});

describe('isNetworkRequest (what a worker loopback listener takes for the network)', () => {
  const LOCAL = '127.0.0.1';
  const withHeaders = (headers: Record<string, string> | [string, string][]): Request => new Request('http://x/api/v1/apps', { headers });

  it('names the three headers a proxy adds', () => {
    expect([...FORWARDING_HEADERS].sort()).toEqual(['forwarded', 'x-forwarded-for', 'x-forwarded-host']);
  });

  it.each(['127.0.0.1', '::1', '::ffff:127.0.0.1'])('a request from %s with no forwarding header is local', remote => {
    expect(isNetworkRequest(withHeaders({ authorization: 'Bearer x', 'x-real-ip': '1.2.3.4' }), remote)).toBe(false);
  });

  it.each(FORWARDING_HEADERS)('%s alone makes it network', name => {
    expect(isNetworkRequest(withHeaders({ [name]: '203.0.113.7' }), LOCAL)).toBe(true);
  });

  it.each(FORWARDING_HEADERS)('an empty %s still counts: presence is the evidence', name => {
    expect(isNetworkRequest(withHeaders({ [name]: '' }), LOCAL)).toBe(true);
    expect(isNetworkRequest(withHeaders({ [name]: ' \t ' }), LOCAL)).toBe(true);
  });

  it('reads the names in any casing, and sent more than once', () => {
    expect(isNetworkRequest(withHeaders([['x-FORWARDED-for', '1.1.1.1']]), LOCAL)).toBe(true);
    expect(isNetworkRequest(withHeaders([['FORWARDED', 'for=1.1.1.1']]), LOCAL)).toBe(true);
    expect(
      isNetworkRequest(
        withHeaders([
          ['X-Forwarded-Host', 'a'],
          ['x-forwarded-host', ''],
        ]),
        LOCAL
      )
    ).toBe(true);
  });

  it('a Connection header naming them does not hide them', () => {
    const headers = { 'x-forwarded-for': '1.1.1.1', connection: 'X-Forwarded-For, close' };
    expect(isNetworkRequest(withHeaders(headers), LOCAL)).toBe(true);
  });

  it.each(['10.99.0.9', '172.18.0.3', '127.0.0.2', '::ffff:10.99.0.9', 'fe80::1', '', 'localhost'])(
    'a peer that is not this host (%j) is network, whatever it sends',
    remote => {
      expect(isNetworkRequest(withHeaders({}), remote)).toBe(true);
    }
  );

  it('an unknown peer is network', () => {
    expect(isNetworkRequest(withHeaders({}), undefined)).toBe(true);
  });

  it('a request whose headers cannot be read is network, without throwing', () => {
    const unreadable = {
      get headers(): Headers {
        throw new Error('bad header');
      },
    } as unknown as Request;
    expect(isNetworkRequest(unreadable, LOCAL)).toBe(true);
    expect(isNetworkRequest({} as unknown as Request, LOCAL)).toBe(true);
  });
});

describe('createWorkerLoopbackFetch', () => {
  const inner = jest.fn((_request: Request, _env: unknown) => new Response('inner', { status: 200 }));
  const local = { incoming: { socket: { remoteAddress: '127.0.0.1' } } };
  const forwarded = { 'x-forwarded-for': '203.0.113.7' };
  let lines: string[];
  let refusals: RefusalLog;
  let wrapped: ReturnType<typeof createWorkerLoopbackFetch<unknown>>;

  beforeEach(() => {
    inner.mockClear();
    lines = [];
    refusals = new RefusalLog('Worker loopback', (_level, message) => lines.push(message));
    wrapped = createWorkerLoopbackFetch(inner, refusals);
  });

  it.each([
    ['GET', '/api/v1/apps'],
    ['POST', '/api/v1/auth/login'],
    ['DELETE', '/api/v1/apps/x'],
    ['GET', '/dashboard'],
    ['GET', '/api/v1/%68ealth'],
  ])('passes a local %s %s through with its env untouched', async (method, path) => {
    const response = await wrapped(new Request(`http://x${path}`, { method }), local);
    expect(response.status).toBe(200);
    expect(inner.mock.calls[0][1]).toBe(local);
    expect(refusals.counts().requests).toBe(0);
  });

  it.each([
    ['GET', '/api/v1/apps'],
    ['POST', '/api/v1/auth/login'],
    ['POST', '/api/v1/webhooks/github'],
    ['GET', '/api/v1/mcp-gateway/verify?app=x'],
    ['GET', '/api/v1/app-access/x/verify'],
    ['GET', '/dashboard'],
    ['GET', '/'],
    ['POST', '/api/v1/health'],
    ['GET', '/api/v1/health/live'],
    ['GET', '/api/v1/%68ealth'],
  ])('answers a forwarded %s %s with the 404 of the private door, without calling the app', async (method, path) => {
    const response = await wrapped(new Request(`http://x${path}`, { method, headers: forwarded }), local);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
    expect(inner).not.toHaveBeenCalled();
    expect(refusals.counts()).toEqual({ requests: 1, connections: 0 });
  });

  it('gives a forwarded request exactly what the private door gives', async () => {
    for (const path of PRIVATE_SURFACE_PATHS) {
      for (const method of ['GET', 'HEAD']) {
        const response = await wrapped(new Request(`http://x${path}`, { method, headers: forwarded }), local);
        expect(response.status).toBe(200);
      }
    }
    expect(inner).toHaveBeenCalledTimes(PRIVATE_SURFACE_PATHS.length * 2);
    expect(refusals.counts().requests).toBe(0);
  });

  it('treats a request with no peer address as network', async () => {
    const response = await wrapped(new Request('http://x/api/v1/apps'), {});
    expect(response.status).toBe(404);
    expect(inner).not.toHaveBeenCalled();
  });

  it('treats a request from another host as network, though it carries no forwarding header', async () => {
    const env = { incoming: { socket: { remoteAddress: '10.99.0.9' } } };
    expect((await wrapped(new Request('http://x/api/v1/apps'), env)).status).toBe(404);
    expect((await wrapped(new Request('http://x/api/v1/health'), env)).status).toBe(200);
  });

  it('refuses a forwarded request whose url cannot be parsed instead of throwing', async () => {
    const request = { url: 'not a url', method: 'GET', headers: new Headers(forwarded) } as unknown as Request;
    expect((await wrapped(request, local)).status).toBe(404);
    expect(inner).not.toHaveBeenCalled();
  });

  it('counts and logs under its own door, naming the peer', async () => {
    const privateRefusals = new RefusalLog('Private API', (_level, message) => lines.push(message));
    const privateDoor = createPrivateFetch(inner, privateRefusals);

    await wrapped(new Request('http://x/api/v1/apps', { headers: forwarded }), local);
    await wrapped(new Request('http://x/api/v1/apps', { headers: forwarded }), local);
    await privateDoor(new Request('http://x/api/v1/apps'), { incoming: { socket: { remoteAddress: '10.99.0.9' } } });

    expect(refusals.counts()).toEqual({ requests: 2, connections: 0 });
    expect(privateRefusals.counts()).toEqual({ requests: 1, connections: 0 });
    expect(lines).toEqual([
      'Worker loopback door refused GET "/api/v1/apps" from "127.0.0.1"',
      'Private API door refused GET "/api/v1/apps" from "10.99.0.9"',
    ]);
  });
});
