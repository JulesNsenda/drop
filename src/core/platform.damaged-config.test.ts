/**
 * What happens today to a gated app whose config file is damaged when DROP
 * starts (multi-node M1, #448). The file is set aside, not written over, but the
 * app comes back with NO access rule: nothing else records that it had one.
 *
 * This pins current behaviour, not wanted behaviour. A worker keeps its private
 * door shut over the set-aside file (`platform.private-door.test.ts`); nothing
 * yet stops the app itself from being served ungated, on any node.
 *
 * The boot is driven by hand: a loaded config service is given to the platform,
 * then the watcher's first detection of the app (`handleAppDetected`, with
 * builds off) and the route emission run against a stubbed router.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { createPlatform } from './platform';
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

  it('comes back with no rule when the file is damaged; the rule survives only in the set-aside file', async () => {
    const damaged = `${HEALTHY}env: [unclosed\n`;
    await fs.writeFile(configFile, damaged);

    const { config, route } = await bootAndRoute();

    expect(config?.access).toBeUndefined();
    expect(route.accessAuth).toBeUndefined();
    const files = await fs.readdir(path.dirname(configFile));
    const aside = files.find(file => file.startsWith('board.yaml.unreadable-'))!;
    expect(await fs.readFile(path.join(path.dirname(configFile), aside), 'utf-8')).toBe(damaged);
  });
});
