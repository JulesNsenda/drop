/**
 * REST API Server
 *
 * Hono-based REST API server for DROP platform.
 */

import { Hono, type MiddlewareHandler } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { serve } from '@hono/node-server';
import * as path from 'path';
import type { AddressInfo, Socket } from 'net';
import { DEFAULT_API_HOSTS } from '../core/startup-constraints';
import { NotSupportedOnWorkerError } from '../core/worker-state';
import { platformRefusalResponse } from './routes/suspension-response';
import { isLoopbackHost, stripV4Mapped } from '../utils/ip-address';
import { PrivateListener, type PrivateListenerOptions, type PrivateListenerStatus } from './private-listener';
import { createPrivateFetch, createWorkerLoopbackFetch, peerOf, RefusalLog, type ListenerLog } from './private-surface';
import type { NodeDoor, NodeDoorRefusals } from './node-wire.types';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import { errorHandler, HttpError } from './middleware/error';
import {
  initializeAuth,
  authMiddleware,
  mcpAuthMiddleware,
  authMiddlewareForMethods,
  isAuthEnabled,
  setSignupEnabled,
} from './middleware/auth';
import {
  meshRateLimitMiddleware,
  rateLimitMiddleware,
  authRateLimitMiddleware,
  uploadRateLimitMiddleware,
  mcpRateLimitMiddleware,
  oauthRateLimitMiddleware,
  dbRateLimitMiddleware,
  accessVerifyRateLimitMiddleware,
  servicesRateLimitMiddleware,
  shareRateLimitMiddleware,
  redeployRateLimitMiddleware,
  mailRateLimitMiddleware,
  objectStorageTestRateLimitMiddleware,
} from './middleware/rate-limit';
import { securityHeadersMiddleware } from './middleware/security-headers';
import { auditMiddleware, initializeAuditLog, closeAuditLog } from './middleware/audit';
import { containerOriginGate } from './middleware/container-origin';
import { validateBodySize } from './middleware/validate';
import { setApiRuntimeConfig, getPublicUrl } from './runtime-config';
import { buildOpenApiDocument } from './openapi';
import { getPlatformVersion } from '../utils/version';
import { getSettingsManager } from '../managers/settings/settings-manager';
import { isPathWithin } from '../utils/paths';
import { buildProtectedResourceMetadata, buildAuthServerMetadata } from './oauth/metadata';
import { error, ErrorCodes } from './types';
import healthRoutes from './routes/health';
import appsRoutes from './routes/apps';
import logsRoutes from './routes/logs';
import authRoutes from './routes/auth';
import certsRoutes from './routes/certs';
import deploysRoutes from './routes/deploys';
import secretsRoutes from './routes/secrets';
import dbRoutes from './routes/db';
import extensionsRoutes from './routes/extensions';
import webhooksRoutes from './routes/webhooks';
import gitDeployRoutes from './routes/git-deploy';
import adminRoutes from './routes/admin';
import usageRoutes from './routes/usage';
import limitsRoutes from './routes/limits';
import oauthRoutes from './routes/oauth';
import mcpGatewayRoutes from './routes/mcp-gateway';
import appAccessRoutes from './routes/app-access';
import { handleMcpRequest, methodNotAllowed } from './mcp/transport';

/** Matches POST /api/v1/apps/:name/source — the upload-deploy endpoint (PRD-039). */
/** The same for an app on a worker, which the body is streamed on to. */
const UPLOAD_SOURCE_PATH_RE = /^\/api\/v1\/(?:admin\/nodes\/[A-Za-z0-9-]+\/)?apps\/[A-Za-z0-9_-]+\/source$/;
/** Matches the access gate's verify hop, which is exempt from the general limiter. */
const ACCESS_VERIFY_PATH_RE = /^\/api\/v1\/app-access\/[A-Za-z0-9_-]+\/verify$/;
/** Matches /api/v1/mcp — the hosted MCP endpoint (PRD-040). */
const MCP_PATH_RE = /^\/api\/v1\/mcp$/;
/** deploy_files allows up to 1.5 MB of summed file content — comfortably over the global 1 MB body cap. */
const MCP_MAX_BODY_BYTES = 2 * 1024 * 1024;

/**
 * What a listener serves, fixed when it binds: the whole app; on a worker's
 * loopback, the whole app to local callers and the forwarded surface to the
 * rest; or only the private surface, behind its connection guard.
 */
type ListenOptions =
  | { kind: 'full' }
  | { kind: 'worker-loopback'; refusals: RefusalLog }
  | { kind: 'private'; refusals: RefusalLog; onConnection: (socket: Socket) => void };

/** The private listener's options as the caller gives them; the server supplies how to bind and counts what is refused. */
export type ApiPrivateListenerConfig = Omit<PrivateListenerOptions, 'bind' | 'onRefused'>;

/**
 * How the server listens, and what that makes of a bind failure.
 *
 * - `standalone`: one listener per address (`PlatformConfig.apiHosts`, from
 *   `DROP_API_HOST`), all fatal: a failure rejects `start()`.
 * - `worker`: only the loopback addresses are fatal, and they give a request
 *   that is not plainly local (one Caddy forwarded) the node's health alone.
 *   The private (WireGuard) addresses belong to a `PrivateListener`: gated,
 *   answering a tiny surface, retried when they cannot bind, and never able to
 *   fail `start()`.
 */
export type ApiListenConfig =
  | { role: 'standalone'; hosts: string[] }
  | { role: 'worker'; loopbackHosts: string[]; privateListener: ApiPrivateListenerConfig };

