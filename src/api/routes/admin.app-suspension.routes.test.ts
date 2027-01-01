/**
 * POST /admin/apps/:name/suspend, POST /admin/apps/:name/unsuspend, the
 * `suspended` field on the app DTO, and the 409 APP_SUSPENDED a refused start
 * maps to (follow-up F2, Item 1).
 *
 * The routes delegate to PlatformOps (the platform's own behaviour is covered in
 * core/platform.suspension.test.ts); what is pinned here is the wire contract:
 * the admin floor, the human-only unsuspend, stopErrors on a partial stop, the
 * container refusal, and who may see by/reason.
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import { createUser, createApiKey, listApiKeys, appProvisionKeyName } from '../middleware/auth';
import * as appConfigModule from '../../managers/app/app-config';
import { getTestToken } from '../__testutils__/auth';
import { createTestApiServer, teardownTestApiServer, type TestApiServer } from '../__testutils__/api-server';
import { makePlatformOpsStub } from '../__testutils__/platform-ops';
import { getStateManager } from '../../managers/app/state-manager';
import { getSuspensionStore, resetSuspensionStore } from '../../managers/suspension';
import { AppSuspendedError, resetPlatformOps, setPlatformOps, type PlatformOps } from '../platform-ops';
import * as activity from '../../managers/activity';
import * as settingsModule from '../../managers/settings/settings-manager';

describe('app suspension routes', () => {
  let t: TestApiServer;
  let adminToken: string;
  let adminId: string;
  let adminApiKey: string;
  let ownerToken: string;
  let ownerId: string;
  let logSpy: jest.SpyInstance;

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const post = (url: string, token: string, body?: unknown) =>
    t.hono.request(url, {
      method: 'POST',
      headers: { ...bearer(token), 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  function ops(overrides?: Partial<PlatformOps>): PlatformOps {
    const stub = makePlatformOpsStub(overrides);
    setPlatformOps(stub);
    return stub;
  }

  beforeEach(async () => {
    t = await createTestApiServer({ port: 3197, tempPrefix: 'drop-suspend-route-' });
    logSpy = jest.spyOn(activity, 'logActivityFor').mockResolvedValue();
    resetSuspensionStore();
    await getSuspensionStore(path.join(t.tempDir, 'suspensions.json')).load();

    const admin = await createUser({ username: 'boss', role: 'admin', credential: { password: 'password123' } });
    adminId = admin.id;
    adminToken = await getTestToken('boss', 'password123');
    adminApiKey = (await createApiKey('ci-key', 'admin', undefined, undefined, admin.id)).key;
    const owner = await createUser({ username: 'owner', role: 'user', credential: { password: 'password123' } });
    ownerId = owner.id;
    ownerToken = await getTestToken('owner', 'password123');

    const sm = getStateManager();
    await sm.registerApp('shop', path.join(t.tempDir, 'shop'));
    await sm.updateApp('shop', { userId: ownerId });
  });

  afterEach(async () => {
    resetSuspensionStore();
    await teardownTestApiServer(t);
  });

  describe("a container group trust follows its owner standing", () => {
    const put = (url: string, body: unknown) =>
      t.hono.request(url, {
        method: 'PUT',
        headers: { ...bearer(adminToken), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

    beforeEach(async () => {
      const sm = getStateManager();
      await sm.registerApp('mono', path.join(t.tempDir, 'mono'));
      await sm.updateApp('mono', { userId: ownerId, group: 'mono', isGroupContainer: true, groupTrusted: true });
    });

    it('is forgotten when the owner is demoted', async () => {
      expect((await put(`/api/v1/auth/users/${ownerId}`, { role: 'readonly' })).status).toBe(200);
      expect(getStateManager().getApp('mono')?.groupTrusted).toBeUndefined();
    });

    it('is kept by an update that changes nothing about their standing', async () => {
      expect((await put(`/api/v1/auth/users/${ownerId}`, { role: 'user', maxApps: 5 })).status).toBe(200);
      expect(getStateManager().getApp('mono')?.groupTrusted).toBe(true);
    });

    it('is forgotten when the owner is disabled', async () => {
      expect((await put(`/api/v1/auth/users/${ownerId}`, { enabled: false })).status).toBe(200);
      expect(getStateManager().getApp('mono')?.groupTrusted).toBeUndefined();
    });

    it('is forgotten when the owner is suspended', async () => {
      expect((await post(`/api/v1/admin/users/${ownerId}/suspend`, adminToken)).status).toBe(200);
      expect(getStateManager().getApp('mono')?.groupTrusted).toBeUndefined();
    });
  });

  describe('POST /admin/apps/:name/suspend', () => {
    it('suspends through the platform, attributing the admin and the reason, and logs it', async () => {
      const stub = ops();

      const res = await post('/api/v1/admin/apps/shop/suspend', adminToken, { reason: ' abuse report ' });

      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { appName: string; suspended: boolean; stopErrors?: string[] } };
      expect(body.data).toMatchObject({ appName: 'shop', suspended: true });
      expect(body.data.stopErrors).toBeUndefined();
      expect(stub.suspendApp).toHaveBeenCalledWith('shop', adminId, 'abuse report');
      expect(logSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'suspend', appName: 'shop' })
      );
    });

    it('works without a body', async () => {
      const stub = ops();
      const res = await post('/api/v1/admin/apps/shop/suspend', adminToken);
      expect(res.status).toBe(200);
      expect(stub.suspendApp).toHaveBeenCalledWith('shop', adminId, undefined);
    });

    it('reports what is still live as stopErrors, not a bare success', async () => {
      ops({
        suspendApp: jest
          .fn()
          .mockResolvedValue({ suspended: true, at: 'now', stopErrors: ['shop.b: still present after delete'] }),
      });

      const res = await post('/api/v1/admin/apps/shop/suspend', adminToken);

      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { stopErrors?: string[] } };
      expect(body.data.stopErrors).toEqual(['shop.b: still present after delete']);
      // The audit trail says the stop was incomplete, not just that a suspension happened.
      expect(logSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ detail: expect.stringContaining('shop.b: still present after delete') })
      );
    });

    it('suspends a monorepo container, reporting its services\' stop errors (prefixed) like any other', async () => {
      ops({
        suspendApp: jest
          .fn()
          .mockResolvedValue({ suspended: true, at: 'now', stopErrors: ['mono-api: mono-api.b: still present after delete'] }),
      });

      const res = await post('/api/v1/admin/apps/shop/suspend', adminToken);

      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { suspended: boolean; stopErrors?: string[] } };
      expect(body.data.suspended).toBe(true);
      expect(body.data.stopErrors).toEqual(['mono-api: mono-api.b: still present after delete']);
      expect(logSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ appName: 'shop', detail: expect.stringContaining('mono-api: mono-api.b') })
      );
    });

    it('accepts a folder-dropped container (no state entry) that has services, and 404s one that has none', async () => {
      const sm = getStateManager();
      await sm.registerApp('dropped-web', path.join(t.tempDir, 'dropped-web'));
      await sm.updateApp('dropped-web', { group: 'dropped' });
      jest.spyOn(appConfigModule, 'getAppConfigServiceOrNull').mockReturnValue({
        getConfig: (n: string) =>
          n === 'dropped-web' ? { name: n, group: 'dropped', groupContainer: 'dropped' } : undefined,
        getAllConfigs: () => [{ name: 'dropped-web', group: 'dropped', groupContainer: 'dropped' }],
        getDomainOwners: () => new Map(),
      } as never);
      const stub = ops();

      const res = await post('/api/v1/admin/apps/dropped/suspend', adminToken);
      const none = await post('/api/v1/admin/apps/nothing-here/suspend', adminToken);

      expect(res.status).toBe(200);
      expect(stub.suspendApp).toHaveBeenCalledWith('dropped', expect.any(String), undefined);
      expect(none.status).toBe(404);
    });

    it('answers 500, not success, when the record cannot be written', async () => {
      ops({ suspendApp: jest.fn().mockRejectedValue(new Error('disk full')) });

      const res = await post('/api/v1/admin/apps/shop/suspend', adminToken);

      expect(res.status).toBe(500);
      expect(((await res.json()) as { error: { message: string } }).error.message).toContain('disk full');
    });

    it('404s for an unknown app and 503s without platform ops', async () => {
      ops();
      expect((await post('/api/v1/admin/apps/nope/suspend', adminToken)).status).toBe(404);
      resetPlatformOps();
      expect((await post('/api/v1/admin/apps/shop/suspend', adminToken)).status).toBe(503);
    });

    it('is admin-only', async () => {
      const stub = ops();
      expect((await post('/api/v1/admin/apps/shop/suspend', ownerToken)).status).toBe(403);
      expect(stub.suspendApp).not.toHaveBeenCalled();
    });
  });

  describe('POST /admin/apps/:name/unsuspend', () => {
    it('lifts the suspension for an interactive admin session and logs it', async () => {
      const stub = ops();

      const res = await post('/api/v1/admin/apps/shop/unsuspend', adminToken);

      expect(res.status).toBe(200);
      expect(((await res.json()) as { data: { suspended: boolean } }).data.suspended).toBe(false);
      expect(stub.unsuspendApp).toHaveBeenCalledWith('shop');
      expect(logSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'unsuspend', appName: 'shop' })
      );
    });

    it('refuses an API key, even an admin one (humanOnly)', async () => {
      const stub = ops();

      const res = await post('/api/v1/admin/apps/shop/unsuspend', adminApiKey);

      expect(res.status).toBe(403);
      expect(stub.unsuspendApp).not.toHaveBeenCalled();
    });

    it('is admin-only', async () => {
      const stub = ops();
      expect((await post('/api/v1/admin/apps/shop/unsuspend', ownerToken)).status).toBe(403);
      expect(stub.unsuspendApp).not.toHaveBeenCalled();
    });

    it('404s when the app is not suspended', async () => {
      ops({ unsuspendApp: jest.fn().mockResolvedValue({ unsuspended: false }) });
      const res = await post('/api/v1/admin/apps/shop/unsuspend', adminToken);
      expect(res.status).toBe(404);
    });

    it("404s a child of a suspended container, naming the container whose suspension to lift", async () => {
      const sm = getStateManager();
      await sm.registerApp('shop-site', path.join(t.tempDir, 'shop-site'));
      await sm.updateApp('shop-site', { isGroupContainer: true, group: 'shop-site' } as never);
      await sm.updateApp('shop', { group: 'shop-site' } as never);
      await getSuspensionStore().suspend('shop-site', 'admin-1');
      ops({ unsuspendApp: jest.fn().mockResolvedValue({ unsuspended: false }) });

      const res = await post('/api/v1/admin/apps/shop/unsuspend', adminToken);

      expect(res.status).toBe(404);
      const message = ((await res.json()) as { error: { message: string } }).error.message;
      expect(message).toContain("'shop-site'");
      expect(message).toContain('Lift that one');
    });

    it('answers 500 when the record cannot be removed', async () => {
      ops({ unsuspendApp: jest.fn().mockRejectedValue(new Error('read-only')) });
      const res = await post('/api/v1/admin/apps/shop/unsuspend', adminToken);
      expect(res.status).toBe(500);
    });
  });

  describe('a refused start', () => {
    it.each(['start', 'restart'])('POST /apps/:name/%s maps AppSuspendedError to 409 APP_SUSPENDED', async (verb) => {
      ops({ restartApp: jest.fn().mockRejectedValue(new AppSuspendedError('shop')) });

      const res = await post(`/api/v1/apps/shop/${verb}`, ownerToken);

      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('APP_SUSPENDED');
    });

    it.each([
      ['promote', '/api/v1/apps/shop/promote', 'promoteApp'],
      ['rollback', '/api/v1/apps/shop/rollback', 'rollbackApp'],
      ['attach', '/api/v1/apps/shop/services/postgres', 'attachService'],
    ] as const)('POST %s maps AppSuspendedError to 409 APP_SUSPENDED', async (_name, url, op) => {
      ops({ [op]: jest.fn().mockRejectedValue(new AppSuspendedError('shop')) } as Partial<PlatformOps>);

      const res = await post(url, ownerToken);

      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('APP_SUSPENDED');
    });

    it('an unreadable store is reported to an admin as the store, not as an administrator', async () => {
      ops({ restartApp: jest.fn().mockRejectedValue(new AppSuspendedError('shop', 'store-unreadable')) });

      const res = await post('/api/v1/apps/shop/restart', adminToken);

      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: { message: string } };
      expect(body.error.message).toContain('suspension store is unreadable');
      expect(body.error.message).not.toContain('administrator');
    });

    it.each(['store-unreadable', 'not-loaded'] as const)(
      'a %s store is not described to the owner: only the generic refusal',
      async (reason) => {
        ops({ restartApp: jest.fn().mockRejectedValue(new AppSuspendedError('shop', reason)) });

        const res = await post('/api/v1/apps/shop/restart', ownerToken);

        expect(res.status).toBe(409);
        const body = (await res.json()) as { error: { code: string; message: string } };
        expect(body.error.code).toBe('APP_SUSPENDED');
        expect(body.error.message).toBe("Starting 'shop' is refused right now; contact your administrator");
      }
    );

    it('a real suspension is still described to the owner as one', async () => {
      ops({ restartApp: jest.fn().mockRejectedValue(new AppSuspendedError('shop', 'record')) });

      const res = await post('/api/v1/apps/shop/restart', ownerToken);

      expect(((await res.json()) as { error: { message: string } }).error.message).toContain('suspended by an administrator');
    });
  });

  it('says in the details which other app a redeploy is held for', async () => {
    ops({
      redeployApp: jest.fn().mockResolvedValue({
        refused: { code: 'APP_SUSPENDED', message: 'held', suspension: 'config-unreadable', via: 'mono' },
      }),
    });

    const res = await post('/api/v1/apps/shop/redeploy', ownerToken);

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: { details?: unknown } }).error.details).toEqual({
      reason: 'config-unreadable',
      via: 'mono',
    });
  });

  describe('an app whose config could not be loaded', () => {
    beforeEach(() => {
      jest.spyOn(appConfigModule, 'getAppConfigServiceOrNull').mockReturnValue({
        getUnreadableApps: () => ['shop'],
        getConfig: () => undefined,
        getAllConfigs: () => [],
        getDomainOwners: () => new Map<string, string>(),
      } as never);
    });

    type Failed = { error: { code: string; message: string } };

    it('says so to the owner too, without the file name', async () => {
      // What the platform's start choke point throws.
      ops({ restartApp: jest.fn().mockRejectedValue(new AppSuspendedError('shop', 'config-unreadable')) });
      const res = await t.hono.request('/api/v1/apps/shop', { headers: bearer(ownerToken) });
      expect(((await res.json()) as { data: { suspended?: unknown } }).data.suspended).toEqual({
        kind: 'config-unreadable',
      });

      const restart = await post('/api/v1/apps/shop/restart', ownerToken);
      expect(restart.status).toBe(409);
      const { message } = ((await restart.json()) as Failed).error;
      expect(message).toContain('saved settings could not be loaded');
      expect(message).not.toContain('yaml');
    });

    it.each<[string, string, string, unknown]>([
      ['reading the access rule', 'GET', 'access', undefined],
      ['setting it', 'PUT', 'access', { mode: 'drop-users', allow: ['user-1'] }],
      ['clearing it', 'DELETE', 'access', undefined],
      ['reading the shares', 'GET', 'share', undefined],
      ['sharing', 'POST', 'share', { username: 'someone' }],
      ['revoking a user', 'DELETE', 'share/user-1', undefined],
      ['revoking a guest', 'DELETE', 'share/guests/guest-1', undefined],
      ['clearing the shares', 'DELETE', 'share', undefined],
    ])('answers %s as held, not as an app with no rule, suspended or not', async (_label, method, path, body) => {
      ops();
      jest.spyOn(settingsModule, 'getSettingsManager').mockReturnValue({ getAppSharingEnabled: () => true } as never);
      const send = () =>
        t.hono.request(`/api/v1/apps/shop/${path}`, {
          method,
          headers: { ...bearer(adminToken), 'Content-Type': 'application/json' },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });

      for (const suspendToo of [false, true]) {
        if (suspendToo) await getSuspensionStore().suspend('shop', 'admin-1');
        const res = await send();
        expect(res.status).toBe(409);
        expect(((await res.json()) as Failed).error.message).toContain('saved settings could not be loaded');
      }
    });

    it('answers clearing the capabilities of one that is suspended too with the hold, not "not found"', async () => {
      ops();
      jest.spyOn(appConfigModule, 'getAppConfigService').mockReturnValue({
        updateSystemConfig: jest.fn().mockResolvedValue(null),
        getConfig: jest.fn().mockReturnValue(undefined),
        assertWritable: jest.fn(),
      } as never);
      await getSuspensionStore().suspend('shop', 'admin-1');

      const res = await t.hono.request('/api/v1/apps/shop/capabilities', {
        method: 'PUT',
        headers: { ...bearer(adminToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ scopes: [] }),
      });

      expect(res.status).toBe(409);
      expect(((await res.json()) as Failed).error.message).toContain('saved settings could not be loaded');
    });

    it('is not lifted by an unsuspend, with or without a suspension to lift', async () => {
      ops({ unsuspendApp: jest.fn().mockResolvedValueOnce({ unsuspended: false }).mockResolvedValue({ unsuspended: true }) });

      const refused = await post('/api/v1/admin/apps/shop/unsuspend', adminToken);
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as Failed).error.message).toContain('saved settings could not be loaded');

      const lifted = await post('/api/v1/admin/apps/shop/unsuspend', adminToken);
      expect(lifted.status).toBe(200);
      expect(((await lifted.json()) as { data: { stillRefused?: string } }).data.stillRefused).toContain(
        "'shop.yaml.unreadable-*'"
      );
    });

    it('answers clearing its capabilities with the reason, not "not found", and revokes its key', async () => {
      ops();
      jest.spyOn(appConfigModule, 'getAppConfigService').mockReturnValue({
        updateSystemConfig: jest.fn().mockResolvedValue(null),
        getConfig: jest.fn().mockReturnValue(undefined),
        assertWritable: jest.fn(),
      } as never);
      await createApiKey(appProvisionKeyName('shop'), 'none', undefined, ['users:create']);

      const res = await t.hono.request('/api/v1/apps/shop/capabilities', {
        method: 'PUT',
        headers: { ...bearer(adminToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ scopes: [] }),
      });

      expect(res.status).toBe(409);
      expect(((await res.json()) as Failed).error.code).toBe('APP_SUSPENDED');
      expect(listApiKeys().some((k) => k.name === appProvisionKeyName('shop'))).toBe(false);
    });
  });

  describe('PUT /apps/:name/capabilities on a suspended app', () => {
    function putScopes(scopes: string[]) {
      return t.hono.request('/api/v1/apps/shop/capabilities', {
        method: 'PUT',
        headers: { ...bearer(adminToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ scopes }),
      });
    }

    function storedGrant(scopes: string[]) {
      const updateSystemConfig = jest.fn().mockResolvedValue({});
      jest.spyOn(appConfigModule, 'getAppConfigService').mockReturnValue({
        updateSystemConfig,
        assertWritable: jest.fn(),
        getConfig: jest.fn().mockReturnValue({ grantedApiScopes: scopes }),
      } as never);
      return updateSystemConfig;
    }

    it('refuses a WIDENING grant BEFORE it is written', async () => {
      const ops_ = ops();
      await getSuspensionStore().suspend('shop', adminId);
      const updateSystemConfig = storedGrant([]);

      const res = await putScopes(['users:create']);

      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('APP_SUSPENDED');
      expect(updateSystemConfig).not.toHaveBeenCalled();
      expect(ops_.restartApp).not.toHaveBeenCalled();
    });

    it('lets an admin CLEAR a grant (a subset of the stored one) without restarting the app', async () => {
      const ops_ = ops();
      await getSuspensionStore().suspend('shop', adminId);
      const updateSystemConfig = storedGrant(['users:create']);

      const res = await putScopes([]);

      expect(res.status).toBe(200);
      expect(updateSystemConfig).toHaveBeenCalledWith('shop', { grantedApiScopes: [] });
      expect(ops_.restartApp).not.toHaveBeenCalled();
    });

    it('revokes the app\'s minted DROP_API_KEY when it narrows the grant, since no restart will re-mint it', async () => {
      ops();
      await getSuspensionStore().suspend('shop', adminId);
      storedGrant(['users:create']);
      await createApiKey(appProvisionKeyName('shop'), 'none', undefined, ['users:create']);
      expect(listApiKeys().some((k) => k.name === appProvisionKeyName('shop'))).toBe(true);

      const res = await putScopes([]);

      expect(res.status).toBe(200);
      expect(listApiKeys().some((k) => k.name === appProvisionKeyName('shop'))).toBe(false);
    });

    it('keeps the key on an unchanged PUT while the store (not a suspension) is what refuses', async () => {
      const ops_ = ops();
      jest.spyOn(console, 'error').mockImplementation();
      await fs.writeFile(path.join(t.tempDir, 'suspensions.json'), '{ broken');
      await getSuspensionStore().load();
      storedGrant(['users:create']);
      await createApiKey(appProvisionKeyName('shop'), 'none', undefined, ['users:create']);

      const res = await putScopes(['users:create']);

      expect(res.status).toBe(200);
      expect(listApiKeys().some((k) => k.name === appProvisionKeyName('shop'))).toBe(true);
      expect(ops_.restartApp).not.toHaveBeenCalled();
    });

    it('revokes the key on a narrowing PUT while the store is what refuses, without a restart', async () => {
      const ops_ = ops();
      jest.spyOn(console, 'error').mockImplementation();
      await fs.writeFile(path.join(t.tempDir, 'suspensions.json'), '{ broken');
      await getSuspensionStore().load();
      storedGrant(['users:create']);
      await createApiKey(appProvisionKeyName('shop'), 'none', undefined, ['users:create']);

      const res = await putScopes([]);

      expect(res.status).toBe(200);
      expect(listApiKeys().some((k) => k.name === appProvisionKeyName('shop'))).toBe(false);
      expect(ops_.restartApp).not.toHaveBeenCalled();
    });

    it('keeps the key on an unchanged PUT for a real suspension too (nothing narrowed)', async () => {
      ops();
      await getSuspensionStore().suspend('shop', adminId);
      storedGrant(['users:create']);
      await createApiKey(appProvisionKeyName('shop'), 'none', undefined, ['users:create']);

      await putScopes(['users:create']);

      expect(listApiKeys().some((k) => k.name === appProvisionKeyName('shop'))).toBe(true);
    });

    it('revokes the key before the grant is written or the ops check', async () => {
      resetPlatformOps();
      await getSuspensionStore().suspend('shop', adminId);
      const updateSystemConfig = storedGrant(['users:create']);
      updateSystemConfig.mockRejectedValue(new Error('disk full'));
      await createApiKey(appProvisionKeyName('shop'), 'none', undefined, ['users:create']);

      await putScopes([]);

      expect(listApiKeys().some((k) => k.name === appProvisionKeyName('shop'))).toBe(false);
    });

    it('lets an unchanged grant through too (nothing widens), still without a restart', async () => {
      const ops_ = ops();
      await getSuspensionStore().suspend('shop', adminId);
      const updateSystemConfig = storedGrant(['users:create']);

      const res = await putScopes(['users:create']);

      expect(res.status).toBe(200);
      expect(updateSystemConfig).toHaveBeenCalled();
      expect(ops_.restartApp).not.toHaveBeenCalled();
    });
  });

  describe('case collisions', () => {
    it.each([
      ['suspend', 'suspendApp'],
      ['unsuspend', 'unsuspendApp'],
    ] as const)('%s answers 409 naming the colliding apps', async (verb, op) => {
      ops({ [op]: jest.fn().mockResolvedValue({ refused: 'case-collision', names: ['Shop'] }) } as Partial<PlatformOps>);

      const res = await post(`/api/v1/admin/apps/shop/${verb}`, adminToken);

      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: { message: string; details: { names: string[] } } };
      expect(body.error.details.names).toEqual(['Shop']);
      expect(body.error.message).toContain("'Shop'");
    });
  });

  describe('the DTO', () => {
    interface AppBody {
      data: { suspended?: { kind: string; at?: string; by?: string; reason?: string } };
    }

    it('shows everyone THAT the app is suspended and since when, but only admins by whom and why', async () => {
      const record = await getSuspensionStore().suspend('shop', adminId, 'abuse report');

      const asOwner = (await (await t.hono.request('/api/v1/apps/shop', { headers: bearer(ownerToken) })).json()) as AppBody;
      expect(asOwner.data.suspended).toEqual({ kind: 'record', at: record.at });

      const asAdmin = (await (await t.hono.request('/api/v1/apps/shop', { headers: bearer(adminToken) })).json()) as AppBody;
      expect(asAdmin.data.suspended).toEqual({ kind: 'record', at: record.at, by: adminId, reason: 'abuse report' });
    });

    it('tells an admin the store is unreadable, but anyone else only that the app is suspended (no detail of the platform)', async () => {
      await fs.writeFile(path.join(t.tempDir, 'suspensions.json'), '{ broken');
      jest.spyOn(console, 'error').mockImplementation();
      await getSuspensionStore().load();

      const asAdmin = await t.hono.request('/api/v1/apps/shop', { headers: bearer(adminToken) });
      expect(((await asAdmin.json()) as AppBody).data.suspended).toEqual({ kind: 'store-unreadable' });

      const asOwner = await t.hono.request('/api/v1/apps/shop', { headers: bearer(ownerToken) });
      expect(((await asOwner.json()) as AppBody).data.suspended).toEqual({ kind: 'record' });
    });

    it('tells an admin the store is not loaded yet, and an owner only that the app is suspended', async () => {
      resetSuspensionStore();
      getSuspensionStore(path.join(t.tempDir, 'never-loaded.json'));

      const asAdmin = await t.hono.request('/api/v1/apps/shop', { headers: bearer(adminToken) });
      expect(((await asAdmin.json()) as AppBody).data.suspended).toEqual({ kind: 'not-loaded' });

      const asOwner = await t.hono.request('/api/v1/apps/shop', { headers: bearer(ownerToken) });
      expect(((await asOwner.json()) as AppBody).data.suspended).toEqual({ kind: 'record' });
    });

    it('carries the same field on the list, and nothing for an app that is not suspended', async () => {
      await getStateManager().registerApp('other', path.join(t.tempDir, 'other'));
      await getStateManager().updateApp('other', { userId: ownerId });
      const record = await getSuspensionStore().suspend('shop', adminId, 'abuse report');

      const res = await t.hono.request('/api/v1/apps', { headers: bearer(ownerToken) });
      const apps = ((await res.json()) as { data: Array<{ name: string; suspended?: unknown }> }).data;

      expect(apps.find((a) => a.name === 'shop')?.suspended).toEqual({ kind: 'record', at: record.at });
      expect(apps.find((a) => a.name === 'other')?.suspended).toBeUndefined();
    });
  });
});
