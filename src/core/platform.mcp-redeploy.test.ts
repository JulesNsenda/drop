/**
 * The `mcp` setting on redeploy, restart, rollback and promotion, and what a worker
 * refuses of it (#448 item 4). The cutover suite's harness: a real HTTP server per
 * instance, so "who is listening, behind which guard" is read from sockets and routes.
 */
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';
import { fakeRuntime } from './__testutils__/fake-runtime';

// See file header — shields this suite from src/api/server.ts + routes/*,
// which are being edited concurrently on this branch.
jest.mock('../api', () => ({
  createApiServer: jest.fn(() => ({
    initialize: jest.fn().mockResolvedValue(undefined),
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
  })),
  ApiServer: jest.fn(),
}));

// Partial-mock the runtime module: keep the real types/exports the platform
// imports, but return the shared FakeRuntime from getAppRuntime — same
// technique as platform.integration.test.ts, required so getAppRuntime()
// stays reachable from inside the mock factory without a hoisting violation.
jest.mock('../managers/runtime', () => {
  const actual = jest.requireActual('../managers/runtime');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { fakeRuntime: shared } = require('./__testutils__/fake-runtime');
  return {
    ...actual,
    getAppRuntime: jest.fn(() => shared),
    resetAppRuntime: jest.fn(),
  };
});

// Stub the bundled Postgres (no real DB server / binaries in tests). Always
// reports a DATABASE_URL so restart-spec assertions have something to check.
jest.mock('../managers/database', () => {
  const mockPostgresServer = {
    getStatus: jest.fn().mockReturnValue('running'),
    getPort: jest.fn().mockReturnValue(5433),
    getSocketDir: jest.fn().mockReturnValue(undefined),
    getConnectionString: jest
      .fn()
      .mockReturnValue('postgresql://postgres@localhost:5433/postgres'),
    ensureReady: jest.fn().mockResolvedValue(undefined),
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
  };
  const mockDbProvisioner = {
    initialize: jest.fn().mockResolvedValue(undefined),
    ensureInternalDatabase: jest.fn().mockResolvedValue({
      host: 'localhost',
      port: 5433,
      database: 'drop_internal',
      user: 'drop_admin',
      password: 'test',
      connectionString: 'postgresql://drop_admin:test@localhost:5433/drop_internal',
    }),
    provisionAppDatabase: jest.fn().mockResolvedValue({
      connectionString: 'postgresql://u:p@localhost:5433/app',
    }),
    getAppCredentials: jest.fn().mockReturnValue(null),
    getEnvVars: jest.fn().mockReturnValue({ DATABASE_URL: 'postgresql://mock-db/app' }),
    hasAppDatabase: jest.fn().mockReturnValue(false),
    listDatabases: jest.fn().mockReturnValue([]),
    deleteAppDatabase: jest.fn().mockResolvedValue(undefined),
    // DROP-151 Phase 3 (detachService, isolation-parity block below): a
    // provisioned app by default, whose dump-then-drop succeeds cleanly.
    isProvisioned: jest.fn().mockReturnValue(true),
    orphanDatabaseExists: jest.fn().mockResolvedValue(false),
    backupAndDeleteAppDatabase: jest
      .fn()
      .mockResolvedValue({ dropped: true, databaseDropped: true, roleDropped: true, dumpPath: undefined }),
    dbNameForApp: jest.fn((name: string) => `drop_${name}`),
    // detachService's byte-budget gate calls this directly. The directory
    // never exists on disk in this suite, which is fine — checkDumpByteBudget
    // treats a missing owner directory as "nothing charged yet" (allowed).
    ownerDumpDir: jest.fn(
      (userId?: string | null) => `/nonexistent-pre-delete/${userId ?? '_ownerless'}`
    ),
  };
  return {
    PostgresBinaries: jest.fn(),
    PostgresServer: jest.fn().mockImplementation(() => mockPostgresServer),
    getPostgresServer: jest.fn().mockReturnValue(mockPostgresServer),
    resetPostgresServer: jest.fn(),
    DatabaseProvisioner: jest.fn().mockImplementation(() => mockDbProvisioner),
    getDatabaseProvisioner: jest.fn().mockReturnValue(mockDbProvisioner),
    resetDatabaseProvisioner: jest.fn(),
  };
});

// No-op the watcher: these tests drive the pipeline purely via events, so
// real chokidar (which would fire its OWN app:detected/app:update on the temp
// dir and race the manual events) must not run.
jest.mock('./watcher', () => ({
  WatcherService: jest.fn().mockImplementation(() => ({
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    markAppKnown: jest.fn(),
  })),
}));

