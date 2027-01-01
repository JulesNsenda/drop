import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { keptUnder, namesWithKeptData } from './kept-data';
import * as databaseModule from '../database';
import * as redisModule from '../redis';
import * as secretModule from '../secret';

jest.mock('fs/promises', () => {
  const actual = jest.requireActual('fs/promises');
  return { ...actual, readdir: jest.fn(actual.readdir) };
});

const realReaddir = jest.requireActual('fs/promises').readdir as typeof fs.readdir;
const readdirMock = fs.readdir as unknown as jest.Mock;

describe('what is kept under a name', () => {
  let dataDir: string;
  let database: { isUnreadable: jest.Mock; listDatabases: jest.Mock };
  let secrets: { isUnreadable: jest.Mock; listApps: jest.Mock };

  const appData = async (name: string, file?: string) => {
    await fs.mkdir(path.join(dataDir, 'appdata', name), { recursive: true });
    if (file) await fs.writeFile(path.join(dataDir, 'appdata', name, file), 'x');
  };
  const redisFile = async (content: string) => {
    await fs.mkdir(path.join(dataDir, 'drop-svc'), { recursive: true });
    await fs.writeFile(path.join(dataDir, 'drop-svc', 'redis-allocations.json'), content);
  };
  const runningRedis = (value: unknown) =>
    jest.spyOn(redisModule, 'getRedisProvisioner').mockReturnValue(value as never);

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-kept-data-'));
    readdirMock.mockImplementation(realReaddir);
    database = { isUnreadable: jest.fn(() => false), listDatabases: jest.fn(() => []) };
    secrets = { isUnreadable: jest.fn(() => false), listApps: jest.fn(() => []) };
    jest.spyOn(databaseModule, 'getDatabaseProvisioner').mockReturnValue(database as never);
    jest.spyOn(secretModule, 'getSecretManager').mockReturnValue(secrets as never);
    runningRedis(null);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('is nothing when no source mentions the name', async () => {
    await appData('shop');

    expect(await keptUnder('shop', dataDir)).toEqual({ kept: [], unreadable: [] });
  });

  it('names each source that holds something', async () => {
    database.listDatabases.mockReturnValue([{ appName: 'shop' }]);
    await redisFile(JSON.stringify({ allocations: [{ appName: 'shop', db: 1 }] }));
    await appData('shop', 'data.db');
    secrets.listApps.mockReturnValue(['shop']);

    expect(await keptUnder('shop', dataDir)).toEqual({
      kept: ['database', 'redis', 'appdata', 'secrets'],
      unreadable: [],
    });
  });

  it('asks the running Redis provisioner rather than the file', async () => {
    await redisFile(JSON.stringify({ allocations: [{ appName: 'shop', db: 1 }] }));
    runningRedis({ isUnreadable: () => false, listAllocations: () => [] });

    expect((await keptUnder('shop', dataDir)).kept).toEqual([]);
  });

  it.each<[string, () => unknown, string]>([
    ['the database registry could not be read', () => database.isUnreadable.mockReturnValue(true), 'database'],
    [
      'there is no database provisioner',
      () => jest.spyOn(databaseModule, 'getDatabaseProvisioner').mockReturnValue(null),
      'database',
    ],
    [
      'the running Redis provisioner could not read its file',
      () => runningRedis({ isUnreadable: () => true, listAllocations: () => [] }),
      'redis',
    ],
    ['the Redis file is not an allocation list', () => redisFile('{}'), 'redis'],
    ['the secrets store could not be read', () => secrets.isUnreadable.mockReturnValue(true), 'secrets'],
    [
      'there is no secret manager',
      () =>
        jest.spyOn(secretModule, 'getSecretManager').mockImplementation(() => {
          throw new Error('not configured');
        }),
      'secrets',
    ],
    [
      'the appdata directory cannot be listed',
      () => readdirMock.mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' })),
      'appdata',
    ],
  ])('says so when %s', async (_case, breakIt, source) => {
    await breakIt();

    expect((await keptUnder('shop', dataDir)).unreadable).toEqual([source]);
    expect((await namesWithKeptData(dataDir)).unreadable).toEqual([source]);
  });

  it('lists every name that has something, skipping empty and foreign appdata entries', async () => {
    database.listDatabases.mockReturnValue([{ appName: 'db-app' }]);
    await redisFile(JSON.stringify({ allocations: [{ appName: 'redis-app', db: 1 }] }));
    secrets.listApps.mockReturnValue(['secret-app', 'db-app']);
    await appData('files-app', 'data.db');
    await appData('empty-app');
    await appData('.hidden', 'x');
    await fs.writeFile(path.join(dataDir, 'appdata', 'stray'), 'x');

    const { names, unreadable } = await namesWithKeptData(dataDir);

    expect(names.sort()).toEqual(['db-app', 'files-app', 'redis-app', 'secret-app']);
    expect(unreadable).toEqual([]);
  });

  it('does not count directories alone, at any depth', async () => {
    for (const dir of ['uploads', 'logs', path.join('cache', 'deep')]) {
      await fs.mkdir(path.join(dataDir, 'appdata', 'shop', dir), { recursive: true });
    }

    expect((await keptUnder('shop', dataDir)).kept).toEqual([]);
    expect((await namesWithKeptData(dataDir)).names).toEqual([]);

    await fs.writeFile(path.join(dataDir, 'appdata', 'shop', 'cache', 'deep', 'data.db'), 'x');

    expect((await keptUnder('shop', dataDir)).kept).toEqual(['appdata']);
    expect((await namesWithKeptData(dataDir)).names).toEqual(['shop']);
  });

  it('follows a linked app directory, both for one name and at boot', async () => {
    const target = path.join(dataDir, 'elsewhere');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'data.db'), 'x');
    await fs.mkdir(path.join(dataDir, 'appdata'));
    await fs.symlink(target, path.join(dataDir, 'appdata', 'shop'), 'junction');

    expect((await keptUnder('shop', dataDir)).kept).toEqual(['appdata']);
    expect((await namesWithKeptData(dataDir)).names).toEqual(['shop']);
  });

  it('cannot say when a directory further down cannot be listed', async () => {
    await fs.mkdir(path.join(dataDir, 'appdata', 'shop', 'locked'), { recursive: true });
    readdirMock.mockImplementation(async (dir: string, opts?: object) => {
      if (dir.endsWith('locked')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return realReaddir(dir, opts as never);
    });

    expect((await keptUnder('shop', dataDir)).unreadable).toEqual(['appdata']);
  });

  it.each([
    [9_999, []],
    [10_000, ['appdata']],
  ])('looks through a fixed number of directories (%i under one app)', async (count, kept) => {
    const dir = (name: string) => ({ name, isDirectory: () => true, isSymbolicLink: () => false });
    const many = Array.from({ length: count }, (_, i) => dir(`d${i}`));
    readdirMock.mockImplementation(async (at: string) => (at.endsWith('shop') ? many : []));

    expect((await keptUnder('shop', dataDir)).kept).toEqual(kept);
  });

  it('does not read the appdata of a name it is told to skip', async () => {
    await appData('held', 'x');
    await appData('files-app', 'x');

    const { names } = await namesWithKeptData(dataDir, (name) => name === 'held');

    expect(names).toEqual(['files-app']);
    expect(readdirMock.mock.calls.some(([at]) => String(at).endsWith('held'))).toBe(false);
  });

  it('ignores the secrets DROP keeps under names of its own', async () => {
    secrets.listApps.mockReturnValue(['__drop_git_tokens', 'secret-app']);

    expect((await namesWithKeptData(dataDir)).names).toEqual(['secret-app']);
  });

  it('counts a listed app directory that cannot itself be listed as holding something', async () => {
    await appData('locked');
    readdirMock.mockImplementation(async (dir: string, opts?: object) => {
      if (dir.endsWith('locked')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return realReaddir(dir, opts as never);
    });

    expect((await namesWithKeptData(dataDir)).names).toEqual(['locked']);
  });
});
