/**
 * A deleted app's name stays reserved for its owner while its data is kept.
 *
 * End to end: the real routes, upload and git deploy services, delete steps of
 * the platform, and the real state, config, secret, database and Redis
 * provisioner classes on a temp dir. Only what needs a server is stubbed
 * (PostgreSQL, Redis, the app runtime, `git clone`).
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import * as tar from 'tar';
import { ApiServer } from '../server';
import * as apiServerModule from '../server';
import { createUser, resetAuth } from '../middleware/auth';
import { resetRateLimits } from '../middleware/rate-limit';
import { resetPlatformOps } from '../platform-ops';
import { reservationOwner } from '../agent-scopes';
import * as runtimeConfigModule from '../runtime-config';
import { getTestToken } from '../__testutils__/auth';
import { getStateManager, resetStateManager } from '../../managers/app/state-manager';
import { getAppConfigService, resetAppConfigService } from '../../managers/app/app-config';
import { getSecretManager, resetSecretManager } from '../../managers/secret';
import { getReservedNameStore, resetReservedNameStore } from '../../managers/app/reserved-names';
import { getDeployTracker, resetDeployTracker } from '../../managers/deploy-tracker';
import { getDeployDetailStore, resetDeployDetailStore } from '../../managers/deploy-tracker/deploy-detail';
import { getAppGuestManager, resetAppGuests } from '../../managers/app-guest';
import { getPrincipalQuota, resetPrincipalQuota } from '../../managers/guardrail/principal-quota';
import * as runtimeModule from '../../managers/runtime';
import * as databaseModule from '../../managers/database';
import { DatabaseProvisioner } from '../../managers/database/database-provisioner';
import * as redisModule from '../../managers/redis';
import { RedisProvisioner } from '../../managers/redis/redis-provisioner';
import { getUploadDeployService, resetUploadDeployService } from '../../core/upload-deploy';
import { getGitDeployService, resetGitDeployService } from '../../core/git-deploy/git-deploy';
import { createPlatform } from '../../core/platform';
import { resetDeployReservations } from '../../core/deploy-reservations';
import { loadEmptySuspensionStore } from '../../core/__testutils__/suspension';
import * as diskUtils from '../../utils/disk';
import * as tarExtract from '../../core/upload-deploy/tar-extract';
import { runUploadPreflight } from '../upload-preflight';
import { AppInProgressError } from '../platform-ops';
import * as atomicWrite from '../../utils/atomic-write';

jest.mock('fs/promises', () => {
  const actual = jest.requireActual('fs/promises');
  return { ...actual, rm: jest.fn(actual.rm) };
});

const realRm = jest.requireActual('fs/promises').rm as typeof fs.rm;
const rmMock = fs.rm as unknown as jest.Mock;
// Real servers, provisioners and disk: the default 5 s is too little on a loaded machine.
jest.setTimeout(30_000);

describe("a deleted app's name stays reserved while its data is kept", () => {
  let tempDir: string;
  let appsDir: string;
  let svcDir: string;
  let server: ApiServer;
  let hono: ReturnType<ApiServer['getApp']>;
  let platform: ReturnType<typeof createPlatform>;
  let database: DatabaseProvisioner;
  let redis: RedisProvisioner;
  let postgres: { databaseExists: jest.Mock; getPool: jest.Mock };
  let flushDb: jest.SpyInstance;
  let runtime: Record<string, jest.Mock | string>;
  const users = {} as Record<'alice' | 'bob' | 'root', { id: string; token: string }>;

  const priv = () => platform as any;
  const reservedFile = () => path.join(svcDir, 'reserved-names.json');
  const folderOf = (name: string) => path.join(appsDir, name);
  const appDataOf = (name: string) => path.join(tempDir, 'data', 'appdata', name);
  const asideOf = (name: string) => path.join(tempDir, 'data', 'temp', '.node-modules-aside', name);
  const records = async (): Promise<Array<{ name: string; ownerUserId: string | null }>> => {
    const raw = await fs.readFile(reservedFile(), 'utf-8').catch(() => '[]');
    return (JSON.parse(raw) as Array<{ name: string; ownerUserId: string | null }>)
      .map(({ name, ownerUserId }) => ({ name, ownerUserId }))
      .sort((a, b) => a.name.localeCompare(b.name));
  };
  const exists = (p: string) =>
    fs.access(p).then(
      () => true,
      () => false
    );

  type User = keyof typeof users;
  const headers = (user: User) => ({ Authorization: `Bearer ${users[user].token}` });
  const del = (user: User, name: string, query = '') =>
    hono.request(`/api/v1/apps/${name}${query}`, { method: 'DELETE', headers: headers(user) });
  const post = (user: User, url: string) => hono.request(url, { method: 'POST', headers: headers(user) });

  /** Upload a one-file app; 202 when accepted, 404 when the name is refused. */
  async function upload(user: User, name: string): Promise<number> {
    const src = path.join(tempDir, 'upload-src');
    await fs.mkdir(src, { recursive: true });
    await fs.writeFile(path.join(src, 'index.html'), '<h1>up</h1>');
    const archive = path.join(tempDir, 'upload.tar.gz');
    await tar.create({ gzip: true, file: archive, cwd: src }, ['index.html']);
    const res = await hono.request(`/api/v1/apps/${name}/source`, {
      method: 'POST',
      headers: headers(user),
      body: await fs.readFile(archive),
    });
    return res.status;
  }

  function gitDeploy(user: User, name: string, duringClone?: () => Promise<unknown>) {
    const service = getGitDeployService();
    jest.spyOn(service as any, 'cloneAndLand').mockImplementation(async (...args: unknown[]) => {
      await fs.mkdir(args[4] as string, { recursive: true });
      (args[6] as { created: boolean }).created = true;
      await duringClone?.();
      return 'abc123';
    });
    return service.deploy(
      { repoUrl: `https://github.com/user/${name}`, userId: users[user].id, reservationOwnerId: users[user].id },
      { userId: users[user].id, admin: false }
    );
  }

  /** An app of `owner` with a database, a Redis number, appdata and a secret. */
  async function seed(name: string, owner: User, group?: { group: string; container?: boolean }) {
    await fs.mkdir(folderOf(name), { recursive: true });
    await fs.writeFile(path.join(folderOf(name), 'index.html'), '<h1>app</h1>');
    await getStateManager().registerApp(name, folderOf(name), 'static');
    await getStateManager().updateApp(name, {
      userId: users[owner].id,
      ...(group ? { group: group.group, isGroupContainer: group.container === true } : {}),
    } as never);
    await getAppConfigService().upsertSystemConfig(name, { type: 'static', path: folderOf(name) });
    if (group?.container) {
      await fs.writeFile(path.join(folderOf(name), 'drop.yaml'), 'services:\n  web:\n    path: web\n');
      return;
    }
    (database as any).provisionedDatabases.set(name, {
      appName: name,
      credentials: { database: `drop_${name.toLowerCase().replace(/-/g, '_')}`, user: 'u', password: 'p' },
      createdAt: new Date(),
    });
    await (database as any).saveCredentials();
    const db = redis.listAllocations().length + 1;
    (redis as any).allocations.set(name, { appName: name, db, createdAt: new Date() });
    await (redis as any).saveAllocations();
    await fs.mkdir(appDataOf(name), { recursive: true });
    await fs.writeFile(path.join(appDataOf(name), 'data.db'), `data of ${name}`);
    await getSecretManager().set(name, 'TOKEN', 'value');
  }

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-reserved-e2e-'));
    appsDir = path.join(tempDir, 'webapps');
    svcDir = path.join(tempDir, 'data', 'drop-svc');
    await fs.mkdir(appsDir, { recursive: true });
    await fs.mkdir(svcDir, { recursive: true });
    rmMock.mockImplementation(realRm);
    jest.spyOn(console, 'log').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
    jest.spyOn(console, 'error').mockImplementation();

    resetStateManager();
    resetAuth();
    resetPlatformOps();
    resetRateLimits();
    resetDeployReservations();
    await getStateManager({ stateFilePath: path.join(svcDir, 'apps.json') }).initialize();
    resetAppConfigService();
    await getAppConfigService({ configDir: path.join(tempDir, 'appconf'), webappsDir: appsDir }).initialize();
    await loadEmptySuspensionStore();
    resetReservedNameStore();
    await getReservedNameStore(reservedFile()).load();
    resetSecretManager();
    await getSecretManager({ storePath: path.join(svcDir, 'secrets.json'), masterKey: 'k' }).initialize();
    resetDeployTracker();
    await getDeployTracker(path.join(svcDir, 'deploys.json')).initialize();
    resetDeployDetailStore();
    await getDeployDetailStore(path.join(svcDir, 'deploy-details.json')).initialize();
    resetAppGuests();
    await getAppGuestManager({
      guestsFilePath: path.join(svcDir, 'app-guests.json'),
      invitesFilePath: path.join(svcDir, 'app-guest-invites.json'),
    }).load();
    resetPrincipalQuota();
    await getPrincipalQuota(path.join(svcDir, 'principal-quotas.json')).initialize();

    postgres = {
      // "Already gone" unless a test says otherwise: that arm needs no pg_dump.
      databaseExists: jest.fn().mockResolvedValue(false),
      getPool: jest.fn().mockResolvedValue({ query: jest.fn() }),
    };
    database = new DatabaseProvisioner(postgres as never, tempDir);
    jest.spyOn(databaseModule, 'getDatabaseProvisioner').mockReturnValue(database);
    redis = new RedisProvisioner({ getPort: () => 1, getPassword: () => '' } as never, tempDir);
    flushDb = jest.spyOn(redis as any, 'flushDb').mockResolvedValue(undefined);
    jest.spyOn(redisModule, 'getRedisProvisioner').mockReturnValue(redis);
    runtime = {
      type: 'pm2',
      stop: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
      getStatus: jest.fn().mockResolvedValue(null),
      getLiveInstance: jest.fn().mockReturnValue('a'),
      setLiveInstance: jest.fn(),
      getAllStatus: jest.fn().mockResolvedValue([]),
    };
    jest.spyOn(runtimeModule, 'getAppRuntime').mockReturnValue(runtime as never);
    jest.spyOn(diskUtils, 'hasEnoughDisk').mockResolvedValue({ ok: true, freeMb: 10000 });
    jest.spyOn(runtimeConfigModule, 'getTempDirectory').mockReturnValue(path.join(tempDir, 'temp'));

    resetUploadDeployService();
    getUploadDeployService({
      appsDirectory: appsDir,
      tempDirectory: path.join(tempDir, 'temp'),
      maxUncompressedBytes: 1024 * 1024,
      maxEntries: 100,
      extractTimeoutMs: 30_000,
    });
    resetGitDeployService();
    const git = getGitDeployService({
      appsDirectory: appsDir,
      tempDirectory: path.join(tempDir, 'temp'),
      manifestDirectory: path.join(tempDir, 'manifests'),
      credentialsPath: path.join(tempDir, 'credentials.json'),
    });
    (git as any).gitAvailable = true;

    server = new ApiServer({
      port: 3117,
      enableAuth: true,
      credentialsPath: path.join(tempDir, 'credentials.json'),
      appsDirectory: appsDir,
    });
    await server.initialize();
    hono = server.getApp();

    for (const [username, role] of [
      ['alice', 'user'],
      ['bob', 'user'],
      ['root', 'admin'],
    ] as const) {
      const user = await createUser({ username, role, credential: { password: 'password123' } });
      users[username] = { id: user.id, token: await getTestToken(username, 'password123') };
    }

    // The delete steps the API reaches through the platform ops are the real ones.
    platform = createPlatform({ dropRoot: tempDir, appsDirectory: appsDir, logLevel: 'error' });
    priv().stateManager = getStateManager();
    priv().appConfigService = getAppConfigService();
    priv().secretManager = getSecretManager();
    priv().dbProvisioner = database;
    priv().redisProvisioner = redis;
    priv().runtime = runtime;
    priv().config.enableApiAuth = false;
    jest.spyOn(apiServerModule, 'createApiServer').mockReturnValue({
      initialize: jest.fn(),
      start: jest.fn(),
    } as unknown as ApiServer);
    await priv().startApiServer();
  });

  afterEach(async () => {
    resetPlatformOps();
    await server.stop();
    await getStateManager().close();
    resetStateManager();
    resetAuth();
    resetAppConfigService();
    resetReservedNameStore();
    resetSecretManager();
    resetDeployTracker();
    resetDeployDetailStore();
    resetAppGuests();
    resetPrincipalQuota();
    resetUploadDeployService();
    resetGitDeployService();
    resetRateLimits();
    jest.restoreAllMocks();
    rmMock.mockImplementation(realRm);
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
      () => undefined
    );
  });

  describe('after keepData', () => {
    beforeEach(async () => {
      await seed('shop', 'alice');
      expect((await del('alice', 'shop', '?keepData=true')).status).toBe(200);
    });

    it('records the owner', async () => {
      expect(await records()).toEqual([{ name: 'shop', ownerUserId: users.alice.id }]);
    });

    it('stays with its owner on upload, in any case', async () => {
      expect(await upload('bob', 'shop')).toBe(404);
      expect(await upload('bob', 'SHOP')).toBe(404);
      expect(getStateManager().getApp('shop')).toBeUndefined();
    });

    it('stays with its owner on git deploy', async () => {
      await expect(gitDeploy('bob', 'shop')).rejects.toThrow("Application 'shop' already exists");
      expect(getStateManager().getApp('shop')).toBeUndefined();
    });

    it('lets the owner upload it again, with the database, Redis and files kept', async () => {
      expect(await upload('alice', 'shop')).toBe(202);

      expect(getStateManager().getApp('shop')?.userId).toBe(users.alice.id);
      expect(database.hasAppDatabase('shop')).toBe(true);
      expect(redis.getAllocation('shop')?.db).toBe(1);
      expect(await fs.readFile(path.join(appDataOf('shop'), 'data.db'), 'utf-8')).toBe('data of shop');
    });

    it('lets the owner deploy it again from git, through the check made after the clone too', async () => {
      await expect(gitDeploy('alice', 'shop')).resolves.toMatchObject({ appName: 'shop' });
      expect(getStateManager().getApp('shop')?.userId).toBe(users.alice.id);
    });

    it('lets an admin reuse it, and a clean delete then frees it', async () => {
      expect(await upload('root', 'shop')).toBe(202);
      expect((await del('root', 'shop')).status).toBe(200);

      expect(await records()).toEqual([]);
      expect(await upload('bob', 'shop')).toBe(202);
    });

    it("records a later keep as the later owner's", async () => {
      expect(await upload('root', 'shop')).toBe(202);
      await getStateManager().updateApp('shop', { userId: users.bob.id } as never);
      expect((await del('bob', 'shop', '?keepData=true')).status).toBe(200);

      expect(await records()).toEqual([{ name: 'shop', ownerUserId: users.bob.id }]);
      expect(await upload('alice', 'shop')).toBe(404);
    });

    it('never refuses the app once it exists again, whoever the record names', async () => {
      await seed('shop', 'alice');
      await getReservedNameStore().reserve('shop', users.bob.id);
      priv().doRestart = jest.fn().mockResolvedValue('running');

      expect(await upload('alice', 'shop')).toBe(202);
      expect((await post('alice', '/api/v1/apps/shop/restart')).status).toBe(200);
      expect((await post('alice', '/api/v1/apps/shop/start')).status).toBe(200);
      expect(priv().doRestart).toHaveBeenCalledTimes(2);
    });

    it('lets a service be attached to the app once it exists again', async () => {
      await seed('shop', 'alice');
      await redis.deprovisionAppRedis('shop');
      await getReservedNameStore().reserve('shop', users.bob.id);
      priv().doRestart = jest.fn().mockResolvedValue('running');

      await expect(platform.attachService('shop', 'redis')).resolves.toMatchObject({ attached: true });
    });
  });

  it('refuses at the check made after the clone, and removes the clone', async () => {
    await expect(
      gitDeploy('bob', 'late', () => getReservedNameStore().reserve('late', users.alice.id))
    ).rejects.toThrow("Application 'late' already exists");

    expect(getStateManager().getApp('late')).toBeUndefined();
    expect(await exists(folderOf('late'))).toBe(false);
  });

  it('frees the name after a clean delete', async () => {
    await seed('shop', 'alice');

    const res = await del('alice', 'shop');

    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { database: string } }).data.database).toBe('dropped');
    expect(await records()).toEqual([]);
    expect(await upload('bob', 'shop')).toBe(202);
  });

  describe('a delete that could not remove something keeps the name', () => {
    const failRm = (target: () => string) =>
      rmMock.mockImplementation(async (p: string, opts?: object) => {
        if (p === target()) throw new Error('cannot remove');
        return realRm(p, opts);
      });

    it.each<[string, () => void]>([
      // No pg_dump binary under this temp root, so the dump cannot be made.
      ['the dump fails', () => postgres.databaseExists.mockResolvedValue(true)],
      [
        'the database provisioner is unavailable',
        () => jest.spyOn(databaseModule, 'getDatabaseProvisioner').mockReturnValue(null),
      ],
      [
        'managed Redis is not running and the app has a number',
        () => jest.spyOn(redisModule, 'getRedisProvisioner').mockReturnValue(null),
      ],
      [
        'the secrets cannot be saved',
        () => {
          const real = atomicWrite.writeJsonAtomic;
          jest.spyOn(atomicWrite, 'writeJsonAtomic').mockImplementation(async (file, ...rest) => {
            if (file.endsWith('secrets.json')) throw new Error('disk full');
            return real(file, ...rest);
          });
        },
      ],
      ['the app folder cannot be removed', () => failRm(() => folderOf('shop'))],
      ['the appdata cannot be removed', () => failRm(() => appDataOf('shop'))],
      ['the parked node_modules cannot be removed', () => failRm(() => asideOf('shop'))],
      [
        'the runtime still knows the app',
        () => (runtime.getAllStatus as jest.Mock).mockResolvedValue([{ name: 'shop' }]),
      ],
      [
        'the runtime cannot be listed',
        () => (runtime.getAllStatus as jest.Mock).mockRejectedValue(new Error('down')),
      ],
      [
        'the guest store is unreadable',
        () => jest.spyOn(getAppGuestManager(), 'isCorrupt').mockReturnValue(true),
      ],
      [
        'guest access cannot be revoked',
        () => {
          const guests = getAppGuestManager();
          jest.spyOn(guests, 'listGuests').mockReturnValue([{ id: 'g1', appName: 'shop' }] as never);
          jest.spyOn(guests, 'reapGuest').mockRejectedValue(new Error('disk full'));
        },
      ],
      [
        'retiring the bucket throws',
        () =>
          (priv().objectStorage = {
            getAllocation: jest.fn().mockResolvedValue(undefined),
            teardownForDeletedApp: jest.fn().mockRejectedValue(new Error('down')),
          }),
      ],
    ])('when %s', async (_case, breakIt) => {
      await seed('shop', 'alice');
      breakIt();

      expect((await del('alice', 'shop')).status).toBe(200);

      expect(getStateManager().getApp('shop')).toBeUndefined();
      expect(await records()).toEqual([{ name: 'shop', ownerUserId: users.alice.id }]);
      expect(await upload('bob', 'shop')).toBe(404);
    });
  });

  it('frees the name when the Redis number is already marked for a flush', async () => {
    await seed('shop', 'alice');
    flushDb.mockRejectedValue(new Error('down'));

    expect((await del('alice', 'shop')).status).toBe(200);

    expect(await records()).toEqual([]);
  });

  it('still removes the app from the runtime when stopping it fails, and frees the name', async () => {
    await seed('shop', 'alice');
    (runtime.stop as jest.Mock).mockRejectedValue(new Error('not running'));

    expect((await del('alice', 'shop')).status).toBe(200);

    expect(runtime.delete).toHaveBeenCalledWith('shop');
    expect(await records()).toEqual([]);
  });

  it('frees the name with keepData when the app has nothing to keep', async () => {
    await getStateManager().registerApp('bare', folderOf('bare'), 'static');
    await getStateManager().updateApp('bare', { userId: users.alice.id } as never);

    expect((await del('alice', 'bare', '?keepData=true')).status).toBe(200);

    expect(await records()).toEqual([]);
  });

  it('checks the name again after extracting an upload', async () => {
    const real = tarExtract.extractTarball;
    jest.spyOn(tarExtract, 'extractTarball').mockImplementation(async (...args) => {
      await getReservedNameStore().reserve('late', users.alice.id);
      return real(...args);
    });

    expect(await upload('bob', 'late')).toBe(404);

    expect(getStateManager().getApp('late')).toBeUndefined();
    expect(await exists(folderOf('late'))).toBe(false);
  });

  describe('an agent token of the owner', () => {
    beforeEach(() => getReservedNameStore().reserve('shop', users.alice.id));
    const agent = (scopes: string[]) =>
      ({ userId: users.alice.id, role: 'none', kind: 'agent', scopes }) as never;
    const archive = async () => {
      const src = path.join(tempDir, 'agent-src');
      await fs.mkdir(src, { recursive: true });
      await fs.writeFile(path.join(src, 'index.html'), '<h1>up</h1>');
      const file = path.join(tempDir, 'agent.tar.gz');
      await tar.create({ gzip: true, file, cwd: src }, ['index.html']);
      return file;
    };
    const covering = ['apps:create', 'app:shop:deploy'];
    const notCovering = ['apps:create', 'app:other:deploy', 'app:shop:read'];

    it('passes the upload checks only when its scopes cover the app', async () => {
      expect((await runUploadPreflight(agent(notCovering), 'shop')).ok).toBe(false);
      expect((await runUploadPreflight(agent(covering), 'shop')).ok).toBe(true);
    });

    it.each<[string, string[], boolean]>([
      ['not covering', notCovering, false],
      ['covering', covering, true],
    ])('uploads and git deploys with scopes %s the app', async (_case, scopes, accepted) => {
      const uploaded = getUploadDeployService().deploy({
        appName: 'shop',
        archivePath: await archive(),
        userId: users.alice.id,
        reservationOwnerId: reservationOwner(users.alice.id, scopes, 'shop'),
      });
      if (accepted) await expect(uploaded).resolves.toMatchObject({ isNew: true });
      else await expect(uploaded).rejects.toThrow("Application 'shop' not found");

      await getStateManager().removeApp('shop');
      await fs.rm(folderOf('shop'), { recursive: true, force: true });
      const service = getGitDeployService();
      const clone = jest.spyOn(service as any, 'cloneAndLand').mockImplementation(async (...args: unknown[]) => {
        await fs.mkdir(args[4] as string, { recursive: true });
        (args[6] as { created: boolean }).created = true;
        return 'abc123';
      });
      const cloned = service.deploy(
        {
          repoUrl: 'https://github.com/user/shop',
          userId: users.alice.id,
          reservationOwnerId: reservationOwner(users.alice.id, scopes, 'shop'),
        },
        { userId: users.alice.id, admin: false }
      );
      if (accepted) await expect(cloned).resolves.toMatchObject({ appName: 'shop' });
      else await expect(cloned).rejects.toThrow("Application 'shop' already exists");
      // Refused before anything is cloned.
      expect(clone).toHaveBeenCalledTimes(accepted ? 1 : 0);
    });

    it('is checked again after the clone', async () => {
      const service = getGitDeployService();
      jest.spyOn(service as any, 'cloneAndLand').mockImplementation(async (...args: unknown[]) => {
        await fs.mkdir(args[4] as string, { recursive: true });
        (args[6] as { created: boolean }).created = true;
        await getReservedNameStore().reserve('late', users.alice.id);
        return 'abc123';
      });

      await expect(
        service.deploy(
          {
            repoUrl: 'https://github.com/user/late',
            userId: users.alice.id,
            reservationOwnerId: reservationOwner(users.alice.id, notCovering, 'late'),
          },
          { userId: users.alice.id, admin: false }
        )
      ).rejects.toThrow("Application 'late' already exists");

      expect(getStateManager().getApp('late')).toBeUndefined();
    });
  });

  it('frees the name when managed Redis is not running and holds nothing for it', async () => {
    await seed('shop', 'alice');
    await redis.deprovisionAppRedis('shop');
    jest.spyOn(redisModule, 'getRedisProvisioner').mockReturnValue(null);

    expect((await del('alice', 'shop')).status).toBe(200);

    expect(await records()).toEqual([]);
  });

  it('has the record on disk during every step, and removes it last', async () => {
    await seed('shop', 'alice');
    const seen: Record<string, boolean> = {};
    const look = async (step: string) => {
      seen[step] = (await records()).some((r) => r.name === 'shop');
    };
    (runtime.stop as jest.Mock).mockImplementation(() => look('stop'));
    postgres.databaseExists.mockImplementation(async () => {
      await look('database');
      return false;
    });
    flushDb.mockImplementation(() => look('redis'));
    const realWrite = atomicWrite.writeJsonAtomic;
    jest.spyOn(atomicWrite, 'writeJsonAtomic').mockImplementation(async (file, ...rest) => {
      if (file.endsWith('secrets.json')) await look('secrets');
      return realWrite(file, ...rest);
    });
    rmMock.mockImplementation(async (p: string, opts?: object) => {
      if (p === folderOf('shop')) await look('folder');
      if (p === appDataOf('shop')) await look('appdata');
      return realRm(p, opts);
    });

    expect((await del('alice', 'shop')).status).toBe(200);

    expect(seen).toEqual({
      stop: true,
      database: true,
      redis: true,
      secrets: true,
      folder: true,
      appdata: true,
    });
    expect(await records()).toEqual([]);
  });

  it('keeps the name when the deploy details cannot be retained', async () => {
    await seed('shop', 'alice');
    jest.spyOn(getDeployDetailStore(), 'retainForApp').mockRejectedValue(new Error('disk full'));

    expect((await del('alice', 'shop')).status).toBe(200);

    expect(await records()).toEqual([{ name: 'shop', ownerUserId: users.alice.id }]);
  });

  it('tries the removals of the app folder, its data and its parked node_modules again after a passing lock', async () => {
    await seed('shop', 'alice');
    const dirs = [folderOf('shop'), appDataOf('shop'), asideOf('shop')];
    const locked = new Set(dirs);
    rmMock.mockImplementation(async (p: string, opts?: object) => {
      if (locked.delete(p)) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
      return realRm(p, opts);
    });

    expect((await del('alice', 'shop')).status).toBe(200);

    for (const dir of dirs) expect(rmMock.mock.calls.filter(([p]) => p === dir)).toHaveLength(2);
    expect(await records()).toEqual([]);
  });

  // The boot step looks at the data, not at who once owned it.
  it('gives a record removed by hand back with no owner while data is kept', async () => {
    await seed('shop', 'alice');
    expect((await del('alice', 'shop', '?keepData=true')).status).toBe(200);
    await fs.writeFile(reservedFile(), '[]');
    resetReservedNameStore();
    await getReservedNameStore(reservedFile()).load();

    await priv().reserveNamesWithKeptData();

    expect(await records()).toEqual([{ name: 'shop', ownerUserId: null }]);
    expect(await upload('alice', 'shop')).toBe(404);
  });

  it('keeps the name when the delete dies part way', async () => {
    await seed('shop', 'alice');
    jest.spyOn(getStateManager(), 'removeApp').mockRejectedValueOnce(new Error('died'));

    expect((await del('alice', 'shop')).status).toBe(500);

    // As after a restart: only the file is left to go by.
    const reread = JSON.parse(await fs.readFile(reservedFile(), 'utf-8'));
    expect(reread).toEqual([expect.objectContaining({ name: 'shop', ownerUserId: users.alice.id })]);
  });

  it('is not blocked by a record that cannot be saved, which still counts', async () => {
    await seed('shop', 'alice');
    const realWrite = atomicWrite.writeJsonAtomic;
    jest.spyOn(atomicWrite, 'writeJsonAtomic').mockImplementation(async (file, ...rest) => {
      if (file.endsWith('reserved-names.json')) throw new Error('disk full');
      return realWrite(file, ...rest);
    });

    expect((await del('alice', 'shop', '?keepData=true')).status).toBe(200);

    expect(getStateManager().getApp('shop')).toBeUndefined();
    expect(await upload('bob', 'shop')).toBe(404);
  });

  it('releases only the spelling that was deleted cleanly', async () => {
    await seed('Blog', 'alice');
    expect((await del('alice', 'Blog', '?keepData=true')).status).toBe(200);
    expect(await upload('root', 'blog')).toBe(202);

    expect((await del('root', 'blog')).status).toBe(200);

    expect(await records()).toEqual([{ name: 'Blog', ownerUserId: users.alice.id }]);
    expect(await upload('bob', 'blog')).toBe(404);
  });

  it('refuses every new name to non-admins while the file is unreadable, and still deletes', async () => {
    await seed('shop', 'alice');
    await fs.writeFile(reservedFile(), '{ broken');
    await getReservedNameStore().load();

    expect(await upload('bob', 'fresh')).toBe(404);
    expect(await upload('alice', 'fresh')).toBe(404);
    expect(await upload('root', 'fresh')).toBe(202);
    expect((await del('alice', 'shop')).status).toBe(200);
    expect(getStateManager().getApp('shop')).toBeUndefined();
  });

  describe('a group', () => {
    beforeEach(async () => {
      await seed('grp-web', 'alice', { group: 'grp' });
      await seed('grp-api', 'alice', { group: 'grp' });
      await seed('grp-repo', 'alice', { group: 'grp', container: true });
    });

    const heldByAlice = () =>
      ['grp-api', 'grp-repo', 'grp-web'].map((name) => ({ name, ownerUserId: users.alice.id }));

    it('keeps every name, the container included, with keepData', async () => {
      giveContainerData();
      expect((await del('alice', 'grp', '?keepData=true')).status).toBe(200);

      expect(await records()).toEqual(heldByAlice());
      expect(database.hasAppDatabase('grp-web')).toBe(true);
      expect(await exists(appDataOf('grp-api'))).toBe(true);
      expect(await upload('bob', 'grp-web')).toBe(404);
      expect(await upload('bob', 'grp-repo')).toBe(404);
    });

    it('frees every name after a clean group delete', async () => {
      expect((await del('alice', 'grp')).status).toBe(200);

      expect(await records()).toEqual([]);
    });

    it("keeps a child's name when its database could not be dropped", async () => {
      postgres.databaseExists.mockImplementation(async (name: string) => name === 'drop_grp_web');

      expect((await del('alice', 'grp')).status).toBe(200);

      expect(await records()).toEqual([{ name: 'grp-web', ownerUserId: users.alice.id }]);
    });

    it.each<[string, () => void]>([
      [
        'managed Redis is not running and they have numbers',
        () => (priv().redisProvisioner = null),
      ],
      [
        'the secrets cannot be saved',
        () => {
          const real = atomicWrite.writeJsonAtomic;
          jest.spyOn(atomicWrite, 'writeJsonAtomic').mockImplementation(async (file, ...rest) => {
            if (file.endsWith('secrets.json')) throw new Error('disk full');
            return real(file, ...rest);
          });
        },
      ],
      ['the secret manager is missing', () => (priv().secretManager = null)],
      ['the database provisioner is missing', () => (priv().dbProvisioner = null)],
      [
        'the folders cannot be removed',
        () =>
          rmMock.mockImplementation(async (p: string, opts?: object) => {
            if (p.startsWith(appsDir)) throw new Error('cannot remove');
            return realRm(p, opts);
          }),
      ],
      [
        'the appdata cannot be removed',
        () =>
          rmMock.mockImplementation(async (p: string, opts?: object) => {
            if (p.startsWith(path.join(tempDir, 'data', 'appdata'))) throw new Error('cannot remove');
            return realRm(p, opts);
          }),
      ],
    ])("keeps the apps' names after a group delete when %s", async (_case, breakIt) => {
      breakIt();

      expect((await del('alice', 'grp')).status).toBe(200);

      const kept = (await records()).map((r) => r.name);
      expect(kept).toEqual(expect.arrayContaining(['grp-api', 'grp-web']));
    });

    it.each<[string, () => unknown]>([
      ['still knows them', () => (runtime.getAllStatus as jest.Mock).mockResolvedValue([{ name: 'grp-web' }, { name: 'grp-api' }])],
      ['cannot be listed', () => (runtime.getAllStatus as jest.Mock).mockRejectedValue(new Error('down'))],
    ])("keeps the apps' names after a group delete when the runtime %s", async (_case, breakIt) => {
      breakIt();

      expect((await del('alice', 'grp')).status).toBe(200);

      expect((await records()).map((r) => r.name)).toEqual(expect.arrayContaining(['grp-api', 'grp-web']));
    });

    it('still removes each app from the runtime when stopping it fails', async () => {
      (runtime.stop as jest.Mock).mockRejectedValue(new Error('not running'));

      expect((await del('alice', 'grp')).status).toBe(200);

      expect((runtime.delete as jest.Mock).mock.calls.map((c) => c[0])).toEqual(
        expect.arrayContaining(['grp-web', 'grp-api', 'grp-repo'])
      );
      expect(await records()).toEqual([]);
    });

    it('has each record on disk before a group delete removes anything', async () => {
      const seen: Record<string, boolean> = {};
      (runtime.stop as jest.Mock).mockImplementation(async (name: string) => {
        seen[name] = (await records()).some((r) => r.name === name);
      });

      expect((await del('alice', 'grp')).status).toBe(200);

      expect(seen).toEqual({ 'grp-api': true, 'grp-web': true, 'grp-repo': true });
      expect(await records()).toEqual([]);
    });

    it("has the container's record on disk before the last app's delete removes it", async () => {
      let seen = false;
      rmMock.mockImplementation(async (p: string, opts?: object) => {
        if (p === folderOf('grp-repo')) seen = (await records()).some((r) => r.name === 'grp-repo');
        return realRm(p, opts);
      });

      expect((await del('alice', 'grp-api')).status).toBe(200);
      expect((await del('alice', 'grp-web')).status).toBe(200);

      expect(seen).toBe(true);
    });

    it("creates a kept child again for its owner's container only", async () => {
      expect((await del('alice', 'grp', '?keepData=true')).status).toBe(200);
      priv().handleBuildApp = jest.fn().mockResolvedValue(undefined);
      priv().watcher = { markAppKnown: jest.fn() };
      const expand = async (user: User, repoName: string) => {
        const repo = folderOf(repoName);
        await fs.mkdir(path.join(repo, 'web'), { recursive: true });
        await fs.writeFile(path.join(repo, 'web', 'index.html'), user);
        await getStateManager().registerApp(repoName, repo, 'unknown');
        await getStateManager().updateApp(repoName, { userId: users[user].id } as never);
        await priv().expandMonorepo(repo, repoName, {
          group: 'grp',
          services: { web: { path: 'web', type: 'static' } },
        });
      };

      await expand('bob', 'bobs-repo');
      expect(await exists(folderOf('grp-web'))).toBe(false);
      await getStateManager().removeApp('bobs-repo');

      await expand('alice', 'grp-repo');
      expect(await fs.readFile(path.join(folderOf('grp-web'), 'index.html'), 'utf-8')).toBe('alice');
    });

    it('frees a container with nothing kept, with keepData', async () => {
      expect((await del('alice', 'grp', '?keepData=true')).status).toBe(200);

      expect((await records()).map((r) => r.name)).toEqual(['grp-api', 'grp-web']);
    });

    it('keeps both names when the apps go one by one with keepData', async () => {
      giveContainerData();
      expect((await del('alice', 'grp-api', '?keepData=true')).status).toBe(200);
      expect((await del('alice', 'grp-web', '?keepData=true')).status).toBe(200);

      expect(getStateManager().getApp('grp-repo')).toBeUndefined();
      expect(await records()).toEqual(heldByAlice());
    });

    it('tries the removals of the container and group folders again after a passing lock', async () => {
      await fs.mkdir(folderOf('grp'), { recursive: true });
      const dirs = [folderOf('grp-repo'), folderOf('grp')];
      const locked = new Set(dirs);
      rmMock.mockImplementation(async (p: string, opts?: object) => {
        if (locked.delete(p)) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
        return realRm(p, opts);
      });

      expect((await del('alice', 'grp-api')).status).toBe(200);
      expect((await del('alice', 'grp-web')).status).toBe(200);

      for (const dir of dirs) expect(await exists(dir)).toBe(false);
      expect(await records()).toEqual([]);
    });

    it('frees the container too when nothing is left of the group', async () => {
      expect((await del('alice', 'grp-api')).status).toBe(200);
      expect((await del('alice', 'grp-web')).status).toBe(200);

      expect(await records()).toEqual([]);
    });

    const giveContainerData = () => {
      (database as any).provisionedDatabases.set('grp-repo', {
        appName: 'grp-repo',
        credentials: { database: 'drop_grp_repo', user: 'u', password: 'p' },
        createdAt: new Date(),
      });
      (redis as any).allocations.set('grp-repo', { appName: 'grp-repo', db: 9, createdAt: new Date() });
    };

    it.each<[string, string, boolean]>([
      ['removes', '', false],
      ['keeps, with keepData,', '?keepData=true', true],
    ])("%s the container's database and Redis number with the last app", async (_case, query, kept) => {
      giveContainerData();
      await getSecretManager().set('grp-repo', 'TOKEN', 'value');

      expect((await del('alice', 'grp-api', query)).status).toBe(200);
      expect((await del('alice', 'grp-web', query)).status).toBe(200);

      expect(database.hasAppDatabase('grp-repo')).toBe(kept);
      expect(Boolean(redis.getAllocation('grp-repo'))).toBe(kept);
      expect((await records()).some((r) => r.name === 'grp-repo')).toBe(kept);
      expect(getAppConfigService().hasConfig('grp-repo')).toBe(false);
      expect(getStateManager().getApp('grp-repo')).toBeUndefined();
      // Secrets go even with keepData.
      expect(getSecretManager().hasSecrets('grp-repo')).toBe(false);
    });

    it("lets the owner upload the container's name again after the last app", async () => {
      expect((await del('alice', 'grp-api')).status).toBe(200);
      expect((await del('alice', 'grp-web')).status).toBe(200);

      expect(await upload('alice', 'grp-repo')).toBe(202);
    });

    it("answers 409 to the last app's delete while the container is busy, removing nothing", async () => {
      await fs.mkdir(folderOf('grp'), { recursive: true });
      expect((await del('alice', 'grp-api')).status).toBe(200);
      const release = priv().tryReserveApp('grp-repo');

      expect((await del('alice', 'grp-web')).status).toBe(409);

      expect(getStateManager().getApp('grp-web')).toBeDefined();
      expect(database.hasAppDatabase('grp-web')).toBe(true);
      expect(await exists(folderOf('grp-web'))).toBe(true);
      expect(await exists(folderOf('grp'))).toBe(true);
      expect(await records()).toEqual([]);

      release();
      expect((await del('alice', 'grp-web')).status).toBe(200);
      expect(getStateManager().getApp('grp-repo')).toBeUndefined();
      expect(await exists(folderOf('grp'))).toBe(false);
    });

    it('leaves an app that is no longer a container, and its data, when the leftover apps go', async () => {
      giveContainerData();
      await fs.writeFile(path.join(folderOf('grp-repo'), 'drop.yaml'), 'type: static\n');

      expect((await del('alice', 'grp-api')).status).toBe(200);
      expect((await del('alice', 'grp-web')).status).toBe(200);

      expect(getStateManager().getApp('grp-repo')).toBeDefined();
      expect(database.hasAppDatabase('grp-repo')).toBe(true);
      expect(await exists(folderOf('grp-repo'))).toBe(true);
    });

    it('answers 409 to a group delete while the container is busy, removing nothing', async () => {
      const release = priv().tryReserveApp('grp-repo');

      expect((await del('alice', 'grp')).status).toBe(409);

      expect(getStateManager().getApp('grp-web')).toBeDefined();
      expect(getStateManager().getApp('grp-api')).toBeDefined();
      expect(await records()).toEqual([]);
      release();
      expect((await del('alice', 'grp')).status).toBe(200);
    });

    it('removes nothing of a group while one of its apps is busy', async () => {
      const release = priv().tryReserveApp('grp-api');

      await expect(platform.removeGroup('grp')).rejects.toBeInstanceOf(AppInProgressError);

      expect(getStateManager().getApp('grp-web')).toBeDefined();
      expect(await records()).toEqual([]);
      // The holds taken before the busy one were given back.
      for (const name of ['grp-web', 'grp-repo']) priv().tryReserveApp(name)();
      release();
    });

    it('holds every app of a group for the whole teardown', async () => {
      const free: string[] = [];
      (runtime.stop as jest.Mock).mockImplementation(async () => {
        for (const name of ['grp-web', 'grp-api', 'grp-repo']) {
          const release = priv().tryReserveApp(name);
          if (release) free.push(name);
          release?.();
        }
      });

      await platform.removeGroup('grp');

      expect(free).toEqual([]);
    });

    it.each<[string, () => void]>([
      [
        'its folder cannot be removed',
        () =>
          rmMock.mockImplementation(async (p: string, opts?: object) => {
            if (p === folderOf('grp-repo')) throw new Error('cannot remove');
            return realRm(p, opts);
          }),
      ],
      [
        'its appdata cannot be removed',
        () =>
          rmMock.mockImplementation(async (p: string, opts?: object) => {
            if (p === appDataOf('grp-repo')) throw new Error('cannot remove');
            return realRm(p, opts);
          }),
      ],
      [
        'its secrets cannot be removed',
        () => {
          const secrets = getSecretManager();
          const real = secrets.deleteAll.bind(secrets);
          jest.spyOn(secrets, 'deleteAll').mockImplementation(async (name) => {
            if (name === 'grp-repo') throw new Error('disk full');
            return real(name);
          });
        },
      ],
    ])("keeps the container's name after the last app when %s", async (_case, breakIt) => {
      await getSecretManager().set('grp-repo', 'TOKEN', 'value');
      breakIt();

      expect((await del('alice', 'grp-api')).status).toBe(200);
      expect((await del('alice', 'grp-web')).status).toBe(200);

      expect(await records()).toEqual([{ name: 'grp-repo', ownerUserId: users.alice.id }]);
    });
  });
});
