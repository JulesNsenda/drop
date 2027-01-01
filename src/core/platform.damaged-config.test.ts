/**
 * An app whose config file is damaged when DROP starts (multi-node M1, #448).
 *
 * The file is the only record of the app's rules, so the app is not deployed,
 * started or routed until the file is repaired or removed. No other app is
 * affected.
 *
 * The first block drives the gated-app case by hand: a loaded config service is
 * given to the platform, then the watcher's detection of the app and the route
 * emission run against a stubbed router. The second boots the REAL platform
 * twice over the same folder, with the same faked OS boundary as
 * platform.suspension.test.ts (FakeRuntime for PM2, the bundled Postgres
 * stubbed, the watcher a no-op, fs real under a temp root).
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { fakeRuntime } from './__testutils__/fake-runtime';

jest.mock('../api', () => ({
  createApiServer: jest.fn(() => ({
    initialize: jest.fn().mockResolvedValue(undefined),
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    reevaluate: jest.fn().mockResolvedValue(undefined),
  })),
  ApiServer: jest.fn(),
}));

jest.mock('../managers/runtime', () => {
  const actual = jest.requireActual('../managers/runtime');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { fakeRuntime: shared } = require('./__testutils__/fake-runtime');
  return { ...actual, getAppRuntime: jest.fn(() => shared), resetAppRuntime: jest.fn() };
});

jest.mock('../managers/database', () => {
  const server = {
    getStatus: jest.fn().mockReturnValue('running'),
    getPort: jest.fn().mockReturnValue(5433),
    getSocketDir: jest.fn().mockReturnValue(undefined),
    getConnectionString: jest.fn().mockReturnValue('postgresql://postgres@localhost:5433/postgres'),
    ensureReady: jest.fn().mockResolvedValue(undefined),
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
  };
  const provisioner = {
    initialize: jest.fn().mockResolvedValue(undefined),
    ensureInternalDatabase: jest.fn().mockResolvedValue({
      host: 'localhost',
      port: 5433,
      database: 'drop_internal',
      user: 'drop_admin',
      password: 'test',
      connectionString: 'postgresql://drop_admin:test@localhost:5433/drop_internal',
    }),
    getAppCredentials: jest.fn().mockReturnValue(null),
    getEnvVars: jest.fn().mockReturnValue({}),
    hasAppDatabase: jest.fn().mockReturnValue(false),
    listDatabases: jest.fn().mockReturnValue([]),
    isProvisioned: jest.fn().mockReturnValue(true),
    orphanDatabaseExists: jest.fn().mockResolvedValue(false),
  };
  return {
    PostgresBinaries: jest.fn(),
    PostgresServer: jest.fn().mockImplementation(() => server),
    getPostgresServer: jest.fn().mockReturnValue(server),
    resetPostgresServer: jest.fn(),
    DatabaseProvisioner: jest.fn().mockImplementation(() => provisioner),
    getDatabaseProvisioner: jest.fn().mockReturnValue(provisioner),
    resetDatabaseProvisioner: jest.fn(),
  };
});

jest.mock('./watcher', () => ({
  WatcherService: jest.fn().mockImplementation(() => ({
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    markAppKnown: jest.fn(),
  })),
}));

jest.mock('../utils/disk', () => ({
  ...jest.requireActual('../utils/disk'),
  hasEnoughDisk: jest.fn().mockResolvedValue({ ok: true, freeMb: 999999 }),
}));

import { createPlatform, type DropPlatform } from './platform';
import { eventBus } from './event-bus';
import { hasUnreadableConfig, refusalForApp } from './suspension-policy';
import { AppSuspendedError } from '../api/platform-ops';
import { runUploadPreflight } from '../api/upload-preflight';
import { getStateManager } from '../managers/app/state-manager';
import { getSuspensionStore } from '../managers/suspension';
import { loadEmptySuspensionStore } from './__testutils__/suspension';
import {
  getAppConfigService,
  resetAppConfigService,
  type AppConfig,
  type AppConfigService,
} from '../managers/app/app-config';
import { setPublicUrl } from '../api/runtime-config';
import { appProvisionKeyName, createApiKey, initializeAuth, resetAuth, verifyApiKey } from '../api/middleware/auth';

interface Boot {
  appConfigService: AppConfigService;
  revokeUngrantedKeys: () => Promise<void>;
  handleAppDetected: (payload: { name: string; path: string; type: string }) => Promise<void>;
  handleConfigureRoute: (name: string, port: number) => Promise<void>;
  router: unknown;
  stateManager: unknown;
}

const HEALTHY = [
  'name: board',
  'type: nodejs',
  'createdAt: "2026-01-01T00:00:00.000Z"',
  'access:',
  '  mode: drop-users',
  '  allow: [user-1]',
  '',
].join('\n');

describe('a gated app whose config file is damaged at start (standalone node, docker)', () => {
  let tempDir: string;
  let appDir: string;
  let configFile: string;
  const savedRole = process.env.DROP_ROLE;

  beforeEach(async () => {
    delete process.env.DROP_ROLE;
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-damaged-config-'));
    appDir = path.join(tempDir, 'apps', 'board');
    configFile = path.join(tempDir, 'data', 'appconf', 'webapps', 'board.yaml');
    await fs.mkdir(appDir, { recursive: true });
    await fs.mkdir(path.dirname(configFile), { recursive: true });
    await loadEmptySuspensionStore();
    setPublicUrl('https://dashboard.example.com');
    jest.spyOn(console, 'log').mockImplementation();
    jest.spyOn(console, 'error').mockImplementation();
  });

  afterEach(async () => {
    if (savedRole !== undefined) process.env.DROP_ROLE = savedRole;
    setPublicUrl(undefined);
    resetAuth();
    resetAppConfigService();
    jest.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** A platform with the configs on disk loaded, as they are at a start. */
  async function loadedPlatform(): Promise<{ platform: Boot; configs: AppConfigService }> {
    const platform = createPlatform({
      dropRoot: tempDir,
      appsDirectory: path.join(tempDir, 'apps'),
      logLevel: 'error',
      autoBuild: false,
      autoStart: false,
      caddyfilePath: path.join(tempDir, 'Caddyfile'),
      isolation: 'docker',
      enableApiAuth: true,
      enableHttps: true,
      enableAccessGate: true,
      domainSuffix: 'example.com',
    }) as unknown as Boot;
    const configs = getAppConfigService({
      configDir: path.dirname(configFile),
      webappsDir: path.join(tempDir, 'apps'),
    });
    await configs.initialize();
    platform.appConfigService = configs;
    return { platform, configs };
  }

  /** Start, as far as routing the app; resolves to its loaded config and the route that was emitted. */
  async function bootAndRoute(): Promise<{ config: AppConfig | undefined; route: { accessAuth?: unknown } }> {
    const { platform, configs } = await loadedPlatform();
    const addRoute = jest.fn().mockResolvedValue(undefined);
    platform.router = { addRoute };
    platform.stateManager = {
      registerApp: jest.fn().mockResolvedValue(undefined),
      updateApp: jest.fn().mockResolvedValue(undefined),
      setAccessGateUnapplied: jest.fn().mockResolvedValue(undefined),
      getApp: jest.fn().mockReturnValue(undefined),
    };

    await platform.handleAppDetected({ name: 'board', path: appDir, type: 'nodejs' });
    await platform.handleConfigureRoute('board', 4000);

    expect(addRoute).toHaveBeenCalledTimes(1);
    return { config: configs.getConfig('board'), route: addRoute.mock.calls[0][0] };
  }

  it('keeps its rule when the file is sound (the control for the case below)', async () => {
    await fs.writeFile(configFile, HEALTHY);

    const { config, route } = await bootAndRoute();

    expect(config?.access?.allow).toEqual(['user-1']);
    expect(route.accessAuth).toMatchObject({ appName: 'board' });
  });

  it.each<[string, string, boolean]>([
    ['keeps its API key over the boot sweep when the file is sound', '', true],
    ['loses its API key to the boot sweep when the file is set aside', 'env: [unclosed\n', false],
  ])('%s', async (_label, damage, works) => {
    await fs.writeFile(configFile, `${HEALTHY}grantedApiScopes: [users:create]\n${damage}`);
    resetAuth();
    await initializeAuth({ credentialsPath: path.join(tempDir, 'credentials.json') });
    const { key } = await createApiKey(appProvisionKeyName('board'), 'none', undefined, ['users:create']);

    const { platform } = await loadedPlatform();
    await platform.revokeUngrantedKeys();

    expect((await verifyApiKey(key)) !== null).toBe(works);
  });

  it('is not onboarded or routed when the file is damaged; only the set-aside file is there', async () => {
    const damaged = `${HEALTHY}env: [unclosed\n`;
    await fs.writeFile(configFile, damaged);
    const { platform, configs } = await loadedPlatform();
    const addRoute = jest.fn().mockResolvedValue(undefined);
    platform.router = { addRoute };
    platform.stateManager = {
      registerApp: jest.fn().mockResolvedValue(undefined),
      updateApp: jest.fn().mockResolvedValue(undefined),
      getApp: jest.fn().mockReturnValue(undefined),
    };

    await platform.handleAppDetected({ name: 'board', path: appDir, type: 'nodejs' });
    await platform.handleConfigureRoute('board', 4000);

    expect(addRoute).not.toHaveBeenCalled();
    expect(configs.getConfig('board')).toBeUndefined();
    const files = await fs.readdir(path.dirname(configFile));
    expect(files).toEqual([expect.stringMatching(/^board\.yaml\.unreadable-\d+$/)]);
    expect(await fs.readFile(path.join(path.dirname(configFile), files[0]), 'utf-8')).toBe(damaged);
  });
});