export interface ApiServerConfig {
  port: number;
  /**
   * Where and how to listen. Unset is `standalone` on `DEFAULT_API_HOSTS`. The
   * platform always passes it, from `DROP_API_HOST` and `DROP_ROLE`; the
   * addresses are validated by `assertApiHosts` at platform start.
   */
  listen?: ApiListenConfig;
  corsOrigins?: string[];
  /** Path to store auth credentials */
  credentialsPath?: string;
  /** Enable authentication (default: true unless DROP_DISABLE_AUTH=true) */
  enableAuth?: boolean;
  /** Directory for log files (audit logs) */
  logDir?: string;
  /** Webapps directory — used to contain user-supplied deploy paths */
  appsDirectory?: string;
  /**
   * Allow self-service signup via POST /auth/signup.
   * Default false — requires isolation: docker + auth enabled at startup too.
   */
  allowSignup?: boolean;
  /** Whether HTTPS is enabled (passed through to runtime-config for URL generation). */
  enableHttps?: boolean;
  /** Active domain suffix (e.g. "example.com"). */
  domainSuffix?: string;
  /** Path to the platform encryption key (for MFA secret at rest). */
  masterKeyPath?: string;
  /** Directory for ephemeral build/upload staging (outside the watched webapps tree). */
  tempDirectory?: string;
  /** Cap on the compressed (as-uploaded) archive size for POST /apps/:name/source, in MB. */
  maxUploadSizeMb?: number;
  /** Per-user Postgres database cap (passed through to runtime-config for GET /db/:name). */
  maxDbsPerUser?: number;
  /** Per-user managed-Redis cap (passed through to runtime-config for GET /db/:name). */
  maxRedisPerUser?: number;
  /** Per-user object-storage cap (#301; passed through to runtime-config for GET /db/:name). */
  maxObjectStoragePerUser?: number;
  /**
   * Tenant isolation mode (passed through to runtime-config). Read by the
   * access-gate route, which refuses to enable a gate the platform cannot
   * enforce — outside docker isolation the tenant binds the host port itself
   * and `host:port` walks straight past Caddy.
   */
  isolation?: 'none' | 'docker';
  /**
   * The DROP-152 access gate's operator kill switch (`PlatformConfig.enableAccessGate`,
   * `DROP_FEATURE_ACCESS_GATE` env, boot-time), passed through to runtime-config
   * so the access-gate route and platform.ts's sweep/emission paths read the
   * same flag the platform resolved rather than defaulting independently.
   */
  accessGateEnabled?: boolean;
  /**
   * Override the resolved dashboard directory (normally dist/dashboard, or
   * src/dashboard as a dev fallback — see setupRoutes). Defaults to that
   * resolution when unset; exists so tests can point at an isolated fixture
   * instead of the real repo-relative dist/dashboard.
   */
  dashboardPath?: string;
}

export class ApiServer {
  private readonly app: Hono;
  private readonly config: ApiServerConfig;
  private servers: ReturnType<typeof serve>[] = [];
  private readonly listenConfig: ApiListenConfig;
  /** Null on a standalone node. */
  private readonly privateListener: PrivateListener | null;
  /** What a fatal listener serves: the whole app, or a worker's loopback door. */
  private readonly fatalListenOptions: ListenOptions;
  /** One refusal log per restricted door; empty on a standalone node. */
  private readonly refusalLogs: Partial<Record<NodeDoor, RefusalLog>> = {};

  constructor(config: ApiServerConfig) {
    this.config = {
      // Auth is on by default (fail-safe). Disable explicitly with
      // DROP_DISABLE_AUTH=true. Callers (the platform) pass enableAuth
      // explicitly; this default only governs direct/test construction.
      enableAuth: process.env.DROP_DISABLE_AUTH !== 'true',
      ...config,
    };
    // `0.0.0.0` because under docker isolation an app holding control-plane
    // capabilities reaches the API at `drop-host:<apiPort>`, which resolves
    // to drop-net's gateway — a host interface, not loopback. That is the
    // SEC-3 tension: a bind is all-or-nothing per interface, so binding
    // loopback closes the bridge for the capability app too.
    //
    // `DROP_API_HOST=127.0.0.1` is the stronger setting and the right one for
    // any operator with no capability-holding apps: nothing else needs the
    // bridge, because Caddy and the CLI are both on the host. Operators who
    // cannot take it get `containerOriginGate()` (see container-origin.ts),
    // which is defence in depth, not a substitute for the bind.
    //
    // The platform resolves `DROP_API_HOST` once (`PlatformConfig.apiHosts`)
    // and always passes `listen`; the default below only governs direct/test
    // construction, and deliberately does not read the env a second time.
    this.listenConfig = config.listen ?? { role: 'standalone', hosts: [...DEFAULT_API_HOSTS] };
    // Default CORS to same-origin only unless explicitly configured. A
    // multi-tenant API must not reflect arbitrary origins by default.
    if (!this.config.corsOrigins) {
      const fromEnv = process.env.DROP_CORS_ORIGINS?.split(',')
        .map(o => o.trim())
        .filter(Boolean);
      this.config.corsOrigins = fromEnv && fromEnv.length > 0 ? fromEnv : [];
    }

    setApiRuntimeConfig({
      appsDirectory: this.config.appsDirectory,
      enableHttps: this.config.enableHttps,
      domainSuffix: this.config.domainSuffix,
      tempDirectory: this.config.tempDirectory,
      maxUploadSizeMb: this.config.maxUploadSizeMb,
      maxDbsPerUser: this.config.maxDbsPerUser,
      maxRedisPerUser: this.config.maxRedisPerUser,
      maxObjectStoragePerUser: this.config.maxObjectStoragePerUser,
      accessGateEnabled: this.config.accessGateEnabled,
      isolation: this.config.isolation,
      // Admin-stored override (PRD-041 settings UI) takes precedence over
      // DROP_PUBLIC_URL — see getPublicUrl()'s precedence. Reads whatever
      // the settings manager singleton has loaded so far: the real platform
      // (platform.ts) awaits settingsManager.load() before constructing
      // this server, so the stored value is already present; tests that
      // construct ApiServer directly without touching the settings manager
      // get an empty/default singleton, i.e. undefined here, which leaves
      // runtimeConfig.publicUrl untouched (see setApiRuntimeConfig above)
      // and getPublicUrl() falls back to the env var as before.
      publicUrl: getSettingsManager().getStoredPublicUrl(),
    });

    this.app = new Hono();

    const priv = this.listenConfig.role === 'worker' ? this.listenConfig.privateListener : null;
    const log: ListenerLog = priv?.log ?? ((level, message) => console[level === 'info' ? 'log' : level](message));
    this.privateListener = priv ? this.createPrivateListener(priv, log) : null;
    this.fatalListenOptions = priv ? this.workerLoopbackOptions(log) : { kind: 'full' };
  }

  private workerLoopbackOptions(log: ListenerLog): ListenOptions {
    const refusals = new RefusalLog('Worker loopback', log);
    this.refusalLogs.loopback = refusals;
    return { kind: 'worker-loopback', refusals };
  }

  private createPrivateListener(config: ApiPrivateListenerConfig, log: ListenerLog): PrivateListener {
    const refusals = new RefusalLog('Private API', log);
    this.refusalLogs.private = refusals;
    return new PrivateListener({
      ...config,
      log,
      bind: (host, onConnection) => this.listen(host, { kind: 'private', refusals, onConnection }),
      onRefused: remote => refusals.connection(remote),
    });
  }

