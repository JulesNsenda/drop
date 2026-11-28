import type Docker from 'dockerode';
import { ensureImagePresent, isRateLimited } from './docker-pull';

const RATE_LIMITED = new Error(
  'toomanyrequests: You have reached your unauthenticated pull rate limit. https://www.docker.com/increase-rate-limit'
);

/**
 * A dockerode stand-in. `present` answers inspect; each entry of `pulls` is one
 * pull attempt's outcome: 'ok', or an error raised by pull() itself ('call') or
 * by the progress stream ('stream').
 */
function fakeDocker(present: boolean, pulls: Array<'ok' | { error: Error; at: 'call' | 'stream' }>) {
  const attempts: string[] = [];
  const docker = {
    getImage: jest.fn(() => ({
      inspect: present ? jest.fn().mockResolvedValue({}) : jest.fn().mockRejectedValue(new Error('No such image')),
    })),
    pull: jest.fn((image: string, cb: (err: Error | null, stream: unknown) => void) => {
      attempts.push(image);
      const outcome = pulls.shift() ?? 'ok';
      if (outcome !== 'ok' && outcome.at === 'call') return cb(outcome.error, null);
      cb(null, { outcome });
    }),
    modem: {
      followProgress: jest.fn((stream: { outcome: 'ok' | { error: Error } }, done: (err: Error | null) => void) => {
        done(stream.outcome === 'ok' ? null : stream.outcome.error);
      }),
    },
  };
  return { docker: docker as unknown as Docker, attempts };
}

const noSleep = jest.fn().mockResolvedValue(undefined);

beforeEach(() => noSleep.mockClear());

describe('ensureImagePresent', () => {
  it('does not pull an image that is already present', async () => {
    const { docker, attempts } = fakeDocker(true, []);
    await ensureImagePresent(docker, 'node:22-slim', { sleep: noSleep });
    expect(attempts).toEqual([]);
  });

  it('pulls a missing image once when the pull succeeds', async () => {
    const { docker, attempts } = fakeDocker(false, ['ok']);
    await ensureImagePresent(docker, 'node:22-slim', { sleep: noSleep });
    expect(attempts).toEqual(['node:22-slim']);
    expect(noSleep).not.toHaveBeenCalled();
  });

  it('retries a rate-limited pull after each backoff, then succeeds', async () => {
    const log = jest.fn();
    const { docker, attempts } = fakeDocker(false, [
      { error: RATE_LIMITED, at: 'call' },
      { error: RATE_LIMITED, at: 'stream' },
      'ok',
    ]);
    await ensureImagePresent(docker, 'node:22-slim', { sleep: noSleep, log, retryDelaysMs: [10, 30] });
    expect(attempts).toHaveLength(3);
    expect(noSleep.mock.calls).toEqual([[10], [30]]);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0][0]).toMatch(/node:22-slim was rate-limited/);
  });

  it('gives up with the registry error once the retries are spent', async () => {
    const { docker, attempts } = fakeDocker(false, [
      { error: RATE_LIMITED, at: 'call' },
      { error: RATE_LIMITED, at: 'call' },
      { error: RATE_LIMITED, at: 'call' },
    ]);
    await expect(
      ensureImagePresent(docker, 'node:22-slim', { sleep: noSleep, retryDelaysMs: [10, 30] })
    ).rejects.toBe(RATE_LIMITED);
    expect(attempts).toHaveLength(3);
  });

  it('fails at once on an error that is not a rate limit', async () => {
    const notFound = new Error('manifest for node:99 not found: manifest unknown');
    const { docker, attempts } = fakeDocker(false, [{ error: notFound, at: 'call' }]);
    await expect(ensureImagePresent(docker, 'node:99', { sleep: noSleep })).rejects.toBe(notFound);
    expect(attempts).toHaveLength(1);
    expect(noSleep).not.toHaveBeenCalled();
  });
});

describe('isRateLimited', () => {
  it.each([
    ['toomanyrequests: You have reached your pull rate limit', true],
    ['Error response from daemon: 429 Too Many Requests', true],
    ['manifest unknown', false],
    ['connect ECONNREFUSED /var/run/docker.sock', false],
  ])('%s -> %s', (message, expected) => {
    expect(isRateLimited(new Error(message))).toBe(expected);
  });
});