interface Running {
  appsInProgress: Set<string>;
  appConfigService: AppConfigService;
  healthProbers: Map<string, unknown>;
  router: { getRoutes: () => Array<{ owner?: string }>; removeRoutesForApp: (name: string) => Promise<void> };
  handleConfigureRoute: (name: string, port: number) => Promise<void>;
  enforceSuspensions: (opts: { quiet: boolean }) => Promise<void>;
  redeployApp: (name: string, actor: object) => Promise<unknown>;
  logger: Record<'info' | 'warn' | 'error', (message: string, context?: string) => void>;
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor: condition not met within timeout');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const DAMAGE = 'env: [unclosed\n';

describe('an app with a damaged config across restarts (booted platform)', () => {
  let tempDir: string;
  let webappsDir: string;
  let configDir: string;
  let platform: DropPlatform | null = null;
  const running = (): Running => platform as unknown as Running;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-damaged-boot-'));
    webappsDir = path.join(tempDir, 'webapps');
    configDir = path.join(tempDir, 'data', 'appconf', 'webapps');
    fakeRuntime.reset();
    jest.spyOn(console, 'log').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
    jest.spyOn(console, 'error').mockImplementation();
  });

  afterEach(async () => {
    await shutDown();
    jest.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function boot(): Promise<void> {
    platform = createPlatform({
      dropRoot: tempDir,
      appsDirectory: webappsDir,
      logLevel: 'error',
      autoBuild: true,
      autoStart: true,
      enableApi: false,
      enableHttps: false,
      caddyfilePath: path.join(tempDir, 'Caddyfile'),
    });
    await platform.start();
  }

  async function shutDown(): Promise<void> {
    if (platform?.isActive()) await platform.stop();
    platform = null;
  }

  async function writeApp(name: string, files: Record<string, string> = {}): Promise<string> {
    const appPath = path.join(webappsDir, name);
    for (const [file, content] of Object.entries({ 'index.html': `<h1>${name}</h1>`, ...files })) {
      await fs.mkdir(path.dirname(path.join(appPath, file)), { recursive: true });
      await fs.writeFile(path.join(appPath, file), content);
    }
    return appPath;
  }

  /** What the watcher's scan publishes for a folder it finds. */
  function detect(name: string): void {
    eventBus.publish('app:detected', { name, path: path.join(webappsDir, name), type: undefined, origin: 'watcher' });
  }

  /** Let everything an event started run to its end. */
  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 200));
    await waitFor(() => running().appsInProgress.size === 0);
  }

