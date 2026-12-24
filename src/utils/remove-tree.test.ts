import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { removeTree } from './remove-tree';

jest.mock('fs/promises', () => {
  const actual = jest.requireActual('fs/promises');
  return { ...actual, rm: jest.fn(actual.rm) };
});

const realRm = jest.requireActual('fs/promises').rm as typeof fs.rm;
const rmMock = fs.rm as unknown as jest.Mock;
const failWith = (code: string) => Object.assign(new Error(code), { code });

describe('removeTree', () => {
  let root: string;
  let tree: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-remove-tree-'));
    tree = path.join(root, 'tree');
    await fs.mkdir(path.join(tree, 'a', 'b', 'c', 'd'), { recursive: true });
    await fs.writeFile(path.join(tree, 'a', 'b', 'c', 'd', 'f.txt'), 'x');
    rmMock.mockReset();
    rmMock.mockImplementation(realRm);
  });

  afterEach(async () => {
    await realRm(root, { recursive: true, force: true });
  });

  it('removes a nested tree, and does not mind one that is gone', async () => {
    await removeTree(tree);
    await removeTree(tree);

    await expect(fs.lstat(tree)).rejects.toThrow();
  });

  it('tries the whole removal again while a lock passes', async () => {
    rmMock.mockRejectedValueOnce(failWith('EBUSY')).mockRejectedValueOnce(failWith('EPERM'));

    await removeTree(tree);

    expect(rmMock).toHaveBeenCalledTimes(3);
    await expect(fs.lstat(tree)).rejects.toThrow();
  });

  it('gives up after about 1.5 s, with no per-level retries asked of fs.rm', async () => {
    rmMock.mockRejectedValue(failWith('EBUSY'));
    const started = Date.now();

    await expect(removeTree(tree)).rejects.toThrow('EBUSY');

    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(1400);
    expect(took).toBeLessThan(4000);
    expect(rmMock).toHaveBeenCalledTimes(6);
    for (const [target, options] of rmMock.mock.calls) {
      expect(target).toBe(tree);
      expect(options).toEqual({ recursive: true, force: true });
    }
  });

  it('does not try again for an error that waiting cannot pass', async () => {
    rmMock.mockRejectedValue(failWith('EACCES'));

    await expect(removeTree(tree)).rejects.toThrow('EACCES');

    expect(rmMock).toHaveBeenCalledTimes(1);
  });
});
