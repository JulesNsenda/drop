/**
 * Fail-closed startup constraints for DROP v2 isolation modes.
 *
 * Checked once at startup before any service initialisation.  Any violation
 * throws a StartupConstraintError so the process exits with a clear message
 * rather than running in an unsafe partial state.
 */

import { spawn } from 'child_process';
import { isIP } from 'net';

export type IsolationMode = 'none' | 'docker';

/** What the API binds when `DROP_API_HOST` is unset: every interface (see server.ts for why). */
export const DEFAULT_API_HOSTS: readonly string[] = ['0.0.0.0'];

/**
 * Parse `DROP_API_HOST` into the list of addresses the API listens on.
 *
 * A comma-separated list, so a node can listen on loopback AND a private
 * address (`127.0.0.1,10.99.0.2`) without opening every interface. Only an
 * unset or empty variable means the default: a value that is set but lists
 * nothing (`,`, or an unset `${WG_ADDR}` in a template) parses to `[]`, which
 * `assertApiHosts` refuses rather than widening to every interface. Parsing
 * never throws: an unusable entry is kept as written so the startup error can
 * name it.
 */
export function parseApiHosts(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [...DEFAULT_API_HOSTS];
  return raw
    .split(',')
    .map(h => h.trim())
    .filter(h => h.length > 0);
}

/**
 * One spelling per address, or null when the entry is not a plain IP literal.
 * `::0`, `0:0:0:0:0:0:0:0` and `::` are the same wildcard, and a set
 * comparison on the raw strings would miss it.
 */
function canonicalHost(host: string): string | null {
  const family = isIP(host);
  if (family === 4) return host;
  if (family !== 6) return null;
  try {
    // WHATWG URL serialises IPv6 canonically (RFC 5952); it throws on a zone id.
    return new URL(`http://[${host}]`).hostname.slice(1, -1);
  } catch {
    return null;
  }
}

const WILDCARD_HOSTS = new Set(['0.0.0.0', '::']);

/**
 * Refuse an API host list that would not bind exactly what it says.
 *
 * - Each entry is an IP literal. A name (`localhost` included) is resolved at
 *   listen time to ONE address, so `/etc/hosts` would decide the bind:
 *   `localhost` lands on `::1` under Node 22 and strands every
 *   `127.0.0.1` consumer. IPv4-mapped IPv6 (`::ffff:…`) is refused too: use
 *   the plain IPv4 form.
 * - No duplicates: the second listener would fail with EADDRINUSE.
 * - A wildcard stands alone. `0.0.0.0` (or `::`) already covers every other
 *   address, so on Linux the next bind on the same port fails with EADDRINUSE.
 *   A list containing a wildcard also means the narrowing the operator thought
 *   they configured is not happening.
 * - A narrowed list keeps `127.0.0.1`: the CLI and Caddy's `forward_auth`
 *   reach the API there, and without it the platform would boot "healthy"
 *   with gated apps answering 503.
 */
export function assertApiHosts(hosts: readonly string[]): void {
  if (hosts.length === 0) {
    throw new StartupConstraintError(
      'DROP_API_HOST is set but lists no address. Unset it to listen on every interface.'
    );
  }
  const canonical: string[] = [];
  for (const host of hosts) {
    const c = canonicalHost(host);
    if (c === null || c.startsWith('::ffff:')) {
      throw new StartupConstraintError(
        `DROP_API_HOST entry '${host}' is not a plain IP address. ` +
          `Use IP literals separated by commas (e.g. 127.0.0.1,10.99.0.2).`
      );
    }
    if (canonical.includes(c)) {
      throw new StartupConstraintError(`DROP_API_HOST lists '${host}' more than once.`);
    }
    canonical.push(c);
  }
  const wildcard = canonical.find(h => WILDCARD_HOSTS.has(h));
  if (wildcard) {
    if (canonical.length > 1) {
      throw new StartupConstraintError(
        `DROP_API_HOST combines '${wildcard}' with other addresses. '${wildcard}' already listens on ` +
          `every interface: list it alone, or list only the specific addresses.`
      );
    }
    return;
  }
  if (!canonical.includes('127.0.0.1')) {
    throw new StartupConstraintError(
      `DROP_API_HOST must include 127.0.0.1: the CLI and Caddy's forward_auth reach the API ` +
        `there (e.g. 127.0.0.1,${hosts[0]}).`
    );
  }
}

