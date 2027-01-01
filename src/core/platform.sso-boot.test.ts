/**
 * Sign-in stores across the platform's lifetime (#239).
 *
 * `start()` binds both stores to THIS platform's root (`configureSso`), and
 * `stop()` resets them only after the API server has stopped: until then a
 * route can still be served, and a reset store would rebuild itself on the
 * `DROP_ROOT` default, a different file from the one the platform configured.
 *
 * The harness is the one `platform.suspension-serving.test.ts` uses: real
 * managers and fs under a temp root, with the API server, the runtime, the
 * bundled Postgres and the watcher faked.
 */
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';
import { fakeRuntime } from './__testutils__/fake-runtime';

jest.mock('../api', () => ({
  createApiServer: jest.fn(() => ({
    initialize: jest.fn().mockResolvedValue(undefined),
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
  })),
  ApiServer: jest.fn(),
}));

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

jest.mock('../managers/database', () => {
  const mockPostgresServer = {
    getStatus: jest.fn().mockReturnValue('running'),
    getPort: jest.fn().mockReturnValue(5433),
    getSocketDir: jest.fn().mockReturnValue(undefined),
    getConnectionString: jest.fn().mockReturnValue('postgresql://postgres@localhost:5433/postgres'),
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
    provisionAppDatabase: jest.fn().mockResolvedValue({ connectionString: 'postgresql://u:p@localhost:5433/app' }),
    getAppCredentials: jest.fn().mockReturnValue(null),
    getEnvVars: jest.fn().mockReturnValue(null),
    hasAppDatabase: jest.fn().mockReturnValue(false),
    listDatabases: jest.fn().mockReturnValue([]),
    deleteAppDatabase: jest.fn().mockResolvedValue(undefined),
    isProvisioned: jest.fn().mockReturnValue(true),
    orphanDatabaseExists: jest.fn().mockResolvedValue(false),
    backupAndDeleteAppDatabase: jest.fn().mockResolvedValue({ dropped: true }),
    dbNameForApp: jest.fn((name: string) => `drop_${name}`),
    ownerDumpDir: jest.fn((userId?: string | null) => `/nonexistent-pre-delete/${userId ?? '_ownerless'}`),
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

import { DropPlatform, createPlatform, PlatformConfig } from './platform';
import { createApiServer } from '../api';
import {
  SSO_ISSUERS,
  getSsoProviderStore,
  getSsoClientSecretStore,
  resetSso,
  type SsoProviderRecord,
} from '../managers/sso';

const RECORD: SsoProviderRecord = {
  id: 'google',
  kind: 'google',
  issuer: SSO_ISSUERS.google,
  clientId: 'client-1',
  enabled: true,
  jit: { enabled: false },
};

describe('sign-in stores across platform start/stop (#239)', () => {
  let tempDir: string;
  let elsewhere: string;
  let svcDir: string;
  let platform: DropPlatform | null = null;
  const originalDropRoot = process.env.DROP_ROOT;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-sso-boot-'));
    elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-sso-boot-elsewhere-'));
    svcDir = path.join(tempDir, 'data', 'drop-svc');
    await fs.mkdir(svcDir, { recursive: true });
    await fs.writeFile(path.join(svcDir, 'sso-providers.json'), JSON.stringify({ providers: [RECORD] }));
    // The default path the stores would take if the platform did not bind
    // them: a root that holds no provider config at all.
    process.env.DROP_ROOT = elsewhere;
    resetSso();
    fakeRuntime.reset();
  });

  afterEach(async () => {
    if (platform && platform.isActive()) await platform.stop();
    platform = null;
    resetSso();
    if (originalDropRoot === undefined) delete process.env.DROP_ROOT;
    else process.env.DROP_ROOT = originalDropRoot;
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await fs.rm(elsewhere, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    jest.restoreAllMocks();
  });

  function makePlatform(overrides?: Partial<PlatformConfig>): DropPlatform {
    return createPlatform({
      dropRoot: tempDir,
      appsDirectory: path.join(tempDir, 'webapps'),
      logLevel: 'error',
      autoBuild: true,
      autoStart: true,
      enableApi: false,
      enableHttps: false,
      caddyfilePath: path.join(tempDir, 'Caddyfile'),
      ...overrides,
    });
  }

  it('start() loads the provider config from the platform root, not from DROP_ROOT', async () => {
    // Whatever bound the singleton before boot is replaced, not reused.
    const stale = getSsoProviderStore({ providersFilePath: path.join(elsewhere, 'sso-providers.json') });
    platform = makePlatform();

    await platform.start();

    expect(getSsoProviderStore()).not.toBe(stale);
    expect(getSsoProviderStore().isCorrupt()).toBe(false);
    expect(getSsoProviderStore().getProvider('google')).toEqual(RECORD);
  }, 40000);

  it('start() binds the client-secret store to the platform root and its encryption.key', async () => {
    platform = makePlatform();
    await platform.start();
    const binding = { issuer: SSO_ISSUERS.google, clientId: 'client-1' };

    await getSsoClientSecretStore().set('google', binding, 'GOCSPX-boot-secret');

    expect(await fs.readdir(svcDir)).toContain('sso-client-secrets.json');
    expect(await fs.readdir(elsewhere)).toEqual([]);
    expect(await getSsoClientSecretStore().resolve('google', binding)).toBe('GOCSPX-boot-secret');
  }, 40000);

  it('start() reports an unreadable provider file as corrupt rather than failing the boot', async () => {
    await fs.writeFile(path.join(svcDir, 'sso-providers.json'), '{not json');
    jest.spyOn(console, 'error').mockImplementation();
    platform = makePlatform();

    await platform.start();

    expect(platform.isActive()).toBe(true);
    expect(getSsoProviderStore().isCorrupt()).toBe(true);
    expect(getSsoProviderStore().getProvider('google')).toBeUndefined();
  }, 40000);

  it('stop() resets both stores, and only after the API server has stopped', async () => {
    let providerStoreAtApiStop: unknown;
    let secretStoreAtApiStop: unknown;
    let providerAtApiStop: SsoProviderRecord | undefined;
    const apiStop = jest.fn(async () => {
      // What a request served in this window would see.
      providerStoreAtApiStop = getSsoProviderStore();
      secretStoreAtApiStop = getSsoClientSecretStore();
      providerAtApiStop = getSsoProviderStore().getProvider('google');
    });
    (createApiServer as jest.Mock).mockImplementationOnce(() => ({
      initialize: jest.fn().mockResolvedValue(undefined),
      start: jest.fn().mockResolvedValue(undefined),
      stop: apiStop,
    }));
    platform = makePlatform({ enableApi: true });
    await platform.start();
    const bootProviderStore = getSsoProviderStore();
    const bootSecretStore = getSsoClientSecretStore();

    await platform.stop();
    platform = null;

    expect(apiStop).toHaveBeenCalledTimes(1);
    // Still the boot-bound stores, still answering, while the API server stops.
    expect(providerStoreAtApiStop).toBe(bootProviderStore);
    expect(secretStoreAtApiStop).toBe(bootSecretStore);
    expect(providerAtApiStop).toEqual(RECORD);
    // Gone afterwards: the next getter builds a fresh, unloaded instance.
    expect(getSsoProviderStore()).not.toBe(bootProviderStore);
    expect(getSsoClientSecretStore()).not.toBe(bootSecretStore);
    expect(getSsoProviderStore().getProvider('google')).toBeUndefined();
  }, 40000);

  it('a second platform on another root reads its own provider config', async () => {
    platform = makePlatform();
    await platform.start();
    await platform.stop();
    platform = null;

    const otherRoot = path.join(elsewhere, 'other-root');
    await fs.mkdir(path.join(otherRoot, 'data', 'drop-svc'), { recursive: true });
    platform = createPlatform({
      dropRoot: otherRoot,
      appsDirectory: path.join(otherRoot, 'webapps'),
      logLevel: 'error',
      enableApi: false,
      enableHttps: false,
      caddyfilePath: path.join(otherRoot, 'Caddyfile'),
    });
    await platform.start();

    // Nothing configured under that root: not the first platform's record.
    expect(getSsoProviderStore().getProvider('google')).toBeUndefined();
    expect(getSsoProviderStore().isCorrupt()).toBe(false);
  }, 60000);
});
