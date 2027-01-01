import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import {
  SsoProviderStore,
  SSO_ISSUERS,
  isSsoProviderId,
  ssoProviderUpdateSchema,
  getSsoProviderStore,
  resetSsoProviderStore,
} from './provider-store';
import { configureSso, getSsoClientSecretStore, resetSso } from './index';

const itPosix = process.platform === 'win32' ? it.skip : it;

describe('SsoProviderStore', () => {
  let tmpDir: string;
  let providersFilePath: string;
  let store: SsoProviderStore;

  const writeFile = (content: unknown) =>
    fs.writeFile(providersFilePath, typeof content === 'string' ? content : JSON.stringify(content));

  const validRecord = {
    id: 'google',
    kind: 'google',
    issuer: 'https://accounts.google.com',
    clientId: 'client-1.apps.googleusercontent.com',
    enabled: true,
    jit: { enabled: false },
  };

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-sso-providers-test-'));
    providersFilePath = path.join(tmpDir, 'sso-providers.json');
    store = new SsoProviderStore({ providersFilePath });
    jest.spyOn(console, 'error').mockImplementation();
  });

  afterEach(async () => {
    resetSso();
    jest.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('knows google, and nothing inherited from Object.prototype', () => {
    expect(isSsoProviderId('google')).toBe(true);
    expect(isSsoProviderId('github')).toBe(false);
    expect(isSsoProviderId('constructor')).toBe(false);
    expect(isSsoProviderId('__proto__')).toBe(false);
  });

  it('is empty and not corrupt when the file does not exist', async () => {
    await store.load();
    expect(store.isCorrupt()).toBe(false);
    expect(store.getProvider('google')).toBeUndefined();
    expect(store.anyEnabled()).toBe(false);
  });

  it('persists an update and reads it back after a reload, with the issuer from the constant table', async () => {
    await store.setProvider('google', { enabled: true, clientId: 'client-1' });

    const reloaded = new SsoProviderStore({ providersFilePath });
    await reloaded.load();
    expect(reloaded.getProvider('google')).toEqual({
      id: 'google',
      kind: 'google',
      issuer: SSO_ISSUERS.google,
      clientId: 'client-1',
      enabled: true,
      jit: { enabled: false },
    });
    expect(reloaded.anyEnabled()).toBe(true);
  });

  it('leaves an absent key untouched and clears the client id on null', async () => {
    await store.setProvider('google', { enabled: true, clientId: 'client-1' });

    await store.setProvider('google', { enabled: false });
    expect(store.getProvider('google')).toMatchObject({ enabled: false, clientId: 'client-1' });

    await store.setProvider('google', { clientId: null });
    expect(store.getProvider('google')).toMatchObject({ enabled: false });
    expect(store.getProvider('google')?.clientId).toBeUndefined();
  });

  it('defaults a new record to disabled with jit off', async () => {
    const { record, replacedCorrupt } = await store.setProvider('google', { clientId: 'client-1' });
    expect(replacedCorrupt).toBe(false);
    expect(record.enabled).toBe(false);
    expect(record.jit).toEqual({ enabled: false });
  });

  itPosix('writes the file 0600', async () => {
    await store.setProvider('google', { enabled: true });
    expect((await fs.stat(providersFilePath)).mode & 0o777).toBe(0o600);
  });

  describe('fails closed', () => {
    it.each([
      ['unparseable JSON', '{not json'],
      ['a non-object document', 'null'],
      ['a missing providers list', {}],
      ['an issuer other than the pinned one', { providers: [{ ...validRecord, issuer: 'https://evil.example.com' }] }],
      ['an unknown provider id', { providers: [{ ...validRecord, id: 'github', kind: 'github' }] }],
      ['a non-boolean enabled', { providers: [{ ...validRecord, enabled: 'yes' }] }],
      ['a duplicate provider', { providers: [validRecord, validRecord] }],
      ['jit switched on, which nothing can write yet', { providers: [{ ...validRecord, jit: { enabled: true } }] }],
    ])('on %s: corrupt, no provider, none enabled', async (_label, content) => {
      await writeFile(content);
      await store.load();
      expect(store.isCorrupt()).toBe(true);
      expect(store.getProvider('google')).toBeUndefined();
      expect(store.anyEnabled()).toBe(false);
    });

    it('on a file that exists but cannot be read', async () => {
      // A directory where the file should be: EISDIR, not ENOENT.
      await fs.mkdir(providersFilePath);
      await store.load();
      expect(store.isCorrupt()).toBe(true);
      expect(store.getProvider('google')).toBeUndefined();
    });

    it('accepts the valid record the cases above are variations of', async () => {
      await writeFile({ providers: [validRecord] });
      await store.load();
      expect(store.isCorrupt()).toBe(false);
      expect(store.getProvider('google')).toEqual(validRecord);
    });

    it('recovers through a write, starting from a disabled record rather than the unreadable one', async () => {
      await writeFile('{"providers":[{"id":"google","enabled":true,');
      await store.load();

      const { replacedCorrupt } = await store.setProvider('google', { clientId: 'client-2' });

      expect(replacedCorrupt).toBe(true);
      expect(store.isCorrupt()).toBe(false);
      expect(store.getProvider('google')).toMatchObject({ enabled: false, clientId: 'client-2' });
    });

    it('keeps the unreadable file beside the new one', async () => {
      const bad = '{"providers":[{"id":"google","enabled":true,';
      await writeFile(bad);
      await store.load();

      await store.setProvider('google', { enabled: false });

      const kept = (await fs.readdir(tmpDir)).filter((name) => name.startsWith('sso-providers.json.corrupt-'));
      expect(kept).toHaveLength(1);
      expect(await fs.readFile(path.join(tmpDir, kept[0]), 'utf-8')).toBe(bad);
      expect(JSON.parse(await fs.readFile(providersFilePath, 'utf-8')).providers).toHaveLength(1);
    });
  });

  describe('ssoProviderUpdateSchema', () => {
    it.each([[{ enabled: true }], [{ clientId: 'client-1' }], [{ clientId: null }], [{}]])('accepts %j', (body) => {
      expect(ssoProviderUpdateSchema.safeParse(body).success).toBe(true);
    });

    it.each([
      [{ issuer: 'https://accounts.google.com' }],
      [{ jit: { enabled: true } }],
      [{ enabled: 'true' }],
      [{ clientId: '' }],
      [{ clientId: 'has space' }],
      [{ clientId: 'trailing-space ' }],
      [{ clientId: 'nbsp\u00a0inside' }],
      [{ clientId: 'client/1' }],
      [{ clientId: 'line\nbreak' }],
      [{ clientId: 'x'.repeat(256) }],
      [{ kind: 'google' }],
    ])('rejects %j', (body) => {
      expect(ssoProviderUpdateSchema.safeParse(body).success).toBe(false);
    });
  });

  describe('configureSso', () => {
    it('binds both stores under <root>/data/drop-svc and loads the provider config', async () => {
      const dir = path.join(tmpDir, 'data', 'drop-svc');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'sso-providers.json'), JSON.stringify({ providers: [validRecord] }));
      const stale = getSsoProviderStore({ providersFilePath });

      await configureSso(tmpDir);

      expect(getSsoProviderStore()).not.toBe(stale);
      expect(getSsoProviderStore().getProvider('google')).toEqual(validRecord);
      // No key under this root: the secret store is bound here too, and refuses.
      await expect(
        getSsoClientSecretStore().set('google', { issuer: SSO_ISSUERS.google, clientId: 'c' }, 's')
      ).rejects.toThrow(/encryption\.key/);
    });

    it('resetSsoProviderStore drops the singleton', () => {
      const first = getSsoProviderStore({ providersFilePath });
      resetSsoProviderStore();
      expect(getSsoProviderStore({ providersFilePath })).not.toBe(first);
    });

    it('binds the secret store to the encryption.key of that root, and writes beside it', async () => {
      const dir = path.join(tmpDir, 'data', 'drop-svc');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'encryption.key'), 'ab'.repeat(32));
      const binding = { issuer: SSO_ISSUERS.google, clientId: 'c' };

      await configureSso(tmpDir);
      await getSsoClientSecretStore().set('google', binding, 'GOCSPX-configured');

      expect((await fs.readdir(dir)).sort()).toEqual(['encryption.key', 'sso-client-secrets.json']);
      expect(await getSsoClientSecretStore().resolve('google', binding)).toBe('GOCSPX-configured');
    });

    it('replaces a secret store bound elsewhere, not only the provider store', async () => {
      const stale = getSsoClientSecretStore({
        secretsFilePath: path.join(tmpDir, 'elsewhere-secrets.json'),
        keyFilePath: path.join(tmpDir, 'elsewhere.key'),
      });

      await configureSso(tmpDir);

      expect(getSsoClientSecretStore()).not.toBe(stale);
    });

    it('starts empty, not corrupt, on a root with no provider file, and ignores DROP_ROOT', async () => {
      const originalDropRoot = process.env.DROP_ROOT;
      const envRoot = path.join(tmpDir, 'env-root');
      await fs.mkdir(path.join(envRoot, 'data', 'drop-svc'), { recursive: true });
      await fs.writeFile(
        path.join(envRoot, 'data', 'drop-svc', 'sso-providers.json'),
        JSON.stringify({ providers: [validRecord] })
      );
      process.env.DROP_ROOT = envRoot;
      try {
        await configureSso(path.join(tmpDir, 'platform-root'));

        expect(getSsoProviderStore().isCorrupt()).toBe(false);
        expect(getSsoProviderStore().getProvider('google')).toBeUndefined();
        expect(getSsoProviderStore().anyEnabled()).toBe(false);
      } finally {
        if (originalDropRoot === undefined) delete process.env.DROP_ROOT;
        else process.env.DROP_ROOT = originalDropRoot;
      }
    });

    it('resetSso drops both singletons', () => {
      const secretsFilePath = path.join(tmpDir, 'sso-client-secrets.json');
      const providers = getSsoProviderStore({ providersFilePath });
      const secrets = getSsoClientSecretStore({ secretsFilePath });

      resetSso();

      expect(getSsoProviderStore({ providersFilePath })).not.toBe(providers);
      expect(getSsoClientSecretStore({ secretsFilePath })).not.toBe(secrets);
    });
  });

  describe('given no path', () => {
    const originalDropRoot = process.env.DROP_ROOT;

    afterEach(() => {
      if (originalDropRoot === undefined) delete process.env.DROP_ROOT;
      else process.env.DROP_ROOT = originalDropRoot;
    });

    it('reads and writes <DROP_ROOT>/data/drop-svc/sso-providers.json', async () => {
      process.env.DROP_ROOT = tmpDir;
      const byDefault = new SsoProviderStore();
      await byDefault.load();
      expect(byDefault.isCorrupt()).toBe(false);

      await byDefault.setProvider('google', { enabled: true, clientId: 'client-1' });

      const file = path.join(tmpDir, 'data', 'drop-svc', 'sso-providers.json');
      expect(JSON.parse(await fs.readFile(file, 'utf-8')).providers).toHaveLength(1);
      const reloaded = new SsoProviderStore();
      await reloaded.load();
      expect(reloaded.getProvider('google')).toMatchObject({ enabled: true, clientId: 'client-1' });
    });
  });

  it('anyEnabled follows the stored flag, and is false on a corrupt store', async () => {
    expect(store.anyEnabled()).toBe(false);
    await store.setProvider('google', { enabled: true });
    expect(store.anyEnabled()).toBe(true);
    await store.setProvider('google', { enabled: false });
    expect(store.anyEnabled()).toBe(false);

    await store.setProvider('google', { enabled: true });
    await writeFile('{not json');
    await store.load();
    expect(store.anyEnabled()).toBe(false);
  });
});
