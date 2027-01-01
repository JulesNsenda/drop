/**
 * What the API refuses on a worker (#448 item 4): the writes that ask for more
 * of a feature a worker does not support. Narrowing and clearing stay open.
 */
import * as path from 'path';
import { AppInProgressError, resetPlatformOps, setPlatformOps, type PlatformOps } from '../platform-ops';
import { appProvisionKeyName, createApiKey, createUser, verifyApiKey } from '../middleware/auth';
import { getTestToken } from '../__testutils__/auth';
import { createTestApiServer, teardownTestApiServer, type TestApiServer } from '../__testutils__/api-server';
import { makePlatformOpsStub } from '../__testutils__/platform-ops';
import { gateVerdict } from '../__testutils__/gate-verdict';
import { loadEmptySuspensionStore } from '../../core/__testutils__/suspension';
import { getStateManager } from '../../managers/app/state-manager';
import { getAppConfigService, resetAppConfigService } from '../../managers/app/app-config';
import * as gitDeploy from '../../core/git-deploy';
import { NotSupportedOnWorkerError, workerWriteRefusal } from '../../core/worker-state';

const WORKER = {
  listen: {
    role: 'worker' as const,
    loopbackHosts: ['127.0.0.1'],
    privateListener: { hosts: [], gate: () => gateVerdict() },
  },
};