  async initialize(): Promise<void> {
    // Initialize authentication if enabled
    if (this.config.enableAuth && this.config.credentialsPath) {
      await initializeAuth({
        credentialsPath: this.config.credentialsPath,
        enableJwt: true,
        enableApiKeys: true,
        masterKeyPath: this.config.masterKeyPath,
      });
    }

    // Signup gate — off by default; on only when platform config allows it.
    setSignupEnabled(this.config.allowSignup === true);

    // Initialize audit logging
    if (this.config.logDir) {
      initializeAuditLog(this.config.logDir);
    }

    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandling();
  }

  private setupMiddleware(): void {
    // Security headers
    this.app.use('*', securityHeadersMiddleware());

    // CORS
    this.app.use(
      '*',
      cors({
        origin: this.config.corsOrigins || ['*'],
        allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
        allowHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
      })
    );

    // Request body size limit (1MB) — carved out for the upload-source route
    // (PRD-039): a gzipped tarball is far larger than 1MB, and this
    // Content-Length header check would otherwise reject it before the route
    // ever runs. The route's own streamed byte cap (routes/apps.ts,
    // getUploadMaxBytes) is the real enforcement — it never trusts
    // Content-Length either. Every other path's behavior is unchanged.
    const bodySizeLimit = validateBodySize();
    // MCP gets a bigger cap (2MB), not a skip — deploy_files' 1.5MB summed
    // content cap plus JSON-RPC/protocol overhead comfortably exceeds the
    // global 1MB limit, but MCP requests are still ordinary JSON (unlike the
    // upload-source route's raw tarball stream, which is fully carved out).
    const mcpBodySizeLimit = validateBodySize(MCP_MAX_BODY_BYTES);
    this.app.use('*', async (c, next) => {
      if (UPLOAD_SOURCE_PATH_RE.test(c.req.path)) {
        return next();
      }
      if (MCP_PATH_RE.test(c.req.path)) {
        return mcpBodySizeLimit(c, next);
      }
      return bodySizeLimit(c, next);
    });

    // Rate limiting.
    //
    // The limiter is built ONCE, here. `createRateLimiter` allocates a
    // `setInterval` per call, so constructing it inside the handler leaked one
    // timer per API request — invisible to the open-handle detector because
    // they are `unref`'d, and unbounded in a long-lived process.
    //
    // The access gate's verify hop is exempt: it is a per-request
    // authorization sub-request rather than API traffic (every asset of every
    // gated page), and it has its own much larger bucket registered below.
    // Stacking the two would defeat that one.
    const generalLimiter = rateLimitMiddleware();
    const meshLimiter = meshRateLimitMiddleware();
    // A worker listens on loopback and on its private addresses only, so a peer
    // that is not this host came through the private door.
    const isMeshPeer = (env: unknown): boolean => {
      const remote = peerOf(env);
      return this.listenConfig.role === 'worker' && remote !== undefined && !isLoopbackHost(stripV4Mapped(remote));
    };
    this.app.use('/api/*', async (c, next) => {
      if (ACCESS_VERIFY_PATH_RE.test(new URL(c.req.url).pathname)) return next();
      return (isMeshPeer(c.env) ? meshLimiter : generalLimiter)(c, next as never);
    });

    // SEC-3 (Tier B): what a tenant container may reach on the control plane.
    //
    // Registered BEFORE the request logger and the audit log, so a request it
    // refuses reaches neither: the 404 is not logged or audited anywhere. And
    // before `setupRoutes`, so it covers the discovery routes and the dashboard
    // as well as `/api/*`. Docker-only: under `none` isolation there is no
    // drop-net, and every address the check could match would be an operator's
    // own network. See container-origin.ts for why this is a denylist and what
    // `DROP_API_HOST=127.0.0.1` does instead.
    if (this.config.isolation === 'docker') {
      this.app.use('*', containerOriginGate());
    }

    // Request logging
    this.app.use('*', logger());

    // Audit logging
    this.app.use('/api/*', auditMiddleware());

    // Global error handler
    this.app.use('*', errorHandler);
  }

