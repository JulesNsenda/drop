/**
 * The platform's side of reserved app names: new monorepo children, the names
 * of kept data found at boot, the log line on reuse, and the boot wiring.
 * Real state, config, store and fs on a temp dir.
 */

import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';
import { DropPlatform, createPlatform } from './platform';
import { getStateManager, resetStateManager, AppStateManager } from '../managers/app/state-manager';
import { AppConfigService } from '../managers/app/app-config';
import { getReservedNameStore, resetReservedNameStore } from '../managers/app/reserved-names';
import * as auth from '../api/middleware/auth';
import * as databaseModule from '../managers/database';
import * as keptDataModule from '../managers/app/kept-data';
import { getSecretManager, resetSecretManager } from '../managers/secret';
import { loadEmptySuspensionStore } from './__testutils__/suspension';

beforeEach(loadEmptySuspensionStore);

describe('platform: reserved app names', () => {
  let platform: DropPlatform;
  let tempDir: string;
  let appsDir: string;
  let svcDir: string;
  let stateManager: AppStateManager;
  let acs: AppConfigService;

  const priv = () => platform as any;
  const exists = (p: string) =>
    fs.lstat(p).then(
      () => true,
      () => false
    );
  const reservedFile = () => path.join(svcDir, 'reserved-names.json');

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-platform-reserved-'));
    appsDir = path.join(tempDir, 'apps');
    svcDir = path.join(tempDir, 'data', 'drop-svc');
    await fs.mkdir(appsDir, { recursive: true });
    await fs.mkdir(svcDir, { recursive: true });
    jest.spyOn(console, 'log').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
    jest.spyOn(console, 'error').mockImplementation();

    resetStateManager();
    stateManager = getStateManager({ stateFilePath: path.join(tempDir, 'apps.json') });
    await stateManager.initialize();
    acs = new AppConfigService({ configDir: path.join(tempDir, 'appconf'), webappsDir: appsDir });
    await acs.initialize();
    resetReservedNameStore();
    await getReservedNameStore(reservedFile()).load();
    jest.spyOn(auth, 'isAdminPrincipalId').mockResolvedValue(false);

    platform = createPlatform({
      dropRoot: tempDir,
      appsDirectory: appsDir,
      logLevel: 'error',
      autoBuild: true,
    });
    priv().stateManager = stateManager;
    priv().appConfigService = acs;
    priv().handleBuildApp = jest.fn().mockResolvedValue(undefined);
    priv().handleAppUpdate = jest.fn().mockResolvedValue(true);
    priv().watcher = { markAppKnown: jest.fn() };
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    resetReservedNameStore();
    await stateManager.close();
    resetStateManager();
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
      () => undefined
    );
  });

  describe('a new monorepo child', () => {
    const childFolder = () => path.join(appsDir, 'mono-web');

    async function expandContainer(owner: string | undefined, page = '<h1>web</h1>'): Promise<void> {
      const repo = path.join(appsDir, 'mono');
      await fs.mkdir(path.join(repo, 'web'), { recursive: true });
      await fs.writeFile(path.join(repo, 'web', 'index.html'), page);
      await stateManager.registerApp('mono', repo, 'unknown');
      if (owner) await stateManager.updateApp('mono', { userId: owner });
      await priv().expandMonorepo(repo, 'mono', { services: { web: { path: 'web', type: 'static' } } });
    }

    beforeEach(() => getReservedNameStore().reserve('Mono-Web', 'alice'));

    it('is not created for a container of someone else', async () => {
      await expandContainer('bob');

      expect(await exists(childFolder())).toBe(false);
      expect(acs.hasConfig('mono-web')).toBe(false);
    });

    it("is created for the owner's container", async () => {
      await expandContainer('alice');

      expect(await exists(childFolder())).toBe(true);
      expect(acs.getConfig('mono-web')?.groupContainer).toBe('mono');
    });

    it('is not created for a container with no owner', async () => {
      await expandContainer(undefined);

      expect(await exists(childFolder())).toBe(false);
    });

    it('is created once an operator released the name, also after a restart', async () => {
      await getReservedNameStore().reserve('mono-web', null);
      const [record] = JSON.parse(await fs.readFile(reservedFile(), 'utf-8')).filter(
        (r: { name: string }) => r.name === 'mono-web'
      );
      await fs.writeFile(reservedFile(), JSON.stringify([{ ...record, released: true }]));
      resetReservedNameStore();
      await getReservedNameStore(reservedFile()).load();

      await expandContainer(undefined);

      expect(await exists(childFolder())).toBe(true);
    });

    const page = () => fs.readFile(path.join(childFolder(), 'index.html'), 'utf-8');

    /** The child exists, made by a container of `owner`; then a reservation for carol appears. */
    async function existingChild(owner: string | undefined): Promise<void> {
      await getReservedNameStore().release('Mono-Web');
      await expandContainer(owner);
      await getReservedNameStore().reserve('mono-web', 'carol');
    }

    it.each<[string, string | undefined, () => unknown]>([
      ['whatever the record says', 'bob', () => undefined],
      ['with no owner anywhere', undefined, () => undefined],
      ['with its config and folder missing', 'bob', async () => {
        await acs.deleteConfig('mono-web');
        await fs.rm(childFolder(), { recursive: true });
      }],
      ['with its state entry missing and no record for it', 'bob', async () => {
        await stateManager.removeApp('mono-web');
        await getReservedNameStore().release('mono-web');
      }],
      ['with no owner on record and no reservation', 'bob', async () => {
        await stateManager.updateApp('mono-web', { userId: undefined });
        await getReservedNameStore().release('mono-web');
      }],
      ['with no owner on record, while the reservations are unreadable', 'bob', async () => {
        await stateManager.updateApp('mono-web', { userId: undefined });
        await fs.writeFile(reservedFile(), '{ broken');
        resetReservedNameStore();
        await getReservedNameStore(reservedFile()).load();
      }],
    ])('that already exists is refreshed %s', async (_case, owner, change) => {
      await existingChild(owner);
      await change();

      await expandContainer(owner, '<h1>v2</h1>');

      expect(await page()).toBe('<h1>v2</h1>');
    });

    it.each<[string, () => unknown]>([
      ['whose owner is not on record', () => stateManager.updateApp('mono-web', { userId: undefined })],
      ['whose state entry is missing', () => stateManager.removeApp('mono-web')],
    ])('that has an entry but %s answers to a reservation', async (_case, change) => {
      await existingChild('bob');
      await change();

      await expandContainer('bob', '<h1>v2</h1>');

      expect(await page()).toBe('<h1>web</h1>');
    });

    it('that has a state entry of the group, no config or folder, and no owner answers to a reservation', async () => {
      await existingChild('bob');
      await stateManager.updateApp('mono-web', { userId: undefined });
      await acs.deleteConfig('mono-web');
      await fs.rm(childFolder(), { recursive: true });

      await expandContainer('bob', '<h1>v2</h1>');

      expect(await exists(childFolder())).toBe(false);
    });

    /** The child has its state entry of the group only: no config, no folder, no record. */
    async function entryOnly(containerOwner: string | undefined, entryOwner: string | undefined): Promise<void> {
      await existingChild(containerOwner);
      await getReservedNameStore().release('mono-web');
      await stateManager.updateApp('mono-web', { userId: entryOwner });
      await acs.deleteConfig('mono-web');
      await fs.rm(childFolder(), { recursive: true });
    }

    it('that has only a state entry, unowned under an owned container, is refused', async () => {
      await entryOnly('bob', undefined);

      await expandContainer('bob', '<h1>v2</h1>');

      expect(await exists(childFolder())).toBe(false);
    });

    it.each<[string, () => unknown, boolean]>([
      ['with no record', () => undefined, true],
      ['with a record', () => getReservedNameStore().reserve('mono-web', 'carol'), false],
      [
        'while the reservations are unreadable',
        async () => {
          await fs.writeFile(reservedFile(), '{ broken');
          resetReservedNameStore();
          await getReservedNameStore(reservedFile()).load();
        },
        true,
      ],
    ])('that has only a state entry, with no owner anywhere, is decided %s', async (_case, change, created) => {
      await entryOnly(undefined, undefined);
      await change();

      await expandContainer(undefined, '<h1>v2</h1>');

      expect(await exists(childFolder())).toBe(created);
    });

    it.each<[string, string | undefined]>([
      ['an owned', 'bob'],
      ['an ownerless', undefined],
    ])('of %s monorepo is rebuilt on a redeploy, whatever else is reserved', async (_case, owner) => {
      await existingChild(owner);
      await getReservedNameStore().reserve('mono', 'carol');

      await expandContainer(owner, '<h1>v2</h1>');

      expect(await page()).toBe('<h1>v2</h1>');
    });

    it('is not created for an agent-created container under its account\'s reserved name', async () => {
      await acs.upsertSystemConfig('mono', { agentCreated: true, path: path.join(appsDir, 'mono') });

      const log = await warned(() => expandContainer('alice'));

      expect(await exists(childFolder())).toBe(false);
      expect(log).toContain("the name 'mono-web' is reserved");
    });

    it.each<[string, Record<string, boolean>, boolean]>([
      ['a human wrote last, although an agent created it', { agentCreated: true, sourceByAgent: false }, true],
      ['an agent wrote last, although a human created it', { sourceByAgent: true }, false],
    ])("takes its account's reserved name only when %s", async (_case, marks, created) => {
      await acs.upsertSystemConfig('mono', { ...marks, path: path.join(appsDir, 'mono') });

      await expandContainer('alice');

      expect(await exists(childFolder())).toBe(created);
    });

    const warned = async (run: () => Promise<unknown>): Promise<string> => {
      priv().logger.warn = jest.fn();
      await run().catch(() => undefined);
      return (priv().logger.warn as jest.Mock).mock.calls.map((c) => String(c[0])).join('\n');
    };

    it('that is skipped for a reservation says so, and what an operator can do', async () => {
      const log = await warned(() => expandContainer('bob'));

      expect(log).toContain("the name 'mono-web' is reserved while a deleted app's data is kept");
      expect(log).toContain('an operator can release it for reuse');
    });

    it('that is skipped because the reservations cannot be read says so', async () => {
      await getReservedNameStore().release('Mono-Web');
      await expandContainer('bob');
      // A second service, added to a group that already has members.
      await fs.mkdir(path.join(appsDir, 'mono', 'api'), { recursive: true });
      await fs.writeFile(path.join(appsDir, 'mono', 'api', 'index.html'), 'api');
      await fs.writeFile(reservedFile(), '{ broken');
      resetReservedNameStore();
      await getReservedNameStore(reservedFile()).load();

      const log = await warned(() =>
        priv().expandMonorepo(path.join(appsDir, 'mono'), 'mono', {
          services: { web: { path: 'web', type: 'static' }, api: { path: 'api', type: 'static' } },
        })
      );

      expect(log).toContain("the reserved names cannot be read, so 'mono-api' is not accepted");
    });

    it('that is skipped for another reason keeps the old message', async () => {
      await getReservedNameStore().release('Mono-Web');
      await stateManager.registerApp('mono-web', path.join(appsDir, 'elsewhere'), 'static');

      expect(await warned(() => expandContainer('bob'))).toContain(
        "the name 'mono-web' is already held by another app, group or container"
      );
    });
  });

  describe('a new group', () => {
    const expand = async (owner: string, group = 'grp'): Promise<void> => {
      const repo = path.join(appsDir, 'mono');
      await fs.mkdir(path.join(repo, 'web'), { recursive: true });
      await fs.writeFile(path.join(repo, 'web', 'index.html'), 'web');
      await stateManager.registerApp('mono', repo, 'unknown');
      await stateManager.updateApp('mono', { userId: owner });
      await priv().expandMonorepo(repo, 'mono', {
        group,
        services: { web: { path: 'web', type: 'static' } },
      });
    };

    beforeEach(() => getReservedNameStore().reserve('grp', 'alice'));

    it("is not created under someone else's reserved name", async () => {
      await expect(expand('bob')).rejects.toThrow();

      expect(await exists(path.join(appsDir, 'grp-web'))).toBe(false);
    });

    it("is created under the container owner's reserved name", async () => {
      await expand('alice');

      expect(await exists(path.join(appsDir, 'grp-web'))).toBe(true);
    });

    it("is not created under its account's reserved name by an agent-created container", async () => {
      await acs.upsertSystemConfig('mono', { agentCreated: true, path: path.join(appsDir, 'mono') });

      await expect(expand('alice')).rejects.toThrow();
    });

    /** What onboarding the folder as a plain app left behind. */
    const livePlainApp = () =>
      acs.upsertConfig('mono', { type: 'static', path: path.join(appsDir, 'mono'), hostname: 'mono.localhost' });

    it('of the name of a plain app that becomes a monorepo is not refused by a record on it', async () => {
      await getReservedNameStore().reserve('mono', 'carol');
      await livePlainApp();

      await expand('bob', 'mono');

      expect(await exists(path.join(appsDir, 'mono-web'))).toBe(true);
    });

    it.each<[string, string, () => unknown]>([
      ['nothing is configured', 'bob', () => undefined],
      // What an agent's upload or git deploy writes before the first expansion.
      [
        'only the agent mark is configured, even for its owner',
        'alice',
        () => acs.upsertSystemConfig('mono', { agentCreated: true, path: path.join(appsDir, 'mono') }),
      ],
    ])("of the container's own name is refused by a record on it when %s", async (_case, owner, configure) => {
      await getReservedNameStore().reserve('mono', 'alice');
      await configure();

      await expect(expand(owner, 'mono')).rejects.toThrow();
    });

    it("of another name is refused by a record, also for a plain app that becomes a monorepo", async () => {
      await livePlainApp();

      await expect(expand('bob')).rejects.toThrow();
    });
  });

  describe('names of kept data at boot', () => {
    const databases = (...names: string[]) => {
      jest.spyOn(databaseModule, 'getDatabaseProvisioner').mockReturnValue({
        isUnreadable: () => false,
        listDatabases: () => names.map((appName) => ({ appName })),
      } as never);
    };
    const appData = async (name: string) => {
      await fs.mkdir(path.join(tempDir, 'data', 'appdata', name), { recursive: true });
      await fs.writeFile(path.join(tempDir, 'data', 'appdata', name, 'data.db'), 'x');
    };
    const redisFile = (content: string) => fs.writeFile(path.join(svcDir, 'redis-allocations.json'), content);
    const held = () =>
      getReservedNameStore()
        .list()
        .map(({ name, ownerUserId }) => ({ name, ownerUserId }))
        .sort((a, b) => a.name.localeCompare(b.name));

    beforeEach(async () => {
      databases();
      resetSecretManager();
      await getSecretManager({ storePath: path.join(svcDir, 'secrets.json'), masterKey: 'k' }).initialize();
    });

    afterEach(() => resetSecretManager());

    it('reserves every name with kept data that nothing holds, with no owner', async () => {
      databases('_internal', 'left-db');
      await appData('left-files');
      await appData('_internal');
      await getSecretManager().set('left-secret', 'TOKEN', 'value');
      // DROP's own entries are no app's data.
      await getSecretManager().set('__drop_git_tokens', 'TOKEN', 'value');
      await redisFile(JSON.stringify({ allocations: [{ appName: 'left-redis', db: 1 }] }));

      await priv().reserveNamesWithKeptData();

      expect(held()).toEqual([
        { name: 'left-db', ownerUserId: null },
        { name: 'left-files', ownerUserId: null },
        { name: 'left-redis', ownerUserId: null },
        { name: 'left-secret', ownerUserId: null },
      ]);
    });

    it('leaves alone a name with an app, a config, a group container or a record', async () => {
      await stateManager.registerApp('has-app', path.join(appsDir, 'has-app'), 'static');
      await acs.upsertSystemConfig('has-config', { type: 'static' });
      await acs.upsertSystemConfig('kid', { type: 'static', groupContainer: 'is-container' });
      await getReservedNameStore().reserve('has-record', 'alice');
      const record = getReservedNameStore().get('has-record');
      databases('has-app', 'has-config', 'is-container', 'has-record');
      // Another spelling of a live app: on some file systems the same directory.
      await appData('HAS-APP');

      await priv().reserveNamesWithKeptData();

      expect(held()).toEqual([{ name: 'has-record', ownerUserId: 'alice' }]);
      expect(getReservedNameStore().get('has-record')).toBe(record);
    });

    it('does not read the appdata of a name already held', async () => {
      await stateManager.registerApp('has-app', path.join(appsDir, 'has-app'), 'static');
      const walk = jest.spyOn(keptDataModule, 'namesWithKeptData');

      await priv().reserveNamesWithKeptData();

      const skip = walk.mock.calls[0]![1]!;
      expect([skip('HAS-APP'), skip('left-files')]).toEqual([true, false]);
    });

    it('keeps an owner recorded while the names were being read', async () => {
      jest.spyOn(keptDataModule, 'namesWithKeptData').mockImplementation(async () => {
        await getReservedNameStore().reserve('late', 'alice');
        return { names: ['late'], unreadable: [] };
      });

      await priv().reserveNamesWithKeptData();

      expect(held()).toEqual([{ name: 'late', ownerUserId: 'alice' }]);
    });

    it('still reserves the database names when the Redis file is unreadable', async () => {
      databases('left-db');
      await redisFile('{ broken');

      await priv().reserveNamesWithKeptData();

      expect(held()).toEqual([{ name: 'left-db', ownerUserId: null }]);
    });

    it('does nothing while the reservations cannot be read', async () => {
      await fs.writeFile(reservedFile(), '{ broken');
      resetReservedNameStore();
      await getReservedNameStore(reservedFile()).load();
      databases('left-db');

      await priv().reserveNamesWithKeptData();

      expect(held()).toEqual([]);
    });

    it('never stops the boot', async () => {
      jest.spyOn(stateManager, 'getAllApps').mockImplementation(() => {
        throw new Error('broken');
      });

      await expect(priv().reserveNamesWithKeptData()).resolves.toBeUndefined();
    });
  });

  describe('a new folder under a reserved name', () => {
    const warnings = async (owner: string | undefined): Promise<string[]> => {
      if (!stateManager.getApp('shop')) {
        await stateManager.registerApp('shop', path.join(appsDir, 'shop'), 'static');
      }
      if (owner) await stateManager.updateApp('shop', { userId: owner });
      priv().logger.warn = jest.fn();
      // The rest of onboarding has nothing to work with here and may fail.
      await priv()
        .handleAppDetected({ name: 'shop', path: path.join(appsDir, 'shop') })
        .catch(() => undefined);
      return (priv().logger.warn as jest.Mock).mock.calls
        .map((c) => String(c[0]))
        .filter((m) => m.includes('reserved name'));
    };

    beforeEach(() => getReservedNameStore().reserve('shop', 'alice'));

    it('is logged, on takeover only', async () => {
      expect(await warnings(undefined)).toHaveLength(1);
      expect(await warnings(undefined)).toEqual([]);
    });

    it('is not logged for the owner', async () => {
      expect(await warnings('alice')).toEqual([]);
    });
  });

  describe('boot', () => {
    it('loads the store under its own root, reserves before the watcher and API, and resets on stop', async () => {
      resetReservedNameStore();
      await fs.writeFile(reservedFile(), JSON.stringify([{ name: 'shop', ownerUserId: 'alice', at: 'x' }]));
      const order: string[] = [];
      priv().initializeServices = jest.fn(async () => {
        priv().watcher = { start: jest.fn(async () => order.push('watcher')), stop: jest.fn() };
      });
      priv().reserveNamesWithKeptData = jest.fn(async () => {
        order.push('reserve');
      });
      priv().startApiServer = jest.fn(async () => {
        order.push('api');
      });

      await platform.start();

      expect(order).toEqual(['reserve', 'watcher', 'api']);
      expect(getReservedNameStore().get('shop')?.ownerUserId).toBe('alice');

      await platform.stop();

      expect(getReservedNameStore().get('shop')).toBeUndefined();
    });
  });
});
