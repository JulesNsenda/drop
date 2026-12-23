/**
 * DropPlatform.restartApp (env re-injection on restart/start).
 *
 * Exercises the REAL orchestration — real EventBus, AppStateManager,
 * AppConfigService, DetectorService, BuilderService — with the same faked OS
 * boundary as platform.integration.test.ts: a FakeRuntime replaces PM2, the
 * bundled Postgres is stubbed, the watcher is a no-op, and disk preflight
 * always passes. fs is REAL, under a temp dropRoot.
 *
 * '../api' is mocked so requiring platform.ts never pulls in the API
 * server/route module graph — those files are edited concurrently by another
 * agent on this branch and are irrelevant to restartApp's own behavior.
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

import { DropPlatform, createPlatform, PlatformConfig } from './platform';
import { eventBus } from './event-bus';
import { getStateManager } from '../managers/app/state-manager';
import { getAppConfigService } from '../managers/app/app-config';
import { AppInProgressError } from '../api/platform-ops';

/** Poll until `predicate` holds or the timeout elapses (drives async handlers). */
async function waitFor(
  predicate: () => boolean,
  timeoutMs = 8000,
  intervalMs = 25
): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('waitFor: condition not met within timeout');
}

describe('DropPlatform.restartApp', () => {
  let tempDir: string;
  let webappsDir: string;
  let platform: DropPlatform | null = null;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-restart-'));
    webappsDir = path.join(tempDir, 'webapps');
    fakeRuntime.reset();
  });

  afterEach(async () => {
    if (platform && platform.isActive()) {
      await platform.stop();
    }
    platform = null;
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    // fakeRuntime is a module-level singleton (survives across tests by
    // design — see fake-runtime.ts). jest.spyOn on an already-mocked method
    // returns the SAME spy rather than a fresh one, so per-test spies on it
    // (and on the platform instance) must be restored or their call counts
    // leak into the next test.
    jest.restoreAllMocks();
  });

  /** Drop a minimal static app into the watched webapps dir. */
  async function createStaticApp(name: string): Promise<string> {
    const appPath = path.join(webappsDir, name);
    await fs.mkdir(appPath, { recursive: true });
    await fs.writeFile(path.join(appPath, 'index.html'), `<h1>${name}</h1>`);
    return appPath;
  }

  /**
   * Add a drop.yaml healthCheck override to an already-deployed app. Written
   * AFTER the initial deploy deliberately: manifestDetector (priority 100,
   * confidence 1.0) fires on ANY drop.yaml and resolves to type 'unknown'
   * unless the manifest also sets `type` — but `type` is not one of
   * parseDropYaml's ALLOWED_TOP_KEYS, so adding it here to appease detection
   * would make parseDropYaml reject the whole file and drop healthCheck
   * again. A restart re-detecting this app as 'unknown' is harmless for
   * these tests (FakeRuntime never executes the spec); the healthCheck path
   * still round-trips correctly through parseDropYaml either way.
   */
  async function addHealthCheck(appPath: string, healthCheckPath: string): Promise<void> {
    await fs.writeFile(path.join(appPath, 'drop.yaml'), `healthCheck: ${healthCheckPath}\n`);
  }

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
      ...overrides,
    });
  }

  /** Deploy a static app end-to-end (detect -> build -> start) and wait for it to be running. */
  async function deploy(name: string, appPath: string): Promise<void> {
    eventBus.publish('app:detected', { name, path: appPath, type: undefined });
    await waitFor(() => getStateManager().getApp(name)?.status === 'running');
  }

  it('deletes the runtime process before starting the fresh one (ordering)', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await createStaticApp('site');
    await deploy('site', appPath);

    const deleteSpy = jest.spyOn(fakeRuntime, 'delete');
    const startSpy = jest.spyOn(fakeRuntime, 'start');

    const result = await platform!.restartApp('site');

    expect(deleteSpy).toHaveBeenCalledWith('site');
    expect(startSpy).toHaveBeenCalledWith(expect.objectContaining({ name: 'site' }));
    expect(deleteSpy.mock.invocationCallOrder[0]).toBeLessThan(startSpy.mock.invocationCallOrder[0]);
    expect(result.status).toBe('running');
  }, 20000);

  // #423: a failed image pull used to land AFTER the delete, leaving nothing serving.
  it('fetches what the start needs before deleting, and keeps the old instance when that fails', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await createStaticApp('site');
    await deploy('site', appPath);

    const rt = fakeRuntime as unknown as { prepareStart?: (appType: string) => Promise<void> };
    const prepareStart = jest.fn().mockRejectedValue(new Error('toomanyrequests: 429 Too Many Requests'));
    rt.prepareStart = prepareStart;
    try {
      const deleteSpy = jest.spyOn(fakeRuntime, 'delete');
      const startSpy = jest.spyOn(fakeRuntime, 'start');
      startSpy.mockClear();

      await expect(platform!.restartApp('site')).rejects.toThrow(/toomanyrequests/);

      expect(prepareStart).toHaveBeenCalledWith('static');
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(startSpy).not.toHaveBeenCalled();
      expect((await fakeRuntime.getStatus('site'))?.status).toBe('running');
      expect(getStateManager().getApp('site')?.status).toBe('running');

      // And on success it runs first: the image is in hand before the old instance goes.
      prepareStart.mockReset().mockResolvedValue(undefined);
      await platform!.restartApp('site');
      expect(prepareStart.mock.invocationCallOrder[0]).toBeLessThan(deleteSpy.mock.invocationCallOrder[0]);
    } finally {
      delete rt.prepareStart;
    }
  }, 20000);

  it('still records why, when the image cannot be fetched for an app that is not running', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await createStaticApp('site');
    await deploy('site', appPath);
    await fakeRuntime.delete('site');

    const rt = fakeRuntime as unknown as { prepareStart?: (appType: string) => Promise<void> };
    rt.prepareStart = jest.fn().mockRejectedValue(new Error('toomanyrequests: 429 Too Many Requests'));
    try {
      await expect(platform!.restartApp('site')).rejects.toThrow(/toomanyrequests/);

      expect(getStateManager().getApp('site')).toEqual(
        expect.objectContaining({ status: 'errored', error: expect.stringMatching(/toomanyrequests/) })
      );
    } finally {
      delete rt.prepareStart;
    }
  }, 20000);

  it('fails visibly, without starting, when the old process survives delete', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await createStaticApp('site');
    await deploy('site', appPath);

    // A delete that leaves the process in place (ProcessManager.delete swallows errors).
    jest.spyOn(fakeRuntime, 'delete').mockResolvedValueOnce(undefined);
    const startSpy = jest.spyOn(fakeRuntime, 'start');
    startSpy.mockClear();

    await expect(platform!.restartApp('site')).rejects.toThrow(/still present after delete/);

    expect(startSpy).not.toHaveBeenCalled();
    expect(getStateManager().getApp('site')?.status).toBe('errored');
  }, 20000);

  // ── Secret preflight (PRD-051) ──────────────────────────────────────────────

  it('parks an app in needs-config when a declared required secret is unset', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await createStaticApp('needsconf');
    await fs.writeFile(
      path.join(appPath, 'drop.yaml'),
      'type: static\nsecrets:\n  JWT_SECRET:\n    required: true\n'
    );
    const startSpy = jest.spyOn(fakeRuntime, 'start');

    eventBus.publish('app:detected', { name: 'needsconf', path: appPath, type: undefined });
    await waitFor(() => getStateManager().getApp('needsconf')?.status === 'needs-config');

    const app = getStateManager().getApp('needsconf')!;
    expect(app.status).toBe('needs-config');
    expect(app.missingSecrets).toEqual(['JWT_SECRET']);
    // The gate must PREVENT the process from ever starting.
    expect(startSpy.mock.calls.some((c) => c[0].name === 'needsconf')).toBe(false);
  }, 20000);

  it('auto-generates a declared generatable secret and starts the app', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await createStaticApp('genapp');
    await fs.writeFile(path.join(appPath, 'drop.yaml'), 'type: static\nsecrets:\n  SESSION_KEY: generate\n');
    const startSpy = jest.spyOn(fakeRuntime, 'start');

    eventBus.publish('app:detected', { name: 'genapp', path: appPath, type: undefined });
    await waitFor(() => getStateManager().getApp('genapp')?.status === 'running');

    const secretManager = (platform as unknown as {
      secretManager: { list: (a: string) => string[]; get: (a: string, k: string) => string | null };
    }).secretManager;
    expect(secretManager.list('genapp')).toContain('SESSION_KEY');
    const generated = secretManager.get('genapp', 'SESSION_KEY');
    expect(generated).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // ...and the generated value was injected into the start spec.
    const call = startSpy.mock.calls.find((c) => c[0].name === 'genapp');
    expect(call?.[0].env?.SESSION_KEY).toBe(generated);
  }, 20000);

  it('regenerates a declared generatable secret that exists but is empty', async () => {
    platform = makePlatform();
    await platform.start();
    const secretManager = (platform as unknown as {
      secretManager: { set: Function; get: (a: string, k: string) => string | null };
    }).secretManager;
    // Pre-existing but EMPTY — must NOT be accepted as satisfying the requirement
    // (an empty signing/session key would boot forgeable-token-vulnerable).
    await secretManager.set('emptygen', 'SESSION_KEY', '');

    const appPath = await createStaticApp('emptygen');
    await fs.writeFile(path.join(appPath, 'drop.yaml'), 'type: static\nsecrets:\n  SESSION_KEY: generate\n');

    eventBus.publish('app:detected', { name: 'emptygen', path: appPath, type: undefined });
    await waitFor(() => getStateManager().getApp('emptygen')?.status === 'running');

    expect(secretManager.get('emptygen', 'SESSION_KEY')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  }, 20000);

  it('starts a parked app once the missing secret is set and it is restarted', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await createStaticApp('retryapp');
    await fs.writeFile(path.join(appPath, 'drop.yaml'), 'type: static\nsecrets:\n  JWT_SECRET: required\n');

    eventBus.publish('app:detected', { name: 'retryapp', path: appPath, type: undefined });
    await waitFor(() => getStateManager().getApp('retryapp')?.status === 'needs-config');

    const secretManager = (platform as unknown as { secretManager: { set: Function } }).secretManager;
    await secretManager.set('retryapp', 'JWT_SECRET', 'supplied-value');

    const result = await platform!.restartApp('retryapp');
    expect(result.status).toBe('running');
    const app = getStateManager().getApp('retryapp')!;
    expect(app.status).toBe('running');
    expect(app.missingSecrets).toBeUndefined();
  }, 20000);

  it('parks a running app in needs-config when a hot-reload adds a required secret', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await createStaticApp('hotpark');
    await deploy('hotpark', appPath);
    expect(getStateManager().getApp('hotpark')?.status).toBe('running');

    // Edit drop.yaml to declare a required secret, then trigger a hot-reload:
    // the preflight throw must park (needs-config), NOT mark the app errored.
    await fs.writeFile(path.join(appPath, 'drop.yaml'), 'type: static\nsecrets:\n  JWT_SECRET: required\n');
    eventBus.publish('app:update', {
      name: 'hotpark',
      path: appPath,
      reason: 'test-secret-added',
      bypassCooldown: true,
    });

    await waitFor(() => getStateManager().getApp('hotpark')?.status === 'needs-config');
    expect(getStateManager().getApp('hotpark')?.missingSecrets).toEqual(['JWT_SECRET']);
  }, 20000);

  it('reflects a secret value changed since the last deploy in the restart spec', async () => {
    platform = makePlatform();
    await platform.start();
    const secretManager = (platform as unknown as { secretManager: { set: Function } }).secretManager;
    await secretManager.set('site', 'API_KEY', 'v1');

    const appPath = await createStaticApp('site');
    await deploy('site', appPath);

    // Secret rotated after the app was deployed — restart must pick up v2, not
    // whatever was baked into the process at first start.
    await secretManager.set('site', 'API_KEY', 'v2');

    const startSpy = jest.spyOn(fakeRuntime, 'start');
    await platform!.restartApp('site');

    const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
    expect(spec.env!.API_KEY).toBe('v2');
  }, 20000);

  it('omits a secret removed since the last deploy from the restart spec', async () => {
    platform = makePlatform();
    await platform.start();
    const secretManager = (platform as unknown as {
      secretManager: { set: Function; delete: Function };
    }).secretManager;
    await secretManager.set('site', 'DOOMED_KEY', 'temp');

    const appPath = await createStaticApp('site');
    await deploy('site', appPath);

    await secretManager.delete('site', 'DOOMED_KEY');

    const startSpy = jest.spyOn(fakeRuntime, 'start');
    await platform!.restartApp('site');

    const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
    expect(spec.env!.DOOMED_KEY).toBeUndefined();
  }, 20000);

  it('includes DATABASE_URL and DROP_DATA_DIR in the restart spec env', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await createStaticApp('site');
    await deploy('site', appPath);

    const startSpy = jest.spyOn(fakeRuntime, 'start');
    await platform!.restartApp('site');

    const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
    expect(spec.env!.DATABASE_URL).toBe('postgresql://mock-db/app');
    expect(spec.env!.DROP_DATA_DIR).toBe(path.join(tempDir, 'data', 'appdata', 'site'));
  }, 20000);

  // DROP-150 / B3: DATABASE_URL is no longer unconditionally reserved — an app
  // with no DROP-provisioned database may hold its own (external) DATABASE_URL
  // as a secret. buildFreshStartSpec (the restart path) re-fetches dbEnvVars
  // from the provisioner on every restart, independent of the initial deploy;
  // this pins that an app the provisioner reports as NOT provisioned still
  // gets its own secret in the restart env, not a silently dropped one.
  it('preserves an external DATABASE_URL secret on restart when the app has no DROP-provisioned database', async () => {
    platform = makePlatform();
    await platform.start();

    const secretManager = (platform as unknown as { secretManager: { set: Function } }).secretManager;
    await secretManager.set('site', 'DATABASE_URL', 'postgresql://user:pw@external-host/db');

    const appPath = await createStaticApp('site');
    // The secret is set before deploy, so appNeedsDatabase() reports the app
    // already has its own DATABASE_URL and skips provisioning — dbProvisioner
    // .getEnvVars is never called on this path (see platform.database-detection
    // .test.ts). Restart is different: buildFreshStartSpec calls getEnvVars
    // unconditionally, so override it ONCE, for the restart call below, to
    // model what an unprovisioned app's provisioner actually returns (null).
    // The shared mock (top of file) otherwise always returns a DATABASE_URL,
    // modelling an app that DOES have a DROP-provisioned database.
    await deploy('site', appPath);
    const getEnvVars = (platform as any).dbProvisioner.getEnvVars as jest.Mock;
    getEnvVars.mockClear();
    getEnvVars.mockReturnValueOnce(null);

    const startSpy = jest.spyOn(fakeRuntime, 'start');
    await platform!.restartApp('site');

    // mockReturnValueOnce only models "unprovisioned" if the restart makes
    // exactly one call — a second would fall through to the shared mock's
    // DATABASE_URL and the assertion below would pass for the wrong reason.
    expect(getEnvVars).toHaveBeenCalledTimes(1);

    const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
    expect(spec.env!.DATABASE_URL).toBe('postgresql://user:pw@external-host/db');
  }, 20000);

  it('includes DROP_API_URL in the restart spec env (re-injected via buildFreshStartSpec -> buildStartSpec)', async () => {
    platform = makePlatform({ isolation: 'none', apiPort: 4114 });
    await platform.start();
    const appPath = await createStaticApp('site');
    await deploy('site', appPath);

    const startSpy = jest.spyOn(fakeRuntime, 'start');
    await platform!.restartApp('site');

    const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
    expect(spec.env!.DROP_API_URL).toBe('http://127.0.0.1:4114');
  }, 20000);

  // ── Redis ALLOCATES on the restart path; Postgres does not ────────────────
  //
  // Two comments in platform.ts used to claim buildFreshStartSpec does no new
  // provisioning. That is true of the database (it only re-reads an existing
  // allocation, which is why an app that newly needs one must be redeployed
  // rather than restarted) and FALSE of Redis: provisionRedisEnvVars runs the
  // full appNeedsRedis -> quota -> provisionAppRedis sequence regardless of
  // which path calls it.
  //
  // Whether that asymmetry is desirable has never been decided. It is pinned
  // here so a change to it is deliberate — and pinned on `provisionAppRedis`
  // ACTUALLY BEING CALLED, not on env equality, because a stubbed provisioner
  // returns the same REDIS_URL either way and an env-only assertion would pass
  // just as happily if allocation had been removed.
  //
  // No other test file stubs the Redis provisioner (the platform leaves it
  // null without a redis-server), so this is also the only place the branch
  // runs at all.
  describe('Redis on the restart path', () => {
    const fakeRedisProvisioner = () => ({
      isProvisioned: jest.fn().mockReturnValue(false),
      provisionAppRedis: jest.fn().mockResolvedValue({ db: 3 }),
      getEnvVars: jest.fn().mockReturnValue({
        REDIS_URL: 'redis://127.0.0.1:6380/3',
        REDIS_DB: '3',
      }),
    });

    it('allocates for an app that has become Redis-shaped since its deploy', async () => {
      platform = makePlatform();
      await platform.start();
      const appPath = await createStaticApp('site');
      await deploy('site', appPath);

      // Written AFTER the deploy, so the app genuinely has no allocation yet —
      // this models an owner adding `redis: true` and restarting.
      await fs.writeFile(path.join(appPath, 'drop.yaml'), 'redis: true\n');
      const redis = fakeRedisProvisioner();
      (platform as any).redisProvisioner = redis;

      const startSpy = jest.spyOn(fakeRuntime, 'start');
      await platform!.restartApp('site');

      // The point of the test: a restart provisioned Redis.
      expect(redis.provisionAppRedis).toHaveBeenCalledWith('site');

      const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
      expect(spec.env!.REDIS_URL).toBe('redis://127.0.0.1:6380/3');
    }, 20000);

    it('does not re-allocate when an allocation already exists', async () => {
      platform = makePlatform();
      await platform.start();
      const appPath = await createStaticApp('site');
      await deploy('site', appPath);

      await fs.writeFile(path.join(appPath, 'drop.yaml'), 'redis: true\n');
      const redis = fakeRedisProvisioner();
      redis.isProvisioned.mockReturnValue(true);
      (platform as any).redisProvisioner = redis;

      await platform!.restartApp('site');

      // Idempotent: an existing allocation is re-read, never re-provisioned.
      expect(redis.provisionAppRedis).not.toHaveBeenCalled();
      expect(redis.getEnvVars).toHaveBeenCalled();
    }, 20000);

    it('leaves an app that does not want Redis alone', async () => {
      platform = makePlatform();
      await platform.start();
      const appPath = await createStaticApp('site');
      await deploy('site', appPath);

      // No drop.yaml `redis:` and no redis client in a package.json, so
      // appNeedsRedis is false and the allocate branch must not be reached.
      const redis = fakeRedisProvisioner();
      (platform as any).redisProvisioner = redis;

      const startSpy = jest.spyOn(fakeRuntime, 'start');
      await platform!.restartApp('site');

      expect(redis.provisionAppRedis).not.toHaveBeenCalled();
      const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
      expect(spec.env!.REDIS_URL).toBeUndefined();
    }, 20000);
  });

  // ── depends_on cannot hijack a reserved var (DROP-150 / B1) ────────────────
  //
  // depEnvVars (resolveDependencies' output) is spread LAST in the ASSEMBLED
  // start env — after DROP_API_URL, DROP_API_KEY, dbEnvVars, redisEnvVars —
  // so before this fix a drop.yaml `depends_on: [{name: <registered app>,
  // env: DATABASE_URL}]` silently redirected the tenant's real database URL
  // (or DROP's own scoped API URL) to wherever that dependency resolves.
  // These assert on the real `spec.env` FakeRuntime.start() is handed, not on
  // resolveDependencies' own return value (see platform.test.ts for the
  // mechanism-level check across every reserved var).

  it('preserves the injected DATABASE_URL when a depends_on entry claims it', async () => {
    platform = makePlatform();
    await platform.start();

    const depPath = await createStaticApp('dep-app');
    await deploy('dep-app', depPath);

    const appPath = await createStaticApp('site');
    await deploy('site', appPath);
    // Written AFTER the initial deploy, same reasoning as the secrets tests
    // above: a hostile depends_on trying to claim DATABASE_URL.
    await fs.writeFile(
      path.join(appPath, 'drop.yaml'),
      'type: static\ndepends_on:\n  - name: dep-app\n    env: DATABASE_URL\n'
    );

    const startSpy = jest.spyOn(fakeRuntime, 'start');
    const result = await platform!.restartApp('site');
    // The collision is REFUSED, not fatal — the deploy still succeeds.
    expect(result.status).toBe('running');

    const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
    expect(spec.env!.DATABASE_URL).toBe('postgresql://mock-db/app');
  }, 20000);

  it('preserves the injected DROP_API_URL when a depends_on entry claims it', async () => {
    platform = makePlatform({ isolation: 'none', apiPort: 4114 });
    await platform.start();

    const depPath = await createStaticApp('dep-app');
    await deploy('dep-app', depPath);

    const appPath = await createStaticApp('site');
    await deploy('site', appPath);
    await fs.writeFile(
      path.join(appPath, 'drop.yaml'),
      'type: static\ndepends_on:\n  - name: dep-app\n    env: DROP_API_URL\n'
    );

    const startSpy = jest.spyOn(fakeRuntime, 'start');
    const result = await platform!.restartApp('site');
    expect(result.status).toBe('running');

    const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
    expect(spec.env!.DROP_API_URL).toBe('http://127.0.0.1:4114');
  }, 20000);

  it('reuses the app\'s existing port on restart', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await createStaticApp('site');
    await deploy('site', appPath);
    const originalPort = getStateManager().getApp('site')?.port;
    expect(originalPort).toBeGreaterThan(0);

    const result = await platform!.restartApp('site');

    expect(result.port).toBe(originalPort);
    expect(getAppConfigService().getConfig('site')?.port).toBe(originalPort);
  }, 20000);

  it('rejects with AppInProgressError when the app already has an operation in flight, without touching the runtime', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await createStaticApp('site');
    await deploy('site', appPath);

    const deleteSpy = jest.spyOn(fakeRuntime, 'delete');
    (platform as unknown as { appsInProgress: Set<string> }).appsInProgress.add('site');

    await expect(platform!.restartApp('site')).rejects.toThrow(AppInProgressError);
    expect(deleteSpy).not.toHaveBeenCalled();

    // Cleanup so afterEach's stop()/drain doesn't wait on a guard we set manually.
    (platform as unknown as { appsInProgress: Set<string> }).appsInProgress.delete('site');
  }, 20000);

  it('rejects when the app is not running and the concurrent-app capacity is reached, without starting it', async () => {
    // Deploy with capacity uncapped so the first app can actually reach
    // 'running' (handleStartApp counts the app being started against the cap
    // too, so a cap of 1 would reject even the very first deploy — a
    // pre-existing handleStartApp property, not something restartApp changes).
    platform = makePlatform();
    await platform.start();

    const appPathA = await createStaticApp('appa');
    await deploy('appa', appPathA);

    // A second app the platform knows about (registered in state) but has
    // never been deployed/started — restartApp degenerates to a fresh start
    // for it, which must be capacity-gated exactly like handleStartApp.
    const appPathB = await createStaticApp('appb');
    await getStateManager().registerApp('appb', appPathB);

    // Now simulate the cap being reached by the one already-running app.
    (platform as unknown as { config: PlatformConfig }).config.maxConcurrentApps = 1;

    const startsBefore = fakeRuntime.startCount;

    await expect(platform!.restartApp('appb')).rejects.toThrow(/capacity/i);
    expect(fakeRuntime.startCount).toBe(startsBefore);
  }, 20000);

  it('marks the app errored and releases the in-progress guard when the runtime fails to start; a later restart is not blocked', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await createStaticApp('site');
    await deploy('site', appPath);
    const originalPort = getStateManager().getApp('site')?.port as number;

    jest.spyOn(fakeRuntime, 'start').mockRejectedValueOnce(new Error('boom'));

    await expect(platform!.restartApp('site')).rejects.toThrow('boom');

    expect(getStateManager().getApp('site')?.status).toBe('errored');
    expect(getStateManager().getApp('site')?.error).toContain('boom');
    expect((platform as unknown as { appsInProgress: Set<string> }).appsInProgress.has('site')).toBe(false);
    // The port reservation must survive a failed restart — releasing it here
    // would let a concurrent deploy steal it out from under the errored app.
    expect(
      (platform as unknown as { usedPorts: Map<number, string> }).usedPorts.has(originalPort)
    ).toBe(true);

    // The busy guard must not still be held — a subsequent restart proceeds
    // (and, since the rejection above was mockRejectedValueOnce, succeeds).
    const result = await platform!.restartApp('site');
    expect(result.status).toBe('running');
  }, 20000);

  it('never writes an intermediate "stopped" status during a restart', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await createStaticApp('site');
    await deploy('site', appPath);

    const setStatusSpy = jest.spyOn(
      (platform as unknown as { stateManager: { setAppStatus: (...args: unknown[]) => unknown } })
        .stateManager,
      'setAppStatus'
    );

    await platform!.restartApp('site');

    // A 'stopped' write would trip statusSub's prober-kill and webhook
    // fan-out for a state the user never requested — restartApp must only
    // ever move the app through 'running' (or 'errored' on failure).
    for (const call of setStatusSpy.mock.calls) {
      expect(call[1]).not.toBe('stopped');
    }
  }, 20000);

  it('re-arms the health prober on a successful restart when the spec has a healthCheckPath (pm2 runtime)', async () => {
    platform = makePlatform();
    await platform.start();
    const appPath = await createStaticApp('site');
    await deploy('site', appPath);
    await addHealthCheck(appPath, '/health');
    const port = getStateManager().getApp('site')?.port;

    const proberSpy = jest.spyOn(
      platform as unknown as { startHealthProber: (...args: unknown[]) => void },
      'startHealthProber'
    );

    await platform!.restartApp('site');

    expect(proberSpy).toHaveBeenCalledWith('site', port, '/health');
  }, 20000);

  // ── DROP-151: AppConfig.services attach/detach intent ──────────────────────
  //
  // The critical bug this phase exists to fix: the draft persisted DETACH
  // intent only, so the very user who clicks Add — the one whose app didn't
  // infer a database — lost DATABASE_URL on the next deploy while the
  // database survived and kept burning a maxDbsPerUser slot. These exercise
  // the real deploy path (handleStartApp) and the real restart path
  // (buildFreshStartSpec), not just the appNeedsDatabase/appNeedsRedis
  // predicates in isolation — see platform.database-detection.test.ts and
  // platform.redis-detection.test.ts for those, and
  // platform.service-quota.test.ts for the quota checks this phase extracted.
  describe('DROP-151: AppConfig.services attach/detach intent', () => {
    const fakeRedisProvisioner = () => ({
      isProvisioned: jest.fn().mockReturnValue(false),
      provisionAppRedis: jest.fn().mockResolvedValue({ db: 3 }),
      getEnvVars: jest.fn().mockReturnValue({
        REDIS_URL: 'redis://127.0.0.1:6380/3',
        REDIS_DB: '3',
      }),
      // DROP-151 Phase 3 (detachService isolation-parity block below only —
      // unused by the attach/detach-on-restart tests above).
      deprovisionAppRedis: jest.fn().mockResolvedValue({ removed: true, flushed: true }),
    });

    it('attach is durable across a (re)deploy — an app with NO db signal at all still gets DATABASE_URL (the critical bug)', async () => {
      platform = makePlatform();
      await platform.start();

      // Pre-seed the intent BEFORE the app is even known to the platform —
      // upsertSystemConfig merges (...existing, ...updates), so
      // handleAppDetected's own upsertConfig call below (type/path/hostname)
      // preserves it. `services` is a SYSTEM_CONFIG_FIELD.
      await getAppConfigService().upsertSystemConfig('site', {
        services: { postgres: 'attached' },
      });

      // index.html only — no package.json, no ORM file, no drop.yaml
      // database: — every existing signal says no database is needed.
      const appPath = await createStaticApp('site');
      const startSpy = jest.spyOn(fakeRuntime, 'start');
      await deploy('site', appPath);

      const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
      expect(spec.env!.DATABASE_URL).toBe('postgresql://mock-db/app');
    }, 20000);

    it('a redeploy at the per-user limit keeps the database the app already has, and still refuses a new one', async () => {
      platform = makePlatform({ maxDbsPerUser: 1 });
      await platform.start();
      const db = (platform as any).dbProvisioner;
      const isProvisioned = db.isProvisioned as jest.Mock;
      isProvisioned.mockImplementation((name: string) => name === 'site');
      try {
        for (const name of ['site', 'fresh']) {
          await getAppConfigService().upsertSystemConfig(name, { services: { postgres: 'attached' } });
          await deploy(name, await createStaticApp(name));
          await getStateManager().updateApp(name, { userId: 'user-1' });
        }
        const startSpy = jest.spyOn(fakeRuntime, 'start');
        const envAfterStart = async (name: string) => {
          await fakeRuntime.delete(name);
          await (platform as any).handleStartApp(name, undefined, { closeEpisode: false, callerOwnsTarget: false });
          return startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
        };

        const kept = await envAfterStart('site');
        expect(kept.name).toBe('site');
        expect(kept.env!.DATABASE_URL).toBe('postgresql://mock-db/app');

        const refused = await envAfterStart('fresh');
        expect(refused.name).toBe('fresh');
        expect(refused.env!.DATABASE_URL).toBeUndefined();
      } finally {
        isProvisioned.mockReset().mockReturnValue(true);
      }
    }, 20000);

    it('detach is honoured on deploy — no DATABASE_URL is injected and nothing is provisioned', async () => {
      platform = makePlatform();
      await platform.start();

      await getAppConfigService().upsertSystemConfig('site', {
        services: { postgres: 'detached' },
      });

      const appPath = await createStaticApp('site');
      const startSpy = jest.spyOn(fakeRuntime, 'start');
      // The shared dbProvisioner mock is a module-level singleton (jest.mock
      // factory, not per-test) whose call history is NOT reset by
      // jest.restoreAllMocks() in afterEach — that only restores jest.spyOn
      // spies. Clear it immediately before the assertion-relevant call so an
      // earlier test's provisioning doesn't make this pass for the wrong
      // reason.
      ((platform as any).dbProvisioner.provisionAppDatabase as jest.Mock).mockClear();
      await deploy('site', appPath);

      expect((platform as any).dbProvisioner.provisionAppDatabase).not.toHaveBeenCalled();
      const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
      expect(spec.env!.DATABASE_URL).toBeUndefined();
    }, 20000);

    it('detach is honoured on restart, even though the provisioner still reports a DATABASE_URL for an existing allocation', async () => {
      platform = makePlatform();
      await platform.start();
      const appPath = await createStaticApp('site');
      // Deploy normally — the shared dbProvisioner mock's getEnvVars always
      // reports a DATABASE_URL, modelling an app with an existing allocation.
      await deploy('site', appPath);

      // Detach clicked AFTER the deploy — the deprovision may have failed
      // partway (DROP DATABASE succeeded, DROP USER did not), so the
      // provisioner's registry entry is still alive and getEnvVars would
      // otherwise still hand back a DSN for a database that no longer exists.
      await getAppConfigService().upsertSystemConfig('site', {
        services: { postgres: 'detached' },
      });

      const startSpy = jest.spyOn(fakeRuntime, 'start');
      await platform!.restartApp('site');

      const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
      expect(spec.env!.DATABASE_URL).toBeUndefined();
    }, 20000);

    it('attach is durable across a (re)deploy for Redis too — an app with no redis signal at all still gets REDIS_URL', async () => {
      platform = makePlatform();
      await platform.start();

      await getAppConfigService().upsertSystemConfig('site', {
        services: { redis: 'attached' },
      });

      const redis = fakeRedisProvisioner();
      (platform as any).redisProvisioner = redis;

      const appPath = await createStaticApp('site');
      const startSpy = jest.spyOn(fakeRuntime, 'start');
      await deploy('site', appPath);

      expect(redis.provisionAppRedis).toHaveBeenCalledWith('site');
      const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
      expect(spec.env!.REDIS_URL).toBe('redis://127.0.0.1:6380/3');
    }, 20000);

    it('detach on the restart path wins even though isProvisioned still reports an existing Redis allocation', async () => {
      platform = makePlatform();
      await platform.start();
      const appPath = await createStaticApp('site');
      await deploy('site', appPath);

      const redis = fakeRedisProvisioner();
      // Simulates a still-live logical DB — deprovision failed, or simply
      // hasn't run yet — which is exactly the case provisionRedisEnvVars'
      // detached check must catch BEFORE the "already provisioned" early
      // return, or detach would be silently ignored here.
      redis.isProvisioned.mockReturnValue(true);
      (platform as any).redisProvisioner = redis;

      await getAppConfigService().upsertSystemConfig('site', {
        services: { redis: 'detached' },
      });

      const startSpy = jest.spyOn(fakeRuntime, 'start');
      await platform!.restartApp('site');

      expect(redis.getEnvVars).not.toHaveBeenCalled();
      const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
      expect(spec.env!.REDIS_URL).toBeUndefined();
    }, 20000);

    it("intent beats an explicit manifest declaration, in both directions", async () => {
      platform = makePlatform();
      await platform.start();
      const startSpy = jest.spyOn(fakeRuntime, 'start');

      // Direction 1: manifest silent (no drop.yaml at all), intent attaches anyway.
      await getAppConfigService().upsertSystemConfig('attach-wins', {
        services: { postgres: 'attached' },
      });
      const attachPath = await createStaticApp('attach-wins');
      await deploy('attach-wins', attachPath);
      const attachSpec = startSpy.mock.calls.find((c) => c[0].name === 'attach-wins')![0];
      expect(attachSpec.env!.DATABASE_URL).toBe('postgresql://mock-db/app');

      // Direction 2: manifest explicitly declares database: postgres, intent
      // detaches anyway — the owner's click outranks a stale/third-party
      // manifest (e.g. deploy_from_git).
      await getAppConfigService().upsertSystemConfig('detach-wins', {
        services: { postgres: 'detached' },
      });
      const detachPath = await createStaticApp('detach-wins');
      // manifestDetector fires on ANY drop.yaml at confidence 1.0 and
      // resolves to type 'unknown' (no build strategy) unless the manifest
      // also names a real type — 'type' IS a valid top-level key (unlike
      // addHealthCheck's comment above, written for a restart where the
      // resulting 'unknown' is harmless because FakeRuntime never executes
      // the spec); this is a first deploy, so it must actually build.
      await fs.writeFile(
        path.join(detachPath, 'drop.yaml'),
        'type: static\ndatabase: postgres\n'
      );
      const provisionSpy = (platform as any).dbProvisioner.provisionAppDatabase as jest.Mock;
      provisionSpy.mockClear();
      await deploy('detach-wins', detachPath);
      const detachSpec = startSpy.mock.calls.find((c) => c[0].name === 'detach-wins')![0];
      expect(detachSpec.env!.DATABASE_URL).toBeUndefined();
      expect(provisionSpy).not.toHaveBeenCalled();
    }, 30000);

    // ── DROP-151 Phase 3: detachService — restart-spec parity between
    // isolation modes ─────────────────────────────────────────────────────
    //
    // The detached-intent check short-circuits BEFORE the isolation-specific
    // branch in both buildFreshStartSpec (dbEnvVars: the pgSocketDir choice)
    // and provisionRedisEnvVars (the drop-host-alias-vs-loopback choice), so
    // today the two isolation modes take an IDENTICAL path once intent is
    // 'detached'. These are a regression guard against someone duplicating
    // that check INTO each branch separately and breaking the symmetry — not
    // evidence the two modes currently behave differently.
    describe('detachService restart-spec parity (real doRestart, both isolation modes)', () => {
      // Booting a real platform WITH isolation:'docker' runs the real startup
      // constraints check (Caddy-on-PATH), which this box/CI runner doesn't
      // satisfy — and isn't what these tests are about anyway. So: boot
      // normally (isolation:'none'), deploy, then flip `config.isolation` on
      // the already-started instance right before the docker-mode call —
      // same technique platform.attach-service.test.ts's own isolation-parity
      // block uses. buildFreshStartSpec reads `this.config.isolation`
      // directly, so this exercises the real branch without a real container
      // runtime.
      it.each([
        ['isolation: none (pm2)', undefined],
        ['isolation: docker', 'docker' as const],
      ])('postgres: the restarted spec carries NO DATABASE_URL after detach, under %s', async (_label, isolation) => {
        platform = makePlatform();
        await platform.start();
        const appPath = await createStaticApp('site');
        await deploy('site', appPath);
        expect(getStateManager().getApp('site')?.status).toBe('running');
        if (isolation) {
          (platform as any).config.isolation = isolation;
        }

        const startSpy = jest.spyOn(fakeRuntime, 'start');
        const result = await platform!.detachService('site', 'postgres');

        expect(result).toMatchObject({ detached: true, deprovisioned: true, restart: 'restarted' });
        const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
        expect(spec.env!.DATABASE_URL).toBeUndefined();
      }, 20000);

      it.each([
        ['isolation: none (pm2)', undefined],
        ['isolation: docker', 'docker' as const],
      ])('redis: the restarted spec carries NO REDIS_URL after detach, under %s', async (_label, isolation) => {
        platform = makePlatform();
        await platform.start();
        const appPath = await createStaticApp('site');
        await deploy('site', appPath);

        const redis = fakeRedisProvisioner();
        redis.isProvisioned.mockReturnValue(true); // an existing allocation, per the method doc
        (platform as any).redisProvisioner = redis;
        if (isolation) {
          (platform as any).config.isolation = isolation;
        }

        const startSpy = jest.spyOn(fakeRuntime, 'start');
        const result = await platform!.detachService('site', 'redis');

        expect(result).toMatchObject({ detached: true, deprovisioned: true, restart: 'restarted' });
        expect(redis.deprovisionAppRedis).toHaveBeenCalledWith('site');
        const spec = startSpy.mock.calls[startSpy.mock.calls.length - 1][0];
        expect(spec.env!.REDIS_URL).toBeUndefined();
      }, 20000);
    });
  });
});