describe.each([
  ['worker', WORKER, 3117],
  ['standalone', {}, 3118],
])('sharing and grants on a %s node', (role, config, port) => {
  const onWorker = role === 'worker';
  let t: TestApiServer;
  let ops: PlatformOps;
  let admin: string;
  let users: string[];

  beforeEach(async () => {
    t = await createTestApiServer({ port, tempPrefix: 'drop-worker-refusals-', config });
    jest.spyOn(console, 'error').mockImplementation();
    resetAppConfigService();
    await getAppConfigService({
      configDir: path.join(t.tempDir, 'appconf'),
      webappsDir: path.join(t.tempDir, 'webapps'),
      refuseWrite: onWorker ? workerWriteRefusal : undefined,
    }).initialize();
    // A grant asks the suspension store, which refuses everything until it is loaded.
    await loadEmptySuspensionStore();
    ops = makePlatformOpsStub({ reconfigureRoute: jest.fn().mockResolvedValue(undefined) });
    setPlatformOps(ops);

    users = [];
    for (const name of ['root', 'ann', 'bob']) {
      const user = await createUser({
        username: name,
        role: name === 'root' ? 'admin' : 'user',
        credential: { password: 'password123' },
      });
      users.push(user.id);
    }
    admin = await getTestToken('root', 'password123');
    await getStateManager().registerApp('shop', path.join(t.tempDir, 'shop'));
    await getAppConfigService().upsertConfig('shop', { type: 'nodejs' });
  });

  afterEach(async () => {
    resetPlatformOps();
    resetAppConfigService();
    await teardownTestApiServer(t);
  });

  const call = (method: string, url: string, body?: unknown, token: string | null = admin) =>
    t.hono.request(
      `/api/v1/apps/shop${url}`,
      {
        method,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          'Content-Type': 'application/json',
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      { incoming: { socket: { remoteAddress: '127.0.0.1' } } }
    );
  const errorOf = async (res: Response) =>
    ((await res.json()) as { error?: { code: string; message: string; details?: { feature?: string } } }).error;
  const config_ = () => getAppConfigService().getConfig('shop');

  /** A policy written as a standalone node wrote it, past the worker's store. */
  async function holding(changes: Record<string, unknown>): Promise<void> {
    Object.assign(config_()!, changes);
  }

  if (!onWorker) {
    it('takes every one of them', async () => {
      expect((await call('PUT', '/access', { allow: [users[1]] })).status).toBe(200);
      expect((await call('PUT', '/capabilities', { scopes: ['users:create'] })).status).toBe(200);
      expect((await errorOf(await call('POST', '/share', { username: 'bob' })))?.code).not.toBe(
        'NOT_SUPPORTED_ON_WORKER'
      );
    });
    return;
  }

  const refused = async (res: Response, feature: string, what: RegExp): Promise<void> => {
    expect(res.status).toBe(409);
    expect(await errorOf(res)).toEqual({
      code: 'NOT_SUPPORTED_ON_WORKER',
      message: expect.stringMatching(what),
      details: { feature },
    });
  };
  const ACCESS = /^Access rules and shares are not supported on a worker\.$/;

  it('refuses to set an access rule', async () => {
    await refused(await call('PUT', '/access', { allow: [users[1]], reviewBy: '2030-01-01' }), 'access', ACCESS);

    expect(config_()?.access).toBeUndefined();
    expect(config_()?.reviewBy).toBeUndefined();
    expect(ops.reconfigureRoute).not.toHaveBeenCalled();
  });

  it('says so for a widening write even where the gate could not be enforced', async () => {
    setPlatformOps(
      makePlatformOpsStub({
        assessAccessGate: jest.fn().mockResolvedValue({
          enforceable: false,
          blockers: ['no-public-url'],
          reasons: ['no public URL'],
          featureEnabled: true,
        }),
      })
    );

    await refused(await call('PUT', '/access', { allow: [users[1]] }), 'access', ACCESS);
  });

  it('refuses to widen one, and narrows and clears one', async () => {
    await holding({ access: { mode: 'drop-users', allow: [users[1]] } });

    await refused(await call('PUT', '/access', { allow: [users[1], users[2]] }), 'access', ACCESS);
    expect(config_()?.access?.allow).toEqual([users[1]]);

    expect((await call('PUT', '/access', { allow: [] })).status).toBe(200);
    expect(config_()?.access?.allow).toEqual([]);
    expect((await call('DELETE', '/access')).status).toBe(200);
    expect(config_()?.access).toBeUndefined();
  });

  it('refuses a grant of API scopes before the app’s key is touched', async () => {
    const key = (await createApiKey(appProvisionKeyName('shop'), 'none', undefined, ['users:create'])).key;

    await refused(
      await call('PUT', '/capabilities', { scopes: ['users:create'] }),
      'api-scopes',
      /^DROP API scopes are not supported on a worker\.$/
    );

    expect(config_()?.grantedApiScopes).toBeUndefined();
    expect(await verifyApiKey(key)).not.toBeNull();
    expect(ops.restartApp).not.toHaveBeenCalled();
  });

  it('leaves the key alone when a refused grant would also have taken a scope away', async () => {
    await holding({ grantedApiScopes: ['legacy'] });
    const key = (await createApiKey(appProvisionKeyName('shop'), 'none', undefined, ['users:create'])).key;

    const res = await call('PUT', '/capabilities', { scopes: ['users:create'] });

    expect(res.status).toBe(409);
    expect(await verifyApiKey(key)).not.toBeNull();
    expect(config_()?.grantedApiScopes).toEqual(['legacy']);
  });

  it('clears granted scopes', async () => {
    await holding({ grantedApiScopes: ['users:create'] });

    expect((await call('PUT', '/capabilities', { scopes: [] })).status).toBe(200);

    expect(config_()?.grantedApiScopes).toEqual([]);
  });

  it.each<[string, string, unknown]>([
    ['a share with an account', '/share', { username: 'bob', gateApp: true }],
    ['a guest invite', '/share', { email: 'guest@example.com', gateApp: true }],
    ['a POST under an account share', '/share/someone', {}],
    ['a POST under a guest', '/share/guests/guest:1', {}],
  ])('refuses %s before the route does anything', async (_label, url, body) => {
    await refused(await call('POST', url, body), 'access', ACCESS);

    expect(ops.assessAccessGate).not.toHaveBeenCalled();
    expect(config_()?.access).toBeUndefined();
  });

  it('asks who is calling before it says anything about the node', async () => {
    expect((await call('POST', '/share', { username: 'bob' }, null)).status).toBe(401);
  });

  it.each(['/share', '/share/someone', '/share/guests/guest:1'])('lets DELETE %s through to the route', async url => {
    const res = await call('DELETE', url);

    expect((await errorOf(res))?.code).not.toBe('NOT_SUPPORTED_ON_WORKER');
    expect(res.status).not.toBe(409);
  });

  it.each([
    ['start', '/start'],
    ['restart', '/restart'],
    ['promotion', '/promote'],
    ['rollback', '/rollback'],
  ])('answers a %s the platform refuses with the same error', async (_label, url) => {
    const refusal = jest.fn().mockRejectedValue(new NotSupportedOnWorkerError('mcp-auth-drop'));
    setPlatformOps(makePlatformOpsStub({ restartApp: refusal, promoteApp: refusal, rollbackApp: refusal }));

    await refused(await call('POST', url), 'mcp-auth-drop', /^mcp\.auth: drop is not supported on a worker\.$/);
  });

  it.each([
    ['attach', 'POST'],
    ['detach', 'DELETE'],
  ])('answers an %s the platform refuses with the same error', async (_label, method) => {
    const refusal = jest.fn().mockRejectedValue(new NotSupportedOnWorkerError('mcp-auth-drop'));
    setPlatformOps(makePlatformOpsStub({ attachService: refusal, detachService: refusal }));

    await refused(await call(method, '/services/postgres'), 'mcp-auth-drop', /^mcp\.auth: drop is not supported/);
  });

  it('answers a git deploy and redeploy refused before the land with the same error', async () => {
    const refusal = jest.fn().mockRejectedValue(new NotSupportedOnWorkerError('mcp-auth-drop'));
    jest
      .spyOn(gitDeploy, 'getGitDeployService')
      .mockReturnValue({ isAvailable: () => true, deploy: refusal, redeploy: refusal } as never);
    const post = (url: string, body: unknown) =>
      t.hono.request(
        `/api/v1/git${url}`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        { incoming: { socket: { remoteAddress: '127.0.0.1' } } }
      );
    await getStateManager().updateApp('shop', { gitSource: { repoUrl: 'https://github.com/u/shop', branch: 'main' } } as never);

    await refused(await post('/deploy', { repoUrl: 'https://github.com/u/new' }), 'mcp-auth-drop', /^mcp\.auth: drop/);
    await refused(await post('/redeploy/shop', {}), 'mcp-auth-drop', /^mcp\.auth: drop/);
    expect(refusal).toHaveBeenCalledTimes(2);
  });

  it('says that the scopes were changed when only the restart was refused', async () => {
    await holding({ grantedApiScopes: ['users:create'] });
    setPlatformOps(
      makePlatformOpsStub({
        restartApp: jest.fn().mockRejectedValue(new NotSupportedOnWorkerError('mcp-auth-drop')),
      })
    );

    await refused(
      await call('PUT', '/capabilities', { scopes: [] }),
      'mcp-auth-drop',
      /^The scopes of 'shop' were changed, but it was not restarted\. mcp\.auth: drop is not supported/
    );
    expect(config_()?.grantedApiScopes).toEqual([]);
  });

  it('still answers any other restart failure as before', async () => {
    setPlatformOps(makePlatformOpsStub({ restartApp: jest.fn().mockRejectedValue(new AppInProgressError('shop')) }));

    expect((await call('POST', '/restart')).status).toBe(409);
  });
});
