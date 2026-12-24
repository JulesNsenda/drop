/**
 * Group delete with `keepData`: every app of the group, the container included,
 * keeps its database, Redis and appdata, as a single app's delete does.
 * Real state, config and fs on a temp dir.
 */

import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';
import { DropPlatform, createPlatform } from './platform';
import * as apiServerModule from '../api/server';
import { getPlatformOps, resetPlatformOps } from '../api/platform-ops';
import { getStateManager, resetStateManager, AppStateManager } from '../managers/app/state-manager';
import { AppConfigService } from '../managers/app/app-config';

describe('group delete and keepData', () => {
  let platform: DropPlatform;
  let tempDir: string;
  let stateManager: AppStateManager;
  let dropDatabase: jest.Mock;
  let freeRedis: jest.Mock;

  const priv = () => platform as any;
  const dataDirOf = (name: string) => path.join(tempDir, 'data', 'appdata', name);
  const exists = (p: string) =>
    fs.access(p).then(
      () => true,
      () => false
    );

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-group-delete-'));
    const appsDir = path.join(tempDir, 'apps');

    resetStateManager();
    stateManager = getStateManager({ stateFilePath: path.join(tempDir, 'apps.json') });
    await stateManager.initialize();
    const appConfigService = new AppConfigService({
      configDir: path.join(tempDir, 'appconf'),
      webappsDir: appsDir,
    });
    await appConfigService.initialize();

    platform = createPlatform({ dropRoot: tempDir, appsDirectory: appsDir, logLevel: 'error' });
    dropDatabase = jest.fn().mockResolvedValue({ databaseDropped: true, roleDropped: true });
    freeRedis = jest.fn().mockResolvedValue({ removed: true, flushed: true, hadAllocation: true });
    priv().stateManager = stateManager;
    priv().appConfigService = appConfigService;
    priv().dbProvisioner = { backupAndDeleteAppDatabase: dropDatabase };
    priv().redisProvisioner = { deprovisionAppRedis: freeRedis };

    for (const name of ['grp-web', 'grp-api', 'grp-repo']) {
      await stateManager.registerApp(name, path.join(appsDir, name), 'static');
      await stateManager.updateApp(name, { group: 'grp', isGroupContainer: name === 'grp-repo' });
      await fs.mkdir(dataDirOf(name), { recursive: true });
    }
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    resetPlatformOps();
    await stateManager.close();
    resetStateManager();
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("keeps every app's database, Redis and appdata with keepData", async () => {
    await platform.removeGroup('grp', { keepData: true });

    expect(stateManager.getAllApps()).toEqual([]);
    expect(dropDatabase).not.toHaveBeenCalled();
    expect(freeRedis).not.toHaveBeenCalled();
    for (const name of ['grp-web', 'grp-api', 'grp-repo']) {
      expect(await exists(dataDirOf(name))).toBe(true);
    }
  });

  it('destroys them without keepData', async () => {
    await platform.removeGroup('grp');

    expect(dropDatabase).toHaveBeenCalledTimes(3);
    expect(await exists(dataDirOf('grp-web'))).toBe(false);
  });

  it('is handed keepData by the platform ops the API calls', async () => {
    jest.spyOn(apiServerModule, 'createApiServer').mockReturnValue({
      initialize: jest.fn(),
      start: jest.fn(),
    } as unknown as ReturnType<typeof apiServerModule.createApiServer>);
    priv().config.enableApiAuth = false;
    await priv().startApiServer();
    const removeGroup = jest.spyOn(platform, 'removeGroup').mockResolvedValue({ removed: [] });

    await getPlatformOps()!.removeGroup('grp', { keepData: true });

    expect(removeGroup).toHaveBeenCalledWith('grp', { keepData: true });
  });

  describe('the group emptied by its last service', () => {
    const appsDir = () => path.join(tempDir, 'apps');
    const container = () => path.join(appsDir(), 'grp-repo');
    const groupFolder = () => path.join(appsDir(), 'grp');
    const SERVICES = 'services:\n  web:\n    path: web\n';
    let getAllStatus: jest.Mock;

    const empty = (held = ['grp-repo'], opts?: { keepData?: boolean }) =>
      priv().removeEmptiedGroup('grp', held, opts);

    beforeEach(async () => {
      getAllStatus = jest.fn().mockResolvedValue([]);
      priv().runtime = {
        getAllStatus,
        stop: jest.fn(),
        delete: jest.fn().mockResolvedValue(undefined),
        getLiveInstance: jest.fn(() => 'a'),
        setLiveInstance: jest.fn(),
      };
      await stateManager.removeApp('grp-web');
      await stateManager.removeApp('grp-api');
      await fs.mkdir(container(), { recursive: true });
      await fs.writeFile(path.join(container(), 'drop.yaml'), SERVICES);
      await fs.mkdir(groupFolder(), { recursive: true });
    });

    it('takes a held container that is still only a container, and the group folder', async () => {
      await empty();

      expect(stateManager.getAllApps()).toEqual([]);
      expect(await exists(container())).toBe(false);
      expect(await exists(groupFolder())).toBe(false);
      expect(dropDatabase).toHaveBeenCalledTimes(1);
    });

    it('keeps the data of the container with keepData', async () => {
      await empty(['grp-repo'], { keepData: true });

      expect(dropDatabase).not.toHaveBeenCalled();
      expect(await exists(dataDirOf('grp-repo'))).toBe(true);
    });

    const HELD = ['grp-repo'];

    it.each<[string, () => unknown, string[]]>([
      ['is not held by the caller', () => undefined, []],
      // A container that became a plain app keeps its tag.
      ['no longer declares services', () => fs.writeFile(path.join(container(), 'drop.yaml'), 'type: static\n'), HELD],
      ['has an instance in the runtime', () => getAllStatus.mockResolvedValue([{ name: 'grp-repo' }]), HELD],
      ['cannot be checked in the runtime', () => getAllStatus.mockRejectedValue(new Error('down')), HELD],
    ])('leaves a container that %s, its data and both folders', async (_case, change, held) => {
      await change();

      await empty(held);

      expect(stateManager.getApp('grp-repo')).toBeDefined();
      expect(await exists(container())).toBe(true);
      expect(await exists(dataDirOf('grp-repo'))).toBe(true);
      expect(await exists(groupFolder())).toBe(true);
      expect(dropDatabase).not.toHaveBeenCalled();
    });

    it('does nothing while the group still has a service', async () => {
      await stateManager.registerApp('grp-web', path.join(appsDir(), 'grp-web'), 'static');
      await stateManager.updateApp('grp-web', { group: 'grp' });

      await empty();

      expect(stateManager.getApp('grp-repo')).toBeDefined();
      expect(await exists(groupFolder())).toBe(true);
    });

    it('leaves a group folder an app holds by name', async () => {
      await stateManager.registerApp('grp', groupFolder(), 'static');

      await empty();

      expect(stateManager.getApp('grp-repo')).toBeUndefined();
      expect(await exists(groupFolder())).toBe(true);
    });
  });
});
