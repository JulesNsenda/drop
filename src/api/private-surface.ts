/**
 * What the network may reach on a worker, enforced structurally: each restricted
 * listener is bound with its door's fetch, so a route that is not in this set
 * cannot be reached through that door however the app's own routing or
 * middleware are arranged.
 *
 * M1 offers the node's health and its self-description, both read-only. The set
 * widens in M3, together with the control-plane proxy that needs it.
 *
 * This file owns what the network may reach (`requestAllowed`) and how a
 * refusal is counted and logged (`RefusalLog`, one per door). There are two
 * doors, and they share both:
 * - the private (WireGuard) listeners: every request is network
 *   (`createPrivateFetch`);
 * - a worker's loopback listeners: a request is network when a proxy forwarded
 *   it (`createWorkerLoopbackFetch`), so what Caddy relays from the internet
 *   gets no more than the private door gives.
 */

import { getPath } from 'hono/utils/url';
import { isLoopbackHost, stripV4Mapped } from '../utils/ip-address';
import type { LogLevel } from '../utils/logger';
import type { NodeDoorRefusals } from './node-wire.types';
import { ErrorCodes, error } from './types';

/** Exact paths (no prefix, no trailing slash, no encoded variants) reachable by GET and HEAD. */
export const PRIVATE_SURFACE_PATHS: readonly string[] = ['/api/v1/health', '/api/v1/admin/node'];

/**
 * Bump with every change to what the door admits (the paths above or the
 * methods below). `/admin/node` reports it, so a control plane can tell a
 * worker that does not offer a route yet from a route that answers 404.
 */
export const PRIVATE_SURFACE_VERSION = 1;

/** Whether a request may pass the private door. Compares the raw path, so any other spelling is refused. */
export function privateSurfaceAllows(method: string, pathname: string): boolean {
  return (method === 'GET' || method === 'HEAD') && PRIVATE_SURFACE_PATHS.includes(pathname);
}

/**
 * Whether a request may pass, judged by BOTH path parsers the request meets:
 * the WHATWG `URL` the node server builds `request.url` with, and Hono's own
 * `getPath`, which is what its router matches on. A request is admitted only
 * when each yields an allowed path, so a spelling the two read differently
 * (`#`, dot segments, encoded separators) can never reach a route the door did
 * not mean to expose. Never throws.
 */
export function requestAllowed(request: Request): boolean {
  try {
    return (
      privateSurfaceAllows(request.method, new URL(request.url).pathname) &&
      privateSurfaceAllows(request.method, getPath(request))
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
 * is capped, and what is logged is length-capped and quoted. The counters are
 * never limited.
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

  /** A request the door answered with a 404 instead of passing it on. */
  request(method: string, path: string, remote: string | undefined): void {
    this.requests++;
    const shown = JSON.stringify(path.slice(0, MAX_LOGGED_PATH));
    const verb = method.slice(0, MAX_LOGGED_METHOD);
    this.logOnce(
      `request|${verb}|${shown}`,
      `${this.door} door refused ${verb} ${shown} from ${remoteOf(remote)}`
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
function peerOf(env: unknown): string | undefined {
  return (env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
}

/** Count a refusal against its door and answer the 404. */
function refuse(request: Request, remote: string | undefined, refusals: RefusalLog | undefined): Response {
  let path = '(unparseable)';
  try {
    path = new URL(request.url).pathname;
  } catch {
    // logged as unparseable
  }
  refusals?.request(request.method, path, remote);
  return notFoundResponse();
}

type AppFetch<Env> = (request: Request, env: Env) => Response | Promise<Response>;

/**
 * Wrap the app's fetch so only `PRIVATE_SURFACE_PATHS` reach it. The runtime
 * bindings (`env`, which carries the raw socket) are passed through untouched:
 * the middleware behind the door reads the peer address from them.
 */
export function createPrivateFetch<Env>(fetch: AppFetch<Env>, refusals?: RefusalLog): AppFetch<Env> {
  return (request, env) => {
    if (requestAllowed(request)) return fetch(request, env);
    return refuse(request, peerOf(env), refusals);
  };
}

/**
 * The headers that show a proxy forwarded the request. Caddy sets
 * `X-Forwarded-For` and `X-Forwarded-Host` itself on every `reverse_proxy` and
 * `forward_auth` hop, after it has dropped whatever the client sent or named in
 * `Connection`, so a client cannot have them removed (measured on Caddy
 * 2.11.4). `Forwarded` is the standard spelling other proxies use.
 */
export const FORWARDING_HEADERS: readonly string[] = ['x-forwarded-for', 'forwarded', 'x-forwarded-host'];

/**
 * Whether a request on a worker's loopback listener came from the network: a
 * proxy forwarded it, or its peer is not this host. The header's presence is
 * the evidence, never its value: Caddy sends an empty `X-Forwarded-Host` for a
 * request that had no `Host`. A request that cannot be read counts as network.
 */
export function isNetworkRequest(request: Request, remote: string | undefined): boolean {
  try {
    if (remote === undefined || !isLoopbackHost(stripV4Mapped(remote))) return true;
    return FORWARDING_HEADERS.some(name => request.headers.has(name));
  } catch {
    return true;
  }
}

/**
 * Wrap the app's fetch for a worker's loopback listener. A local caller (the
 * CLI, a health probe, an `ssh -L` tunnel) reaches the whole app. A network
 * request gets the private door's surface, so a Caddy host file that proxies to
 * the API exposes nothing more than the private door does.
 */
export function createWorkerLoopbackFetch<Env>(fetch: AppFetch<Env>, refusals?: RefusalLog): AppFetch<Env> {
  return (request, env) => {
    const remote = peerOf(env);
    if (!isNetworkRequest(request, remote) || requestAllowed(request)) return fetch(request, env);
    return refuse(request, remote, refusals);
  };
}
