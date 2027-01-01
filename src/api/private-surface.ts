/**
 * What the network may reach on a worker, enforced structurally: each restricted
 * listener is bound with its door's fetch, so a route that is not in this set
 * cannot be reached through that door however the app's own routing or
 * middleware are arranged.
 *
 * This file owns what the network may reach (`requestAllowed`) and how a
 * refusal is counted and logged (`RefusalLog`, one per door). There are two
 * doors, each with its own list of paths:
 * - the private (WireGuard) listeners: every request is from a mesh peer and
 *   gets `PRIVATE_SURFACE_PATHS` (`createPrivateFetch`): the node's health and
 *   self-description, what a control plane shows of its apps
 *   (`PRIVATE_SURFACE_PATHS`), and what it does to them (`PRIVATE_SURFACE_WRITES`);
 * - a worker's loopback listeners: a request that is not plainly local, such as
 *   one Caddy relays from the internet, gets `FORWARDED_SURFACE_PATHS`
 *   (`createWorkerLoopbackFetch`). That list does not follow the private one.
 */

import { getPath } from 'hono/utils/url';
import { isLoopbackHost, stripV4Mapped } from '../utils/ip-address';
import type { LogLevel } from '../utils/logger';
import type { NodeDoorRefusals } from './node-wire.types';
import { isRouteAppName } from '../utils/app-name';
import { ErrorCodes, error } from './types';

/**
 * What a mesh peer may read through the private door: exact paths (no prefix,
 * no trailing slash, no encoded variants), by GET and HEAD. A `:name` segment
 * stands for one valid app name and nothing else, `:key` for one secret's name.
 */
export const PRIVATE_SURFACE_PATHS: readonly string[] = [
  '/api/v1/health',
  '/api/v1/admin/node',
  '/api/v1/apps',
  '/api/v1/apps/:name',
  '/api/v1/logs/:name',
  '/api/v1/logs/:name/stream',
  '/api/v1/logs/:name/build',
  '/api/v1/deploys',
  '/api/v1/apps/:name/rollback',
  '/api/v1/secrets/:name',
  '/api/v1/git/tokens',
  '/api/v1/apps/:name/domain',
];

/**
 * What a mesh peer may change, by that one method. Each route asks for the same
 * credential as on loopback; what only a person's session may do there stays out
 * of reach of the API key a control plane holds.
 */
export const PRIVATE_SURFACE_WRITES: readonly { method: string; path: string }[] = [
  { method: 'POST', path: '/api/v1/apps/:name/source' },
  { method: 'POST', path: '/api/v1/apps/:name/start' },
  { method: 'POST', path: '/api/v1/apps/:name/stop' },
  { method: 'POST', path: '/api/v1/apps/:name/restart' },
  { method: 'POST', path: '/api/v1/apps/:name/redeploy' },
  { method: 'POST', path: '/api/v1/apps/:name/rollback' },
  { method: 'POST', path: '/api/v1/apps/:name/promote' },
  { method: 'DELETE', path: '/api/v1/apps/:name' },
  { method: 'POST', path: '/api/v1/git/deploy' },
  { method: 'PUT', path: '/api/v1/secrets/:name' },
  { method: 'DELETE', path: '/api/v1/secrets/:name/:key' },
  { method: 'PUT', path: '/api/v1/apps/:name/domain' },
  { method: 'POST', path: '/api/v1/apps/:name/domain/verify' },
];

/**
 * What a request forwarded to a worker's loopback listener may read, on the
 * same terms. Its own list, and shorter: `/admin/node` has no caller on the
 * internet, and a route added above for the control plane must not be published
 * through Caddy by being added there.
 */
export const FORWARDED_SURFACE_PATHS: readonly string[] = ['/api/v1/health'];

/**
 * The version of what a mesh peer may call. Bump it whenever that changes: a
 * path added to or removed from either list, or a method admitted
 * or dropped in `surfaceAllows`. `/admin/node` reports it, so a control plane
 * can tell a worker that does not offer a route yet from a route that answers
 * 404. `FORWARDED_SURFACE_PATHS` is not part of it: no control plane calls
 * through Caddy.
 */
export const PRIVATE_SURFACE_VERSION = 4;

/** The first surface version that offers a worker's apps, logs and deploys. */
export const APP_READS_SURFACE_VERSION = 2;
/** The first one that lets a control plane change them. */
export const APP_WRITES_SURFACE_VERSION = 3;
/** The first one that lets it set and verify their custom domains. */
export const APP_DOMAINS_SURFACE_VERSION = 4;

const PARAMETERS: Readonly<Record<string, (segment: string) => boolean>> = {
  ':name': isRouteAppName,
  ':key': segment => /^[A-Z][A-Z0-9_]{0,127}$/.test(segment),
};