  async function deploy(name: string, files?: Record<string, string>): Promise<void> {
    await writeApp(name, files);
    detect(name);
    await waitFor(
      () => getStateManager().getApp(name)?.status === 'running' && !running().appsInProgress.has(name)
    );
  }

  /** Deploy `board` and `other`, then stop the platform, leaving their processes up. */
  async function deployTwoAndStop(): Promise<void> {
    await boot();
    await deploy('board');
    await deploy('other');
    await shutDown();
    expect(fakeRuntime.runningNames().sort()).toEqual(['board', 'other']);
  }

  const configFile = (name: string): string => path.join(configDir, `${name}.yaml`);

  async function damage(name: string): Promise<void> {
    await fs.appendFile(configFile(name), DAMAGE);
  }

  const listConfigs = async (): Promise<string[]> => (await fs.readdir(configDir)).sort();

  async function setAsideFile(name: string): Promise<string> {
    const files = await listConfigs();
    return path.join(configDir, files.find((file) => file.startsWith(`${name}.yaml.unreadable-`))!);
  }

  /** What an operator does with DROP stopped: fix the set-aside file and give it its name back. */
  async function repair(name: string): Promise<void> {
    const aside = await setAsideFile(name);
    const content = await fs.readFile(aside, 'utf-8');
    await fs.writeFile(configFile(name), content.replace(DAMAGE, ''));
    await fs.rm(aside);
  }