const CADDY_INSTALL_URL = 'https://caddyserver.com/docs/install';

export class StartupConstraintError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartupConstraintError';
  }
}

/**
 * Probe whether a usable Docker engine is available.
 * Runs `docker info` as a subprocess — works on Linux (unix socket) and
 * Windows (named pipe / Docker Desktop), and doesn't require dockerode yet.
 *
 * Resolves on success; rejects with a descriptive StartupConstraintError if
 * Docker is absent, the daemon is not running, or the user has no permission.
 */
export function checkDockerReachable(): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn('docker', ['info', '--format', '{{.ServerVersion}}'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    let stderr = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on('error', (err) => {
      reject(
        new StartupConstraintError(
          `Docker engine is required for isolation: docker but 'docker info' failed to run: ${err.message}. ` +
            `Install Docker (https://docs.docker.com/get-docker/) and ensure it is running.`
        )
      );
    });

    proc.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        const hint = stderr.includes('permission denied')
          ? ' Make sure the current user is in the docker group or run DROP with sufficient privileges.'
          : ' Make sure the Docker daemon is running.';
        reject(
          new StartupConstraintError(
            `Docker engine is required for isolation: docker but the Docker daemon is not reachable ` +
              `(exit code ${code}).${hint}`
          )
        );
      }
    });
  });
}

/**
 * Report which daemon-level Tier B hardening is actually in effect.
 *
 * Everything DROP applies per container — cap-drop, no-new-privileges,
 * read-only rootfs, non-root user, pinned digests — is visible in this repo and
 * enforced by its own tests. Two Tier B controls are NOT: `userns-remap` and
 * the seccomp profile live on the Docker daemon, are set by the operator, and
 * are invisible from inside the platform unless it looks.
 *
 * That asymmetry is the reason this exists. Without it an operator reads
 * "Tier B shipped" and reasonably concludes container-root is mapped to an
 * unprivileged host UID, when nothing in DROP can make that true — a runc or
 * kernel escape from a tenant container lands as real root on the host.
 *
 * Reports, never refuses. This is a statement about the host's configuration,
 * and a platform that refused to start over it would be unbootable on exactly
 * the boxes that most need to see the warning.
 */