  private setupRoutes(): void {
    // API v1 routes
    const v1 = new Hono();

    // Public routes (no auth required)
    v1.route('/health', healthRoutes);

    // Machine-readable API description (#297), GENERATED from this.app.routes
    // on first request — every route is mounted by then — and cached for the
    // life of the process, since the route table never changes after boot.
    // Public on purpose: it is how an agent finds the API without being told,
    // and it describes routes, never data. One explicit route, never a
    // catch-all: a bare `/*` would swallow the OAuth discovery paths.
    let openApiDocument: Promise<Record<string, unknown>> | null = null;
    v1.get('/openapi.json', async (c) => {
      openApiDocument ??= buildOpenApiDocument(this.app.routes, {
        version: getPlatformVersion(),
        serverUrl: getPublicUrl() ?? undefined,
        authEnabled: isAuthEnabled(),
      }).catch((err) => {
        openApiDocument = null; // do not cache a failure
        throw err;
      });
      return c.json(await openApiDocument);
    });

    // Auth routes with stricter rate limiting (brute-force / signup-flood)
    v1.use('/auth/login', authRateLimitMiddleware());
    v1.use('/auth/signup', authRateLimitMiddleware());
    v1.use('/auth/mfa/*', authRateLimitMiddleware());
    // PUT /auth/password compares `currentPassword` and reports the mismatch,
    // so it is a password-guessing surface exactly like /auth/login and needs
    // the same bucket — the general /api/* limiter is far too generous for it.
    // The route is additionally interactive-session-only (see auth.ts), which
    // closes it to API keys; this bucket is what bounds the JWT path.
    v1.use('/auth/password', authRateLimitMiddleware());
    // Account creation (POST /auth/users) — reachable by a scoped provisioning
    // token now, so bound it with the strict auth limiter. POST only, so admin
    // GET listing of users is not throttled. Registered unconditionally like the
    // login limiter above.
    // Every mint appends to api-credentials.json and rewrites the whole file,
    // which every later auth check must parse and scan linearly. Same strict
    // bucket as the other credential-minting routes.
    v1.use('/auth/agent-tokens', authRateLimitMiddleware());
    const usersCreateRateLimit = authRateLimitMiddleware();
    v1.use('/auth/users', (c, next) =>
      c.req.method === 'POST' ? usersCreateRateLimit(c, next) : next()
    );
    v1.route('/auth', authRoutes);

    // Upload deploys get a stricter, route-specific rate limit (PRD-039),
    // registered unconditionally like the auth-login limiter above — an
    // auth-disabled (single-operator) box still gets flood protection.
    v1.use('/apps/*/source', uploadRateLimitMiddleware());
    v1.use('/admin/nodes/:id/apps/:name/source', uploadRateLimitMiddleware());

    // An explicit redeploy waits for a builder slot and runs a full install
    // and build, so it gets its own bucket too, registered unconditionally. One
    // handler depth (POST /apps/:name/redeploy; what it hands back to follow is
    // the existing GET /deploys/stream, under its own routes). A named param,
    // like the share routes, so a request is counted once. A second path form
    // under /redeploy would need registering here as well.
    v1.use('/apps/:name/redeploy', redeployRateLimitMiddleware());

    // The hosted MCP endpoint gets its own bucket (PRD-040), also registered
    // unconditionally.
    v1.use('/mcp', mcpRateLimitMiddleware());

    // Redeploy became a credential-ATTACHING surface with DROP-142: its body
    // can write `gitSource.tokenId`, so it belongs in the same strict,
    // unconditionally-registered bucket as the other credential routes rather
    // than only in the general `/api/*` one. Stacks with that bucket, does not
    // replace it. The webhook path is a different route and is unaffected.
    v1.use('/git/redeploy/*', authRateLimitMiddleware());

    // OAuth 2.1 endpoints (PRD-041) get their own bucket too, registered
    // unconditionally — the handlers themselves fail closed (503/400) when
    // OAuth isn't configured/enabled, but the rate limit applies regardless.
    v1.use('/oauth/*', oauthRateLimitMiddleware());

    // The database panel (DROP-120) gets an ADDITIONAL, tighter cap here —
    // not instead of the general bucket registered above (`/api/*`, which
    // `/db/*` still matches too): a request here is throttled by BOTH, this
    // one is just stricter (20/min vs 100/min) because it is sized for a
    // single shared PostgreSQL instance, not the whole API. Registered
    // unconditionally — an auth-disabled (single-operator) box still gets it.
    v1.use('/db/*', dbRateLimitMiddleware());

    // Backing-service attach/detach (DROP-151 Phase 2 attach, Phase 3 detach)
    // provisions/deprovisions a real Postgres database+role or a Redis
    // logical DB — the same shared-instance cost the /db/* bucket above
    // exists for, but it gets its OWN dedicated bucket rather than sharing
    // that one: a detach burst (or a client hammering a refusal) would
    // otherwise 429 the database panel for the same client mid-incident —
    // exactly the failure the /db/* bucket's own comment says it exists to
    // prevent (security S15). Registered unconditionally, like the other
    // dedicated buckets. Only the NESTED form is registered: verified
    // empirically in this tree that '/apps/*/services' matches
    // '/apps/x/services' but NOT '/apps/x/services/postgres', and the nested
    // path is the only one with a handler — the collection route was
    // deliberately not built (that data lives on GET /db/:name). Registering
    // the non-nested form too would rate-limit a 404: these buckets run
    // BEFORE the auth block below, so it would let an unauthenticated caller
    // drain the services budget through a path that does nothing. Add it
    // back if and when a collection route exists.
    v1.use('/apps/*/services/*', servicesRateLimitMiddleware());

    // `/code` is the CREDENTIAL-minting hop and gets the strict bucket.
    v1.use('/app-access/code', authRateLimitMiddleware());

    // `/authorize` does NOT, even though it looks like a login surface. It
    // mints nothing — it validates and bounces to the dashboard SPA — and it
    // is where the verify hop's per-subresource fan-out REDIRECTS TO. On the
    // strict 10/min bucket, one gated page load with an expired session burns
    // it, and because that bucket is keyed by NAME it is shared with
    // `/auth/login`: the visitor would then be locked out of signing in at
    // all, which is the one thing they were sent here to do.
    v1.use('/app-access/authorize', accessVerifyRateLimitMiddleware());

    // `verify` gets its OWN, deliberately LARGE bucket, and is exempted from
    // the general `/api/*` limiter above.
    //
    // It is not a credential surface — it is a per-HTTP-REQUEST authorization
    // sub-request. `forward_auth` fires for every JS chunk, image and XHR of
    // every gated page, so one ordinary SPA page load is 30-80 hits. On the
    // general 100/min bucket that breaks a gated app under normal browsing
    // AND throttles the same visitor out of the dashboard, because
    // `getClientIp` trusts the XFF Caddy forwards from loopback — so the
    // bucket is keyed per END USER, not per proxy. Caddy copies a non-2xx
    // from this hop straight to the browser, so a 429 here is a visible
    // outage, not a refusal.
    v1.use('/app-access/*/verify', accessVerifyRateLimitMiddleware());

    // The guest hops (DROP-155). Two credential surfaces and one page load,
    // and they get different buckets because they are different things:
    //
    //  - `/invite-redeem` GUESSES a secret and `/guest-code` MINTS a code, so
    //    both take the strict `auth` bucket that `/app-access/code` takes;
    //  - `/invite/:id` mints and guesses nothing — it validates an id shape
    //    and redirects — and is the FIRST thing a guest ever loads. Putting it
    //    on the strict bucket would mean a shared office NAT could exhaust it
    //    and lock a real invitee out of the only entry point they have.
    //
    // The three patterns are disjoint by SHAPE, not by luck: two single
    // segments and one two-segment path. That matters because these run as
    // `use()` middleware, which is method-blind — an earlier draft put redeem
    // at `/app-access/invite/redeem`, where `/app-access/invite/:id` matches it
    // too and every redeem would have been counted against both buckets.
    v1.use('/app-access/invite-redeem', authRateLimitMiddleware());
    v1.use('/app-access/guest-code', authRateLimitMiddleware());
    v1.use('/app-access/invite/:id', accessVerifyRateLimitMiddleware());

    // The access-gate policy routes (DROP-152) get the services bucket too.
    // Part 9 of the plan declined a bucket on the grounds that the route is
    // "admin-only and cheap"; the call graph says otherwise — every PUT/DELETE
    // runs `reconfigureRoute`, which regenerates the WHOLE Caddyfile and
    // reloads Caddy once per routed domain. A scripted loop (or a stolen admin
    // key) is an estate-wide routing DoS, and a failed reload mid-storm takes
    // every tenant on the box with it. Registered unconditionally, like the
    // other dedicated buckets, so an auth-disabled box gets it too.
    v1.use('/apps/*/access', servicesRateLimitMiddleware());

    // Owner-initiated app sharing (DROP-153) gets its OWN bucket, not the
    // `services` one above — that bucket's budget is already spent by
    // attach/detach and the admin access-gate routes. Both path forms are
    // required, not just the nested one: unlike `/apps/*/services`, this
    // surface has handlers on the TWO-segment path (GET/POST /apps/:name/share)
    // as well as the three-segment one (DELETE /apps/:name/share/:userId), so
    // the '/apps/*/services'-vs-'/apps/x/services/postgres' asymmetry noted
    // above cuts the other way here: registering only the two-segment pattern
    // would leave DELETE /apps/:name/share/:userId with no dedicated bucket
    // at all. Registered unconditionally, like the other dedicated buckets,
    // so an auth-disabled box gets it too.
    //
    // Named-param patterns, not wildcards: a wildcard pair here
    // (`/apps/*/share` + `/apps/*/share/*`) double-counts the two-segment
    // form, because '/apps/*/share/*' matches it too once the sibling pattern
    // is registered (see server.share-routes.test.ts for the measured
    // before/after). `:name` and `:userId` each bind exactly one segment, so
    // the two patterns below match disjoint path shapes and every request is
    // counted once.
    v1.use('/apps/:name/share', shareRateLimitMiddleware());
    v1.use('/apps/:name/share/:userId', shareRateLimitMiddleware());
    // THREE forms, not two, since DROP-155. The note above (and the project's
    // own CLAUDE.md) was written when this surface had handlers at two segment
    // depths; `DELETE /apps/:name/share/guests/:guestId` is a FOUR-segment
    // shape, and `:userId` binds exactly ONE segment — so it does not match,
    // and without this line the route that REVOKES a guest's access would have
    // no dedicated bucket at all. A third named-param pattern rather than a
    // widened wildcard, for the same disjointness reason the pair above gives.
    v1.use('/apps/:name/share/guests/:guestId', shareRateLimitMiddleware());

    // POST /admin/mail/test (DROP-154) gets its own bucket too, registered
    // unconditionally like the other dedicated buckets — it's the one route
    // that dials the operator's real SMTP relay, so a scripted loop here
    // burns real send quota rather than just CPU (see MAIL_CONFIG's comment
    // in rate-limit.ts). A single literal path, not a wildcard pair: unlike
    // `/apps/:name/share`, mail settings GET/PUT live at a different path
    // and only the test-send route is expensive enough to need this bucket,
    // so there is no sibling pattern here to double-match against.
    v1.use('/admin/mail/test', mailRateLimitMiddleware());
    // POST /admin/object-storage/test (#301) dials AWS with the operator's key.
    v1.use('/admin/object-storage/test', objectStorageTestRateLimitMiddleware());

    // Apply auth middleware to protected routes when auth is enabled
    if (this.config.enableAuth && isAuthEnabled()) {
      // migrate-runtime is admin-only — register before the general /apps/* guard.
      v1.use('/apps/*/migrate-runtime', authMiddleware('admin'));
      // Granting/revoking an app's control-plane API capabilities (which mints a
      // scoped DROP_API_KEY) is admin-only — register before the general /apps/*
      // guard so a readonly/user token can't confer capabilities.
      v1.use('/apps/*/capabilities', authMiddleware('admin'));
      // The SPA consent hop presents the visitor's dashboard bearer. Only this
      // one endpoint of the gate is behind a role guard — `verify`,
      // `authorize` and `exchange` each authenticate their own credential
      // class (or none), exactly as `/oauth/approve` is guarded while
      // `/oauth/authorize` is not.
      v1.use('/app-access/code', authMiddleware('readonly'));
      // The browser access gate (DROP-152) is a GOVERNANCE control: who may
      // OPEN an app, set by whoever governs the estate. Admin-only, and
      // registered before the general /apps/* guard — a `user`-role owner must
      // not be able to widen (or clear) an allow-list an admin set on their
      // app, which the general 'readonly'/'user' guard would permit.
      v1.use('/apps/*/access', authMiddleware('admin'));
      // Owner-initiated app sharing (DROP-153): the owner OR an admin may
      // grant/revoke/clear, so the floor here is 'user' — the routes
      // themselves refuse a non-owner, non-admin caller with a 404. Both path
      // forms are registered, same reasoning as the rate-limit bucket above:
      // the two-segment form alone would leave DELETE /apps/:name/share/:userId
      // with no explicit role floor, falling through to the general /apps/*
      // guard below instead of failing closed on its own.
      //
      // Named-param patterns, not wildcards — same reason as the rate-limit
      // bucket above: a wildcard pair here double-counted the two-segment
      // form, running a full extra authMiddleware pass (a real jose signature
      // verification, with no early-out when a context is already set) on
      // every GET/POST /apps/:name/share.
      v1.use('/apps/:name/share', authMiddleware('user'));
      v1.use('/apps/:name/share/:userId', authMiddleware('user'));
      // The guest revoke's four-segment form — same reasoning as the rate-limit
      // registration above. Without it this route falls through to the general
      // `/apps/*` guard instead of failing closed on its own floor.
      v1.use('/apps/:name/share/guests/:guestId', authMiddleware('user'));
      // start/stop/restart mutate runtime state (and, on restart, tear down
      // and recreate the process/container) — read-only tokens must not
      // reach them. Register before the general /apps/* guard.
      v1.use('/apps/*/start', authMiddleware('user'));
      v1.use('/apps/*/stop', authMiddleware('user'));
      v1.use('/apps/*/restart', authMiddleware('user'));
      // Rebuilding an app from its files on disk mutates it like an upload does.
      v1.use('/apps/*/redeploy', authMiddleware('user'));
      // Promotion is a human decision (Step 6d). The role floor is enforced
      // here; the route ALSO rejects an agent credential outright, because a
      // role alone does not distinguish an agent token from a session.
      v1.use('/apps/*/promote', authMiddleware('user'));
      // Upload deploy is never anonymous, even on an auth-enabled box with a
      // readonly token in hand — it mutates the app the same way git-deploy
      // does. Register before the general /apps/* readonly guard.
      v1.use('/apps/*/source', authMiddleware('user'));
      // MCP tools mutate apps (deploy_files, restart_app, ...) — never
      // anonymous, same tier as upload/git deploy. mcpAuthMiddleware also
      // accepts an audience-bound OAuth access token (PRD-041), falling back
      // to the same session-JWT/API-key path authMiddleware('user') used.
      v1.use('/mcp', mcpAuthMiddleware());
      // OAuth 2.1 endpoints (PRD-041): selective auth only. /authorize and
      // /token are deliberately NOT gated here — /authorize self-gates via
      // the SPA session redirect and /token authenticates via PKCE; mounting
      // session auth on either would break claude.ai's calls. /revoke (RFC
      // 7009) is the same shape: for a public PKCE client the presented
      // token IS the credential — you can only revoke a token you already
      // hold — so a session adds nothing and gating it here made the
      // advertised revocation_endpoint 401 for the only caller that ever
      // hits it (claude.ai holds no DROP session, only the OAuth token
      // itself). See oauth.ts's own handler comment.
      v1.use('/oauth/approve', authMiddleware('user'));
      v1.use('/oauth/client', authMiddleware('admin'));
      // Read-only connector info (DROP-131 Item 4) — a separate, explicit
      // path so this never touches the /oauth/client line above: any
      // non-admin session may read the already-minted client_id, but minting
      // stays admin-only via POST /oauth/client.
      v1.use('/oauth/connector-info', authMiddleware('user'));
      // DELETE/PUT/PATCH on an app (delete, rename, re-domain) and POST on the
      // apps collection (deploy a new app) are destructive/mutating and must
      // not be reachable with a read-only token. DELETE/PUT/PATCH used to fall
      // through to the readonly guard below and rely on `canAccess` alone —
      // which was inert for API keys only because a key's userId was its own
      // id and therefore owned nothing. Now that a key resolves to its owner,
      // that accident no longer contains it, so the tier is stated explicitly.
      // Method-scoped: GET /apps/:name (and GET /apps) must stay readable at
      // `readonly`.
      v1.use('/apps/*', authMiddlewareForMethods(['DELETE', 'PUT', 'PATCH', 'POST'], 'user'));
      v1.use('/apps/*', authMiddleware('readonly'));
      // `/apps/*` above also matches `/apps`, so GET keeps its readonly floor.
      // Registering a server-side folder is an operator action: at `user` it
      // reads other tenants' source and takes over folder-dropped app names.
      v1.use('/apps', authMiddlewareForMethods(['POST'], 'admin'));
      v1.use('/usage', authMiddleware('readonly'));
      v1.use('/limits', authMiddleware('readonly'));
      v1.use('/logs/*', authMiddleware('readonly'));
      v1.use('/deploys/*', authMiddleware('readonly'));
      v1.use('/deploys', authMiddleware('readonly'));
      // Renewal triggers a platform-wide ACME pass (Let's Encrypt rate-limit
      // risk) — admin-only. Register before the general /certs/* guard.
      v1.use('/certs/renew', authMiddleware('admin'));
      v1.use('/certs/*', authMiddleware('readonly'));
      v1.use('/secrets/*', authMiddleware('user'));
      // Database panel reads (DROP-120) — 'user' floor so a `readonly` token
      // is rejected by this middleware before the route's own
      // interactiveSessionOnly guard ever runs; the route guard alone is not
      // enough since it only distinguishes session vs API key, not role.
      v1.use('/db/*', authMiddleware('user'));
      // Extension catalog (DROP-151 Phase 1) — read-only, so 'readonly' is
      // enough. Load-bearing: setupRoutes has NO default-deny, so without this
      // line a new top-level path is anonymous even on an auth-enabled box.
      //
      // The `/*` form is deliberate and covers BOTH `/extensions` and
      // `/extensions/<sub>` — verified empirically against this tree's Hono
      // with the real nesting (`app.route('/api/v1', v1)` →
      // `v1.route('/extensions', …)`). A bare `v1.use('/extensions', …)`
      // alongside it is NOT harmless: it does not match the sub-path at all,
      // and on the collection path both middlewares run, so every catalog
      // request would pay two full auth passes (two JWT verifies, two user
      // lookups, two `apiKey.lastUsed` writes). One line, the `/*` one.
      //
      // Testing this on a flat Hono app gives the opposite answer — matching
      // depends on the `route()` nesting, so check it the way it is mounted.
      v1.use('/extensions/*', authMiddleware('readonly'));
      v1.use('/webhooks/*', authMiddleware('admin'));
      v1.use('/git/deploy', authMiddleware('user'));
      v1.use('/git/redeploy/*', authMiddleware('user'));
      v1.use('/git/tokens', authMiddleware('user'));
      // Before the /git/tokens/* line, so a non-admin is refused here first.
      // Both match the owner route and the floor reported is the strictest;
      // the cost is one extra token verification on that one admin route.
      v1.use('/git/tokens/:id/owner', authMiddleware('admin'));
      v1.use('/git/tokens/*', authMiddleware('user'));
      v1.use('/admin/*', authMiddleware('admin'));
    }

    // A worker takes no new share or guest invite (#448): refused before a quota
    // is charged, a guest created or a mail sent. Revoking and disabling stay open.
    if (this.listenConfig.role === 'worker') {
      const noSharing: MiddlewareHandler = async (c, next) => {
        if (c.req.method === 'POST') throw new NotSupportedOnWorkerError('access');
        await next();
      };
      v1.use('/apps/:name/share', noSharing);
      v1.use('/apps/:name/share/:userId', noSharing);
      v1.use('/apps/:name/share/guests/:guestId', noSharing);
    }

    // Mount all routes (auth middleware applied above when enabled)
    v1.route('/apps', appsRoutes);
    v1.route('/usage', usageRoutes);
    v1.route('/limits', limitsRoutes);
    v1.route('/logs', logsRoutes);
    v1.route('/certs', certsRoutes);
    v1.route('/deploys', deploysRoutes);
    v1.route('/secrets', secretsRoutes);
    v1.route('/db', dbRoutes);
    v1.route('/extensions', extensionsRoutes);
    v1.route('/webhooks', webhooksRoutes);
    v1.route('/git', gitDeployRoutes);
    v1.route('/admin', adminRoutes);
    v1.route('/oauth', oauthRoutes);
    // Caddy's forward_auth target for tenant MCP endpoints (Step 11). NOT
    // behind authMiddleware on purpose: it authenticates an app-audienced
    // bearer itself and must reject every other credential class, which a
    // general auth gate would instead admit.
    v1.route('/mcp-gateway', mcpGatewayRoutes);
    v1.route('/app-access', appAccessRoutes);

    // Hosted MCP endpoint (PRD-040): stateless Streamable HTTP, POST only.
    // GET/DELETE have no meaning in stateless mode (no sessions/streams) —
    // answered with a JSON-RPC-shaped 405 rather than falling through to the
    // generic 404 handler.
    v1.post('/mcp', handleMcpRequest);
    v1.get('/mcp', methodNotAllowed);
    v1.delete('/mcp', methodNotAllowed);

    // OAuth 2.1 discovery metadata (PRD-041) — RFC 8414/9728 mandate these at
    // fixed ROOT paths (not under /api/v1), so they're mounted directly on
    // the app, before /api/v1. Public (no auth, no /api/* rate limiter — the
    // OAuth-specific bucket above only covers /api/v1/oauth/*), and fail
    // closed with 404 when the OAuth issuer isn't configured.
    const protectedResourceHandler = (c: import('hono').Context) => {
      const publicUrl = getPublicUrl();
      // Phase 5 observability: discovery probes are the fragile part of the
      // claude.ai handshake (resource-scoped vs root path is a known breakage
      // class) — log which path was hit and whether it resolved.
      console.log('[oauth] discovery probe', { path: c.req.path, resolved: Boolean(publicUrl) });
      if (!publicUrl) return c.notFound();
      return c.json(buildProtectedResourceMetadata(publicUrl));
    };
    this.app.get('/.well-known/oauth-protected-resource', protectedResourceHandler);
    this.app.get('/.well-known/oauth-protected-resource/api/v1/mcp', protectedResourceHandler);
    // Newer non-`oauth-`prefixed spelling some MCP clients probe — serve the
    // same doc so discovery can't 404 on either variant.
    this.app.get('/.well-known/protected-resource/api/v1/mcp', protectedResourceHandler);
    this.app.get('/.well-known/oauth-authorization-server', c => {
      const publicUrl = getPublicUrl();
      console.log('[oauth] discovery probe', { path: c.req.path, resolved: Boolean(publicUrl) });
      if (!publicUrl) return c.notFound();
      return c.json(buildAuthServerMetadata(publicUrl));
    });

    // Mount v1 under /api/v1
    this.app.route('/api/v1', v1);

    // Content-type map used by the dashboard's static-asset route below.
    const MIME_TYPES: Record<string, string> = {
      '.js': 'application/javascript',
      '.mjs': 'application/javascript',
      '.css': 'text/css',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.ico': 'image/x-icon',
      '.json': 'application/json',
      '.map': 'application/json',
      '.woff': 'font/woff',
      '.woff2': 'font/woff2',
      '.ttf': 'font/ttf',
    };

    /**
     * Icon files served at BOTH the platform root and under /dashboard, from
     * the dashboard bundle's public/ directory in both cases (DROP-139: the
     * marketing site — and its own copy of these files — moved to a separate
     * repo/app, so the dashboard build is now the only source).
     *
     * `drop.svg` is the source of truth for the mark; the rasters exist because
     * many icon consumers request `/favicon.ico` directly from the origin,
     * regardless of the `<link rel="icon">` tag, and many of them do not
     * render SVG. Regenerate with `node scripts/generate-favicons.js` if the
     * mark changes — nothing rebuilds them automatically.
     */
    const ICON_FILES: Record<string, string> = {
      'drop.svg': 'image/svg+xml',
      'favicon.ico': 'image/x-icon',
      'favicon-32.png': 'image/png',
      'apple-touch-icon.png': 'image/png',
    };

    // Dashboard static files
    // Prefer built dashboard (dist/dashboard) over source (src/dashboard),
    // unless a test/caller overrides the resolved path directly.
    const distDashboardPath = path.join(__dirname, '..', '..', 'dist', 'dashboard');
    const srcDashboardPath = path.join(__dirname, '..', 'dashboard');
    const dashboardPath =
      this.config.dashboardPath ??
      (fs.existsSync(path.join(distDashboardPath, 'index.html'))
        ? distDashboardPath
        : srcDashboardPath);
    const dashboardIndexPath = path.join(dashboardPath, 'index.html');
    const dashboardExists = fs.existsSync(dashboardIndexPath);

    console.log('[Dashboard] Path:', dashboardPath);
    console.log('[Dashboard] Index exists:', dashboardExists);

    if (dashboardExists) {
      const readIndexHtml = (): Promise<string> => fsp.readFile(dashboardIndexPath, 'utf-8');

      // Serve static assets. Vite emits content-hashed filenames under
      // /assets, so they can be cached immutably.
      this.app.get('/dashboard/assets/*', async c => {
        const assetPath = c.req.path.replace('/dashboard/', '');
        const filePath = path.join(dashboardPath, assetPath);
        // Containment: never serve outside the dashboard directory.
        // isPathWithin realpaths both sides, so a symlink/junction planted
        // under the dashboard dir can't escape it either (plain lexical
        // path.relative would miss that).
        if (!(await isPathWithin(dashboardPath, filePath))) {
          return c.notFound();
        }
        try {
          const content = await fsp.readFile(filePath);
          const contentType = MIME_TYPES[path.extname(filePath)] || 'application/octet-stream';
          return c.body(content, 200, {
            'Content-Type': contentType,
            'Cache-Control': 'public, max-age=31536000, immutable',
          });
        } catch {
          return c.notFound();
        }
      });

      // Serve favicons (see the ICON_FILES comment above for why raster
      // fallbacks exist).
      for (const [file, contentType] of Object.entries(ICON_FILES)) {
        this.app.get(`/dashboard/${file}`, async c => {
          try {
            const content = await fsp.readFile(path.join(dashboardPath, file));
            return c.body(content, 200, {
              'Content-Type': contentType,
              'Cache-Control': 'public, max-age=86400',
            });
          } catch {
            return c.notFound();
          }
        });
      }

      // SPA fallback — index.html must never be cached, or clients get a stale
      // shell pointing at old asset hashes after a deploy.
      const serveIndex = async (c: import('hono').Context) => {
        const html = await readIndexHtml();
        c.header('Cache-Control', 'no-cache');
        return c.html(html);
      };

      this.app.get('/dashboard', serveIndex);

      // Moved public URLs (DROP-070, re-pointed by DROP-139): /docs and
      // /reference used to live under /dashboard, then moved to the
      // platform's own root, and now live on the public drop-site app —
      // the platform no longer serves either. Permanently redirect inbound
      // links and search-index entries to their new home. MUST be
      // registered immediately above the /dashboard/* fallback below — that
      // wildcard would otherwise match these two paths first and serve the
      // dashboard SPA shell instead of redirecting.
      this.app.get('/dashboard/docs', c => c.redirect('https://dropkit.sh/docs', 301));
      this.app.get('/dashboard/reference', c => c.redirect('https://dropkit.sh/docs/api', 301));

      this.app.get('/dashboard/*', async c => {
        if (!c.req.path.includes('/assets/') && !c.req.path.endsWith('.svg')) {
          return serveIndex(c);
        }
        return c.notFound();
      });
    }

    // Root icon routes (DROP-139). The marketing site used to serve these at
    // the platform root; it now lives in its own repo/app at dropkit.sh, so
    // the platform no longer builds or serves it. Browsers and link-preview
    // crawlers request `/favicon.ico` etc. from the origin regardless of
    // which app is mounted at `/` — see the ICON_FILES comment above — so
    // these stay registered at the root, reading from the dashboard bundle
    // (dashboardPath) instead of the now-gone site bundle.
    for (const [file, contentType] of Object.entries(ICON_FILES)) {
      this.app.get(`/${file}`, async c => {
        try {
          const content = await fsp.readFile(path.join(dashboardPath, file));
          return c.body(content, 200, {
            'Content-Type': contentType,
            'Cache-Control': 'public, max-age=86400',
          });
        } catch {
          return c.notFound();
        }
      });
    }

    // Root (DROP-139): the marketing site, docs and API reference are no
    // longer built or served by the platform — they live at dropkit.sh,
    // served by their own drop-site app. A self-hosted install has nothing
    // of its own to show at `/`, so redirect straight to the dashboard
    // rather than 404ing or serving the old API-info JSON blob.
    this.app.get('/', c => c.redirect('/dashboard', 301));
  }

