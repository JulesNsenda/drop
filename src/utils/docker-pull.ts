/**
 * Pulling a Docker image, shared by the app runtime, the container build
 * runner and the bundled Redis (#423 item 4).
 *
 * A registry rate limit (Docker Hub answers `toomanyrequests` / 429) can be
 * short-lived when it comes from a burst of pulls, as on a fleet-wide boot
 * redeploy, so a rate-limited pull is retried after a jittered backoff, and
 * concurrent callers needing the same image share one pull. Every other
 * failure (an unknown tag, no network, a full disk) fails at once.
 *
 * A pull can also fail AFTER the daemon has started streaming progress: the
 * error then arrives as a `{ error, errorDetail }` line in that stream, so the
 * stream's output is checked rather than only the callback's error.
 *
 * Note for operators: DROP pulls through the Docker API, and the daemon does
 * not read the `docker login` credentials of the host's CLI, so logging in on
 * the box does not raise these pulls' limit. A daemon `registry-mirrors` entry
 * does.
 */
import type Docker from 'dockerode';

/** Waits before the second and third attempt (each jittered by up to ±30%). */
export const PULL_RETRY_DELAYS_MS: readonly number[] = [10_000, 30_000];

export interface EnsureImageOptions {
  /** Waits between attempts; one attempt more than entries. */
  retryDelaysMs?: readonly number[];
  /** Told about each retry, so a slow start says why. */
  log?: (message: string) => void;
  /** Injected by tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injected by tests: 0..1, as Math.random. */
  random?: () => number;
}

/** Whether a pull failed because the registry rate-limited it. */
export function isRateLimited(error: unknown): boolean {
  if ((error as { statusCode?: unknown } | null)?.statusCode === 429) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /toomanyrequests|too many requests|rate limit/i.test(message);
}

/** Pulls in flight, by image: concurrent callers share one. */
const inFlight = new Map<string, Promise<void>>();

/** Pull `image` unless it is already present locally. */
export async function ensureImagePresent(
  docker: Docker,
  image: string,
  options: EnsureImageOptions = {}
): Promise<void> {
  try {
    await docker.getImage(image).inspect();
    return;
  } catch {
    // Not present locally: pull it.
  }
  const shared = inFlight.get(image);
  if (shared) return shared;
  const pull = pullWithRetry(docker, image, options).finally(() => inFlight.delete(image));
  inFlight.set(image, pull);
  return pull;
}

async function pullWithRetry(docker: Docker, image: string, options: EnsureImageOptions): Promise<void> {
  const delays = options.retryDelaysMs ?? PULL_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const random = options.random ?? Math.random;
  for (let attempt = 0; ; attempt++) {
    try {
      await pullOnce(docker, image);
      return;
    } catch (error) {
      if (!isRateLimited(error)) throw error;
      if (attempt >= delays.length) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `${message} (still rate-limited after ${attempt + 1} attempts; a daemon registry-mirrors ` +
            'entry avoids the Docker Hub pull limit)'
        );
      }
      // Spread the retries, so callers rate-limited together do not retry together.
      const wait = Math.round(delays[attempt] * (0.7 + 0.6 * random()));
      options.log?.(`Pull of ${image} was rate-limited by the registry; retrying in ${Math.round(wait / 1000)}s`);
      await sleep(wait);
    }
  }
}

/** One line of the daemon's pull progress stream. */
interface PullProgress {
  error?: string;
  errorDetail?: { message?: string };
}

function pullOnce(docker: Docker, image: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    docker.pull(image, (err: Error | null, stream: NodeJS.ReadableStream) => {
      if (err) return reject(err);
      docker.modem.followProgress(stream, (err2: Error | null, output?: PullProgress[]) => {
        if (err2) return reject(err2);
        const failed = (output ?? []).find((line) => line?.error || line?.errorDetail);
        if (failed) return reject(new Error(failed.errorDetail?.message ?? failed.error ?? 'pull failed'));
        resolve();
      });
    });
  });
}