export function reportDaemonHardening(log: (level: 'info' | 'warn', msg: string) => void): Promise<void> {
  return new Promise((resolve) => {
    const proc = spawn('docker', ['info', '--format', '{{json .SecurityOptions}}'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    let stdout = '';
    proc.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    // Never rejects: an unreadable `docker info` is not a reason to fail a boot
    // that `checkDockerReachable` has already passed.
    proc.on('error', () => resolve());
    proc.on('close', () => {
      let options: string[] = [];
      try {
        const parsed: unknown = JSON.parse(stdout.trim() || '[]');
        if (Array.isArray(parsed)) options = parsed.map(String);
      } catch {
        resolve();
        return;
      }

      const joined = options.join(' ');
      const hasUserns = joined.includes('name=userns');
      // Docker reports `name=seccomp,profile=builtin` (or `=default` on older
      // engines) when its default profile is active, and
      // `profile=unconfined` when someone has turned it off.
      const seccompOff = joined.includes('seccomp') && joined.includes('unconfined');

      if (hasUserns) {
        log('info', 'Docker userns-remap is active — container root maps to an unprivileged host UID');
      } else {
        log(
          'warn',
          'Docker userns-remap is NOT active: a container escape would land as real root on the host. ' +
            'Required before untrusted tenants deploy — see docs/DOCKER-ISOLATION.md'
        );
      }
      if (seccompOff) {
        log(
          'warn',
          'Docker seccomp is unconfined on this daemon — the default syscall filter is not applied to tenant containers'
        );
      }
      resolve();
    });
  });
}

/**
 * Probe whether `caddy` is on the PATH and responds to `caddy version`.
 *
 * In docker/multi-user mode Caddy is mandatory — hostname-based routing and
 * TLS are not optional when apps are multi-tenant.  In isolation:none mode,
 * Caddy is nice-to-have and its absence is only a soft warning.
 */
export function checkCaddyAvailable(): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn('caddy', ['version'], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });

    let stderr = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on('error', () => {
      reject(
        new StartupConstraintError(
          `Caddy is required in isolation:docker (multi-user) mode but was not found on the PATH. ` +
            `Install Caddy from ${CADDY_INSTALL_URL} and ensure it is available as 'caddy'. ` +
            `If you want to run without Caddy, switch to isolation:none (single-user mode).`
        )
      );
    });

    proc.on('close', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(
          new StartupConstraintError(
            `Caddy is required in isolation:docker (multi-user) mode but 'caddy version' ` +
              `exited with code ${code}. ${stderr.trim() ? stderr.trim() + ' ' : ''}` +
              `Install or repair Caddy: ${CADDY_INSTALL_URL}`
          )
        );
      }
    });
  });
}

export interface StartupConstraintConfig {
  isolation: IsolationMode;
  allowSignup: boolean;
  enableApiAuth: boolean;
  /** Whether Caddy is currently available (passed in from the platform after its own probe). */
  caddyAvailable?: boolean;
  /** The addresses the API will listen on (`PlatformConfig.apiHosts`); unchecked when omitted. */
  apiHosts?: readonly string[];
}

/**
 * Assert all fail-closed startup constraints.
 *
 * Three invariants:
 * 1. docker mode requires a reachable Docker engine.
 * 2. signup requires docker mode (running user code on the host is code execution).
 * 3. signup requires auth enabled (open-access signup is unsafe).
 *
 * Plus, when `apiHosts` is given, `assertApiHosts` (checked first: it is pure).
 *
 * If any constraint is violated the function throws; the caller (`platform.start()`)
 * propagates the error and the process exits.
 */
export async function assertStartupConstraints(
  config: StartupConstraintConfig,
  opts?: {
    checkDocker?: () => Promise<void>;
    checkCaddy?: () => Promise<void>;
  }
): Promise<void> {
  const checkDocker = opts?.checkDocker ?? checkDockerReachable;
  const checkCaddy = opts?.checkCaddy ?? checkCaddyAvailable;

  if (config.apiHosts) {
    assertApiHosts(config.apiHosts);
  }

  if (config.isolation === 'docker') {
    await checkDocker();
    // Caddy is mandatory in docker (multi-user) mode.
    // Port-only access is not a safe fallback when multiple users share the host —
    // hostname-based routing and TLS are required for correct origin isolation.
    await checkCaddy();
  }

  if (config.allowSignup && config.isolation !== 'docker') {
    throw new StartupConstraintError(
      `allowSignup requires isolation: docker but isolation is set to '${config.isolation}'. ` +
        `Running user code on the host without container isolation is unsafe. ` +
        `Set DROP_ISOLATION=docker or disable DROP_ALLOW_SIGNUP.`
    );
  }

  if (config.allowSignup && !config.enableApiAuth) {
    throw new StartupConstraintError(
      `allowSignup requires API auth to be enabled but DROP_ENABLE_API_AUTH is false. ` +
        `Allowing unauthenticated signups would expose all apps and platform controls. ` +
        `Remove DROP_DISABLE_AUTH / set DROP_ENABLE_API_AUTH=true, or disable DROP_ALLOW_SIGNUP.`
    );
  }
}