  const routed = (name: string): boolean => running().router.getRoutes().some((r) => r.owner === name);

  /** Ask for the app's route, as every path that routes one does. */
  async function route(name: string): Promise<boolean> {
    await running().handleConfigureRoute(name, 4000);
    return routed(name);
  }

  const reason = 'config-unreadable';
  const appOf = (name: string) => getStateManager().getApp(name)!;

  it('stops what was still running, routes and onboards nothing, and leaves the other app alone', async () => {
    await deployTwoAndStop();
    await damage('board');

    await boot();

    expect(fakeRuntime.runningNames()).toEqual(['other']);
    expect(appOf('board')).toMatchObject({ status: 'errored' });
    expect(appOf('board').error).toContain('saved settings could not be loaded');
    expect(appOf('board').error).not.toContain('board.yaml');
    const starts = fakeRuntime.startCount;

    detect('board');
    await settle();

    expect(fakeRuntime.startCount).toBe(starts);
    expect(fakeRuntime.runningNames()).toEqual(['other']);
    expect(appOf('board').status).toBe('errored');
    expect(running().healthProbers.has('board')).toBe(false);
    // No fresh config beside the set-aside one.
    expect(await listConfigs()).not.toContain('board.yaml');
    expect(await route('board')).toBe(false);
    expect(await route('other')).toBe(true);
    expect(refusalForApp('other')).toBeNull();
  }, 60000);

