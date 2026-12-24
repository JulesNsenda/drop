/**
 * The node's instance id (multi-node M1): minted once, kept in
 * `data/drop-svc/node.json`, and never replaced behind the operator's back.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadNodeInstanceId, nodeFilePath } from './node-instance';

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