/** Whether the raw path is this one, segment by segment. */
function matchesPath(allowed: string, pathname: string): boolean {
  if (!allowed.includes(':')) return allowed === pathname;
  const want = allowed.split('/');
  const have = pathname.split('/');
  return (
    want.length === have.length &&
    want.every((part, i) => (part.startsWith(':') ? PARAMETERS[part]?.(have[i]) === true : part === have[i]))
  );
}

/** Whether a door with these paths admits the request. Compares the raw path, so any other spelling is refused. */
function surfaceAllows(
  paths: readonly string[],
  writes: readonly { method: string; path: string }[],
  method: string,
  pathname: string
): boolean {
  if (method === 'GET' || method === 'HEAD') return paths.some(path => matchesPath(path, pathname));
  return writes.some(write => write.method === method && matchesPath(write.path, pathname));
}

/** Whether a request may pass the private door. */
export function privateSurfaceAllows(method: string, pathname: string): boolean {
  return surfaceAllows(PRIVATE_SURFACE_PATHS, PRIVATE_SURFACE_WRITES, method, pathname);
}

/**
 * Whether a request may pass a door with these paths, judged by BOTH path
 * parsers the request meets: the WHATWG `URL` the node server builds
 * `request.url` with, and Hono's own `getPath`, which is what its router
 * matches on. A request is admitted only when each yields an allowed path, so a
 * spelling the two read differently (`#`, dot segments, encoded separators) can
 * never reach a route the door did not mean to expose. Never throws.
 */
export function requestAllowed(
  request: Request,
  paths: readonly string[],
  writes: readonly { method: string; path: string }[] = []
): boolean {
  try {
    return (
      surfaceAllows(paths, writes, request.method, new URL(request.url).pathname) &&
      surfaceAllows(paths, writes, request.method, getPath(request))
    );
  } catch {
    return false;
  }
}

/** The refusal: shaped like `containerOriginGate`'s, so a refused route looks like one that is not there. */
function notFoundResponse(): Response {
  return new Response(JSON.stringify(error(ErrorCodes.NOT_FOUND, 'Not found')), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  });
}

export type ListenerLogLevel = Exclude<LogLevel, 'debug'>;

/** Where a listener and its door report. */
export type ListenerLog = (level: ListenerLogLevel, message: string) => void;

const MAX_LOGGED_METHOD = 16;
const MAX_LOGGED_PATH = 120;
const MAX_LOGGED_REMOTE = 64;

/**
 * Counts one door's refusals and logs the first of each kind per interval. Each
 * door has its own instance, so one cannot spend another's log budget. A caller
 * that cannot be trusted can send an endless stream of distinct paths, so the
 * log is rate-limited per (kind, method, path) or (remote), the number of keys
 * is capped, and what is logged is length-capped and quoted. The address a
 * request was forwarded for is shown but is not part of the key: the caller
 * picks it, and a new one per request would otherwise log every request. The
 * counters are never limited.
 */
export class RefusalLog {
  private requests = 0;
  private connections = 0;
  private readonly lastLogged = new Map<string, number>();
  private readonly intervalMs: number;
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(
    /** What the log lines call this door, e.g. `Private API`. */
    private readonly door: string,
    private readonly sink: ListenerLog,
    options?: { intervalMs?: number; maxKeys?: number; now?: () => number }
  ) {
    this.intervalMs = options?.intervalMs ?? 60_000;
    this.maxKeys = options?.maxKeys ?? 256;
    // Monotonic: a wall-clock step backwards would otherwise silence the log.
    this.now = options?.now ?? (() => performance.now());
  }

  /** A request the door answered with a 404 instead of passing it on. `forwardedFor` is who a proxy says it relayed it for. */
  request(method: string, path: string, remote: string | undefined, forwardedFor?: string): void {
    this.requests++;
    const shown = JSON.stringify(path.slice(0, MAX_LOGGED_PATH));
    const verb = method.slice(0, MAX_LOGGED_METHOD);
    const relayed = forwardedFor === undefined ? '' : ` (forwarded for ${remoteOf(forwardedFor)})`;
    this.logOnce(
      `request|${verb}|${shown}`,
      `${this.door} door refused ${verb} ${shown} from ${remoteOf(remote)}${relayed}`
    );
  }

  /** A connection the door destroyed before reading a byte from it. */
  connection(remote: string | undefined): void {
    this.connections++;
    this.logOnce(
      `connection|${remoteOf(remote)}`,
      `${this.door} door dropped a connection from ${remoteOf(remote)}: not a peer on the node interface`
    );
  }

  counts(): NodeDoorRefusals {
    return { requests: this.requests, connections: this.connections };
  }