  private setupErrorHandling(): void {
    // Handle HTTP errors
    this.app.onError((err, c) => {
      console.error('API Error:', err);

      if (err instanceof HttpError) {
        // HttpErrors carry deliberate, client-safe messages.
        return c.json(
          error(err.code, err.message),
          err.statusCode as 400 | 401 | 403 | 404 | 409 | 500
        );
      }

      // Thrown by the config store and the platform, so not an HttpError.
      const refused = platformRefusalResponse(c, err);
      if (refused) return refused;

      // Unexpected error: the real message/stack is logged above. Return a
      // generic message so internal details (filesystem paths, DB/driver
      // errors, stack text) never leak to API clients.
      return c.json(error(ErrorCodes.INTERNAL_ERROR, 'Internal server error'), 500);
    });

    // Handle 404
    this.app.notFound(c => {
      console.log('[404] Route not found:', c.req.path);
      return c.json(error(ErrorCodes.NOT_FOUND, `Route not found: ${c.req.path}`), 404);
    });
  }

  async start(): Promise<void> {
    // Ensure initialized
    if (!this.app.routes.length) {
      await this.initialize();
    }

    const hosts = this.listenConfig.role === 'worker' ? this.listenConfig.loopbackHosts : this.listenConfig.hosts;
    if (hosts.length === 0) {
      // Never widen to a default here: the constructor already supplied one,
      // so an empty list is a caller bug, and every-interface is the unsafe guess.
      throw new Error('API server has no address to listen on');
    }
    // A worker's fatal list must stay loopback-only: an address that slipped in
    // here would be bound outside the private listener, with no gate, no peer
    // check and no retry. That is a programming error, not an operator setting.
    const strays = this.listenConfig.role === 'worker' ? hosts.filter(h => !isLoopbackHost(h)) : [];
    if (strays.length > 0) {
      throw new Error(`A worker's loopbackHosts must be loopback addresses, got: ${strays.join(', ')}`);
    }
    // One listener per address, opened in order. A bind failure (the port is
    // taken, the address is not on this host) rejects start() and closes the
    // listeners already open, so the platform never runs on part of the list.
    try {
      for (const host of hosts) {
        this.servers.push(await this.listen(host, this.fatalListenOptions));
      }
    } catch (err) {
      // A failed start is final for the private door: once stopped it stays shut,
      // even if start() is called again and succeeds.
      this.privateListener?.stop();
      this.closeListeners();
      throw err;
    }
    // Loopback is up, so the private door may now be evaluated. It is not
    // evaluated here: the platform calls `reevaluate()` once its ops are wired,
    // so the door cannot open before the routes behind it can answer.
    this.privateListener?.arm();
    if (this.config.enableAuth) {
      console.log('Authentication: ENABLED');
    } else {
      console.log('Authentication: DISABLED (set NODE_ENV=production to enable)');
    }
  }

