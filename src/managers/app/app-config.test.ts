/**
 * AppConfigService tests
 *
 * Focus: the v2 `runtime` field — v1 config files (no runtime key) must
 * normalize to 'pm2' on load so upgrades are config-compatible, and a
 * per-app 'docker' value must round-trip.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { AppConfigService, NO_CHANGE } from './app-config';

describe('AppConfigService runtime field', () => {
  let tmpDir: string;
  let configDir: string;
  let webappsDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-appconf-'));
    configDir = path.join(tmpDir, 'appconf', 'webapps');
    webappsDir = path.join(tmpDir, 'webapps');
    await fs.mkdir(configDir, { recursive: true });
    await fs.mkdir(webappsDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function makeService(): AppConfigService {
    return new AppConfigService({ configDir, webappsDir });
  }

  it('normalizes v1 config files (no runtime key) to pm2 on load', async () => {
    // A config file written by v1 — note: no runtime field
    await fs.mkdir(path.join(webappsDir, 'legacy-app'), { recursive: true });
    await fs.writeFile(
      path.join(configDir, 'legacy-app.yaml'),
      'name: legacy-app\ntype: nodejs\nport: 3001\ncreatedAt: "2026-01-01T00:00:00.000Z"\n'
    );

    const service = makeService();
    await service.initialize();

    const config = service.getConfig('legacy-app');
    expect(config).toBeDefined();
    expect(config?.runtime).toBe('pm2');
    expect(config?.port).toBe(3001);
  });

  it('defaults runtime to pm2 on upsert', async () => {
    const service = makeService();
    await service.initialize();

    const config = await service.upsertConfig('new-app', { type: 'nodejs', port: 3002 });
    expect(config.runtime).toBe('pm2');
  });

  it('round-trips an explicit docker runtime', async () => {
    await fs.mkdir(path.join(webappsDir, 'container-app'), { recursive: true });

    const service = makeService();
    await service.initialize();
    await service.upsertConfig('container-app', { type: 'nodejs', runtime: 'docker' });

    // Reload from disk in a fresh service instance
    const reloaded = makeService();
    await reloaded.initialize();
    expect(reloaded.getConfig('container-app')?.runtime).toBe('docker');
  });

  it('preserves runtime across partial updates', async () => {
    const service = makeService();
    await service.initialize();
    await service.upsertConfig('app', { type: 'nodejs', runtime: 'docker' });

    const updated = await service.upsertConfig('app', { port: 3005 });
    expect(updated.runtime).toBe('docker');
    expect(updated.port).toBe(3005);
  });

  describe('getDomainOwners (P0-6 hostname-hijack guard)', () => {
    it('maps each hostname and custom domain to its owning app, lowercased', async () => {
      const service = makeService();
      await service.initialize();
      await service.upsertConfig('shop', {
        type: 'nodejs',
        hostname: 'shop.localhost',
        domains: ['shop.example.com', 'WWW.Shop.Example.com'],
      });
      await service.upsertConfig('blog', {
        type: 'nodejs',
        hostname: 'blog.localhost',
      });

      const owners = service.getDomainOwners();
      expect(owners.get('shop.localhost')).toBe('shop');
      expect(owners.get('shop.example.com')).toBe('shop');
      expect(owners.get('www.shop.example.com')).toBe('shop'); // lowercased
      expect(owners.get('blog.localhost')).toBe('blog');
      expect(owners.has('unclaimed.example.com')).toBe(false);
    });

    it('seeds the real served hostname for a non-localhost suffix', async () => {
      // The persisted hostname is `${name}.localhost`, but on a real box the app
      // serves on `${name}.${suffix}` — which must be owned so a different app
      // cannot claim `victim.<suffix>` (the production hijack scenario).
      const service = makeService();
      await service.initialize();
      await service.upsertConfig('victim', { type: 'nodejs', hostname: 'victim.localhost' });

      const owners = service.getDomainOwners('dropkit.sh');
      expect(owners.get('victim.dropkit.sh')).toBe('victim');
      expect(owners.get('victim.localhost')).toBe('victim');
    });

    it("default hostname wins over another app's stale persisted domain claim", async () => {
      // Simulate a pre-fix hijack: 'evil' persisted victim's served hostname.
      const service = makeService();
      await service.initialize();
      await service.upsertConfig('victim', { type: 'nodejs', hostname: 'victim.localhost' });
      await service.upsertConfig('evil', {
        type: 'nodejs',
        hostname: 'evil.localhost',
        domains: ['victim.dropkit.sh'],
      });

      const owners = service.getDomainOwners('dropkit.sh');
      // Pass 2 restores true ownership, so evil's re-deploy would be rejected.
      expect(owners.get('victim.dropkit.sh')).toBe('victim');
    });
  });

  describe('group field (M2 monorepo expansion tagging)', () => {
    it('persists and reloads an explicit group', async () => {
      await fs.mkdir(path.join(webappsDir, 'ezsign-backend'), { recursive: true });

      const service = makeService();
      await service.initialize();
      await service.upsertConfig('ezsign-backend', { type: 'nodejs', group: 'ezsign' });

      expect(service.getConfig('ezsign-backend')?.group).toBe('ezsign');

      // Reload from disk in a fresh service instance
      const reloaded = makeService();
      await reloaded.initialize();
      expect(reloaded.getConfig('ezsign-backend')?.group).toBe('ezsign');
    });

    it('loads a config with no group unchanged (backward-compat)', async () => {
      await fs.mkdir(path.join(webappsDir, 'legacy-app'), { recursive: true });
      // Pre-existing config file written before `group` existed — no group key.
      await fs.writeFile(
        path.join(configDir, 'legacy-app.yaml'),
        'name: legacy-app\ntype: nodejs\nport: 3001\ncreatedAt: "2026-01-01T00:00:00.000Z"\n'
      );

      const service = makeService();
      await service.initialize();

      const config = service.getConfig('legacy-app');
      expect(config).toBeDefined();
      expect(config?.group).toBeUndefined();
      expect(config?.port).toBe(3001);
    });

    it('preserves group across partial updates that do not mention it', async () => {
      const service = makeService();
      await service.initialize();
      await service.upsertConfig('ezsign-frontend', { type: 'static', group: 'ezsign' });

      const updated = await service.upsertConfig('ezsign-frontend', { port: 3010 });
      expect(updated.group).toBe('ezsign');
      expect(updated.port).toBe(3010);
    });
  });

  describe('mcp field (Step 11)', () => {
    it('persists and reloads the endpoint', async () => {
      // Every consumer (app_status, list_apps, the DTO) reads this AFTER a
      // restart, so surviving the round trip to disk is the property that
      // matters — an in-memory assertion would pass on a write that never
      // reached the file.
      await fs.mkdir(path.join(webappsDir, 'mcp-app'), { recursive: true });

      const service = makeService();
      await service.initialize();
      await service.upsertConfig('mcp-app', {
        type: 'nodejs',
        mcp: { path: '/mcp', auth: 'none', source: 'declared' },
      });

      const reloaded = makeService();
      await reloaded.initialize();
      expect(reloaded.getConfig('mcp-app')?.mcp).toEqual({
        path: '/mcp',
        auth: 'none',
        // `source` decides whether the app is an OAuth resource at all, so it
        // has to survive the round trip as much as the path does.
        source: 'declared',
      });
    });

    it('clears the label when a rebuild reports the app is no longer an MCP server', async () => {
      // platform.ts writes `mcp: undefined` on every build, so removing the
      // dependency or the drop.yaml block must actually unset it rather than
      // leave a stale endpoint advertised forever.
      await fs.mkdir(path.join(webappsDir, 'was-mcp'), { recursive: true });

      const service = makeService();
      await service.initialize();
      await service.upsertConfig('was-mcp', { type: 'nodejs', mcp: { path: '/mcp', auth: 'none', source: 'declared' } });
      await service.updateConfig('was-mcp', { mcp: undefined });

      const reloaded = makeService();
      await reloaded.initialize();
      expect(reloaded.getConfig('was-mcp')?.mcp).toBeFalsy();
    });
  });

  describe('write serialization (P1-2 lost-update)', () => {
    it('serializes concurrent updates so no field is dropped', async () => {
      const service = makeService();
      await service.initialize();
      await service.upsertConfig('app', { type: 'nodejs', port: 3000 });

      // Two updates for the same app in flight at once, each setting a different
      // field. Without serialization both read the {port:3000} base and the
      // last write wins, dropping the other field.
      await Promise.all([
        service.updateConfig('app', { port: 3001 }),
        service.updateConfig('app', { hostname: 'app.example.com' }),
      ]);

      const cfg = service.getConfig('app');
      expect(cfg?.port).toBe(3001);
      expect(cfg?.hostname).toBe('app.example.com');
    });

    it('a failed write does not break serialization for later writes', async () => {
      const service = makeService();
      await service.initialize();
      // updateConfig on a missing app is a no-op (returns null) and must not
      // wedge the per-app chain.
      const missing = await service.updateConfig('ghost', { port: 1 });
      expect(missing).toBeNull();

      const created = await service.upsertConfig('ghost', { type: 'nodejs', port: 4000 });
      expect(created.port).toBe(4000);
    });
  });

  describe('setServiceIntent', () => {
    it('merges one service key without clobbering sibling entries', async () => {
      const service = makeService();
      await service.initialize();
      await service.upsertSystemConfig('app', {
        type: 'nodejs',
        services: { postgres: 'attached', redis: 'attached' },
      });

      await service.setServiceIntent('app', 'postgres', 'detached');

      const cfg = service.getConfig('app');
      expect(cfg?.services).toEqual({ postgres: 'detached', redis: 'attached' });
    });

    it('returns null and writes nothing when no config exists', async () => {
      const service = makeService();
      await service.initialize();

      const result = await service.setServiceIntent('ghost', 'postgres', 'detached');

      expect(result).toBeNull();
      expect(service.hasConfig('ghost')).toBe(false);
    });

    it('persists lastDetachAt alongside the intent, keyed by service', async () => {
      const service = makeService();
      await service.initialize();
      await service.upsertSystemConfig('app', { type: 'nodejs' });

      const now = Date.now();
      await service.setServiceIntent('app', 'postgres', 'detached', { lastDetachAt: now });

      expect(service.getConfig('app')?.lastDetachAt).toEqual({ postgres: now });
    });

    it('keys lastDetachAt per service — detaching one does not clobber or gate another\'s cooldown', async () => {
      const service = makeService();
      await service.initialize();
      await service.upsertSystemConfig('app', { type: 'nodejs' });

      const t1 = Date.now();
      await service.setServiceIntent('app', 'postgres', 'detached', { lastDetachAt: t1 });
      const t2 = t1 + 1000;
      await service.setServiceIntent('app', 'redis', 'detached', { lastDetachAt: t2 });

      expect(service.getConfig('app')?.lastDetachAt).toEqual({ postgres: t1, redis: t2 });
    });
  });

  describe('runtime strip of SYSTEM_CONFIG_FIELDS', () => {
    it('drops `services` from an upsertConfig call, even cast past the parameter types, applying the rest', async () => {
      const service = makeService();
      await service.initialize();

      // The Omit<AppConfig, SystemConfigField> parameter type only catches a
      // fresh object literal — a cast defeats it, which is why the strip has
      // to happen at runtime too.
      await service.upsertConfig('app', {
        type: 'nodejs',
        port: 3000,
        services: { postgres: 'attached' },
      } as any);

      const cfg = service.getConfig('app');
      expect(cfg?.services).toBeUndefined();
      expect(cfg?.port).toBe(3000);
    });
  });
});

describe('AppConfigService onChange and isInitialized', () => {
  let tmpDir: string;
  let configDir: string;
  let webappsDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-appconf-'));
    configDir = path.join(tmpDir, 'appconf', 'webapps');
    webappsDir = path.join(tmpDir, 'webapps');
    await fs.mkdir(webappsDir, { recursive: true });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function serviceWith(onChange?: () => unknown): Promise<AppConfigService> {
    const service = new AppConfigService({ configDir, webappsDir, onChange });
    await service.initialize();
    return service;
  }

  /** The hook runs off the write chain, so give it its turn. */
  const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

  it('is initialized only once what is on disk has been loaded', async () => {
    const service = new AppConfigService({ configDir, webappsDir });
    expect(service.isInitialized()).toBe(false);
    const loading = service.initialize();
    expect(service.isInitialized()).toBe(false);
    await loading;
    expect(service.isInitialized()).toBe(true);
  });

  it('tells the hook after a save and after a delete, once the map shows the change', async () => {
    const seen: Array<string[]> = [];
    const service: AppConfigService = await serviceWith(() => seen.push(service.getAllConfigs().map(c => c.name)));

    await service.upsertConfig('app', { type: 'nodejs' });
    await settle();
    expect(seen).toEqual([['app']]);

    await service.deleteConfig('app');
    await settle();
    expect(seen).toEqual([['app'], []]);
  });

  it('is told when a loaded app’s file was already gone, and not when the delete fails', async () => {
    const realFs: typeof fs = require('fs/promises');
    const onChange = jest.fn();
    const service = await serviceWith(onChange);
    await service.upsertConfig('shop', { type: 'nodejs' });
    await new Promise(resolve => setImmediate(resolve));
    onChange.mockClear();
    jest.spyOn(console, 'error').mockImplementation();

    jest.spyOn(realFs, 'rm').mockRejectedValueOnce(Object.assign(new Error('no'), { code: 'EPERM' }));
    expect(await service.deleteConfig('shop')).toBe(false);
    await new Promise(resolve => setImmediate(resolve));
    expect(onChange).not.toHaveBeenCalled();

    await fs.rm(path.join(configDir, 'shop.yaml'));
    expect(await service.deleteConfig('shop')).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(onChange).toHaveBeenCalledTimes(1);
    jest.restoreAllMocks();
  });

  it('is not told about a write that changed nothing', async () => {
    const onChange = jest.fn();
    const service = await serviceWith(onChange);
    await service.upsertConfig('app', { type: 'nodejs' });
    await settle();
    onChange.mockClear();

    await service.setAccessPolicy('app', () => NO_CHANGE);
    await service.updateConfig('nobody', { port: 1 });
    // Nothing to remove counts as deleted, and nothing loaded changed.
    expect(await service.deleteConfig('nobody')).toBe(true);
    await settle();

    expect(onChange).not.toHaveBeenCalled();
  });

  it.each<[string, () => unknown]>([
    [
      'throws',
      () => {
        throw new Error('hook');
      },
    ],
    ['rejects', () => Promise.reject(new Error('hook'))],
    ['never settles', () => new Promise(() => undefined)],
  ])('writes on as usual when the hook %s', async (_label, hook) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation();
    const onChange = jest.fn(hook);
    const service = await serviceWith(onChange);

    await expect(service.upsertConfig('app', { type: 'nodejs' })).resolves.toMatchObject({ name: 'app' });
    await expect(service.updateConfig('app', { port: 3000 })).resolves.toMatchObject({ port: 3000 });
    await expect(service.deleteConfig('app')).resolves.toBe(true);
    await settle();

    expect(onChange).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(_label === 'never settles' ? 0 : 3);
  });
});

