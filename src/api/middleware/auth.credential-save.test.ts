/**
 * How the credential store is written (one write at a time, and what a failed one
 * leaves behind), and the revocations of apps' DROP API keys that depend on it.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  appProvisionKeyName,
  createApiKey,
  deleteApiKey,
  deleteApiKeysByName,
  deleteUngrantedProvisionKeys,
  initializeAuth,
  owedKeyRevocations,
  resetAuth,
} from './auth';
import { revokeAppProvisionKey } from './provision-key';

// `writeJsonAtomic` as the store calls it: an ES namespace copy cannot be spied on.
const atomicWrite: typeof import('../../utils/atomic-write') = require('../../utils/atomic-write');
const realWrite = atomicWrite.writeJsonAtomic;

describe('writing the credential store', () => {
  let tempDir: string;
  let credentialsPath: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-credential-save-'));
    credentialsPath = path.join(tempDir, 'credentials.json');
    jest.spyOn(console, 'log').mockImplementation();
    resetAuth();
    await initializeAuth({ credentialsPath });
  });

  afterEach(async () => {
    resetAuth();
    jest.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const namesOnDisk = async (): Promise<string[]> =>
    (JSON.parse(await fs.readFile(credentialsPath, 'utf-8')) as { apiKeys: { name: string }[] }).apiKeys.map(
      key => key.name
    );

  const mint = async (name: string): Promise<string> => (await createApiKey(name, 'none')).apiKey.id;

  const spyOnWrite = () => jest.spyOn(atomicWrite, 'writeJsonAtomic');

  const failNextSave = () => spyOnWrite().mockRejectedValueOnce(new Error('disk full'));

  /**
   * The next write takes its copy of the store at once (`copied`), then waits to be
   * released before it lands: a slow disk.
   */
  function holdNextSave(): { copied: Promise<void>; release: () => void } {
    let release!: () => void;
    let onCopy!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const copied = new Promise<void>(resolve => (onCopy = resolve));
    spyOnWrite().mockImplementationOnce(async (file, value, options) => {
      const copy: unknown = JSON.parse(JSON.stringify(value));
      onCopy();
      await gate;
      await realWrite(file, copy, options);
    });
    return { copied, release };
  }

  /** Long enough for a write that nothing holds back to have landed. */
  const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 100));

  it('does not let an older save that is late undo a newer one', async () => {
    await mint('old');
    const slow = holdNextSave();
    const adding = mint('added');
    await slow.copied;

    const removing = deleteApiKeysByName('old');
    await settle();
    slow.release();
    await Promise.all([adding, removing]);

    expect(await namesOnDisk()).toEqual(['added']);
  });

  it('rejects only the caller whose save failed, and writes everything with the next one', async () => {
    failNextSave();

    const first = mint('first');
    const second = mint('second');

    await expect(first).rejects.toThrow('disk full');
    await expect(second).resolves.toBeDefined();
    expect(await namesOnDisk()).toEqual(['first', 'second']);
  });

  it('writes again when a delete by name is repeated after its save failed', async () => {
    await mint('gone');
    failNextSave();
    await expect(deleteApiKeysByName('gone')).rejects.toThrow('disk full');
    expect(await namesOnDisk()).toEqual(['gone']);

    await expect(deleteApiKeysByName('gone')).resolves.toBe(true);

    expect(await namesOnDisk()).toEqual([]);
  });

  it('writes again when a delete by id is repeated after its save failed', async () => {
    const id = await mint('gone');
    failNextSave();
    await expect(deleteApiKey(id)).rejects.toThrow('disk full');

    await expect(deleteApiKey(id)).resolves.toBe(false);

    expect(await namesOnDisk()).toEqual([]);
  });

  it('does not report a key removed while the save that removes it is still waiting', async () => {
    await mint('gone');
    let fail!: () => void;
    const gate = new Promise<void>(resolve => (fail = resolve));
    spyOnWrite().mockImplementationOnce(async () => {
      await gate;
      throw new Error('disk full');
    });

    const first = deleteApiKeysByName('gone');
    const second = deleteApiKeysByName('gone');
    fail();

    await expect(first).rejects.toThrow('disk full');
    await expect(second).resolves.toBe(true);
    expect(await namesOnDisk()).toEqual([]);
  });

  it('is not misled by an older save that lands after a newer change was made', async () => {
    await mint('gone');
    const slow = holdNextSave();
    const older = mint('added');
    await slow.copied;
    failNextSave();
    const removing = deleteApiKeysByName('gone');
    slow.release();
    await older;
    await expect(removing).rejects.toThrow('disk full');

    await deleteApiKeysByName('gone');

    expect(await namesOnDisk()).toEqual(['added']);
  });

  it('forgets a failed save and owed revocations when auth is reset', async () => {
    failNextSave();
    await expect(mint('lost')).rejects.toThrow('disk full');
    owedKeyRevocations.add('shop');

    resetAuth();
    await initializeAuth({ credentialsPath });

    expect(owedKeyRevocations.size).toBe(0);
    const write = spyOnWrite();
    write.mockClear();
    await deleteApiKeysByName('absent');
    expect(write).not.toHaveBeenCalled();
  });

  describe('deleting the keys of apps that hold no grant', () => {
    const OTHERS = [
      'cli-local',
      'app:shop:provision:extra',
      'xapp:shop:provision',
      'app::provision',
      'app:a:b:provision',
      'app:shop:deploy',
    ];

    it('takes only names that are exactly an app’s provisioning key, with one write', async () => {
      for (const name of [...OTHERS, appProvisionKeyName('shop'), appProvisionKeyName('my.app'), appProvisionKeyName('web')]) {
        await mint(name);
      }
      const write = spyOnWrite();

      const removed = await deleteUngrantedProvisionKeys(app => app === 'web');

      expect(removed).toEqual(['shop', 'my.app']);
      expect(await namesOnDisk()).toEqual([...OTHERS, appProvisionKeyName('web')]);
      expect(write).toHaveBeenCalledTimes(1);
    });

    it('leaves a key that someone made and named the same way', async () => {
      const name = appProvisionKeyName('ci');
      await createApiKey(name, 'admin');
      await createApiKey(name, 'none', undefined, ['users:create'], 'user-1');

      expect(await deleteUngrantedProvisionKeys(() => false)).toEqual([]);
      expect(await namesOnDisk()).toEqual([name, name]);
    });

    it('writes nothing when there is nothing to delete', async () => {
      await mint(appProvisionKeyName('web'));
      const write = spyOnWrite();

      expect(await deleteUngrantedProvisionKeys(() => true)).toEqual([]);
      expect(write).not.toHaveBeenCalled();
    });
  });

  describe('revokeAppProvisionKey', () => {
    it('owes the app a revocation until one succeeds', async () => {
      await mint(appProvisionKeyName('shop'));
      failNextSave();

      await expect(revokeAppProvisionKey('shop')).rejects.toThrow('disk full');
      expect([...owedKeyRevocations]).toEqual(['shop']);

      await revokeAppProvisionKey('shop');
      expect(owedKeyRevocations.size).toBe(0);
      expect(await namesOnDisk()).toEqual([]);
    });

    it('throws while the credentials are not loaded, if keys can exist', async () => {
      resetAuth();

      await expect(revokeAppProvisionKey('shop', true)).rejects.toThrow(/credentials not loaded/);
      expect([...owedKeyRevocations]).toEqual(['shop']);
    });

    it('succeeds with auth off, where no key is usable', async () => {
      resetAuth();

      await expect(revokeAppProvisionKey('shop')).resolves.toBeUndefined();
    });
  });
});
