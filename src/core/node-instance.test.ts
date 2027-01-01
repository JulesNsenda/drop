/**
 * The node's instance id (multi-node M1): minted once, kept in
 * `data/drop-svc/node.json`, and never replaced behind the operator's back.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadNodeInstanceId, nodeFilePath } from './node-instance';

// The module node-instance calls through, not an ES namespace copy of it, so the write can be watched.
const atomicWrite: typeof import('../utils/atomic-write') = require('../utils/atomic-write');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const itPosix = process.platform === 'win32' ? it.skip : it;

describe('loadNodeInstanceId', () => {
  let dropRoot: string;
  let warnings: string[];
  const warn = (message: string): void => void warnings.push(message);
  const load = (): Promise<string | null> => loadNodeInstanceId(dropRoot, warn);
  const readFile = (): Promise<string> => fs.readFile(nodeFilePath(dropRoot), 'utf8');

  beforeEach(async () => {
    dropRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-node-instance-'));
    await fs.mkdir(path.join(dropRoot, 'data', 'drop-svc'), { recursive: true });
    warnings = [];
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await fs.rm(dropRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('keeps the file in data/drop-svc', () => {
    expect(nodeFilePath(dropRoot)).toBe(path.join(dropRoot, 'data', 'drop-svc', 'node.json'));
  });

  it('mints a UUID when there is no file, and writes only that', async () => {
    const id = await load();

    expect(id).toMatch(UUID);
    expect(JSON.parse(await readFile())).toEqual({ instanceId: id });
    expect(warnings).toEqual([]);
  });

  itPosix('writes the file for its owner only', async () => {
    await load();

    expect((await fs.stat(nodeFilePath(dropRoot))).mode & 0o777).toBe(0o600);
  });

  it('returns the same id on a second boot, and leaves the file alone', async () => {
    const first = await load();
    const written = await fs.stat(nodeFilePath(dropRoot));

    expect(await load()).toBe(first);
    expect((await fs.stat(nodeFilePath(dropRoot))).mtimeMs).toBe(written.mtimeMs);
    expect(warnings).toEqual([]);
  });

  it('reports the id that is on disk when another first boot wrote the file at the same moment', async () => {
    const theirs = '0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f';
    const write = atomicWrite.writeJsonAtomic;
    // The other boot's write lands right after this one's, before this one looks again.
    jest.spyOn(atomicWrite, 'writeJsonAtomic').mockImplementation(async (filePath, value, options) => {
      await write(filePath, value, options);
      await write(filePath, { instanceId: theirs }, options);
    });

    expect(await load()).toBe(theirs);
    expect(JSON.parse(await readFile())).toEqual({ instanceId: theirs });
    expect(warnings).toEqual([]);
  });

  it('two first boots at once end with one file, and neither reports an id that was never in it', async () => {
    const written: string[] = [];
    const write = atomicWrite.writeJsonAtomic;
    jest.spyOn(atomicWrite, 'writeJsonAtomic').mockImplementation(async (filePath, value, options) => {
      written.push((value as { instanceId: string }).instanceId);
      await write(filePath, value, options);
    });

    const ids = await Promise.all([load(), load()]);

    expect(written).toHaveLength(2);
    for (const id of ids) expect(written).toContain(id);
    expect(ids).toContain((JSON.parse(await readFile()) as { instanceId: string }).instanceId);
    expect(warnings).toEqual([]);
  });

  it('warns, and reports no id, when what it reads back is not an id', async () => {
    const write = atomicWrite.writeJsonAtomic;
    jest.spyOn(atomicWrite, 'writeJsonAtomic').mockImplementation(async (filePath, _value, options) => {
      await write(filePath, {}, options);
    });

    expect(await load()).toBeNull();
    expect(warnings).toEqual([expect.stringMatching(/^data\/drop-svc\/node\.json does not hold an instance id/)]);
  });

  it('reads a file saved with a byte order mark, and leaves it as it is', async () => {
    const content = '\uFEFF{"instanceId":"0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f"}';
    await fs.writeFile(nodeFilePath(dropRoot), content);

    expect(await load()).toBe('0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f');
    expect(warnings).toEqual([]);
    expect(await readFile()).toBe(content);
  });

  it('reports an id written in capitals in lower case, and leaves the file as it is', async () => {
    const content = '{"instanceId":"0B1C2D3E-4F50-4617-8829-3A4B5C6D7E8F"}';
    await fs.writeFile(nodeFilePath(dropRoot), content);

    expect(await load()).toBe('0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f');
    expect(warnings).toEqual([]);
    expect(await readFile()).toBe(content);
  });

  it('mints a new id once the operator has removed the file', async () => {
    const first = await load();
    await fs.rm(nodeFilePath(dropRoot));

    expect(await load()).not.toBe(first);
  });

  it.each([
    ['is not JSON', '{"instanceId": "5f0c'],
    ['is empty', ''],
    ['holds no id', '{}'],
    ['holds JSON that is not an object', 'null'],
    ['holds an id that is not a UUID', '{"instanceId":"n2"}'],
    ['holds an id of the wrong type', '{"instanceId":7}'],
    ['holds the nil UUID', '{"instanceId":"00000000-0000-0000-0000-000000000000"}'],
    ['holds only a byte order mark', '\uFEFF'],
  ])('reports no id, warns once and keeps the file when it %s', async (_case, content) => {
    await fs.writeFile(nodeFilePath(dropRoot), content);

    expect(await load()).toBeNull();
    expect(warnings).toEqual([expect.stringMatching(/^data\/drop-svc\/node\.json does not hold an instance id/)]);
    expect(await readFile()).toBe(content);
  });

  it('reports no id, warns once and mints nothing over a file it cannot read', async () => {
    // A directory in the file's place: the read fails with something other than "not there".
    await fs.mkdir(nodeFilePath(dropRoot));

    expect(await load()).toBeNull();
    expect(warnings).toEqual([expect.stringMatching(/^data\/drop-svc\/node\.json could not be read \(E[A-Z]+\)/)]);
    expect((await fs.stat(nodeFilePath(dropRoot))).isDirectory()).toBe(true);
    expect(await fs.readdir(path.join(dropRoot, 'data', 'drop-svc'))).toEqual(['node.json']);
  });

  it('reports no id and warns once when the id cannot be written', async () => {
    // No data/drop-svc to write into.
    await fs.rm(path.join(dropRoot, 'data'), { recursive: true });

    expect(await load()).toBeNull();
    expect(warnings).toEqual([expect.stringMatching(/^data\/drop-svc\/node\.json could not be written \(ENOENT\)/)]);
  });

  it('never names the root in a warning', async () => {
    await fs.mkdir(nodeFilePath(dropRoot));
    await load();
    await fs.rm(nodeFilePath(dropRoot), { recursive: true });
    await fs.rm(path.join(dropRoot, 'data'), { recursive: true });
    await load();

    expect(warnings).toHaveLength(2);
    expect(warnings.join('\n')).not.toContain(dropRoot);
  });
});