  /**
   * Open one listener. A `full` one serves the whole app. A `worker-loopback`
   * one does too, but only to a local caller. A `private` one answers
   * only the private surface (the rest never reaches the app), whatever else
   * is configured; `onConnection` sees each accepted socket before a byte is read
   * from it.
   */
  private listen(host: string, options: ListenOptions): Promise<ReturnType<typeof serve>> {
    return new Promise((resolve, reject) => {
      const server = serve(
        {
          fetch: this.fetchFor(options),
          port: this.config.port,
          hostname: host,
        },
        info => {
          server.off('error', onError);
          console.log(`API server running on http://${info.address}:${info.port}`);
          resolve(server);
        }
      );
      if (options.kind === 'private') server.on('connection', options.onConnection);
      const onError = (err: Error): void => {
        server.close();
        reject(new Error(`API server could not listen on ${host}:${this.config.port}: ${err.message}`, { cause: err }));
      };
      server.once('error', onError);
    });
  }

  /** The app's fetch behind the door of this kind of listener. */
  private fetchFor(options: ListenOptions): Hono['fetch'] {
    if (options.kind === 'private') return createPrivateFetch(this.app.fetch, options.refusals);
    if (options.kind === 'worker-loopback') return createWorkerLoopbackFetch(this.app.fetch, options.refusals);
    return this.app.fetch;
  }

