/**
 * An app's DROP API key must not outlive the app, or its grant. The key is filed
 * under the app's name, which a delete frees.
 *
 * These drive `teardownApp` (ephemeral reap, `removeGroup`) and the boot sweep
 * against a real credential store. `DELETE /apps/:name` is covered in
 * `apps.delete.test.ts`. Not every way a config goes away revokes the key at once:
 * the stale-config cleanup at boot does not, and the sweep covers that.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { createPlatform, type DropPlatform } from './platform';
import { loadEmptySuspensionStore } from './__testutils__/suspension';
import { getAppConfigService, resetAppConfigService, type AppConfigService } from '../managers/app/app-config';
import {
  appProvisionKeyName,
  createApiKey,
  initializeAuth,
  resetAuth,
  verifyApiKey,
} from '../api/middleware/auth';
import { resetPlatformOps } from '../api/platform-ops';

// As the platform calls them: an ES namespace copy cannot be spied on.
const api: typeof import('../api') = require('../api');
const atomicWrite: typeof import('../utils/atomic-write') = require('../utils/atomic-write');

interface Internals {
  appConfigService: AppConfigService | null;
  keyRevokeDeferred: boolean;
  teardownApp: (name: string, opts?: { keepData?: boolean }) => Promise<void>;
  revokeProvisionKey: (name: string) => Promise<void>;
  revokeSuspendedKeys: () => Promise<void>;
  startApiServer: () => Promise<void>;
}

describe('an app’s DROP API key', () => {
  let tempDir: string;
  let platform: DropPlatform;
  let internals: Internals;
  let configs: AppConfigService;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-provision-key-'));
    jest.spyOn(console, 'log').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
    await loadEmptySuspensionStore();
    resetAuth();
    await initializeAuth({ credentialsPath: path.join(tempDir, 'credentials.json') });
    resetAppConfigService();
    configs = getAppConfigService({
      configDir: path.join(tempDir, 'appconf'),
      webappsDir: path.join(tempDir, 'apps'),
    });
    await configs.initialize();
    platform = createPlatform({
      dropRoot: tempDir,
      appsDirectory: path.join(tempDir, 'apps'),
      logLevel: 'error',
    });
    internals = platform as unknown as Internals;
    internals.appConfigService = configs;
  });

  afterEach(async () => {
    resetAuth();
    resetAppConfigService();
    resetPlatformOps();
    jest.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const mint = async (app: string): Promise<string> =>
    (await createApiKey(appProvisionKeyName(app), 'none', undefined, ['users:create'])).key;

  const works = async (key: string): Promise<boolean> => (await verifyApiKey(key)) !== null;

  async function app(name: string, grantedApiScopes?: unknown): Promise<void> {
    await configs.upsertConfig(name, { type: 'nodejs' });
    if (grantedApiScopes !== undefined) {
      await configs.updateSystemConfig(name, { grantedApiScopes: grantedApiScopes as string[] });
    }
  }

  it.each([
    ['deleted outright', {}],
    ['deleted keeping its data', { keepData: true }],
  ])('stops working when the app is %s, before its config goes', async (_label, opts) => {
    await app('shop', ['users:create']);
    const gone = await mint('shop');
    const kept = await mint('web');
    const remove = configs.deleteConfig.bind(configs);
    let workedAtDelete: boolean | undefined;
    jest.spyOn(configs, 'deleteConfig').mockImplementationOnce(async name => {
      workedAtDelete = await works(gone);
      return remove(name);
    });

    await internals.teardownApp('shop', opts);

    expect(workedAtDelete).toBe(false);
    expect(await works(gone)).toBe(false);
    expect(await works(kept)).toBe(true);
  });

  it('stops working for every app of a removed group', async () => {
    const keys = [await mint('shop-api'), await mint('shop-web')];
    const bystander = await mint('other');
    const children = ['shop-api', 'shop-web'].map(name => ({
      name,
      group: 'shop',
      path: path.join(tempDir, 'apps', name),
    }));
    Object.assign(platform, {
      stateManager: {
        getAllApps: () => children,
        getApp: () => undefined,
        hasApp: () => false,
        removeApp: async () => true,
      },
    });

    const { removed } = await platform.removeGroup('shop');

    expect(removed).toEqual(['shop-api', 'shop-web']);
    for (const key of keys) expect(await works(key)).toBe(false);
    expect(await works(bystander)).toBe(true);
  });

  it('is revoked when the boot deferral ends, for every name asked for while it lasted', async () => {
    await app('shop', ['users:create']);
    const key = await mint('shop');
    internals.keyRevokeDeferred = true;

    await internals.revokeProvisionKey('shop');
    expect(await works(key)).toBe(true);
    await internals.revokeSuspendedKeys();

    expect(await works(key)).toBe(false);
  });

  describe('at boot, before the API listens', () => {
    /** Start the API server with a stand-in, and report which keys still work when it would listen. */
    async function keysWorkingAtListen(keys: Record<string, string>): Promise<string[]> {
      const working: string[] = [];
      jest.spyOn(api, 'createApiServer').mockReturnValue({
        initialize: async () => undefined,
        start: async () => {
          for (const [name, key] of Object.entries(keys)) if (await works(key)) working.push(name);
        },
        reevaluate: async () => undefined,
      } as unknown as ReturnType<typeof api.createApiServer>);
      await internals.startApiServer();
      return working;
    }

    it('survives only for an app whose stored config grants a scope', async () => {
      await app('granted', ['users:create']);
      await app('cleared', []);
      await app('never');
      await app('edited', 'users:create');
      await app('numbers', [1]);
      const keys: Record<string, string> = {};
      for (const name of ['granted', 'cleared', 'never', 'edited', 'numbers', 'deleted']) {
        keys[name] = await mint(name);
      }

      expect(await keysWorkingAtListen(keys)).toEqual(['granted']);
    });

    it('boots all the same when the deletion cannot be saved', async () => {
      const keys = { gone: await mint('gone') };
      jest.spyOn(atomicWrite, 'writeJsonAtomic').mockRejectedValue(new Error('disk full'));

      await expect(keysWorkingAtListen(keys)).resolves.toEqual([]);
    });

    it('is left alone while there are no configs to judge it by', async () => {
      internals.appConfigService = null;
      const keys = { shop: await mint('shop') };

      expect(await keysWorkingAtListen(keys)).toEqual(['shop']);
    });
  });
});
