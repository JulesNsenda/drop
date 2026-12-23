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
});