  /** The address of every open fatal listener (all of a standalone node's, a worker's loopback ones), in listing order. */
  listenAddresses(): AddressInfo[] {
    return this.servers.map(s => s.address()).filter((a): a is AddressInfo => a !== null && typeof a === 'object');
  }

  private closeListeners(): void {
    for (const server of this.servers) {
      server.close();
    }
    this.servers = [];
  }

  /**
   * Re-run the worker gate and open or close the private listener to match.
   * A no-op on a standalone node, and until `start()` has bound loopback.
   * Never rejects.
   */
  async reevaluate(): Promise<void> {
    await this.privateListener?.reevaluate();
  }

  /** The private listener's state; null on a standalone node, which has none. */
  getPrivateListenerStatus(): PrivateListenerStatus | null {
    return this.privateListener?.status() ?? null;
  }

  /** What each restricted door has turned away since boot, keyed by door; empty on a standalone node. */
  getRefusalCounts(): Partial<Record<NodeDoor, NodeDoorRefusals>> {
    return Object.fromEntries(Object.entries(this.refusalLogs).map(([door, log]) => [door, log.counts()]));
  }

  async stop(): Promise<void> {
    closeAuditLog();
    this.privateListener?.stop();
    this.closeListeners();
  }

  getApp(): Hono {
    return this.app;
  }
}

// Factory function
export function createApiServer(config: ApiServerConfig): ApiServer {
  return new ApiServer(config);
}
