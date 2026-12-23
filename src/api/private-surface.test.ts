/**
 * The private listener's allowlist: the exact set item 6's tests assert against.
 */
import {
  PRIVATE_SURFACE_PATHS,
  RefusalLog,
  createPrivateFetch,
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