describe('AppConfigService loading and deleting config files', () => {
  // The module's own `fs` calls, spied on: an ES namespace copy cannot be.
  const realFs: typeof fs = require('fs/promises');
  let tmpDir: string;
  let configDir: string;
  let webappsDir: string;
  let errors: jest.SpyInstance;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-appconf-'));
    configDir = path.join(tmpDir, 'appconf', 'webapps');
    webappsDir = path.join(tmpDir, 'webapps');
    await fs.mkdir(configDir, { recursive: true });
    for (const app of ['shop', 'web']) await fs.mkdir(path.join(webappsDir, app), { recursive: true });
    errors = jest.spyOn(console, 'error').mockImplementation();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const put = (file: string, content: string): Promise<void> => fs.writeFile(path.join(configDir, file), content);
  const listed = async (): Promise<string[]> => (await fs.readdir(configDir)).sort();

  async function load(): Promise<AppConfigService> {
    const service = new AppConfigService({ configDir, webappsDir });
    await service.initialize();
    return service;
  }

  it.each<[string, string, string]>([
    ['cannot be parsed', 'access: [unclosed\nenv:\n  TOKEN: s3cret\n', 'BAD_INDENT|MISSING_CHAR|BAD_SCALAR_START'],
    ['has a key twice', 'env:\n  TOKEN: s3cret\nenv: {}\n', 'DUPLICATE_KEY'],
    ['is empty', '', 'NOT_A_MAPPING'],
    ['is a list', '- TOKEN: s3cret\n', 'NOT_A_MAPPING'],
    ['is a bare string', 's3cret\n', 'NOT_A_MAPPING'],
  ])('sets aside a file that %s, intact, and loads the others', async (_label, content, code) => {
    await put('shop.yaml', content);
    await put('web.yaml', 'name: web\n');

    const service = await load();

    const [aside] = service.getUnreadableFiles();
    expect(aside).toMatch(/^shop\.yaml\.unreadable-\d+$/);
    expect(await listed()).toEqual([aside, 'web.yaml'].sort());
    expect(await fs.readFile(path.join(configDir, aside), 'utf-8')).toBe(content);
    expect(service.getAllConfigs().map(c => c.name)).toEqual(['web']);
    const logged = errors.mock.calls.join('\n');
    expect(logged).toMatch(new RegExp(`could not load shop\\.yaml \\((${code})\\), kept as ${aside}`));
    expect(logged).not.toContain('s3cret');
  });

  it('gets no fresh config beside a set-aside file of that name', async () => {
    await put('shop.yaml', 'access: [unclosed');
    const service = await load();

    await expect(service.upsertConfig('shop', { type: 'nodejs' })).rejects.toThrow(/is not saved/);
    // Asked beforehand, the answer is the same one.
    expect(() => service.assertWritable('Shop', { mcp: undefined })).toThrow(/is not saved/);
    expect(() => service.assertWritable('web', { mcp: undefined })).not.toThrow();

    const [aside] = service.getUnreadableFiles();
    expect(await fs.readFile(path.join(configDir, aside), 'utf-8')).toBe('access: [unclosed');
    expect(await listed()).toEqual([aside]);
  });

  it('lists a file set aside earlier at every load, until it is removed or repaired', async () => {
    await put('shop.yaml.unreadable-100', 'access: [unclosed');
    await put('web.yaml.unreadable-200', 'name: web\n');

    for (let boot = 0; boot < 2; boot++) {
      const service = await load();
      expect(service.getUnreadableFiles().sort()).toEqual(['shop.yaml.unreadable-100', 'web.yaml.unreadable-200']);
      expect(service.getAllConfigs()).toEqual([]);
    }

    await fs.rm(path.join(configDir, 'shop.yaml.unreadable-100'));
    await fs.rename(path.join(configDir, 'web.yaml.unreadable-200'), path.join(configDir, 'web.yaml'));
    const repaired = await load();
    expect(repaired.getUnreadableFiles()).toEqual([]);
    expect(repaired.getAllConfigs().map(c => c.name)).toEqual(['web']);
  });

  it('leaves alone what is not a config file: a temp file of a write, notes, a swap file', async () => {
    for (const file of ['.shop.yaml.1.ab.tmp', 'notes.txt', '.shop.yaml.swp', 'shop.yaml.bak']) await put(file, ':[');

    const service = await load();

    expect(service.getUnreadableFiles()).toEqual([]);
    expect((await listed()).length).toBe(4);
  });

  it('lists a folder under a config name without moving it, and goes on loading', async () => {
    await fs.mkdir(path.join(configDir, 'shop.yaml'));
    await put('web.yaml', 'name: web\n');

    const service = await load();

    expect(service.getUnreadableFiles()).toEqual(['shop.yaml']);
    expect(await listed()).toEqual(['shop.yaml', 'web.yaml']);
    expect(service.getAllConfigs().map(c => c.name)).toEqual(['web']);
  });

  it('keeps the record, under the file’s own name, when it cannot be renamed', async () => {
    await put('shop.yaml', 'access: [unclosed');
    jest.spyOn(realFs, 'rename').mockRejectedValue(Object.assign(new Error('no'), { code: 'EPERM' }));

    const service = await load();

    expect(service.getUnreadableFiles()).toEqual(['shop.yaml']);
    expect(await listed()).toEqual(['shop.yaml']);
    expect(errors.mock.calls.join('\n')).toMatch(/could not load shop\.yaml \(\w+\), left in place/);
  });

  it('takes the app’s name from the file, whatever the content says', async () => {
    await put('shop.yaml', 'name: web\nport: 3001\n');
    await put('web.yaml', 'port: 3002\n');

    const service = await load();

    expect(service.getAllConfigs().map(c => [c.name, c.port]).sort()).toEqual([
      ['shop', 3001],
      ['web', 3002],
    ]);
  });

  it('does not read a .yml file: it is logged, left where it is and never a fallback', async () => {
    await put('shop.yml', 'port: 2\n');
    await put('web.yaml', 'access: [unclosed');
    await put('web.yml', 'port: 2\n');
    await put('api.YML', ':[');
    const warnings = jest.spyOn(console, 'warn').mockImplementation();

    const service = await load();

    expect(service.getAllConfigs()).toEqual([]);
    expect(service.getUnreadableFiles()).toEqual([expect.stringMatching(/^web\.yaml\.unreadable-/)]);
    expect(warnings.mock.calls.join('\n')).toMatch(/shop\.yml is not read[\s\S]*web\.yml is not read/);
    expect(await service.deleteConfig('shop')).toBe(true);
    expect(await listed()).toEqual(expect.arrayContaining(['api.YML', 'shop.yml', 'web.yml']));
  });

  it('sets aside a config file whose extension is not in lower case, so that no save lands on it', async () => {
    const content = 'access:\n  mode: drop-users\n  allow: []\n';
    await put('shop.YAML', content);

    const service = await load();

    const [aside] = service.getUnreadableFiles();
    expect(aside).toMatch(/^shop\.YAML\.unreadable-\d+$/);
    expect(errors.mock.calls.join('\n')).toMatch(/shop\.YAML is not used under this name/);
    // On a disk that ignores case this is the same name as shop.YAML.
    await expect(service.upsertConfig('shop', { type: 'nodejs' })).rejects.toThrow(/is not saved/);
    expect(await fs.readFile(path.join(configDir, aside), 'utf-8')).toBe(content);
    expect((await load()).getUnreadableFiles()).toEqual([aside]);
  });

  it('lists a file named only .yaml and loads no app without a name from it', async () => {
    await put('.yaml', 'port: 1\n');

    for (let boot = 0; boot < 2; boot++) {
      const service = await load();
      expect(service.getAllConfigs()).toEqual([]);
      expect(service.getUnreadableFiles()).toEqual(['.yaml']);
    }

    expect(await listed()).toEqual(['.yaml']);
    expect(errors.mock.calls.join('\n')).toMatch(/\.yaml names no app/);
  });

  describe('a file that stands for an app (item 3b)', () => {
    const DAMAGED = 'access: [unclosed';

    it('names its app from a set-aside file, a file in another case and a folder, and from nothing else', async () => {
      await put('shop.YAML', DAMAGED);
      await put('web.yaml.unreadable-200', DAMAGED);
      await fs.mkdir(path.join(configDir, 'api.yaml'));
      await put('notes.yaml.bak', DAMAGED);
      await put('old.yml', DAMAGED);
      jest.spyOn(console, 'warn').mockImplementation();

      const service = await load();

      expect(service.getUnreadableApps().sort()).toEqual(['api', 'shop', 'web']);
    });

    it.each<[string, string, boolean]>([
      ['a file under another case of the extension', 'shop.YAML', false],
      ['a file left in place because it could not be renamed', 'shop.yaml', true],
      ['a file set aside earlier under the name in another case', 'Shop.yaml.unreadable-1', false],
    ])('is not saved over or beside: %s', async (_label, file, renameFails) => {
      await put(file, DAMAGED);
      if (renameFails) {
        jest.spyOn(realFs, 'rename').mockRejectedValue(Object.assign(new Error('no'), { code: 'EPERM' }));
      }
      const service = await load();
      const onDisk = await listed();

      await expect(service.upsertConfig('shop', { type: 'nodejs' })).rejects.toThrow(
        /is not saved.*rename it back to 'shop\.yaml', or remove it \(which discards the app's access rule/
      );

      expect(await fs.readFile(path.join(configDir, onDisk[0]), 'utf-8')).toBe(DAMAGED);
      expect(await listed()).toEqual(onDisk);
      expect(service.getConfig('shop')).toBeUndefined();
    });

    it('is not saved over a file that only could not be read just now', async () => {
      await put('shop.yaml', 'name: shop\n');
      const read = jest.spyOn(realFs, 'readFile').mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }));
      const service = await load();
      read.mockRestore();

      await expect(service.upsertConfig('shop', { type: 'nodejs' })).rejects.toThrow(/is not saved/);

      expect(await fs.readFile(path.join(configDir, 'shop.yaml'), 'utf-8')).toBe('name: shop\n');
    });

    it('is logged with what an operator does about it, at the load that finds it and every later one', async () => {
      await put('shop.yaml', DAMAGED);

      for (let boot = 0; boot < 2; boot++) {
        errors.mockClear();
        await load();
        expect(errors.mock.calls.join('\n')).toContain("rename it back to 'shop.yaml', or remove it");
      }
    });

    it('does not stop the saving of a config that did load beside it', async () => {
      await put('shop.yaml', 'name: shop\n');
      await put('shop.yaml.unreadable-1', DAMAGED);
      const service = await load();

      await expect(service.upsertConfig('shop', { port: 4000 })).resolves.toMatchObject({ port: 4000 });
    });

    it('goes with a deleted app: its exact name only', async () => {
      const files = ['Shop.yaml.unreadable-2', 'shop-api.yaml.unreadable-1', 'shop.yaml.unreadable-1'];
      for (const file of files) await put(file, DAMAGED);
      const onChange = jest.fn();
      const service = new AppConfigService({ configDir, webappsDir, onChange });
      await service.initialize();

      await service.deleteUnreadableFiles('shop');
      await new Promise(resolve => setImmediate(resolve));

      expect(await listed()).toEqual(['Shop.yaml.unreadable-2', 'shop-api.yaml.unreadable-1']);
      expect(service.getUnreadableApps().sort()).toEqual(['Shop', 'shop-api']);
      expect(onChange).toHaveBeenCalledTimes(1);
    });

    it('stays listed when it cannot be removed', async () => {
      await put('shop.yaml.unreadable-1', DAMAGED);
      const service = await load();
      jest.spyOn(realFs, 'rm').mockRejectedValue(Object.assign(new Error('no'), { code: 'EPERM' }));

      await service.deleteUnreadableFiles('shop');

      expect(service.getUnreadableApps()).toEqual(['shop']);
    });

    it('is kept when the config of an app whose folder is gone is cleaned up at a start', async () => {
      await put('gone.yaml', 'name: gone\n');
      await put('gone.yaml.unreadable-1', DAMAGED);

      const service = await load();

      expect(await listed()).toEqual(['gone.yaml.unreadable-1']);
      expect(service.getUnreadableApps()).toEqual(['gone']);
    });
  });

  describe('when the file system fails for a moment', () => {
    const failure = (code: string) => Object.assign(new Error(code), { code });
    const reads = () => jest.spyOn(realFs, 'readFile');

    it.each(['EBUSY', 'EACCES', 'EPERM', 'EMFILE', 'EIO'])(
      'reads again after %s, and loads the file',
      async code => {
        await put('shop.yaml', 'port: 1\n');
        const read = reads().mockRejectedValueOnce(failure(code)).mockRejectedValueOnce(failure(code));

        const service = await load();

        expect(service.getConfig('shop')?.port).toBe(1);
        expect(service.getUnreadableFiles()).toEqual([]);
        expect(read).toHaveBeenCalledTimes(3);
      }
    );

    it.each(['EBUSY', 'EACCES', 'EPERM', 'EMFILE', 'EIO'])(
      'leaves a file where it is, and lists it, after three reads that fail with %s',
      async code => {
        await put('shop.yaml', 'port: 1\n');
        const read = reads().mockRejectedValue(failure(code));

        const service = await load();

        expect(service.getUnreadableFiles()).toEqual(['shop.yaml']);
        expect(service.getConfig('shop')).toBeUndefined();
        expect(read).toHaveBeenCalledTimes(3);
        expect(await listed()).toEqual(['shop.yaml']);
        expect(errors.mock.calls.join('\n')).toMatch(new RegExp(`could not load shop\\.yaml \\(${code}\\), left in place`));

        read.mockRestore();
        expect((await load()).getConfig('shop')?.port).toBe(1);
      }
    );

    it.each<[string, string, (() => void) | null]>([
      ['a file that does not parse', 'access: [unclosed', null],
      ['a failure that will not pass', 'port: 1\n', () => jest.spyOn(realFs, 'readFile').mockRejectedValue(failure('EISDIR'))],
    ])('does not read %s again', async (_label, content, fail) => {
      await put('shop.yaml', content);
      fail?.();
      const read = fail ? jest.mocked(realFs.readFile) : reads();

      await load();

      expect(read).toHaveBeenCalledTimes(1);
    });

    it('renames again after a rename that fails for a moment', async () => {
      await put('shop.yaml', 'access: [unclosed');
      const rename = jest.spyOn(realFs, 'rename').mockRejectedValueOnce(failure('EBUSY'));

      const service = await load();

      expect(service.getUnreadableFiles()).toEqual([expect.stringMatching(/^shop\.yaml\.unreadable-/)]);
      expect(rename).toHaveBeenCalledTimes(2);
    });
  });

  it('counts a file that is already gone as deleted, and drops the entry', async () => {
    await put('shop.yaml', 'port: 1\n');
    const service = await load();
    await fs.rm(path.join(configDir, 'shop.yaml'));

    expect(await service.deleteConfig('shop')).toBe(true);

    expect(service.getConfig('shop')).toBeUndefined();
  });

  it('logs any other failure to delete, keeps the entry and answers false', async () => {
    await put('shop.yaml', 'port: 1\n');
    const service = await load();
    jest.spyOn(realFs, 'rm').mockRejectedValue(Object.assign(new Error('no'), { code: 'EPERM' }));

    expect(await service.deleteConfig('shop')).toBe(false);

    expect(service.getConfig('shop')).toBeDefined();
    expect(errors.mock.calls.join('\n')).toMatch(/could not delete the config of 'shop' \(EPERM\)/);
  });
});
