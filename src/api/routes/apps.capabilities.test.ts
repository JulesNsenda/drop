/**
 * PUT /apps/:name/capabilities — admin-conferred grant of the app's
 * DROP_API_KEY capability scopes (scoped-provisioning-token, PR2 §4).
 *
 * The admin-only gate (authMiddleware('admin')) is wired in server.ts by a
 * separate slice and isn't exercised here — these tests drive the handler
 * itself against a seeded app (state + config) with an authenticated caller,
 * covering: valid grant persists + restarts, unknown scope is rejected and
 * neither persisted nor restarted, empty array clears the grant, an unknown
 * app 404s, and AppInProgressError from the restart maps to 409.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { ApiServer } from '../server';
import { appProvisionKeyName, createApiKey, createUser, resetAuth, verifyApiKey } from '../middleware/auth';
import { getTestToken } from '../__testutils__/auth';
import { getStateManager, resetStateManager } from '../../managers/app/state-manager';
import { getAppConfigService, resetAppConfigService } from '../../managers/app/app-config';
import { setPlatformOps, resetPlatformOps, AppInProgressError, PlatformOps } from '../platform-ops';
import { makePlatformOpsStub } from '../__testutils__/platform-ops';
import * as activity from '../../managers/activity';
import type { AppProcessInfo } from '../../managers/runtime';
import { ErrorCodes } from '../types';
import { loadEmptySuspensionStore } from '../../core/__testutils__/suspension';

// The route refuses a suspended app before writing the grant, and an unloaded
// suspension store fails closed: this suite has no platform to load it.
beforeEach(loadEmptySuspensionStore);

const RUNNING_PROCESS: AppProcessInfo = {
  name: 'test-app',
  status: 'running',
  runtime: 'pm2',
  pid: 54321,
  port: 4001,
  memory: 2048,
  cpu: 0.5,
  uptime: 1000,
  restarts: 1,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  restartedAt: new Date('2026-01-01T00:00:05Z'),
};

// `restartApp` resolves to this suite's own RUNNING_PROCESS by default —
// several tests below assert on its pid/port without overriding it.
function makeOps(overrides?: Partial<PlatformOps>): PlatformOps {
  return makePlatformOpsStub({ restartApp: jest.fn().mockResolvedValue(RUNNING_PROCESS), ...overrides });
}

describe('PUT /apps/:name/capabilities', () => {
  let tempDir: string;
  let server: ApiServer;
  let hono: ReturnType<ApiServer['getApp']>;
  let adminToken: string;

  const authHeader = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-capabilities-route-test-'));
    jest.spyOn(console, 'log').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
    jest.spyOn(activity, 'logActivityFor').mockResolvedValue();

    resetStateManager();
    resetAuth();
    resetPlatformOps();
    resetAppConfigService();

    getStateManager({ stateFilePath: path.join(tempDir, 'apps.json') });
    getAppConfigService({
      configDir: path.join(tempDir, 'appconf', 'webapps'),
      webappsDir: path.join(tempDir, 'webapps'),
    });
    await getAppConfigService().initialize();

    server = new ApiServer({
      port: 3095,
      enableAuth: true,
      credentialsPath: path.join(tempDir, 'credentials.json'),
    });
    await server.initialize();
    hono = server.getApp();

    await createUser({ username: 'root', role: 'admin', credential: { password: 'password123' } });
    adminToken = await getTestToken('root', 'password123');

    const sm = getStateManager();
    await sm.registerApp('test-app', path.join(tempDir, 'test-app'));
    // Seed a persisted config so updateSystemConfig() has an existing record
    // to update (an app with state but no config is the "no config yet" 404
    // case).
    await getAppConfigService().upsertConfig('test-app', { type: 'nodejs' });
  });

  afterEach(async () => {
    resetPlatformOps();
    if (server) await server.stop();
    await getStateManager().close();
    resetStateManager();
    resetAppConfigService();
    jest.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  afterAll(() => {
    resetPlatformOps();
  });

  const putCapabilities = (scopes: unknown) =>
    hono.request('/api/v1/apps/test-app/capabilities', {
      method: 'PUT',
      headers: authHeader(adminToken),
      body: JSON.stringify({ scopes }),
    });

  it('grants a valid scope: persists to config and restarts the app', async () => {
    const ops = makeOps();
    setPlatformOps(ops);

    const res = await putCapabilities(['users:create']);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { grantedApiScopes: string[] } };
    expect(body.data.grantedApiScopes).toEqual(['users:create']);

    expect(getAppConfigService().getConfig('test-app')?.grantedApiScopes).toEqual(['users:create']);
    expect(ops.restartApp).toHaveBeenCalledWith('test-app');
  });

  it('rejects an unknown scope with 400 and does not persist or restart', async () => {
    const ops = makeOps();
    setPlatformOps(ops);

    const res = await putCapabilities(['delete:everything']);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe(ErrorCodes.VALIDATION_ERROR);

    expect(getAppConfigService().getConfig('test-app')?.grantedApiScopes).toBeUndefined();
    expect(ops.restartApp).not.toHaveBeenCalled();
  });

  it('clears the grant with an empty array', async () => {
    const ops = makeOps();
    setPlatformOps(ops);

    // First grant, then clear.
    await putCapabilities(['users:create']);
    const res = await putCapabilities([]);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { grantedApiScopes: string[] } };
    expect(body.data.grantedApiScopes).toEqual([]);

    expect(getAppConfigService().getConfig('test-app')?.grantedApiScopes).toEqual([]);
    expect(ops.restartApp).toHaveBeenCalledTimes(2);
  });

  it('404s for an unknown app', async () => {
    setPlatformOps(makeOps());

    const res = await hono.request('/api/v1/apps/does-not-exist/capabilities', {
      method: 'PUT',
      headers: authHeader(adminToken),
      body: JSON.stringify({ scopes: ['users:create'] }),
    });
    expect(res.status).toBe(404);
  });

  it('404s for an app with runtime state but no persisted config yet', async () => {
    // updateSystemConfig's null-on-missing check runs INSIDE the write
    // chain, not via a hasConfig() pre-check — this is the case that
    // distinction protects: nothing to grant against, and no skeleton
    // config gets minted in the process.
    const ops = makeOps();
    setPlatformOps(ops);
    await getStateManager().registerApp('configless-app', path.join(tempDir, 'configless-app'));

    const res = await hono.request('/api/v1/apps/configless-app/capabilities', {
      method: 'PUT',
      headers: authHeader(adminToken),
      body: JSON.stringify({ scopes: ['users:create'] }),
    });

    expect(res.status).toBe(404);
    expect(getAppConfigService().hasConfig('configless-app')).toBe(false);
    expect(ops.restartApp).not.toHaveBeenCalled();
  });

  describe('the app’s DROP API key', () => {
    // `writeJsonAtomic` as the credential store calls it: an ES namespace copy cannot be spied on.
    const atomicWrite: typeof import('../../utils/atomic-write') = require('../../utils/atomic-write');

    /** Scopes as they are stored, and the key the running app was handed for them. */
    async function granted(scopes: unknown = ['users:create']): Promise<string> {
      await getAppConfigService().updateSystemConfig('test-app', { grantedApiScopes: scopes as string[] });
      const minted = await createApiKey(appProvisionKeyName('test-app'), 'none', undefined, ['users:create']);
      return minted.key;
    }

    const works = async (key: string): Promise<boolean> => (await verifyApiKey(key)) !== null;
    const storedScopes = () => getAppConfigService().getConfig('test-app')?.grantedApiScopes;
    const onDisk = async () => fs.readFile(path.join(tempDir, 'credentials.json'), 'utf-8');
    const records = () => jest.mocked(activity.logActivityFor).mock.calls.length;

    /** Fail the next write of the credential store, and only that. */
    function failNextCredentialSave(): void {
      const write = atomicWrite.writeJsonAtomic;
      let failed = false;
      jest.spyOn(atomicWrite, 'writeJsonAtomic').mockImplementation((file, value, options) => {
        if (failed || !file.endsWith('credentials.json')) return write(file, value, options);
        failed = true;
        return Promise.reject(new Error('disk full'));
      });
    }

    /**
     * Narrow to `scopes` while a start mints a key as the scopes are being written,
     * and fail the revocation that follows.
     */
    function narrowWithFailingSecondRevocation(scopes: string[]) {
      const service = getAppConfigService();
      const write = service.updateSystemConfig.bind(service);
      jest.spyOn(service, 'updateSystemConfig').mockImplementationOnce(async (name, updates) => {
        await createApiKey(appProvisionKeyName('test-app'), 'none', undefined, ['users:create']);
        failNextCredentialSave();
        return write(name, updates);
      });
      return putCapabilities(scopes);
    }

    it('is revoked by a narrowing even when the app is busy and cannot be restarted', async () => {
      const busy = jest.fn().mockRejectedValue(new AppInProgressError('test-app'));
      setPlatformOps(makeOps({ restartApp: busy }));
      const key = await granted();

      const res = await putCapabilities([]);

      expect(res.status).toBe(409);
      expect(await works(key)).toBe(false);
      // The grant is stored, so it is on record although the request failed.
      expect(records()).toBe(1);
    });

    it('leaves one record when the restart fails after the grant was written', async () => {
      setPlatformOps(makeOps({ restartApp: jest.fn().mockRejectedValue(new Error('no')) }));

      expect((await putCapabilities(['users:create'])).status).toBe(500);

      expect(records()).toBe(1);
    });

    it('leaves one record for a grant that succeeds', async () => {
      setPlatformOps(makeOps());

      expect((await putCapabilities(['users:create'])).status).toBe(200);

      expect(records()).toBe(1);
    });

    it('is revoked by clearing even when no scope is stored', async () => {
      setPlatformOps(makeOps());
      const { key } = await createApiKey(appProvisionKeyName('test-app'), 'none', undefined, ['users:create']);

      expect((await putCapabilities([])).status).toBe(200);

      expect(await works(key)).toBe(false);
    });

    it('can be cleared with API auth off, where there is no key to revoke', async () => {
      setPlatformOps(makeOps());
      await server.stop();
      resetAuth();
      server = new ApiServer({
        port: 3095,
        enableAuth: false,
        credentialsPath: path.join(tempDir, 'credentials.json'),
      });
      await server.initialize();
      hono = server.getApp();

      expect((await putCapabilities([])).status).toBe(200);
    });

    it('is revoked before the narrowed scopes are written', async () => {
      setPlatformOps(makeOps());
      const key = await granted();
      const service = getAppConfigService();
      const write = service.updateSystemConfig.bind(service);
      let workedAtWrite: boolean | undefined;
      jest.spyOn(service, 'updateSystemConfig').mockImplementationOnce(async (name, updates) => {
        workedAtWrite = await works(key);
        return write(name, updates);
      });

      await putCapabilities([]);

      expect(workedAtWrite).toBe(false);
    });

    it('is revoked again if a start minted one from the old scopes while they were being written', async () => {
      setPlatformOps(makeOps());
      await granted();
      const service = getAppConfigService();
      const write = service.updateSystemConfig.bind(service);
      let late = '';
      jest.spyOn(service, 'updateSystemConfig').mockImplementationOnce(async (name, updates) => {
        late = (await createApiKey(appProvisionKeyName('test-app'), 'none', undefined, ['users:create'])).key;
        return write(name, updates);
      });

      const res = await putCapabilities([]);

      expect(res.status).toBe(200);
      expect(await works(late)).toBe(false);
    });

    it('does not wait for the record, so a key minted for a later grant in that wait survives', async () => {
      setPlatformOps(makeOps());
      const old = await granted();
      let written: () => void = () => undefined;
      let asked: () => void = () => undefined;
      const recording = new Promise<void>(resolve => (asked = resolve));
      jest.mocked(activity.logActivityFor).mockImplementationOnce(() => {
        asked();
        return new Promise<void>(resolve => (written = resolve));
      });

      const narrowing = Promise.resolve(putCapabilities([]));
      await recording;
      // The route has gone on to revoke; a later grant's start mints after that.
      await new Promise(resolve => setImmediate(resolve));
      const later = (await createApiKey(appProvisionKeyName('test-app'), 'none', undefined, ['users:create'])).key;
      written();

      expect((await narrowing).status).toBe(200);
      expect(await works(old)).toBe(false);
      expect(await works(later)).toBe(true);
    });

    it('is revoked when the stored value is not a list', async () => {
      setPlatformOps(makeOps());
      const key = await granted('users:create');

      const res = await putCapabilities(['users:create']);

      expect(res.status).toBe(200);
      expect(await works(key)).toBe(false);
    });

    it('keeps working through an unchanged grant, and widening still grants and restarts', async () => {
      const ops = makeOps();
      setPlatformOps(ops);

      expect((await putCapabilities(['users:create'])).status).toBe(200);
      expect(storedScopes()).toEqual(['users:create']);
      expect(ops.restartApp).toHaveBeenCalledWith('test-app');

      const key = await granted();
      expect((await putCapabilities(['users:create'])).status).toBe(200);
      expect(await works(key)).toBe(true);
    });

    it('fails the narrowing when the revocation cannot be saved, and saves it on the retry', async () => {
      const ops = makeOps();
      setPlatformOps(ops);
      await granted();
      failNextCredentialSave();

      const failed = await putCapabilities([]);

      expect(failed.status).toBe(500);
      const body = (await failed.json()) as { error: { message: string } };
      expect(body.error.message).toMatch(/disabled until DROP restarts, but that could not be saved/);
      expect(body.error.message).toMatch(/scopes were not changed/);
      expect(records()).toBe(0);
      expect(storedScopes()).toEqual(['users:create']);
      expect(ops.restartApp).not.toHaveBeenCalled();
      expect(await onDisk()).toContain(appProvisionKeyName('test-app'));

      expect((await putCapabilities([])).status).toBe(200);
      expect(await onDisk()).not.toContain(appProvisionKeyName('test-app'));
    });

    it.each<[string, unknown, string[]]>([
      ['cleared', ['users:create'], []],
      // Stored by the time of the retry, so only the owed revocation makes it one.
      ['narrowed to a list', ['users:create', 'old:scope'], ['users:create']],
    ])('says the scopes changed when only the second revocation fails, and revokes on the retry: %s', async (_label, held, scopes) => {
      setPlatformOps(makeOps());
      await granted(held);

      const res = await narrowWithFailingSecondRevocation(scopes);

      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: { message: string } };
      expect(body.error.message).toMatch(/scopes of 'test-app' were changed/);
      expect(body.error.message).toMatch(/disabled until DROP restarts, but that could not be saved/);
      expect(storedScopes()).toEqual(scopes);
      expect(records()).toBe(1);
      expect(await onDisk()).toContain(appProvisionKeyName('test-app'));

      expect((await putCapabilities(scopes)).status).toBe(200);
      expect(await onDisk()).not.toContain(appProvisionKeyName('test-app'));
    });
  });

  it('409s when the app has a restart in flight (AppInProgressError)', async () => {
    setPlatformOps(
      makeOps({ restartApp: jest.fn().mockRejectedValue(new AppInProgressError('test-app')) })
    );

    const res = await putCapabilities(['users:create']);
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe(ErrorCodes.CONFLICT);

    // Persist still happens before the restart attempt (config is source of
    // truth); only the re-injection failed.
    expect(getAppConfigService().getConfig('test-app')?.grantedApiScopes).toEqual(['users:create']);
  });
});