// Stub the free-disk preflight — shells out to the OS and would otherwise
// couple this suite to the runner's actual free disk.
jest.mock('../utils/disk', () => ({
  ...jest.requireActual('../utils/disk'),
  hasEnoughDisk: jest.fn().mockResolvedValue({ ok: true, freeMb: 999999 }),
}));

import * as http from 'http';
import type { AppStartSpec } from '../managers/runtime';
import { DropPlatform, createPlatform, PlatformConfig } from './platform';
import { eventBus } from './event-bus';
import { getStateManager } from '../managers/app/state-manager';
import { getAppConfigService } from '../managers/app/app-config';
import { getDeployTracker } from '../managers/deploy-tracker';
import { captureBeforeRedeploy } from '../managers/rollback';

async function waitFor(predicate: () => boolean, timeoutMs = 10000, intervalMs = 25): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('waitFor: condition not met within timeout');
}

const OPT_IN = 'type: static\ndeploy:\n  strategy: zero-downtime\n';

/** What the NEXT started instance does. */
type Behaviour = 'serve' | 'silent' | 'error-503';

describe('mcp on redeploy (#448)', () => {
  let tempDir: string;
  let webappsDir: string;
  let platform: DropPlatform | null = null;
  const servers = new Map<string, http.Server>();
  let nextBehaviour: Behaviour = 'serve';
  const log: string[] = [];

  const get = (port: number) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/' }, (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
        })
        .on('error', reject);
    });

  async function closeServer(instance: string): Promise<void> {
    const server = servers.get(instance);
    servers.delete(instance);
    if (server) await new Promise((r) => server.close(() => r(undefined)));
  }

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-cutover-'));
    webappsDir = path.join(tempDir, 'webapps');
    fakeRuntime.reset();
    nextBehaviour = 'serve';
    log.length = 0;
    process.env.DROP_CUTOVER_DRAIN_MS = '0';
    process.env.DROP_READINESS_TIMEOUT_MS = '1500';

    const realStart = fakeRuntime.start.bind(fakeRuntime);
    const realDelete = fakeRuntime.delete.bind(fakeRuntime);
    const realStop = fakeRuntime.stop.bind(fakeRuntime);
    jest.spyOn(fakeRuntime, 'start').mockImplementation(async (spec: AppStartSpec) => {
      const instance = spec.instance ?? spec.name;
      await closeServer(instance);
      const info = await realStart(spec);
      log.push(`start ${instance}:${spec.port}`);
      const behaviour = nextBehaviour;
      if (behaviour !== 'silent' && spec.port) {
        const html = await fs.readFile(path.join(spec.cwd, 'index.html'), 'utf-8').catch(() => '');
        const server = http.createServer((_req, res) => {
          res.writeHead(behaviour === 'error-503' ? 503 : 200);
          res.end(html);
        });
        await new Promise((r) => server.listen(spec.port, '127.0.0.1', () => r(undefined)));
        servers.set(instance, server);
      }
      // What PM2's ProcessManager publishes on start — with the PROCESS name,
      // i.e. the instance. The platform routes on this event, so it must be
      // modelled for the "no early reroute" claim to mean anything.
      eventBus.publish('app:started', { appId: instance, name: instance, port: spec.port ?? 0, pid: info.pid ?? undefined });
      return info;
    });
    jest.spyOn(fakeRuntime, 'delete').mockImplementation(async (name: string) => {
      const instance = fakeRuntime.runtimeNameOf(name);
      log.push(`delete ${instance}`);
      await closeServer(instance);
      return realDelete(name);
    });
    jest.spyOn(fakeRuntime, 'stop').mockImplementation(async (name: string) => {
      const instance = fakeRuntime.runtimeNameOf(name);
      log.push(`stop ${instance}`);
      await closeServer(instance);
      return realStop(name);
    });
  });

  afterEach(async () => {
    if (platform && platform.isActive()) await platform.stop();
    platform = null;
    for (const instance of [...servers.keys()]) await closeServer(instance);
    delete process.env.DROP_CUTOVER_DRAIN_MS;
    delete process.env.DROP_READINESS_TIMEOUT_MS;
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    jest.restoreAllMocks();
  });

  function makePlatform(overrides?: Partial<PlatformConfig>): DropPlatform {
    return createPlatform({
      dropRoot: tempDir,
      appsDirectory: webappsDir,
      logLevel: 'error',
      autoBuild: true,
      autoStart: true,
      enableApi: false,
      enableHttps: false,
      caddyfilePath: path.join(tempDir, 'Caddyfile'),
      // Not the cutover suite's range: both bind real servers, and may run side by side.
      portRangeStart: 47300,
      portRangeEnd: 47399,
      ...overrides,
    });
  }

  const settled = (name: string) =>
    !(platform as unknown as { appsInProgress: Set<string> }).appsInProgress.has(name);
  const cfg = (name: string) => getAppConfigService().getConfig(name);
  const routeUpstreams = (owner: string) =>
    (platform as unknown as { router: { getRoutes(): Array<{ owner?: string; upstream: unknown }> } }).router
      .getRoutes()
      .filter((r) => r.owner === owner)
      .map((r) => r.upstream);

  async function deployV1(name: string, manifest = OPT_IN): Promise<string> {
    const appPath = path.join(webappsDir, name);
    await fs.mkdir(appPath, { recursive: true });
    await fs.writeFile(path.join(appPath, 'index.html'), 'v1');
    await fs.writeFile(path.join(appPath, 'drop.yaml'), manifest);
    eventBus.publish('app:detected', { name, path: appPath, type: undefined });
    await waitFor(
      () =>
        getStateManager().getApp(name)?.status === 'running' &&
        settled(name) &&
        routeUpstreams(name).length > 0
    );
    return appPath;
  }

  async function redeploy(name: string, appPath: string, html: string, onBuilt?: () => void): Promise<void> {
    (platform as unknown as { appDeployTimes: Map<string, number> }).appDeployTimes.clear();
    let built = false;
    const unsubscribe = eventBus.subscribe('build:completed', (p) => {
      if (p.appId === name && !built) {
        built = true;
        onBuilt?.();
      }
    });
    await fs.writeFile(path.join(appPath, 'index.html'), html);
    eventBus.publish('app:update', { name, path: appPath, reason: 'edit', bypassCooldown: true });
    await waitFor(() => built);
    await waitFor(() => settled(name));
    unsubscribe();
  }

  const GUARDED = `${OPT_IN}mcp:\n  auth: drop\n`;
  const inPlace = (mcp = '') => `type: static\n${mcp}`;

  interface Route {
    owner?: string;
    upstream: unknown;
    mcpAuth?: { path: string };
  }
  const router = () =>
    (platform as unknown as {
      router: {
        getRoutes(): Route[];
        setUpstream: (...a: unknown[]) => Promise<unknown>;
        reloadNow: () => Promise<string>;
      };
    }).router;
  /** The path each of the app's routes guards, `-` for one with no guard. */
  const guardOf = (app: string): string =>
    router()
      .getRoutes()
      .filter(r => r.owner === app)
      .map(r => r.mcpAuth?.path ?? '-')
      .join(',');
  const caddyfile = () => fs.readFile(path.join(tempDir, 'Caddyfile'), 'utf-8');
  const stored = (app = 'site') => cfg(app)?.mcp;
  const DECLARED = { path: '/mcp', auth: 'drop', source: 'declared' };

  const manifest = (appPath: string, text: string) => fs.writeFile(path.join(appPath, 'drop.yaml'), text);
  async function redeployAs(appPath: string, text: string, html = 'v2'): Promise<void> {
    await manifest(appPath, text);
    await redeploy('site', appPath, html);
  }

  /**
   * The routes' guard at every moment a version of the app starts listening or
   * stops: what a request arriving then would meet.
   */
  function watchGuard(): string[] {
    const seen: string[] = [];
    const start = jest.mocked(fakeRuntime.start).getMockImplementation()!;
    const remove = jest.mocked(fakeRuntime.delete).getMockImplementation()!;
    jest.mocked(fakeRuntime.start).mockImplementation(async spec => {
      const info = await start(spec);
      seen.push(`up ${(await get(spec.port!)).body} ${guardOf('site')}`);
      return info;
    });
    jest.mocked(fakeRuntime.delete).mockImplementation(async name => {
      const server = servers.get(fakeRuntime.runtimeNameOf(name));
      if (server) seen.push(`down ${(await get((server.address() as { port: number }).port)).body} ${guardOf('site')}`);
      return remove(name);
    });
    return seen;
  }

  describe.each([
    ['replaced in place', (mcp: string) => inPlace(mcp)],
    ['cut over', (mcp: string) => `${OPT_IN}${mcp}`],
  ])('a standalone redeploy, %s', (_mode, yaml) => {
    const off = yaml('');
    const on = yaml('mcp:\n  auth: drop\n');

    it('turns the guard on, never serving the guarded version without it', async () => {
      platform = makePlatform();
      await platform.start();
      const appPath = await deployV1('site', off);
      expect(guardOf('site')).toBe('-');
      const seen = watchGuard();
      const switched = jest.spyOn(router(), 'setUpstream');
      const logged = jest.spyOn((platform as unknown as { logger: { info: (...a: unknown[]) => void } }).logger, 'info');

      await redeployAs(appPath, on);

      expect(stored()).toEqual(DECLARED);
      expect(guardOf('site')).toBe('/mcp');
      expect(await caddyfile()).toContain('forward_auth');
      expect(logged).toHaveBeenCalledWith('MCP guard of site: added on /mcp', 'ROUTER');
      const port = getStateManager().getApp('site')!.port!;
      if (_mode === 'replaced in place') {
        // The routes carry the guard while v1 still serves, and before v2 listens.
        expect(seen).toEqual(['down v1 /mcp', 'up v2 /mcp']);
      } else {
        // v2 starts beside v1, unrouted; upstream and guard change in one load.
        expect(seen[0]).toBe('up v2 -');
        expect(switched).toHaveBeenCalledWith('site', `localhost:${port}`, {
          mcpAuth: expect.objectContaining({ path: '/mcp' }),
        });
      }
    }, 30000);

    it.each([
      ['removing the block', ''],
      ['setting auth: none', 'mcp:\n  auth: none\n'],
    ])('turns the guard off by %s, and only once the guarded version is gone', async (_how, mcp) => {
      platform = makePlatform();
      await platform.start();
      const appPath = await deployV1('site', on);
      expect(stored()).toEqual(DECLARED);
      expect(guardOf('site')).toBe('/mcp');
      const seen = watchGuard();
      const real = router().setUpstream.bind(router());
      let storedAtSwitch: unknown;
      const switched = jest.spyOn(router(), 'setUpstream').mockImplementation((...args) => {
        storedAtSwitch = stored();
        return real(...args);
      });

      await redeployAs(appPath, yaml(mcp));

      expect(stored()).toEqual(mcp ? { path: '/mcp', auth: 'none', source: 'declared' } : undefined);
      expect(guardOf('site')).toBe('-');
      expect(await caddyfile()).not.toContain('forward_auth');
      const port = getStateManager().getApp('site')!.port!;
      if (_mode === 'replaced in place') {
        // v1 went away while its route still had the guard.
        expect(seen).toEqual(['down v1 /mcp', 'up v2 -']);
      } else {
        expect(seen[0]).toBe('up v2 /mcp');
        expect(switched).toHaveBeenCalledWith('site', `localhost:${port}`, { mcpAuth: null });
        // The removal is stored only once traffic has left the guarded version.
        expect(storedAtSwitch).toEqual(DECLARED);
      }
    }, 30000);

    it('moves a changed path', async () => {
      platform = makePlatform();
      await platform.start();
      const appPath = await deployV1('site', on);

      await redeployAs(appPath, yaml('mcp:\n  auth: drop\n  path: /api/mcp\n'));

      expect(stored()).toEqual({ ...DECLARED, path: '/api/mcp' });
      expect(guardOf('site')).toBe('/api/mcp');
    }, 30000);

    it('changes neither the stored value nor the guard when the build fails', async () => {
      platform = makePlatform();
      await platform.start();
      const appPath = await deployV1('site', on);
      const builder = (platform as unknown as { builder: { build: (...a: unknown[]) => unknown } }).builder;
      jest
        .spyOn(builder, 'build')
        .mockResolvedValue({ success: false, errors: [{ message: 'boom' }], duration: 1 } as never);

      await manifest(appPath, off);
      (platform as unknown as { appDeployTimes: Map<string, number> }).appDeployTimes.clear();
      eventBus.publish('app:update', { name: 'site', path: appPath, reason: 'edit', bypassCooldown: true });
      await waitFor(() => jest.mocked(builder.build).mock.calls.length > 0 && settled('site'));

      expect(stored()).toEqual(DECLARED);
      expect(guardOf('site')).toBe('/mcp');
    }, 30000);

    it('keeps the guard when the new drop.yaml cannot be parsed', async () => {
      platform = makePlatform();
      await platform.start();
      const appPath = await deployV1('site', on);

      await redeployAs(appPath, `${off}mcp:\n  auth: everyone\n`);

      expect(stored()).toEqual(DECLARED);
      expect(guardOf('site')).toBe('/mcp');
    }, 30000);
  });

  /** Caddy's answer to an awaited load, recorded in the runtime log with the guard it holds. */
  function watchLoads(outcome: 'ok' | 'rejected'): void {
    jest.spyOn(router(), 'reloadNow').mockImplementation(async () => {
      await new Promise(r => setTimeout(r, 50));
      log.push(`caddy ${guardOf('site')}`);
      return outcome;
    });
  }

  const DROP_BLOCK = 'mcp:\n  auth: drop\n';
  const started = expect.stringMatching(/^start site:/);

  async function inPlaceApp(mcp = '', overrides?: Partial<PlatformConfig>) {
    platform = makePlatform(overrides);
    await platform.start();
    const appPath = await deployV1('site', inPlace(mcp));
    log.length = 0;
    return { appPath, port: getStateManager().getApp('site')!.port! };
  }

  /** v1 still serves, unguarded as before, and nothing was taken down or stored. */
  async function untouched(port: number): Promise<void> {
    expect(log.filter(line => !line.startsWith('caddy'))).toEqual([]);
    expect((await get(port)).body).toBe('v1');
    expect(stored()).toBeUndefined();
    expect(guardOf('site')).toBe('-');
    expect(getStateManager().getApp('site')?.status).toBe('running');
  }

  it('gets a new guard into Caddy while the old version still serves', async () => {
    const { appPath } = await inPlaceApp();
    watchLoads('ok');

    await redeployAs(appPath, inPlace(DROP_BLOCK));

    expect(log[0]).toBe('caddy /mcp');
    expect(log[1]).toBe('delete site');
    expect(log[log.length - 1]).toEqual(started);
  }, 30000);

  it('takes a guard off only once the old version is gone', async () => {
    const { appPath } = await inPlaceApp(DROP_BLOCK);
    watchLoads('ok');

    await redeployAs(appPath, inPlace());

    expect(log[0]).toBe('delete site');
    expect(log.slice(-2)).toEqual(['caddy -', started]);
  }, 30000);

  it('moves a guarded path only once the old version is gone', async () => {
    const { appPath } = await inPlaceApp(DROP_BLOCK);
    watchLoads('ok');

    await redeployAs(appPath, inPlace(`${DROP_BLOCK}  path: /api/mcp\n`));

    expect(log[0]).toBe('delete site');
    expect(log.slice(-2)).toEqual(['caddy /api/mcp', started]);
  }, 30000);

  it('starts a version that drops the guard even when Caddy rejects that', async () => {
    const { appPath } = await inPlaceApp(DROP_BLOCK);
    watchLoads('rejected');

    await redeployAs(appPath, inPlace());

    expect(log[log.length - 1]).toEqual(started);
    expect(stored()).toBeUndefined();
    expect(getStateManager().getApp('site')?.status).toBe('running');
  }, 30000);

  it('keeps the old version serving when Caddy rejects an added guard, however often it is retried', async () => {
    const { appPath, port } = await inPlaceApp();
    watchLoads('rejected');

    await redeployAs(appPath, inPlace(DROP_BLOCK));
    await untouched(port);
    await redeployAs(appPath, inPlace(DROP_BLOCK), 'v3');
    await untouched(port);

    expect(log).toEqual(['caddy /mcp', 'caddy /mcp']);
  }, 30000);

  it('does not start a version whose guard cannot be written', async () => {
    const { appPath, port } = await inPlaceApp();
    const writer = router() as unknown as { writeCaddyfile: () => Promise<void> };
    jest.spyOn(writer, 'writeCaddyfile').mockRejectedValueOnce(new Error('disk full'));

    await redeployAs(appPath, inPlace(DROP_BLOCK));

    await untouched(port);
  }, 30000);

  it.each([
    ['running', 'refuses the start', 'v1'],
    ['stopped', 'has nothing to wait for', 'v2'],
  ])('with Caddy %s and its admin API unavailable, %s', async (status, _what, serving) => {
    const { appPath } = await inPlaceApp();
    const caddy = (platform as unknown as {
      caddyServer: { getStatus: () => string; reload: () => Promise<boolean> };
    }).caddyServer;
    const state = jest.spyOn(caddy, 'getStatus').mockReturnValue(status);
    const reload = jest.spyOn(caddy, 'reload').mockResolvedValue(true);
    jest.spyOn(router(), 'reloadNow').mockResolvedValue('unavailable');

    await redeployAs(appPath, inPlace(DROP_BLOCK));
    state.mockRestore();
    reload.mockRestore();

    expect((await get(getStateManager().getApp('site')!.port!)).body).toBe(serving);
    expect(stored()).toEqual(serving === 'v2' ? DECLARED : undefined);
  }, 30000);

  it('guards a former host of the app too', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await deployV1('site', inPlace('domains:\n  - old.example.test\n'));
    const seen = watchGuard();

    await redeployAs(appPath, inPlace(`domains:\n  - new.example.test\n${DROP_BLOCK}`));

    // Only the former host is routed when v2 starts, and it has the guard; the new one follows.
    expect(seen).toContain('up v2 /mcp');
    await waitFor(() => guardOf('site') === '/mcp,/mcp');
  }, 30000);

  it('puts the routes back into Caddy, guarded, before starting an app that has none', async () => {
    const { appPath } = await inPlaceApp();
    await (router() as unknown as { removeRoutesForApp(o: string): Promise<void> }).removeRoutesForApp('site');
    await manifest(appPath, inPlace(DROP_BLOCK));
    watchLoads('ok');

    await platform!.restartApp('site');

    expect(log[0]).toBe('caddy /mcp');
    expect(log[log.length - 1]).toEqual(started);
  }, 30000);

  it.each([
    ['replaced in place', inPlace],
    ['cut over', (mcp: string) => `${OPT_IN}${mcp}`],
  ])('with an unusable API port, keeps the old version serving: %s', async (_mode, yaml) => {
    platform = makePlatform({ apiPort: Number.NaN });
    await platform.start();
    const appPath = await deployV1('site', yaml(''));
    const port = getStateManager().getApp('site')!.port!;

    await redeployAs(appPath, yaml(DROP_BLOCK));

    expect((await get(port)).body).toBe('v1');
    expect(stored()).toBeUndefined();
    expect(getStateManager().getApp('site')?.status).toBe('running');
  }, 30000);

  it('a cutover puts an unchanged guard on every route it switches', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await deployV1('site', GUARDED);
    for (const route of router().getRoutes()) delete route.mcpAuth;

    await redeployAs(appPath, GUARDED);

    expect(guardOf('site')).toBe('/mcp');
  }, 30000);

  it('costs an app that never asks for a guard no awaited load', async () => {
    const { appPath } = await inPlaceApp('mcp:\n  auth: none\n');
    const reload = jest.spyOn(router(), 'reloadNow');

    await redeployAs(appPath, inPlace());
    await platform!.restartApp('site');

    expect(reload).not.toHaveBeenCalled();
  }, 30000);

  it.each([
    ['on', OPT_IN, GUARDED, undefined, '-'],
    ['off', GUARDED, OPT_IN, DECLARED, '/mcp'],
  ])('a switch Caddy rejects leaves the stored value and the routes as they were (guard %s)', async (_way, from, to, was, guard) => {
    platform = makePlatform();
    await platform.start();
    const appPath = await deployV1('site', from);
    const port = getStateManager().getApp('site')!.port!;
    // The switch's own reload: the only caller of reloadNow.
    const reload = jest.spyOn(router(), 'reloadNow').mockResolvedValueOnce('rejected');

    await redeployAs(appPath, to);

    expect(reload).toHaveBeenCalledTimes(1);

    expect(stored()).toEqual(was);
    expect(guardOf('site')).toBe(guard);
    expect(routeUpstreams('site')).toEqual([`localhost:${port}`]);
  }, 30000);

  it.each([
    ['on', OPT_IN, GUARDED, undefined, '-'],
    ['off', GUARDED, OPT_IN, DECLARED, '/mcp'],
  ])('a new version that never gets ready changes neither value nor routes (guard %s)', async (_way, from, to, was, guard) => {
    platform = makePlatform();
    await platform.start();
    const appPath = await deployV1('site', from);
    const port = getStateManager().getApp('site')!.port!;
    nextBehaviour = 'error-503';

    await redeployAs(appPath, to);

    expect(stored()).toEqual(was);
    expect(guardOf('site')).toBe(guard);
    expect(routeUpstreams('site')).toEqual([`localhost:${port}`]);
    expect((await get(port)).body).toBe('v1');
  }, 30000);

  it('a snapshot rollback brings back the guard of the restored tree', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await deployV1('site', inPlace('mcp:\n  auth: drop\n'));
    expect((await captureBeforeRedeploy('site')).captured).toBe(true);
    await redeployAs(appPath, inPlace());
    expect(guardOf('site')).toBe('-');

    await platform.rollbackApp('site');

    expect(stored()).toEqual(DECLARED);
    expect(guardOf('site')).toBe('/mcp');
  }, 30000);

  it('a held build changes nothing until it is promoted', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await deployV1('site', GUARDED);
    await getAppConfigService().updateConfig('site', { promotion: 'manual' });
    await redeployAs(appPath, OPT_IN);
    expect(stored()).toEqual(DECLARED);
    expect(guardOf('site')).toBe('/mcp');

    await platform.promoteApp('site');

    expect(stored()).toBeUndefined();
    expect(guardOf('site')).toBe('-');
  }, 30000);

  it('a rollback brings back the previous release with its guard', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await deployV1('site', GUARDED);
    await redeployAs(appPath, OPT_IN);
    expect(guardOf('site')).toBe('-');

    await platform.rollbackApp('site');

    expect(stored()).toEqual(DECLARED);
    expect(guardOf('site')).toBe('/mcp');
  }, 30000);

  it('a restart takes the guard from the tree it starts', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await deployV1('site', inPlace());
    await manifest(appPath, inPlace('mcp:\n  auth: drop\n'));
    const seen = watchGuard();

    await platform.restartApp('site');

    expect(stored()).toEqual(DECLARED);
    expect(guardOf('site')).toBe('/mcp');
    expect(seen[seen.length - 1]).toBe('up v1 /mcp');
  }, 30000);

  describe('on a worker', () => {
    beforeEach(() => {
      process.env.DROP_ROLE = 'worker';
    });
    afterEach(() => {
      delete process.env.DROP_ROLE;
    });

    const REFUSED = /mcp\.auth: drop is not supported on a worker/;
    const failure = (app: string) => getDeployTracker().getEpisodes(app)[0];
    /** The reasons the platform gave for deploys that failed. */
    function reasons(): string[] {
      const seen: string[] = [];
      eventBus.subscribe('build:failed', p => void seen.push(p.error.message));
      return seen;
    }

    async function workerPlatform(): Promise<jest.SpyInstance> {
      platform = makePlatform();
      await platform.start();
      const builder = (platform as unknown as { builder: { build: (...a: unknown[]) => unknown } }).builder;
      return jest.spyOn(builder, 'build');
    }

    it('gives the config store its write policy, which a standalone node does not have', async () => {
      await workerPlatform();
      await getAppConfigService().upsertConfig('other', { type: 'nodejs' });

      await expect(getAppConfigService().updateSystemConfig('other', { grantedApiScopes: ['users:create'] })).rejects.toMatchObject({
        code: 'NOT_SUPPORTED_ON_WORKER',
        feature: 'api-scopes',
      });
    }, 30000);

    it('redeploys an app that already stores the guard', async () => {
      await workerPlatform();
      const appPath = await deployV1('site', inPlace());
      Object.assign(cfg('site')!, { mcp: DECLARED });

      await redeployAs(appPath, inPlace('mcp:\n  auth: drop\n'));

      expect((await get(getStateManager().getApp('site')!.port!)).body).toBe('v2');
      expect(guardOf('site')).toBe('/mcp');
    }, 30000);

    it('refuses an attach and a detach before anything is provisioned, stopped or dropped', async () => {
      await workerPlatform();
      const appPath = await deployV1('site', inPlace());
      await manifest(appPath, inPlace('mcp:\n  auth: drop\n'));
      const databases = jest.requireMock('../managers/database').getDatabaseProvisioner();
      databases.provisionAppDatabase.mockClear();
      databases.backupAndDeleteAppDatabase.mockClear();
      const intent = jest.spyOn(getAppConfigService(), 'setServiceIntent');
      log.length = 0;

      for (const call of [
        () => platform!.attachService('site', 'postgres'),
        () => platform!.detachService('site', 'postgres'),
      ]) {
        await expect(call()).rejects.toMatchObject({ code: 'NOT_SUPPORTED_ON_WORKER' });
      }

      expect(databases.provisionAppDatabase).not.toHaveBeenCalled();
      expect(databases.backupAndDeleteAppDatabase).not.toHaveBeenCalled();
      expect(intent).not.toHaveBeenCalled();
      expect(log).toEqual([]);
    }, 30000);

    it('gives the caller a refusal met inside a cutover as itself', async () => {
      await workerPlatform();
      const appPath = await deployV1('site', OPT_IN);
      await redeployAs(appPath, OPT_IN);
      await manifest(cfg('site')!.previousRelease!.path as string, GUARDED);
      // As if the tree had changed after the check at the door.
      jest.spyOn(platform as unknown as { assertMcpStorable: () => Promise<void> }, 'assertMcpStorable').mockResolvedValue();

      await expect(platform!.rollbackApp('site')).rejects.toMatchObject({ code: 'NOT_SUPPORTED_ON_WORKER' });
    }, 30000);

    it('refuses a new app before anything is built, with the reason on the deploy', async () => {
      const build = await workerPlatform();
      const given = reasons();
      const appPath = path.join(webappsDir, 'site');
      await fs.mkdir(appPath, { recursive: true });
      await fs.writeFile(path.join(appPath, 'index.html'), 'v1');
      await manifest(appPath, GUARDED);

      eventBus.publish('app:detected', { name: 'site', path: appPath, type: undefined });
      await waitFor(() => getStateManager().getApp('site')?.status === 'errored' && settled('site'));

      expect(build).not.toHaveBeenCalled();
      expect(stored()).toBeUndefined();
      expect(guardOf('site')).toBe('');
      expect(getStateManager().getApp('site')?.error).toMatch(REFUSED);
      expect(failure('site')).toMatchObject({ status: 'failed' });
      expect(given).toEqual([expect.stringMatching(REFUSED)]);
    }, 30000);

    it.each([
      ['an app', undefined],
      ['a monorepo child', 'shop'],
    ])('refuses a redeploy of %s, which stays as it was', async (_label, group) => {
      const build = await workerPlatform();
      const appPath = await deployV1('site', inPlace());
      const given = reasons();
      if (group) await getAppConfigService().upsertConfig('site', { group });
      // Recorded after the start, without being awaited.
      await waitFor(() => cfg('site')?.sourceHash !== undefined);
      const before = { ...cfg('site') };
      const port = getStateManager().getApp('site')!.port!;
      build.mockClear();
      log.length = 0;

      await manifest(appPath, inPlace('mcp:\n  auth: drop\n'));
      (platform as unknown as { appDeployTimes: Map<string, number> }).appDeployTimes.clear();
      eventBus.publish('app:update', { name: 'site', path: appPath, reason: 'edit', bypassCooldown: true });
      await waitFor(() => given.length > 0 && settled('site'));
      expect(failure('site')?.status).toBe('failed');

      expect(build).not.toHaveBeenCalled();
      expect(log).toEqual([]);
      expect((await get(port)).body).toBe('v1');
      expect(cfg('site')).toEqual(before);
      expect(guardOf('site')).toBe('-');
      expect(getStateManager().getApp('site')).toMatchObject({ status: 'running', port, error: expect.stringMatching(REFUSED) });
      expect(given).toEqual([expect.stringMatching(REFUSED)]);
    }, 30000);

    it('refuses a restart of a tree that asks for the guard, before the app is taken down', async () => {
      await workerPlatform();
      const appPath = await deployV1('site', inPlace());
      await manifest(appPath, inPlace('mcp:\n  auth: drop\n'));
      log.length = 0;

      await expect(platform!.restartApp('site')).rejects.toMatchObject({ code: 'NOT_SUPPORTED_ON_WORKER' });

      expect(log).toEqual([]);
      expect(stored()).toBeUndefined();
      expect(getStateManager().getApp('site')?.status).toBe('running');
    }, 30000);

    it('refuses a snapshot rollback to a tree that asks for the guard, before anything is restored', async () => {
      await workerPlatform();
      const appPath = await deployV1('site', inPlace());
      await manifest(appPath, inPlace('mcp:\n  auth: drop\n'));
      expect((await captureBeforeRedeploy('site')).captured).toBe(true);
      await manifest(appPath, inPlace());
      await fs.writeFile(path.join(appPath, 'index.html'), 'v2');
      await waitFor(() => cfg('site')?.sourceHash !== undefined);
      const before = { ...cfg('site') };
      log.length = 0;

      await expect(platform!.rollbackApp('site')).rejects.toMatchObject({ code: 'NOT_SUPPORTED_ON_WORKER' });

      expect(await fs.readFile(path.join(appPath, 'drop.yaml'), 'utf-8')).toBe(inPlace());
      expect(await fs.readFile(path.join(appPath, 'index.html'), 'utf-8')).toBe('v2');
      expect(log).toEqual([]);
      expect(cfg('site')).toEqual(before);
    }, 30000);

    it('refuses a rollback to a release that asks for the guard, keeping both releases', async () => {
      await workerPlatform();
      const appPath = await deployV1('site', OPT_IN);
      await redeployAs(appPath, OPT_IN);
      const releases = () => [cfg('site')!.currentRelease?.path, cfg('site')!.previousRelease?.path];
      const before = releases();
      await manifest(before[1] as string, GUARDED);
      log.length = 0;

      await expect(platform!.rollbackApp('site')).rejects.toMatchObject({ code: 'NOT_SUPPORTED_ON_WORKER' });

      expect(releases()).toEqual(before);
      expect(log).toEqual([]);
    }, 30000);

    it('refuses to promote a held build that asks for the guard, and keeps it held', async () => {
      await workerPlatform();
      const appPath = await deployV1('site', OPT_IN);
      await getAppConfigService().updateConfig('site', { promotion: 'manual' });
      await redeployAs(appPath, OPT_IN);
      const held = cfg('site')!.pendingPromotion!;
      await manifest(held.releasePath as string, GUARDED);
      log.length = 0;

      await expect(platform!.promoteApp('site')).rejects.toMatchObject({ code: 'NOT_SUPPORTED_ON_WORKER' });

      expect(cfg('site')!.pendingPromotion).toEqual(held);
      expect(log).toEqual([]);
    }, 30000);

    it('clears the guard of an app that has it, on a redeploy with auth: none', async () => {
      await workerPlatform();
      const appPath = await deployV1('site', OPT_IN);
      // Put past the store, as a restored config file would be.
      Object.assign(cfg('site')!, { mcp: DECLARED });
      await (platform as unknown as { reconfigureRoute(name: string): Promise<void> }).reconfigureRoute('site');
      expect(guardOf('site')).toBe('/mcp');

      await redeployAs(appPath, `${OPT_IN}mcp:\n  auth: none\n`);

      expect(stored()).toEqual({ path: '/mcp', auth: 'none', source: 'declared' });
      expect(guardOf('site')).toBe('-');
    }, 30000);
  });
});