  it('refuses every way of starting or deploying it, and names the file to an admin only', async () => {
    await deployTwoAndStop();
    await damage('board');
    await boot();
    const starts = fakeRuntime.startCount;

    for (const attempt of [
      () => platform!.restartApp('board'),
      () => platform!.rollbackApp('board'),
      () => platform!.promoteApp('board'),
      () => platform!.attachService('board', 'redis'),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'APP_SUSPENDED', reason });
    }
    const redeploy = await running().redeployApp('board', {});
    expect(redeploy).toEqual({ refused: expect.objectContaining({ code: 'APP_SUSPENDED', suspension: reason }) });
    const update = { name: 'board', path: path.join(webappsDir, 'board'), reason: 'test', bypassCooldown: true };
    eventBus.publish('app:update', update);
    await settle();
    const preflight = await runUploadPreflight({ role: 'admin', userId: 'admin-1' } as never, 'board');
    expect(preflight).toMatchObject({ ok: false, error: { reason } });
    expect(fakeRuntime.startCount).toBe(starts);
    expect(fakeRuntime.runningNames()).toEqual(['other']);

    const refusal = new AppSuspendedError('board', reason);
    expect(refusal.messageFor(true)).toContain("'board.yaml.unreadable-*'");
    expect(refusal.messageFor(false)).toContain('saved settings could not be loaded');
    expect(refusal.messageFor(false)).not.toContain('yaml');
    expect(refusal.messageFor(true)).toContain("rename it back to 'board.yaml', or remove it");
    expect(refusal.messageFor(false)).toContain('repair the settings file and restore its name, or remove it');
    for (const text of [refusal.messageFor(true), refusal.messageFor(false)]) {
      expect(text).toContain("discards the app's access rule, API scopes and domains");
    }
    // The other app restarts as before.
    await expect(platform!.restartApp('other')).resolves.toMatchObject({ status: 'running' });
  }, 60000);

  it('is brought back with its rule once the file is repaired', async () => {
    await deployTwoAndStop();
    await boot();
    await running().appConfigService.setAccessPolicy('board', () => ({ mode: 'drop-users', allow: ['user-1'] }));
    await shutDown();
    await damage('board');
    await boot();
    detect('board');
    await settle();
    await shutDown();

    await repair('board');
    await boot();
    detect('board');
    await waitFor(() => appOf('board').status === 'running' && !running().appsInProgress.has('board'));

    expect(fakeRuntime.runningNames().sort()).toEqual(['board', 'other']);
    expect(running().appConfigService.getConfig('board')?.access?.allow).toEqual(['user-1']);
    expect(appOf('board').error).toBeUndefined();
    expect(refusalForApp('board')).toBeNull();
  }, 60000);

  it('starts fresh once the file is removed', async () => {
    await deployTwoAndStop();
    await damage('board');
    await boot();
    await shutDown();

    await fs.rm(await setAsideFile('board'));
    await boot();
    detect('board');
    await waitFor(() => appOf('board').status === 'running' && !running().appsInProgress.has('board'));

    expect(running().appConfigService.getConfig('board')?.access).toBeUndefined();
    expect(refusalForApp('board')).toBeNull();
  }, 60000);

  it('stays stopped through damage and repair when its user had stopped it', async () => {
    await deployTwoAndStop();
    await boot();
    // What `POST /apps/board/stop` does.
    await fakeRuntime.delete('board');
    await getStateManager().setAppStatus('board', 'stopped');
    await shutDown();
    await damage('board');

    await boot();
    detect('board');
    await settle();
    expect(appOf('board').status).toBe('stopped');
    await shutDown();

    await repair('board');
    await boot();
    detect('board');
    await settle();
    expect(appOf('board').status).toBe('stopped');
    expect(fakeRuntime.runningNames()).toEqual(['other']);
  }, 60000);

  it('is held beside a fresh config of its name (the skeleton an earlier boot could write)', async () => {
    await deployTwoAndStop();
    await fs.writeFile(path.join(configDir, 'board.yaml.unreadable-1'), `${HEALTHY}${DAMAGE}`);

    await boot();
    detect('board');
    await settle();

    expect(running().appConfigService.getConfig('board')).toBeDefined();
    expect(fakeRuntime.runningNames()).toEqual(['other']);
    expect(await route('board')).toBe(false);
  }, 60000);

  it('keeps its default host: another app cannot claim it through domains', async () => {
    await deployTwoAndStop();
    await damage('board');
    await boot();
    await writeApp('other', { 'drop.yaml': 'domains:\n  - board.localhost\n  - mine.example.com\n' });
    const warn = jest.spyOn(running().logger, 'warn');

    await running().router.removeRoutesForApp('other');
    await route('other');

    const hosts = running()
      .router.getRoutes()
      .filter((r) => r.owner === 'other')
      .map((r) => (r as { hostname?: string }).hostname);
    // The other one is withheld too, as any new domain is while a config is unreadable.
    expect(hosts).toEqual(['other.localhost']);
    expect(warn.mock.calls.map(([message]) => message)).toContainEqual(
      expect.stringContaining("Refusing domain 'board.localhost' for other: already claimed")
    );
  }, 60000);

  it('is held while the suspension store cannot be read', async () => {
    await deployTwoAndStop();
    await damage('board');
    await fs.mkdir(path.join(tempDir, 'data', 'drop-svc'), { recursive: true });
    await fs.writeFile(path.join(tempDir, 'data', 'drop-svc', 'suspensions.json'), '{ not json');

    await boot();

    expect(refusalForApp('other')).toEqual({ reason: 'store-unreadable' });
    expect(refusalForApp('board')).toEqual({ reason });
    expect(fakeRuntime.runningNames()).toEqual(['other']);
    expect(await route('board')).toBe(false);
  }, 60000);

  it('removes an instance of it that nothing else of ours knows', async () => {
    await deployTwoAndStop();
    await damage('board');
    await fs.rm(path.join(tempDir, 'data', 'drop-svc', 'apps.json'));

    await boot();

    expect(fakeRuntime.runningNames()).toEqual(['other']);
  }, 60000);

  it('says nothing more on later enforcement passes', async () => {
    await deployTwoAndStop();
    await damage('board');
    await boot();
    detect('board');
    await settle();
    const warn = jest.spyOn(running().logger, 'warn');

    await running().enforceSuspensions({ quiet: true });

    expect(warn.mock.calls.filter(([message]) => message.includes("'board'"))).toEqual([]);
  }, 60000);

  it('is not lifted by an unsuspend, which clears the suspension it was also under', async () => {
    await deployTwoAndStop();
    await damage('board');
    await boot();
    await platform!.suspendApp('board', 'admin-1');
    expect(appOf('board')).toMatchObject({ status: 'stopped', error: 'Suspended by admin' });
    // Onboarding a suspended app whose config cannot be loaded writes nothing either.
    detect('board');
    await settle();

    await platform!.unsuspendApp('board');

    expect(getSuspensionStore().list()).toEqual([]);
    expect(refusalForApp('board')).toEqual({ reason });
    expect(appOf('board').status).toBe('stopped');
    expect(appOf('board').error).toBeUndefined();
    await expect(platform!.restartApp('board')).rejects.toMatchObject({ reason });
    expect(await listConfigs()).not.toContain('board.yaml');
  }, 60000);

  it('can be deleted, which removes the set-aside files of exactly that name and frees it', async () => {
    await deployTwoAndStop();
    await damage('board');
    await fs.writeFile(path.join(configDir, 'board-api.yaml.unreadable-1'), DAMAGE);
    await boot();

    // What DELETE /apps/:name does with the platform's parts.
    await getStateManager().removeApp('board');
    await running().appConfigService.deleteConfig('board');
    await fs.rm(path.join(webappsDir, 'board'), { recursive: true, force: true });
    await platform!.purgeAppArtifacts('board');

    expect(await listConfigs()).toEqual(['board-api.yaml.unreadable-1', 'other.yaml']);
    expect(refusalForApp('board')).toBeNull();
    expect(hasUnreadableConfig('board-api')).toBe(true);
    await deploy('board');
    expect(fakeRuntime.runningNames().sort()).toEqual(['board', 'other']);
  }, 60000);

  const setDropYaml = (name: string, domains: string[]): Promise<void> =>
    fs.writeFile(path.join(webappsDir, name, 'drop.yaml'), `domains: [${domains.join(', ')}]\n`);
  const domainsOf = (name: string): string[] | undefined => running().appConfigService.getConfig(name)?.domains;
  const hostsOf = (name: string): Array<string | undefined> =>
    running()
      .router.getRoutes()
      .filter((r) => r.owner === name)
      .map((r) => (r as { hostname?: string }).hostname)
      .sort();

  it('gives no app a domain it does not hold yet while any config is unreadable', async () => {
    await boot();
    await deploy('board');
    await deploy('other');
    await setDropYaml('board', ['shop.example.com']);
    await setDropYaml('other', ['own.example.com']);
    await route('board');
    await route('other');
    await shutDown();
    await damage('board');
    const listed = ['own.example.com', 'other.localhost', 'seen.example.com'];
    await setDropYaml('other', [...listed, 'shop.example.com', 'new.example.com']);
    await boot();
    await getStateManager().updateApp('other', { customDomain: 'seen.example.com' });
    await running().appConfigService.updateSystemConfig('other', {
      customDomainVerified: { domain: 'seen.example.com', verifiedAt: 'x' },
    });
    const warn = jest.spyOn(running().logger, 'warn');

    expect(await route('other')).toBe(true);

    expect(hostsOf('other')).toEqual([...listed].sort());
    expect(domainsOf('other')).toEqual(listed);
    const withheld = warn.mock.calls.filter(([message]) => message.includes('new domain(s)'));
    expect(withheld).toHaveLength(1);
    expect(withheld[0][0]).toContain('new domain(s) shop.example.com, new.example.com:');
    expect(withheld[0][0]).toContain('config could not be loaded');

    await shutDown();
    await repair('board');
    await boot();
    await route('other');

    // The free one is picked up; the repaired app's stays its own.
    expect(domainsOf('other')).toEqual([...listed, 'new.example.com']);
    expect(domainsOf('board')).toEqual(['shop.example.com']);
  }, 90000);

  const HELD_TEXT = 'saved settings could not be loaded';

  it('drops the text and is deployed again once nothing holds it, a stopped app staying stopped', async () => {
    await boot();
    await deploy('board');
    await deploy('other');
    await deploy('third');
    await fakeRuntime.delete('third');
    await getStateManager().setAppStatus('third', 'stopped', { error: 'boom' });
    await shutDown();
    await damage('board');
    await damage('other');
    await boot();
    await getStateManager().setAppStatus('other', 'stopped');
    expect(appOf('other').error).toContain(HELD_TEXT);
    await shutDown();
    // Still held: the text of a stopped app stays.
    await boot();
    expect(appOf('other').error).toContain(HELD_TEXT);
    await shutDown();
    await repair('board');
    await repair('other');
    // Seen right after boot: the store cannot answer, so nothing else rewrites the status.
    await fs.writeFile(path.join(tempDir, 'data', 'drop-svc', 'suspensions.json'), '{not json');

    await boot();

    expect(appOf('board').error ?? '').not.toContain(HELD_TEXT);
    expect(appOf('board').status).not.toBe('errored');
    expect(appOf('other').status).toBe('stopped');
    expect(appOf('other').error).toBeUndefined();
    expect(appOf('third').error).toBe('boom');
  }, 90000);

  it('is stopped and marked when the set-aside file spells its name in another case', async () => {
    await deployTwoAndStop();
    await fs.writeFile(path.join(configDir, 'Board.yaml.unreadable-1'), DAMAGE);

    await boot();

    expect(fakeRuntime.runningNames()).toEqual(['other']);
    expect(appOf('board').status).toBe('errored');
    expect(appOf('board').error).toContain(HELD_TEXT);
  }, 60000);

  it('reads errored as soon as a never-seen app is detected', async () => {
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, 'fresh.yaml.unreadable-1'), DAMAGE);
    await writeApp('fresh');
    await boot();
    const warn = jest.spyOn(running().logger, 'warn');

    detect('fresh');
    await settle();

    expect(warn.mock.calls.map(([message]) => message)).toContainEqual(
      expect.stringContaining("rename it back to 'fresh.yaml', or remove it")
    );
    expect(appOf('fresh')).toMatchObject({ status: 'errored' });
    expect(appOf('fresh').error).toContain(HELD_TEXT);
    expect(await listConfigs()).toEqual(['fresh.yaml.unreadable-1']);
  }, 60000);

  it('writes no state on a second enforcement pass', async () => {
    await deployTwoAndStop();
    await damage('board');
    await boot();
    await running().enforceSuspensions({ quiet: true });
    const writes = [jest.spyOn(getStateManager(), 'setAppStatus'), jest.spyOn(getStateManager(), 'updateApp')];

    await running().enforceSuspensions({ quiet: true });

    for (const write of writes) expect(write.mock.calls.filter(([name]) => name === 'board')).toEqual([]);
  }, 60000);

  describe('a monorepo group', () => {
    const ROOT = 'services:\n  api:\n    path: api\n    type: static\n  web:\n    path: web\n    type: static\n';
    const sources = { 'drop.yaml': ROOT, 'api/index.html': 'api v1', 'web/index.html': 'web v1' };

    async function deployGroupAndStop(): Promise<void> {
      await boot();
      await writeApp('shop', sources);
      detect('shop');
      await waitFor(
        () =>
          getStateManager().getApp('shop-api')?.status === 'running' &&
          getStateManager().getApp('shop-web')?.status === 'running' &&
          running().appsInProgress.size === 0
      );
      await shutDown();
      await writeApp('shop', { ...sources, 'api/index.html': 'api v2', 'web/index.html': 'web v2' });
    }

    const childPage = (child: string): Promise<string> =>
      fs.readFile(path.join(webappsDir, child, 'index.html'), 'utf-8');

    // With its folder and its state entry gone too, nothing but the refusal keeps
    // the expansion from making the child anew.
    it.each<[string, boolean]>([
      ['its folder kept', false],
      ['its folder and state entry gone', true],
    ])('neither copies nor configures a damaged child (%s), and still updates its sibling', async (_label, gone) => {
      await deployGroupAndStop();
      await damage('shop-api');
      if (gone) await fs.rm(path.join(webappsDir, 'shop-api'), { recursive: true, force: true });

      await boot();
      if (gone) await getStateManager().removeApp('shop-api');
      const warn = jest.spyOn(running().logger, 'warn');
      detect('shop');
      await settle();

      if (!gone) {
        expect(warn.mock.calls.map(([message]) => message)).toContainEqual(
          expect.stringContaining("rename it back to 'shop-api.yaml', or remove it")
        );
      }

      if (gone) await expect(childPage('shop-api')).rejects.toThrow();
      else expect(await childPage('shop-api')).toBe('api v1');
      expect(await childPage('shop-web')).toBe('web v2');
      expect(await listConfigs()).not.toContain('shop-api.yaml');
      expect(fakeRuntime.runningNames()).toEqual(['shop-web']);
      expect(refusalForApp('shop')).toBeNull();
    }, 90000);

    it('is refused to an untrusted container while a member it cannot vouch for is damaged', async () => {
      await boot();
      await deploy('zed');
      const state = getStateManager();
      await state.updateApp('zed', { group: 'shop' });
      await writeApp('shop', sources);
      await state.registerApp('shop', path.join(webappsDir, 'shop'), 'static');
      await state.updateApp('shop', { userId: 'tenant-1' });
      // The owner's own member first, so the first claimant found is not the damaged one.
      await state.registerApp('aaa', path.join(webappsDir, 'aaa'), 'static');
      await state.updateApp('aaa', { userId: 'tenant-1', group: 'shop' });
      await shutDown();
      await damage('zed');
      await boot();
      const error = jest.spyOn(running().logger, 'error');

      detect('shop');
      await settle();

      expect(error.mock.calls.map(([message]) => message)).toContainEqual(
        expect.stringContaining("already held by 'zed'")
      );
      expect(await listConfigs()).not.toContain('shop-api.yaml');
    }, 90000);

    it('refuses the redeploy of a container whose group name is held, naming the app and its file', async () => {
      await boot();
      await writeApp('repo', { ...sources, 'drop.yaml': `name: shop\n${ROOT}` });
      await getStateManager().registerApp('repo', path.join(webappsDir, 'repo'), 'static');
      detect('repo');
      await waitFor(
        () => getStateManager().getApp('shop-api')?.status === 'running' && running().appsInProgress.size === 0
      );
      await shutDown();
      await fs.writeFile(path.join(configDir, 'shop.yaml.unreadable-1'), DAMAGE);
      await boot();
      const info = jest.spyOn(running().logger, 'info');

      const redeploy = await running().redeployApp('repo', {});

      expect(redeploy).toEqual({
        refused: expect.objectContaining({ code: 'APP_SUSPENDED', suspension: reason, via: 'shop' }),
      });
      const refusal = new AppSuspendedError('repo', reason, 'shop');
      expect(refusal.messageFor(true)).toContain("the saved settings of 'shop' could not be loaded");
      expect(refusal.messageFor(true)).toContain("'shop.yaml.unreadable-*'");
      expect(refusal.messageFor(false)).toContain("the saved settings of 'shop' could not be loaded");
      expect(refusal.messageFor(false)).not.toContain('yaml');

      detect('repo');
      await settle();

      const logged = info.mock.calls.map(([message]) => message).filter((m) => m.startsWith("Not expanding 'repo'"));
      expect(logged).toContainEqual(expect.stringContaining("the config of 'shop' could not be loaded"));
      expect(logged.join()).not.toContain('suspen');
    }, 90000);

    it('does not expand a damaged container, and leaves its running services up', async () => {
      await deployGroupAndStop();
      await fs.writeFile(path.join(configDir, 'shop.yaml'), DAMAGE);

      await boot();
      detect('shop');
      await settle();

      expect(await childPage('shop-web')).toBe('web v1');
      expect(await listConfigs()).not.toContain('shop.yaml');
      expect(fakeRuntime.runningNames().sort()).toEqual(['shop-api', 'shop-web']);
      expect(refusalForApp('shop-web')).toBeNull();
    }, 90000);
  });
});
