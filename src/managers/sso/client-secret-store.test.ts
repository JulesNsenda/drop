import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import {
  SsoClientSecretStore,
  SsoEncryptionKeyUnavailableError,
  getSsoClientSecretStore,
  resetSsoClientSecretStore,
} from './client-secret-store';

const itPosix = process.platform === 'win32' ? it.skip : it;

describe('SsoClientSecretStore', () => {
  let tmpDir: string;
  let secretsFilePath: string;
  let keyFilePath: string;
  let store: SsoClientSecretStore;

  const binding = { issuer: 'https://accounts.google.com', clientId: 'client-1' };

  async function writeValidKey(): Promise<void> {
    await fs.writeFile(keyFilePath, crypto.randomBytes(32).toString('hex'));
  }

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-sso-secrets-test-'));
    secretsFilePath = path.join(tmpDir, 'sso-client-secrets.json');
    keyFilePath = path.join(tmpDir, 'encryption.key');
    store = new SsoClientSecretStore({ secretsFilePath, keyFilePath });
    jest.spyOn(console, 'error').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
  });

  afterEach(async () => {
    resetSsoClientSecretStore();
    jest.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('round-trips a secret for the client it was entered for', async () => {
    await writeValidKey();
    await store.set('google', binding, 'GOCSPX-very-secret');

    expect(await store.resolve('google', binding)).toBe('GOCSPX-very-secret');
    expect(await store.isConfigured('google', binding)).toBe(true);
  });

  it('never writes the secret in the clear', async () => {
    await writeValidKey();
    await store.set('google', binding, 'GOCSPX-very-secret');

    expect(await fs.readFile(secretsFilePath, 'utf-8')).not.toContain('GOCSPX-very-secret');
  });

  itPosix('writes the file 0600', async () => {
    await writeValidKey();
    await store.set('google', binding, 'GOCSPX-very-secret');
    expect((await fs.stat(secretsFilePath)).mode & 0o777).toBe(0o600);
  });

  it('refuses to store without a usable key, and writes nothing', async () => {
    await expect(store.set('google', binding, 'GOCSPX-very-secret')).rejects.toBeInstanceOf(
      SsoEncryptionKeyUnavailableError
    );
    await expect(fs.access(secretsFilePath)).rejects.toThrow();

    await fs.writeFile(keyFilePath, 'abcd');
    await expect(store.set('google', binding, 'GOCSPX-very-secret')).rejects.toThrow(/encryption\.key/);
  });

  describe('binding', () => {
    beforeEach(async () => {
      await writeValidKey();
      await store.set('google', binding, 'GOCSPX-very-secret');
    });

    it('reads as absent under a different client id', async () => {
      const other = { ...binding, clientId: 'client-2' };
      expect(await store.resolve('google', other)).toBeNull();
      expect(await store.isConfigured('google', other)).toBe(false);
    });

    it('reads as absent under a different issuer', async () => {
      const other = { ...binding, issuer: 'https://evil.example.com' };
      expect(await store.resolve('google', other)).toBeNull();
      expect(await store.isConfigured('google', other)).toBe(false);
    });

    it('cannot be re-pointed by editing the binding stored beside the ciphertext', async () => {
      const file = JSON.parse(await fs.readFile(secretsFilePath, 'utf-8'));
      file.google.clientId = 'client-2';
      await fs.writeFile(secretsFilePath, JSON.stringify(file));

      expect(await store.resolve('google', { ...binding, clientId: 'client-2' })).toBeNull();
    });

    it('replaces the secret when one is set for a new client', async () => {
      const next = { ...binding, clientId: 'client-2' };
      await store.set('google', next, 'second-secret');

      expect(await store.resolve('google', next)).toBe('second-secret');
      expect(await store.resolve('google', binding)).toBeNull();
    });
  });

  describe('fails closed', () => {
    it('resolves null when nothing is stored', async () => {
      await writeValidKey();
      expect(await store.resolve('google', binding)).toBeNull();
      expect(await store.isConfigured('google', binding)).toBe(false);
    });

    it.each([
      ['unparseable JSON', '{not json'],
      ['a non-object document', 'null'],
      ['an entry with no ciphertext', JSON.stringify({ google: { ...binding, secret: 'plain' } })],
    ])('treats %s as absent', async (_label, content) => {
      await writeValidKey();
      await fs.writeFile(secretsFilePath, content);

      expect(await store.resolve('google', binding)).toBeNull();
      expect(await store.isConfigured('google', binding)).toBe(false);
    });

    it('resolves null when the key has been rotated out from under the ciphertext', async () => {
      await writeValidKey();
      await store.set('google', binding, 'GOCSPX-very-secret');
      await writeValidKey();

      expect(await store.resolve('google', binding)).toBeNull();
    });

    it('resolves null when the key is gone', async () => {
      await writeValidKey();
      await store.set('google', binding, 'GOCSPX-very-secret');
      await fs.rm(keyFilePath);

      expect(await store.resolve('google', binding)).toBeNull();
    });
  });

  describe('clear', () => {
    it('removes the stored secret', async () => {
      await writeValidKey();
      await store.set('google', binding, 'GOCSPX-very-secret');

      await store.clear('google');

      expect(await store.isConfigured('google', binding)).toBe(false);
      expect(await store.resolve('google', binding)).toBeNull();
    });

    it('is a no-op when nothing is stored', async () => {
      await expect(store.clear('google')).resolves.toBeUndefined();
    });

    it('refuses, leaving the file alone, when it exists but cannot be read', async () => {
      await fs.writeFile(secretsFilePath, '{not json');
      await expect(store.clear('google')).rejects.toThrow(/cannot be read/);
      expect(await fs.readFile(secretsFilePath, 'utf-8')).toBe('{not json');
    });

    it('rewrites the file, keeping the other entries, when it is not the last one', async () => {
      await writeValidKey();
      await store.set('google', binding, 'GOCSPX-very-secret');
      // Only one provider exists today, so the "others remain" path is driven
      // with a widened id: what it clears is absent, and google must survive.
      await store.clear('other' as 'google');

      expect(await store.resolve('google', binding)).toBe('GOCSPX-very-secret');
    });

    it('treats a file that vanished before the unlink as already cleared', async () => {
      await writeValidKey();
      await store.set('google', binding, 'GOCSPX-very-secret');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const unlink = jest.spyOn(require('fs/promises'), 'unlink');
      unlink.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ENOENT' }));

      await expect(store.clear('google')).resolves.toBeUndefined();
      expect(unlink).toHaveBeenCalledWith(secretsFilePath);
    });

    it('reports a file it could not remove, rather than claiming the secret is gone', async () => {
      await writeValidKey();
      await store.set('google', binding, 'GOCSPX-very-secret');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const unlink = jest.spyOn(require('fs/promises'), 'unlink');
      unlink.mockRejectedValueOnce(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));

      await expect(store.clear('google')).rejects.toThrow(/operation not permitted/);
      expect(await store.isConfigured('google', binding)).toBe(true);
    });
  });

  it('resolves null for an empty stored secret, while still reporting one as stored', async () => {
    await writeValidKey();
    await store.set('google', binding, '');

    expect(await store.resolve('google', binding)).toBeNull();
    expect(await store.isConfigured('google', binding)).toBe(true);
  });

  describe('given no paths', () => {
    const originalDropRoot = process.env.DROP_ROOT;

    afterEach(() => {
      if (originalDropRoot === undefined) delete process.env.DROP_ROOT;
      else process.env.DROP_ROOT = originalDropRoot;
    });

    it('stores under <DROP_ROOT>/data/drop-svc, with the encryption.key beside it', async () => {
      process.env.DROP_ROOT = tmpDir;
      const svcDir = path.join(tmpDir, 'data', 'drop-svc');
      await fs.mkdir(svcDir, { recursive: true });
      await fs.writeFile(path.join(svcDir, 'encryption.key'), crypto.randomBytes(32).toString('hex'));
      const byDefault = new SsoClientSecretStore();

      await byDefault.set('google', binding, 'GOCSPX-very-secret');

      expect(await fs.readdir(svcDir)).toContain('sso-client-secrets.json');
      expect(await byDefault.resolve('google', binding)).toBe('GOCSPX-very-secret');
    });

    it('refuses to store when that root holds no key, creating nothing', async () => {
      process.env.DROP_ROOT = tmpDir;

      await expect(new SsoClientSecretStore().set('google', binding, 's')).rejects.toBeInstanceOf(
        SsoEncryptionKeyUnavailableError
      );
      expect(await fs.readdir(tmpDir)).toEqual([]);
    });
  });

  describe('set on a file that exists but cannot be read', () => {
    it.each([
      ['unparseable JSON', '{not json'],
      ['a non-object document', '[]'],
    ])('refuses to overwrite %s, and not with the missing-key error', async (_label, content) => {
      await writeValidKey();
      await fs.writeFile(secretsFilePath, content);

      const attempt = store.set('google', binding, 'GOCSPX-very-secret');
      await expect(attempt).rejects.toThrow(/cannot be read/);
      await expect(attempt).rejects.not.toBeInstanceOf(SsoEncryptionKeyUnavailableError);
      expect(await fs.readFile(secretsFilePath, 'utf-8')).toBe(content);
    });

    it('refuses when the path is not a readable file at all', async () => {
      await writeValidKey();
      // A directory where the file should be: EISDIR, not ENOENT.
      await fs.mkdir(secretsFilePath);
      await expect(store.set('google', binding, 'GOCSPX-very-secret')).rejects.toThrow(/cannot be read/);
      expect(await store.isConfigured('google', binding)).toBe(false);
    });
  });

  it('keeps only entries for known providers', async () => {
    await writeValidKey();
    await store.set('google', binding, 'GOCSPX-very-secret');
    const file = JSON.parse(await fs.readFile(secretsFilePath, 'utf-8'));
    await fs.writeFile(secretsFilePath, JSON.stringify({ ...file, github: file.google }));

    await store.set('google', binding, 'second-secret');

    expect(Object.keys(JSON.parse(await fs.readFile(secretsFilePath, 'utf-8')))).toEqual(['google']);
  });

  it('get/reset manage one singleton', () => {
    const first = getSsoClientSecretStore({ secretsFilePath, keyFilePath });
    expect(getSsoClientSecretStore()).toBe(first);
    resetSsoClientSecretStore();
    expect(getSsoClientSecretStore({ secretsFilePath, keyFilePath })).not.toBe(first);
  });
});
