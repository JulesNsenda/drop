/**
 * Pulling a Docker image, shared by the app runtime, the container build
 * runner and the bundled Redis (#423 item 4).
 *
 * A registry rate limit (Docker Hub answers `toomanyrequests` / 429) is often
 * short-lived when it comes from a burst of pulls, as on a fleet-wide boot
 * redeploy, so a rate-limited pull is retried after a backoff. Every other
 * failure (an unknown tag, no network, a daemon error) fails at once.
 *
 * Note for operators: DROP pulls through the Docker API, and the daemon does
 * not read the `docker login` credentials of the host's CLI, so logging in on
 * the box does not raise these pulls' limit.
 */
import type Docker from 'dockerode';

/** Waits before the second and third attempt. */
export const PULL_RETRY_DELAYS_MS: readonly number[] = [10_000, 30_000];

export interface EnsureImageOptions {
  /** Waits between attempts; one attempt more than entries. */
  retryDelaysMs?: readonly number[];
  /** Told about each retry, so a slow start says why. */
  log?: (message: string) => void;
  /** Injected by tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** Whether a pull failed because the registry rate-limited it. */
export function isRateLimited(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /toomanyrequests|too many requests|rate limit/i.test(message);
}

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
  const delays = options.retryDelaysMs ?? PULL_RETRY_DELAYS_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      await pullOnce(docker, image);
      return;
    } catch (error) {
      if (!isRateLimited(error) || attempt >= delays.length) throw error;
      options.log?.(
        `Pull of ${image} was rate-limited by the registry; retrying in ${Math.round(delays[attempt] / 1000)}s`
      );
      await sleep(delays[attempt]);
    }
  }
}

function pullOnce(docker: Docker, image: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    docker.pull(image, (err: Error | null, stream: NodeJS.ReadableStream) => {
      if (err) return reject(err);
      docker.modem.followProgress(stream, (err2: Error | null) => {
        if (err2) reject(err2);
        else resolve();
      });
    });
  });
}