  private logOnce(key: string, message: string): void {
    const now = this.now();
    const last = this.lastLogged.get(key);
    if (last !== undefined && now >= last && now - last < this.intervalMs) return;
    if (last === undefined && this.lastLogged.size >= this.maxKeys) {
      for (const [k, at] of this.lastLogged) if (now < at || now - at >= this.intervalMs) this.lastLogged.delete(k);
      // Still full of keys that are inside their interval: count, do not log.
      if (this.lastLogged.size >= this.maxKeys) return;
    }
    this.lastLogged.set(key, now);
    try {
      this.sink('warn', message);
    } catch {
      // a broken log sink must not break the door
    }
  }
}

function remoteOf(remote: string | undefined): string {
  return JSON.stringify((remote ?? 'unknown').slice(0, MAX_LOGGED_REMOTE));
}

/** The peer address behind a request, from `@hono/node-server`'s runtime bindings. */
export function peerOf(env: unknown): string | undefined {
  return (env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
}

/** Count a refusal against its door and answer the 404. */
function refuse(
  request: Request,
  remote: string | undefined,
  refusals: RefusalLog | undefined,
  forwardedFor?: string
): Response {
  let path = '(unparseable)';
  try {
    path = new URL(request.url).pathname;
  } catch {
    // logged as unparseable
  }
  refusals?.request(request.method, path, remote, forwardedFor);
  return notFoundResponse();
}

type AppFetch<Env> = (request: Request, env: Env) => Response | Promise<Response>;

/**
 * Wrap the app's fetch so only the private surface reaches it. The runtime
 * bindings (`env`, which carries the raw socket) are passed through untouched:
 * the middleware behind the door reads the peer address from them.
 */
export function createPrivateFetch<Env>(fetch: AppFetch<Env>, refusals?: RefusalLog): AppFetch<Env> {
  return (request, env) => {
    if (requestAllowed(request, PRIVATE_SURFACE_PATHS, PRIVATE_SURFACE_WRITES)) return fetch(request, env);
    return refuse(request, peerOf(env), refusals);
  };
}

/**
 * The headers that show a proxy forwarded the request. Caddy sets
 * `X-Forwarded-For` and `X-Forwarded-Host` itself on a `reverse_proxy` or
 * `forward_auth` hop, after it has dropped whatever the client sent or named in
 * `Connection`, so a client cannot have them removed (measured on Caddy
 * 2.11.4). It does so only when it can parse its client's address: a site on
 * `bind unix/...` sends none of them, and a host file can strip them, which is
 * why they are not the only evidence (see `hasLoopbackHost`). `Forwarded` is
 * the standard spelling other proxies use.
 */
export const FORWARDING_HEADERS: readonly string[] = ['x-forwarded-for', 'forwarded', 'x-forwarded-host'];

/** A `Host` that names this machine itself: `localhost`, `127.0.0.1` or `[::1]`, any port, any case. */
const LOOPBACK_HOST_HEADER = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;

/**
 * Whether the request was addressed to this machine by a loopback name. Caddy
 * passes the public host name on, so this still tells a forwarded request from
 * a local one when no forwarding header arrives: a site bound to a unix socket,
 * or a host file that strips them. A missing `Host`, or one sent twice, is not
 * a loopback name.
 */
function hasLoopbackHost(request: Request): boolean {
  const host = request.headers.get('host');
  return host !== null && LOOPBACK_HOST_HEADER.test(host);
}

/**
 * Whether a request on a worker's loopback listener came from the network.
 * It is local only when all three hold: its peer is this host, no proxy
 * forwarded it, and it was addressed to a loopback name. For a forwarding
 * header, presence is the evidence, never the value: Caddy sends an empty
 * `X-Forwarded-Host` for a request that had no `Host`. A request that cannot
 * be read counts as network.
 */
export function isNetworkRequest(request: Request, remote: string | undefined): boolean {
  try {
    if (remote === undefined || !isLoopbackHost(stripV4Mapped(remote))) return true;
    if (FORWARDING_HEADERS.some(name => request.headers.has(name))) return true;
    return !hasLoopbackHost(request);
  } catch {
    return true;
  }
}

/** The last `X-Forwarded-For` entry: the peer the nearest proxy saw. Shown in the log, never trusted. */
function forwardedForOf(request: Request): string | undefined {
  try {
    return request.headers.get('x-forwarded-for')?.split(',').pop()?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Wrap the app's fetch for a worker's loopback listener. A local caller (the
 * CLI, a health probe on `localhost`, an `ssh -L` tunnel) reaches the whole
 * app. A network request gets `FORWARDED_SURFACE_PATHS`, so a Caddy host file
 * that proxies to the API publishes the node's health and nothing else.
 */
export function createWorkerLoopbackFetch<Env>(fetch: AppFetch<Env>, refusals?: RefusalLog): AppFetch<Env> {
  return (request, env) => {
    const remote = peerOf(env);
    if (!isNetworkRequest(request, remote) || requestAllowed(request, FORWARDED_SURFACE_PATHS)) {
      return fetch(request, env);
    }
    return refuse(request, remote, refusals, forwardedForOf(request));
  };
}
