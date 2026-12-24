/**
 * The store's write policy on a worker (#448 item 4): every writer of a field in
 * the unsupported table is refused when it widens, and nothing else is.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { AppConfigService, type AppConfig } from './app-config';
import { workerWriteRefusal } from '../../core/worker-state';

describe('config writes on a worker', () => {
  let tempDir: string;
  let service: AppConfigService;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-worker-writes-'));
    service = new AppConfigService({
      configDir: path.join(tempDir, 'appconf'),
      webappsDir: path.join(tempDir, 'webapps'),
      refuseWrite: workerWriteRefusal,
    });
    await service.initialize();
    await service.upsertConfig('shop', { type: 'nodejs', port: 3001 });
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const config = (): AppConfig => service.getConfig('shop')!;
  /** What a standalone node left there: put past the store. */
  const holding = (changes: Record<string, unknown>): void => {
    Object.assign(config(), changes);
  };
  const file = (): Promise<string> => fs.readFile(path.join(tempDir, 'appconf', 'shop.yaml'), 'utf-8');
  const DROP = { path: '/mcp', auth: 'drop' as const, source: 'declared' as const };
  const NONE = { ...DROP, auth: 'none' as const };

  it.each<[string, string, () => Promise<unknown>]>([
    ['a new access rule', 'access', () => service.setAccessPolicy('shop', () => ({ mode: 'drop-users', allow: [] }))],
    ['a granted scope', 'api-scopes', () => service.updateSystemConfig('shop', { grantedApiScopes: ['users:create'] })],
    ['a granted scope, upserting', 'api-scopes', () => service.upsertSystemConfig('web', { grantedApiScopes: ['users:create'] })],
    ['a guarded mcp endpoint', 'mcp-auth-drop', () => service.updateConfig('shop', { mcp: DROP })],
    ['a guarded mcp endpoint, upserting', 'mcp-auth-drop', () => service.upsertConfig('web', { mcp: DROP })],
  ])('refuses %s and writes nothing', async (_label, feature, write) => {
    const before = await file();

    await expect(write()).rejects.toMatchObject({ code: 'NOT_SUPPORTED_ON_WORKER', feature });

    expect(await file()).toBe(before);
    expect(service.hasConfig('web')).toBe(false);
  });

  it.each<[string, Record<string, unknown>]>([
    ['one more account', { allow: ['a', 'b'], guests: ['guest:1'] }],
    ['one more guest', { allow: ['a'], guests: ['guest:1', 'guest:2'] }],
    ['an account swapped for another', { allow: ['b'], guests: ['guest:1'] }],
  ])('refuses a rule that admits %s', async (_label, next) => {
    holding({ access: { mode: 'drop-users', allow: ['a'], guests: ['guest:1'] } });

    await expect(
      service.setAccessPolicy('shop', () => ({ mode: 'drop-users', allow: [], ...next }))
    ).rejects.toMatchObject({ feature: 'access' });
    expect(config().access?.allow).toEqual(['a']);
  });

  it('lets a rule be narrowed, pruned and cleared', async () => {
    holding({
      access: {
        mode: 'drop-users',
        allow: ['a', 'b'],
        grantedBy: { b: 'a' },
        guests: ['guest:1', 'guest:2'],
      },
    });

    expect(await service.pruneGuestEntries('guest:1')).toEqual(['shop']);
    expect(await service.pruneAllowListEntries('b')).toEqual(['shop']);
    expect(config().access).toMatchObject({ allow: ['a'], guests: ['guest:2'] });
    await service.setAccessPolicy('shop', () => ({ mode: 'drop-users', allow: [], guests: [] }));
    expect(config().access?.allow).toEqual([]);
    await service.setAccessPolicy('shop', () => undefined);
    expect(config().access).toBeUndefined();
  });

  it('takes any added scope for widening, a swap included, and lets them be cleared', async () => {
    holding({ grantedApiScopes: ['users:create', 'x'] });

    await expect(service.updateSystemConfig('shop', { grantedApiScopes: ['users:create', 'y'] })).rejects.toThrow();
    await service.updateSystemConfig('shop', { grantedApiScopes: ['x'] });
    await service.updateSystemConfig('shop', { grantedApiScopes: [] });
    expect(config().grantedApiScopes).toEqual([]);
  });

  it('lets mcp.auth be turned off, and a guarded path move', async () => {
    holding({ mcp: DROP });

    await service.updateConfig('shop', { mcp: { ...DROP, path: '/api/mcp' } });
    await service.updateConfig('shop', { mcp: NONE });
    expect(config().mcp).toEqual(NONE);
    await expect(service.updateConfig('shop', { mcp: DROP })).rejects.toThrow();
    await service.updateConfig('shop', { mcp: undefined });
    expect(config().mcp).toBeUndefined();
  });

  it('refuses no other write to an app that already uses all three', async () => {
    holding({
      access: { mode: 'drop-users', allow: ['a'] },
      grantedApiScopes: ['users:create'],
      mcp: DROP,
    });

    await service.updateConfig('shop', { port: 3002, type: 'static' });
    await service.upsertConfig('shop', { outputDirectory: 'dist' });
    await service.updateSystemConfig('shop', { runtimeSlot: 'b' });
    await service.setServiceIntent('shop', 'postgres', 'detached');

    expect(config()).toMatchObject({ port: 3002, type: 'static', outputDirectory: 'dist', runtimeSlot: 'b' });
  });

  it('takes a hand-edited value of the wrong shape as admitting nothing', async () => {
    holding({ access: true, grantedApiScopes: 'users:create' });

    await expect(service.setAccessPolicy('shop', () => ({ mode: 'drop-users', allow: ['a'] }))).rejects.toThrow();
    await expect(service.updateSystemConfig('shop', { grantedApiScopes: ['users:create'] })).rejects.toThrow();
    await service.updateConfig('shop', { port: 3003 });
    expect(config().port).toBe(3003);
  });

  it('answers beforehand what a write would be refused with', () => {
    expect(() => service.assertWritable('shop', { grantedApiScopes: ['users:create'] })).toThrow(
      /DROP API scopes are not supported on a worker/
    );
    expect(() => service.assertWritable('shop', { grantedApiScopes: [] })).not.toThrow();
  });
});
