import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import {
  ReservedNameStore,
  getReservedNameStore,
  resetReservedNameStore,
  reserveForDelete,
} from './reserved-names';
import * as keptData from './kept-data';
import * as atomicWrite from '../../utils/atomic-write';

jest.mock('fs/promises', () => {
  const actual = jest.requireActual('fs/promises');
  return { ...actual, rename: jest.fn(actual.rename), readdir: jest.fn(actual.readdir) };
});

describe('reserved app names', () => {
  let tempDir: string;
  let file: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-reserved-names-'));
    file = path.join(tempDir, 'reserved-names.json');
    jest.spyOn(console, 'log').mockImplementation();
    jest.spyOn(console, 'warn').mockImplementation();
    jest.spyOn(console, 'error').mockImplementation();
    resetReservedNameStore();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    resetReservedNameStore();
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const loaded = async (): Promise<ReservedNameStore> => {
    const store = new ReservedNameStore(file);
    await store.load();
    return store;
  };
  const onDisk = async (): Promise<Array<{ name: string; ownerUserId: string | null }>> =>
    JSON.parse(await fs.readFile(file, 'utf-8'));

  it('counts as unreadable when its directory cannot be listed for set-aside files', async () => {
    jest.mocked(fs.readdir).mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));

    expect((await loaded()).isUnreadable()).toBe(true);
  });

  describe('records', () => {
    it('keeps them across a reload, owner and spelling as given', async () => {
      await (await loaded()).reserve('Blog', 'alice');

      expect((await loaded()).get('Blog')).toMatchObject({ name: 'Blog', ownerUserId: 'alice' });
      expect(await onDisk()).toEqual([{ name: 'Blog', ownerUserId: 'alice', at: expect.any(String) }]);
    });

    it('holds nothing once released by an operator, until the name is deleted again', async () => {
      const entry = { name: 'blog', ownerUserId: 'alice', at: '2026-01-01T00:00:00.000Z' };
      await fs.writeFile(file, JSON.stringify([{ ...entry, released: true }, { ...entry, name: 'shop', released: 'yes' }]));
      const store = await loaded();

      expect(store.refusesNewName('blog', 'bob')).toBe(false);
      expect(store.refusesNewName('blog', null)).toBe(false);
      // Only a plain `true` releases.
      expect(store.refusesNewName('shop', 'bob')).toBe(true);
      // Still listed, so the boot step does not reserve it again.
      expect(store.get('blog')).toBeDefined();

      await store.reserve('blog', 'bob');
      expect(store.refusesNewName('blog', 'alice')).toBe(true);
    });

    it('holds a name for its owner only, ignoring case', async () => {
      const store = await loaded();
      await store.reserve('Blog', 'alice');

      expect(store.refusesNewName('blog', 'bob')).toBe(true);
      expect(store.refusesNewName('BLOG', null)).toBe(true);
      expect(store.refusesNewName('blog', 'alice')).toBe(false);
      expect(store.refusesNewName('other', 'bob')).toBe(false);
    });

    it('holds an ownerless name against everybody', async () => {
      const store = await loaded();
      await store.reserve('left', null);

      expect(store.refusesNewName('left', 'alice')).toBe(true);
      expect(store.refusesNewName('left', null)).toBe(true);
    });

    it('lets a record of the exact spelling decide alone', async () => {
      const store = await loaded();
      await store.reserve('Blog', 'alice');
      await store.reserve('blog', 'bob');

      expect(store.refusesNewName('Blog', 'alice')).toBe(false);
      expect(store.refusesNewName('Blog', 'bob')).toBe(true);
      expect(store.refusesNewName('blog', 'bob')).toBe(false);
      // No record of this spelling: all the others count.
      expect(store.refusesNewName('BLOG', 'alice')).toBe(true);
      expect(store.refusesNewName('BLOG', 'bob')).toBe(true);
    });

    it('reads a file that starts with a byte order mark', async () => {
      await fs.writeFile(file, '\uFEFF' + JSON.stringify([{ name: 'shop', ownerUserId: 'alice', at: 'x' }]));

      const store = await loaded();

      expect(store.isUnreadable()).toBe(false);
      expect(store.get('shop')?.ownerUserId).toBe('alice');
    });

    it.each([
      ['first', ['alice', null]],
      ['last', [null, 'alice']],
    ])('keeps the record with an owner when a name is listed twice (owner %s)', async (_case, owners) => {
      await fs.writeFile(
        file,
        JSON.stringify(owners.map((ownerUserId) => ({ name: 'shop', ownerUserId, at: 'x' })))
      );

      expect((await loaded()).get('shop')?.ownerUserId).toBe('alice');
    });

    it('notes a new app under a reserved name once, across a reload', async () => {
      const store = await loaded();
      await store.reserve('shop', 'alice');

      expect(store.noteReuse('shop', 'alice')).toBe(false);
      expect(store.noteReuse('shop', 'bob')).toBe(true);
      expect(store.noteReuse('shop', 'bob')).toBe(false);
      await store.reserve('other', 'alice'); // waits for the writes before it
      expect((await loaded()).noteReuse('shop', 'bob')).toBe(false);
    });

    it('releases the exact spelling only', async () => {
      const store = await loaded();
      await store.reserve('Blog', 'alice');

      await store.release('blog');
      expect(store.refusesNewName('blog', 'bob')).toBe(true);

      await store.release('Blog');
      expect(store.refusesNewName('blog', 'bob')).toBe(false);
      expect(await onDisk()).toEqual([]);
    });

    it("records the deleted app's owner, or none", async () => {
      const store = await loaded();
      await store.reserve('shop', 'alice');
      await store.reserve('shop', undefined);
      expect(store.get('shop')?.ownerUserId).toBeNull();

      await store.reserve('shop', 'bob');
      expect(store.get('shop')?.ownerUserId).toBe('bob');
      expect(await onDisk()).toHaveLength(1);
    });

    it('writes overlapping changes without losing one', async () => {
      const store = await loaded();
      const real = atomicWrite.writeJsonAtomic;
      let firstStarted: () => void = () => undefined;
      const started = new Promise<void>((resolve) => (firstStarted = resolve));
      // The first write is slow: it must not land on top of the second.
      jest.spyOn(atomicWrite, 'writeJsonAtomic').mockImplementationOnce(async (...args) => {
        firstStarted();
        await new Promise((resolve) => setTimeout(resolve, 100));
        return real(...args);
      });

      const first = store.reserve('one', 'alice');
      await started;
      await Promise.all([first, store.reserve('two', 'bob')]);

      const onDisk = JSON.parse(await fs.readFile(file, 'utf-8')) as Array<{ name: string }>;
      expect(onDisk.map((record) => record.name)).toEqual(['one', 'two']);
    });
  });

  describe('a failed save', () => {
    it('does not throw, keeps the record in memory, and the next save writes it', async () => {
      const store = await loaded();
      jest.spyOn(atomicWrite, 'writeJsonAtomic').mockRejectedValueOnce(new Error('disk full'));

      await expect(store.reserve('shop', 'alice')).resolves.toBeUndefined();
      expect(store.refusesNewName('shop', 'bob')).toBe(true);

      await store.reserve('other', 'alice');
      expect((await onDisk()).map((r) => r.name)).toEqual(['shop', 'other']);
    });
  });

  describe('an unreadable file', () => {
    const setAsideFiles = async (): Promise<string[]> =>
      (await fs.readdir(tempDir)).filter((f) => f.startsWith('reserved-names.json.corrupt-'));

    it.each([
      ['not JSON', '{ broken'],
      ['not a list', '{"a":1}'],
      ['a malformed row', '[{"name":"a"}]'],
    ])('(%s) is set aside and refuses every new name until resolved', async (_case, content) => {
      await fs.writeFile(file, content);

      const store = await loaded();
      expect(store.refusesNewName('anything', 'alice')).toBe(true);
      const [aside] = await setAsideFiles();
      expect(await fs.readFile(path.join(tempDir, aside), 'utf-8')).toBe(content);

      // Writes go on, into a fresh file, and a restart still refuses.
      await store.reserve('shop', 'alice');
      expect((await onDisk()).map((r) => r.name)).toEqual(['shop']);
      const restarted = await loaded();
      expect(restarted.refusesNewName('anything', 'alice')).toBe(true);
      expect(restarted.get('shop')).toBeDefined();

      // Removing the set-aside file resolves it.
      await fs.rm(path.join(tempDir, aside));
      expect((await loaded()).refusesNewName('anything', 'alice')).toBe(false);
    });

    it('that cannot be set aside is never written over', async () => {
      await fs.writeFile(file, '{ broken');
      (fs.rename as jest.Mock).mockRejectedValueOnce(new Error('cannot move'));

      const store = await loaded();
      await store.reserve('shop', 'alice');

      expect(await fs.readFile(file, 'utf-8')).toBe('{ broken');
      expect(store.get('shop')).toBeDefined();
      expect(store.refusesNewName('anything', 'alice')).toBe(true);
    });
  });

  describe('before load()', () => {
    it('touches no file and refuses nothing', async () => {
      await fs.writeFile(file, '{ broken');
      const store = new ReservedNameStore(file);

      expect(store.refusesNewName('anything', 'alice')).toBe(false);
      await store.reserve('shop', 'alice');

      expect(await fs.readFile(file, 'utf-8')).toBe('{ broken');
    });
  });

  describe('a delete', () => {
    const ALL = ['runtime', 'database', 'redis', 'folder', 'artifacts'];
    let keptUnder: jest.SpyInstance;

    const run = async (clear: string[], keepData = false) => {
      const reservation = await reserveForDelete('shop', 'alice');
      for (const step of clear) reservation.cleared[step as keyof typeof reservation.cleared] = true;
      await reservation.finish(keepData);
      return getReservedNameStore().get('shop');
    };

    beforeEach(async () => {
      keptUnder = jest.spyOn(keptData, 'keptUnder').mockResolvedValue({ kept: [], unreadable: [] });
      await getReservedNameStore(path.join(tempDir, 'drop-svc', 'reserved-names.json')).load();
    });

    it('releases the name when everything was cleared and nothing is kept', async () => {
      expect(await run(ALL)).toBeUndefined();
      expect(keptUnder).toHaveBeenCalledWith('shop', tempDir);
    });

    it.each(ALL)('keeps it when %s was not cleared', async (step) => {
      expect(await run(ALL.filter((s) => s !== step))).toBeDefined();
    });

    it.each<[string, Awaited<ReturnType<typeof keptData.keptUnder>>]>([
      ['something is kept', { kept: ['appdata'], unreadable: [] }],
      ['a source cannot be read', { kept: [], unreadable: ['secrets'] }],
    ])('keeps it when %s', async (_case, found) => {
      keptUnder.mockResolvedValue(found);

      expect(await run(ALL)).toBeDefined();
    });

    it('with keepData, does not ask for the database and Redis steps', async () => {
      expect(await run(['runtime', 'folder', 'artifacts'], true)).toBeUndefined();
    });

    it.each(['runtime', 'folder', 'artifacts'])('with keepData, keeps it when %s failed', async (step) => {
      expect(await run(ALL.filter((s) => s !== step), true)).toBeDefined();
    });
  });
});
