import type Docker from 'dockerode';
import { ensureImagePresent, isRateLimited } from './docker-pull';

const RATE_LIMIT_TEXT =
  'toomanyrequests: You have reached your unauthenticated pull rate limit. https://www.docker.com/increase-rate-limit';

type Attempt =
  | 'ok'
  /** pull() itself fails, as dockerode reports a daemon HTTP error. */
  | { callError: Error }
  /** The daemon accepted the pull and then streamed an error line; the callback gets none. */
  | { streamLine: string };

/** A dockerode stand-in: `present` answers inspect; each entry of `pulls` is one attempt. */
function fakeDocker(present: boolean, pulls: Attempt[]) {
  const attempts: string[] = [];
  const docker = {
    getImage: jest.fn(() => ({
      inspect: present ? jest.fn().mockResolvedValue({}) : jest.fn().mockRejectedValue(new Error('No such image')),
    })),
    pull: jest.fn((image: string, cb: (err: Error | null, stream: unknown) => void) => {
      attempts.push(image);
      const outcome = pulls.shift() ?? 'ok';
      if (outcome !== 'ok' && 'callError' in outcome) return cb(outcome.callError, null);
      // Deferred, as a real pull is, so concurrent callers overlap.
      setImmediate(() => cb(null, { outcome }));
    }),
    modem: {
      // As docker-modem: the callback's error is for a broken stream only; a
      // daemon error is a line in the output.
      followProgress: jest.fn((stream: { outcome: Attempt }, done: (err: Error | null, out: unknown[]) => void) => {
        const o = stream.outcome;
        const output: unknown[] = [{ status: 'Pulling from library/node' }];
        if (o !== 'ok' && 'streamLine' in o) output.push({ error: o.streamLine, errorDetail: { message: o.streamLine } });
        done(null, output);
      }),
    },
  };
  return { docker: docker as unknown as Docker, attempts };
}

const noSleep = jest.fn().mockResolvedValue(undefined);
const opts = { sleep: noSleep, retryDelaysMs: [10_000, 30_000], random: () => 0.5 };

beforeEach(() => noSleep.mockClear());

describe('ensureImagePresent', () => {
  it('does not pull an image that is already present', async () => {
    const { docker, attempts } = fakeDocker(true, []);
    await ensureImagePresent(docker, 'node:22-slim', opts);
    expect(attempts).toEqual([]);
  });

  it('pulls a missing image once when the pull succeeds', async () => {
    const { docker, attempts } = fakeDocker(false, ['ok']);
    await ensureImagePresent(docker, 'node:22-slim', opts);
    expect(attempts).toEqual(['node:22-slim']);
    expect(noSleep).not.toHaveBeenCalled();
  });

  it('fails a pull whose error arrives in the progress stream, rather than reporting it pulled', async () => {
    const { docker, attempts } = fakeDocker(false, [{ streamLine: 'write /var/lib/docker: no space left on device' }]);
    await expect(ensureImagePresent(docker, 'node:22-slim', opts)).rejects.toThrow(/no space left on device/);
    expect(attempts).toHaveLength(1);
    expect(noSleep).not.toHaveBeenCalled();
  });

  it('retries a rate-limited pull after each backoff, whichever way the error arrives, then succeeds', async () => {
    const log = jest.fn();
    const { docker, attempts } = fakeDocker(false, [
      { callError: new Error(`(HTTP code 500) server error - ${RATE_LIMIT_TEXT}`) },
      { streamLine: RATE_LIMIT_TEXT },
      'ok',
    ]);
    await ensureImagePresent(docker, 'node:22-slim', { ...opts, log });
    expect(attempts).toHaveLength(3);
    expect(noSleep.mock.calls).toEqual([[10_000], [30_000]]);
    expect(log).toHaveBeenCalledTimes(2);
    expect(log.mock.calls[0][0]).toMatch(/node:22-slim was rate-limited/);
  });

  it('jitters each wait within ±30%', async () => {
    const { docker } = fakeDocker(false, [{ streamLine: RATE_LIMIT_TEXT }, { streamLine: RATE_LIMIT_TEXT }, 'ok']);
    let r = 0;
    const randoms = [0, 1];
    await ensureImagePresent(docker, 'node:22-slim', { ...opts, random: () => randoms[r++] });
    expect(noSleep.mock.calls).toEqual([[7_000], [39_000]]);
  });

  it('gives up once the retries are spent, saying what avoids the limit', async () => {
    const { docker, attempts } = fakeDocker(false, [
      { streamLine: RATE_LIMIT_TEXT },
      { streamLine: RATE_LIMIT_TEXT },
      { streamLine: RATE_LIMIT_TEXT },
    ]);
    await expect(ensureImagePresent(docker, 'node:22-slim', opts)).rejects.toThrow(
      /toomanyrequests.*still rate-limited after 3 attempts.*registry-mirrors/
    );
    expect(attempts).toHaveLength(3);
  });

  it('fails at once on an error that is not a rate limit', async () => {
    const notFound = new Error('(HTTP code 404) unexpected - manifest for node:99 not found: manifest unknown');
    const { docker, attempts } = fakeDocker(false, [{ callError: notFound }]);
    await expect(ensureImagePresent(docker, 'node:99', opts)).rejects.toBe(notFound);
    expect(attempts).toHaveLength(1);
    expect(noSleep).not.toHaveBeenCalled();
  });

  it('shares one pull between concurrent callers of the same image', async () => {
    const { docker, attempts } = fakeDocker(false, ['ok']);
    await Promise.all([
      ensureImagePresent(docker, 'node:22-slim', opts),
      ensureImagePresent(docker, 'node:22-slim', opts),
      ensureImagePresent(docker, 'node:22-slim', opts),
    ]);
    expect(attempts).toEqual(['node:22-slim']);
  });
});

describe('isRateLimited', () => {
  it.each([
    ['toomanyrequests: You have reached your pull rate limit', true],
    ['(HTTP code 500) server error - toomanyrequests: rate limit', true],
    ['Error response from daemon: 429 Too Many Requests', true],
    ['(HTTP code 404) unexpected - manifest unknown', false],
    ['connect ECONNREFUSED /var/run/docker.sock', false],
  ])('%s -> %s', (message, expected) => {
    expect(isRateLimited(new Error(message))).toBe(expected);
  });

  it('honours an HTTP 429 status whatever the message says', () => {
    expect(isRateLimited(Object.assign(new Error('(HTTP code 429) unexpected'), { statusCode: 429 }))).toBe(true);
  });
});
