/**
 * Apps Routes
 *
 * CRUD and management endpoints for applications.
 */

import { Hono, type Context } from 'hono';
import * as path from 'path';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { success, error, ErrorCodes, AppDto, CreateAppDto } from '../types';
import { NotFoundError, ValidationError } from '../middleware/error';
import { AuthContext, listUsers, getUserById, owedKeyRevocations } from '../middleware/auth';
import { revokeAppProvisionKey } from '../middleware/provision-key';
import { canAccess, interactiveSessionOnly } from '../access';
import { isValidAppName, validateAppName } from '../middleware/validate';
import { getAppRuntime } from '../../managers/runtime';
import {
  getPlatformOps,
  AppInProgressError,
  AppNeedsConfigError,
  AppSuspendedError,
  needsConfigAction,
  needsConfigDetail,
  StaleDependenciesError,
  type AttachableServiceId,
} from '../platform-ops';
import { getSuspensionStore } from '../../managers/suspension';
import { refusalForApp, hasUnreadableConfig } from '../../core/suspension-policy';
import { NotSupportedOnWorkerError } from '../../core/worker-state';
import { getSecretManager } from '../../managers/secret';
import { getDeployTracker } from '../../managers/deploy-tracker';
import { migrateAppRuntime } from '../../managers/runtime/runtime-migrator';
import { hasEnoughDisk, getMinFreeDiskMb } from '../../utils/disk';
import { getStateManager, AppState } from '../../managers/app/state-manager';
import {
  getAppConfigService,
  getAppConfigServiceOrNull,
} from '../../managers/app/app-config';
import { getDatabaseProvisioner } from '../../managers/database';
import { getRedisProvisioner } from '../../managers/redis';
import { getRouterService } from '../../core/router';
import { logActivityFor } from '../../managers/activity';
import { NoRollbackSnapshotError, NOT_RESTORED } from '../../managers/rollback';
import type { RollbackSnapshotMeta } from '../../managers/rollback';
import {
  getAppsDirectory,
  getDomainSuffix,
  getTempDirectory,
  getUploadMaxBytes,
  getPublicUrl,
} from '../runtime-config';
import { isPathWithin } from '../../utils/paths';
import { setCustomDomain, customDomainStatus, assertCustomDomainAllowed } from '../custom-domain';
import { isReservedHost } from '../../utils/reserved-hosts';
import { computeAppUrl } from '../../utils/app-url';
import { eventBus } from '../../core/event-bus';
import {
  getUploadDeployService,
  ArchiveRejectedError,
  UploadValidationError,
  UploadNotFoundError,
  UploadConflictError,
  InsufficientDiskSpaceError,
  createSourceArchive,
  EmptySourceError,
} from '../../core/upload-deploy';
import {
  describeAccessGateRefusal,
  ACCESS_GATE_ENFORCEMENT_AVAILABLE,
  gateEnforced,
} from '../../managers/guardrail/access-gate';
import { DeployRefusedError } from '../../managers/guardrail/deploy-breaker';
import { redeployFor } from '../redeploy-for';
import { QuotaExceededError } from '../../managers/guardrail/principal-quota';
import { pruneOwnerDumpsToFit, predeleteMaxBytes } from '../../managers/guardrail/detach-limits';
import { runUploadPreflight } from '../upload-preflight';
import type { RedeployRefusal, RedeployRefusalCode } from '../platform-ops';
import { appSuspendedResponse } from './suspension-response';
import type { RuntimeType } from '../../managers/runtime/app-runtime.types';
import {
  MAX_ACCESS_ALLOW_ENTRIES,
  MAX_USER_ID_LENGTH,
  requireAuthForAccessRoutes,
} from './access-limits';
import shareRoutes from './apps.share';

const apps = new Hono();

// Defense-in-depth: reject a malformed :name param before any handler runs.
// The security-critical paths already 404 on a non-existent, access-checked
// app, but this stops a bad name from reaching downstream path/SQL
// construction. Registered before the routes so it runs first; both patterns
// are needed to cover the bare `/:name` and its sub-routes (`/:name/start`…).
apps.use('/:name', validateAppName());
apps.use('/:name/*', validateAppName());

/**
 * Fields a client may set via PUT /apps/:name. Deliberately excludes
 * userId (ownership takeover), path (escape the webapps dir), and
 * port/status/pid/name/type (platform-managed invariants). Status changes
 * go through the start/stop/restart endpoints; domains through /domain.
 */
const UPDATABLE_APP_FIELDS = ['framework', 'customDomain'] as const;

function pickUpdatableFields(body: Record<string, unknown>): Partial<AppState> {
  const updates: Partial<AppState> = {};
  for (const field of UPDATABLE_APP_FIELDS) {
    if (body[field] !== undefined) {
      if (field === 'customDomain') {
        // Same rules as `PUT /:name/domain` and the MCP tool (#302): one rule
        // set behind every door. Unvalidated, the value once reached
        // `computeAppUrl`, where a string WHATWG URL rejects threw inside
        // anything building an app URL. '' clears the domain.
        const value = body[field];
        if (value !== '' && typeof value !== 'string') {
          throw new ValidationError('Invalid domain format');
        }
        if (value !== '') assertCustomDomainAllowed(value as string);
      }
      (updates as Record<string, unknown>)[field] = body[field];
    }
  }
  return updates;
}

// Cache userId → username mapping
function resolveUsername(userId?: string): string | undefined {
  if (!userId) return undefined;
  try {
    const users = listUsers();
    return users.find(u => u.id === userId)?.username;
  } catch {
    return undefined;
  }
}

/**
 * Whether a monorepo group is git-redeployable: its hidden container entry
 * (`isGroupContainer`, tagged with the group name) carries a `gitSource`.
 * Folder-dropped groups have a container tag but no gitSource — not
 * redeployable — and standalone apps have no group at all. Surfaced on child
 * DTOs as `groupGitBacked` so the dashboard can offer "Redeploy group".
 */
function isGroupGitBacked(group: string): boolean {
  try {
    return getStateManager()
      .getAllApps()
      .some(a => a.isGroupContainer && a.group === group && !!a.gitSource);
  } catch {
    // State manager not initialised (e.g. isolated route tests) — treat as not git-backed.
    return false;
  }
}

/**
 * Strip userinfo from a git repoUrl before it reaches the DTO — a user may
 * have pasted `https://user:pat@github.com/...`, which would otherwise echo
 * the credential straight back out to anyone who can read the app. Left
 * untouched if it doesn't parse as a URL at all.
 */
function sanitizeRepoUrl(repoUrl: string): string {
  try {
    const u = new URL(repoUrl);
    // An opaque-path URL (`javascript:...`) parses fine and its username /
    // password setters are silent no-ops, so `toString()` would hand the
    // dashboard the original string — which it renders as an <a href>. No
    // write path can currently store one (isValidGitHubUrl gates the only
    // setter), so this is a floor under a new sanitizer, not a live XSS fix.
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return repoUrl;
  }
}

/**
 * The suspension as the wire shows it, from the one resolver (the app's own
 * record, or its monorepo group's: `via` names the other app). Everyone learns
 * THAT the app cannot be started (and, for a real record, since when); who and
 * why is for admins. A store that is unreadable or not loaded refuses every app,
 * and only an admin is told that is the cause: anyone else just sees a
 * suspension, and no detail of the platform's own state. A config that could not
 * be loaded is about this app, so everyone is told that.
 */
function suspendedDto(appName: string, isAdmin: boolean): AppDto['suspended'] {
  const verdict = refusalForApp(appName);
  if (!verdict) return undefined;
  if (verdict.reason === 'config-unreadable') return { kind: verdict.reason };
  if (verdict.reason !== 'record') return isAdmin ? { kind: verdict.reason } : { kind: 'record' };
  const via = verdict.via !== undefined ? { via: verdict.via } : {};
  const record = getSuspensionStore().get(verdict.via ?? appName);
  if (!record) return { kind: 'record', ...via };
  return isAdmin
    ? { kind: 'record', ...via, at: record.at, by: record.by, reason: record.reason }
    : { kind: 'record', ...via, at: record.at };
}

/** The refusal a start of this app would meet, for a route that must refuse BEFORE it changes anything. */
function suspensionRefusal(appName: string): AppSuspendedError | null {
  const verdict = refusalForApp(appName);
  return verdict ? new AppSuspendedError(appName, verdict.reason, verdict.via) : null;
}

/**
 * The 409 of an app whose config could not be loaded, or null. For the routes that
 * would otherwise answer as if it had no rule.
 */
function unloadedConfigResponse(c: Context, appName: string) {
  return hasUnreadableConfig(appName)
    ? appSuspendedResponse(c, new AppSuspendedError(appName, 'config-unreadable'))
    : null;
}

// Helper to convert AppState to AppDto (role-aware)
function toAppDto(app: AppState, isAdmin = false): AppDto {
  return {
    name: app.name,
    type: app.type,
    status: app.status,
    port: app.port,
    pid: isAdmin ? app.pid : undefined,
    path: isAdmin ? app.path : (undefined as unknown as string),
    framework: app.framework,
    hostname: app.hostname,
    url: computeAppUrl(app),
    createdAt: app.createdAt,
    updatedAt: app.updatedAt,
    lastDeployedAt: app.lastDeployedAt,
    buildDuration: app.buildDuration,
    error: app.error,
    missingSecrets: app.missingSecrets,
    // Keep the FIELD present for non-admins — the dashboard's upload
    // pre-flight reads gitSource to refuse a git-backed target — but narrow
    // its contents: repoUrl may carry pasted userinfo credentials, and
    // tokenId is a correlation handle gated on isAdmin like pid/path above.
    gitSource: app.gitSource
      ? {
          ...app.gitSource,
          repoUrl: sanitizeRepoUrl(app.gitSource.repoUrl),
          tokenId: isAdmin ? app.gitSource.tokenId : undefined,
          tokenGrantedBy: isAdmin ? app.gitSource.tokenGrantedBy : undefined,
          tokenGrantedFor: isAdmin ? app.gitSource.tokenGrantedFor : undefined,
        }
      : app.gitSource,
    userId: app.userId,
    ownerName: isAdmin ? resolveUsername(app.userId) : undefined,
    customDomain: app.customDomain,
    group: app.group,
    // Emitted as `true` only for a group child whose container is git-backed;
    // omitted otherwise (standalone apps redeploy via their own gitSource, and
    // folder-dropped groups aren't git-redeployable at all).
    groupGitBacked:
      !app.gitSource && app.group && isGroupGitBacked(app.group) ? true : undefined,
    mcp: mcpDtoFor(app),
    suspended: suspendedDto(app.name, isAdmin),
  };
}

/**
 * The app's MCP endpoint for the DTO (Step 11), as a DROP-composed absolute URL
 * plus the flag the UI needs to say "public".
 *
 * `auth` is carried explicitly rather than left implicit at 'none' so the UI
 * cannot render an endpoint without also being able to render what guards it —
 * and so PR 2 adding a second value is a compile-visible change here.
 */
function mcpDtoFor(app: AppState): AppDto['mcp'] {
  try {
    const mcp = getAppConfigService().getConfig(app.name)?.mcp;
    if (!mcp) return undefined;
    const base = computeAppUrl(app);
    if (!base) return undefined;
    return { url: `${base}${mcp.path}`, auth: mcp.auth };
  } catch {
    // Config service not initialised (isolated route tests).
    return undefined;
  }
}

/** Thrown by the byte-counting transform the moment the cap is crossed. */
class UploadTooLargeError extends Error {
  constructor(public readonly maxBytes: number) {
    super(`Upload exceeds maximum of ${maxBytes} bytes`);
    this.name = 'UploadTooLargeError';
  }
}

/**
 * Counts bytes as they stream through and aborts (destroying the pipeline)
 * the moment the cumulative count exceeds maxBytes — never buffers the whole
 * body and never trusts the Content-Length header.
 */
function createByteLimiter(maxBytes: number): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      if (total > maxBytes) {
        callback(new UploadTooLargeError(maxBytes));
        return;
      }
      callback(null, chunk);
    },
  });
}

/** Get effective app limit for a user (per-user override > global default) */
function getAppLimit(userId?: string): number {
  const globalMax = parseInt(process.env.DROP_MAX_APPS_PER_USER || '5', 10);
  if (!userId) return globalMax;
  try {
    const user = getUserById(userId) as any;
    if (user?.maxApps && user.maxApps > 0) return user.maxApps;
  } catch {
    // User lookup failed — fall back to the global limit
  }
  return globalMax;
}

// GET /apps - List applications (filtered by user unless admin)
apps.get('/', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const stateManager = getStateManager();
  const allApps = stateManager.getAllApps();

  // Filter by ownership. Monorepo container entries are internal bookkeeping
  // (they carry the repo's gitSource for webhook matching, never run anything)
  // — hide them; the group is represented by its child apps' `group` tag.
  let filtered = allApps.filter(app => !app.isGroupContainer && canAccess(auth, app));

  // Apply query param filters
  const status = c.req.query('status');
  const type = c.req.query('type');

  if (status) {
    filtered = filtered.filter(app => app.status === status);
  }

  if (type) {
    filtered = filtered.filter(app => app.type === type);
  }

  const isAdmin = auth?.role === 'admin';

  // Batch-fetch live stats from the runtime (best-effort; no-op on failure).
  // Joined by name so the list stays fast even if the runtime is unavailable.
  const statsMap: Map<string, { memory: number; cpu: number; uptime: number }> = new Map();
  try {
    const pm = getAppRuntime();
    const allStatus = await pm.getAllStatus();
    for (const s of allStatus) {
      statsMap.set(s.name, { memory: s.memory, cpu: s.cpu, uptime: s.uptime });
    }
  } catch {
    // Runtime not yet ready — skip stats
  }

  return c.json(
    success(
      filtered.map(a => {
        const dto = toAppDto(a, isAdmin);
        const stats = statsMap.get(a.name);
        // A zero here can mean "measurement failed", not "idle": the docker
        // adapter degrades to {cpu:0, memory:0} whenever the stats call throws.
        // Memory is the discriminator — a running container is never
        // legitimately at 0 bytes, whereas an idle app really can sit at 0.0%
        // CPU, so a positive memory reading is what marks the whole sample as
        // real. Without one, omit the fields entirely and let the dashboard
        // hide its "Avg CPU" card rather than publish a fabricated 0.0%.
        if (stats && a.status === 'running' && stats.memory > 0) {
          dto.memory = stats.memory;
          dto.cpu = stats.cpu;
          dto.uptime = stats.uptime;
        }
        return dto;
      }),
      { total: filtered.length }
    )
  );
});

// GET /apps/:name - Get application by name
apps.get('/:name', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const stateManager = getStateManager();
  const app = stateManager.getApp(name);

  if (!app || !canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }

  const isAdmin = auth?.role === 'admin';
  const isOwner = !auth || auth.userId === app.userId || isAdmin;

  // Augment with live runtime stats (memory, cpu, restarts)
  const pm = getAppRuntime();
  try {
    const procInfo = await pm.getStatus(name);
    if (procInfo) {
      // NOTE: deliberately NOT gated on `memory > 0` the way the list route
      // above is. That guard is safe there because the fleet-average card is
      // the confirmed bug and the reading is docker-only in practice; here it
      // would change PM2 behaviour too, and PM2 reports a legitimate zero for a
      // live process whose monit has not sampled yet (pm2-client.ts: `proc.monit
      // || {}` then `monit.memory || 0`). Gating here would blank the Metrics
      // tab on a healthy pm2 app — a regression on the isolation mode that
      // never had the bug.
      return c.json(
        success({
          ...toAppDto(app, isAdmin),
          pid: isAdmin ? (procInfo.pid ?? app.pid) : undefined,
          memory: isOwner ? procInfo.memory : undefined,
          cpu: isOwner ? procInfo.cpu : undefined,
          uptime: isOwner ? procInfo.uptime : undefined,
          restarts: procInfo.restarts,
        })
      );
    }
  } catch {
    // Runtime info not available — return state-only data
  }

  return c.json(success(toAppDto(app, isAdmin)));
});

// POST /apps - Deploy a new application
//
// Registers a folder ALREADY ON THE SERVER, so it is admin-only (floor set in
// server.ts). At `user` a caller could register any other tenant's app folder
// under a new name and read it back through GET /apps/:name/source, or take over
// a folder-dropped app's name. Tenants deploy by upload or git instead. The
// non-admin branches below are only reachable with auth disabled.
apps.post('/', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const body = await c.req.json<CreateAppDto>();

  if (!body.path) {
    throw new ValidationError('Path is required');
  }

  // Validate path exists and is a directory
  try {
    const stats = await fs.stat(body.path);
    if (!stats.isDirectory()) {
      throw new ValidationError('Path must be a directory');
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ValidationError(`Path does not exist: ${body.path}`);
    }
    throw err;
  }

  // Containment: the deploy path must live inside the webapps directory.
  // Admins (e.g. local CLI) are exempt — they are trusted to register paths
  // from anywhere on the host (e.g. `drop deploy ./my-app`).
  const isAdmin = auth?.role === 'admin';
  if (!isAdmin && !(await isPathWithin(getAppsDirectory(), body.path))) {
    throw new ValidationError('Path must be inside the webapps directory');
  }

  const appName = body.name || path.basename(body.path);

  // Validate the name before it becomes a state-manager key, a filesystem
  // path, and a PM2 process name. Every other write path (git-deploy, secrets)
  // validates; this one did not, letting a caller register an app keyed by an
  // arbitrary string (control chars, whitespace, shell/path metacharacters).
  if (!isValidAppName(appName)) {
    throw new ValidationError(
      'Invalid app name: must be 1-64 alphanumeric characters, hyphens, or underscores'
    );
  }

  // Every app gets a computed default hostname `<name>.<domainSuffix>` whether
  // or not it declares custom `domains` — handleConfigureRoute routes that
  // hostname unconditionally. Refuse a name that would collide with the
  // platform's own host (or the apex) here, at creation, rather than letting
  // the app register successfully and then silently fail to get a route.
  if (isReservedHost(`${appName}.${getDomainSuffix()}`, getPublicUrl(), getDomainSuffix())) {
    throw new ValidationError(
      `Invalid app name: '${appName}' is reserved by the platform`
    );
  }

  // Check if app already exists
  const stateManager = getStateManager();
  if (stateManager.hasApp(appName)) {
    return c.json(error(ErrorCodes.CONFLICT, `Application '${appName}' already exists`), 409);
  }

  // Disk watermark: reject new deploys when the filesystem is dangerously full.
  // MIN_FREE_MB is a hard floor regardless of per-app limits.
  const { ok: hasDiskSpace, freeMb } = await hasEnoughDisk(body.path);
  if (!hasDiskSpace) {
    return c.json(
      error(
        ErrorCodes.INTERNAL_ERROR,
        `Insufficient disk space (${Math.round(freeMb)} MB free, need ${getMinFreeDiskMb()} MB)`
      ),
      507 as any
    );
  }

  // Check per-user app limit
  if (auth?.userId && auth.role !== 'admin') {
    const maxApps = getAppLimit(auth.userId);
    if (maxApps > 0) {
      const userApps = stateManager.getAllApps().filter(a => a.userId === auth.userId);
      if (userApps.length >= maxApps) {
        return c.json(
          error(
            ErrorCodes.RATE_LIMITED,
            `App limit reached (${maxApps}). Delete an app or contact admin.`
          ),
          429
        );
      }
    }
  }

  // Register the app (it will be detected and built by the platform)
  const app = await stateManager.registerApp(appName, body.path);

  // Set owner
  if (auth?.userId) {
    await stateManager.updateApp(appName, { userId: auth.userId });
  }

  await logActivityFor(auth, {
    action: 'deploy',
    appName,
  });
  return c.json(success(toAppDto({ ...app, userId: auth?.userId }, auth?.role === 'admin')), 201);
});

// GET /apps/:name/source - Download the app's SOURCE as a gzipped tarball
// (#315), in the shape POST /apps/:name/source accepts back. What is left out,
// and why links are never followed, is in core/upload-deploy/source-archive.ts.
//
// auth('user') and the upload rate-limit bucket both come from the
// `/apps/*/source` registrations in server.ts, which cover every method. Three
// refusals on top of ownership:
//  - no auth context: on an auth-disabled box canAccess() admits everyone, and
//    a source tree can hold credentials (.env), so this fails closed the way
//    the database panel's reads do;
//  - an agent credential: its scopes grant deploy and read verbs over an app,
//    not exporting the whole tree; a person does this;
//  - a non-admin whose app's recorded path is outside the webapps directory
//    (only an admin can register one), or IS that directory.
apps.get('/:name/source', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const app = getStateManager().getApp(name);
  if (!app || !canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }
  if (!auth) {
    return c.json(
      error(ErrorCodes.UNAUTHORIZED, 'Downloading source is unavailable when authentication is disabled.'),
      403
    );
  }
  if (auth.kind === 'agent') {
    return c.json(
      error(ErrorCodes.UNAUTHORIZED, 'Downloading source requires a user session or API key. Agent credentials cannot download source.'),
      403
    );
  }

  const sourcePath = getAppConfigServiceOrNull()?.getConfig(name)?.path || app.path;
  if (auth.role !== 'admin') {
    const appsDir = getAppsDirectory();
    const inside =
      (await isPathWithin(appsDir, sourcePath)) &&
      (await fs.realpath(sourcePath).catch(() => sourcePath)) !==
        (await fs.realpath(appsDir).catch(() => appsDir));
    if (!inside) {
      throw new NotFoundError(`Application '${name}' has no downloadable source`);
    }
  }

  let archive: Readable;
  try {
    archive = await createSourceArchive(name, sourcePath);
  } catch (err) {
    if (err instanceof EmptySourceError || (err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new NotFoundError(`Application '${name}' has no downloadable source`);
    }
    throw err;
  }

  await logActivityFor(auth, { action: 'source-download', appName: name });
  return new Response(Readable.toWeb(archive) as unknown as ReadableStream, {
    status: 200,
    headers: {
      'Content-Type': 'application/gzip',
      // `name` passed validateAppName: [A-Za-z0-9_-] only, safe in a header.
      'Content-Disposition': `attachment; filename="${name}-source.tar.gz"`,
      'Cache-Control': 'no-store',
    },
  });
});

// POST /apps/:name/source - Deploy (or redeploy) from an uploaded gzipped
// tarball (PRD-039). Never anonymous — auth('user') is wired in server.ts
// even when the general /apps/* guard would allow readonly.
apps.post('/:name/source', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');

  // Shared with the MCP deploy_files tool (PRD-040 §5) — see upload-preflight.ts
  // for the full guard sequence and ordering rationale. Any failure here maps
  // 1:1 onto the exact status/body this route returned before extraction
  // (apps.source.test.ts is the regression gate).
  const preflight = await runUploadPreflight(auth, name);
  if (!preflight.ok) {
    if (preflight.error instanceof AppSuspendedError) return appSuspendedResponse(c, preflight.error);
    throw preflight.error;
  }

  let archivePath: string | undefined;
  try {
    if (!c.req.raw.body) {
      throw new ValidationError('Request body (gzipped tarball) is required');
    }

    const stagingDir = path.join(getTempDirectory(), 'upload-archives');
    await fs.mkdir(stagingDir, { recursive: true });
    archivePath = path.join(stagingDir, `${name}-${Date.now()}.tar.gz`);

    // Stream the raw body straight to disk with an incremental byte cap —
    // never buffered via formData()/arrayBuffer(), never trusting
    // Content-Length (the global body-size middleware is carved out for this
    // exact path in server.ts; this cap is the real enforcement).
    const maxBytes = getUploadMaxBytes();
    // c.req.raw.body is a WHATWG ReadableStream (Fetch API); Readable.fromWeb
    // expects node:stream/web's type, which is structurally identical but a
    // distinct declaration — hence the cast.
    const source = Readable.fromWeb(c.req.raw.body as any);
    const limiter = createByteLimiter(maxBytes);
    const dest = fsSync.createWriteStream(archivePath);

    try {
      await pipeline(source, limiter, dest);
    } catch (err) {
      if (err instanceof UploadTooLargeError) {
        return c.json(
          error(ErrorCodes.VALIDATION_ERROR, `Upload exceeds maximum size of ${maxBytes} bytes`),
          413 as any
        );
      }
      throw err;
    }

    const result = await getUploadDeployService().deploy({
      appName: name,
      archivePath,
      userId: auth?.userId,
      callerIsAdmin: auth?.role === 'admin',
      principalId: auth?.principalId,
      agentCaller: auth?.kind === 'agent',
    });

    await logActivityFor(auth, {
      action: 'upload-deploy',
      appName: name,
    });

    return c.json(
      success({ app: result.app, acceptedAt: result.acceptedAt, isNew: result.isNew }),
      202
    );
  } catch (err) {
    if (err instanceof ArchiveRejectedError) {
      return c.json(
        error(
          ErrorCodes.VALIDATION_ERROR,
          `Archive rejected: ${err.message} (reason: ${err.reason})`
        ),
        400
      );
    }
    if (err instanceof UploadValidationError) {
      return c.json(error(ErrorCodes.VALIDATION_ERROR, err.message), 400);
    }
    if (err instanceof UploadNotFoundError) {
      return c.json(error(ErrorCodes.NOT_FOUND, err.message), 404);
    }
    if (err instanceof AppSuspendedError) {
      return appSuspendedResponse(c, err);
    }
    if (err instanceof UploadConflictError || err instanceof AppInProgressError) {
      return c.json(error(ErrorCodes.CONFLICT, err.message), 409);
    }
    if (err instanceof InsufficientDiskSpaceError) {
      return c.json(error(ErrorCodes.INTERNAL_ERROR, err.message), 507 as any);
    }
    if (err instanceof QuotaExceededError) {
      c.header('Retry-After', String(err.retryAfterSeconds));
      return c.json(error(ErrorCodes.RATE_LIMITED, err.message), 429);
    }
    if (err instanceof DeployRefusedError) {
      // 429 with Retry-After, so a caller backs off on its own rather than
      // hammering a refusal it cannot read.
      c.header('Retry-After', String(err.retryAfterSeconds));
      return c.json(error(ErrorCodes.RATE_LIMITED, err.message), 429);
    }
    // Anything else (validation errors thrown above, unexpected failures)
    // rethrows to the global error handler: HttpErrors map to their own
    // status, everything else becomes a generic 500.
    throw err;
  } finally {
    preflight.release();
    if (archivePath) {
      await fs.rm(archivePath, { force: true }).catch(() => undefined);
    }
  }
});

// PUT /apps/:name - Update application
apps.put('/:name', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const body = (await c.req.json()) as Record<string, unknown>;

  const stateManager = getStateManager();
  const app = stateManager.getApp(name);

  if (!app || !canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }

  // Only allow a strict set of user-editable fields; ignore everything else
  // (userId, path, port, status, pid, ...) to prevent ownership takeover
  // and escape of platform-managed invariants.
  const { customDomain, ...updates } = pickUpdatableFields(body);

  // Through the shared path, which also unroutes a verified domain it replaces.
  if (customDomain !== undefined) await setCustomDomain(name, customDomain);
  const updated = await stateManager.updateApp(name, updates);
  if (!updated) {
    throw new NotFoundError(`Application '${name}' not found`);
  }

  return c.json(success(toAppDto(updated, auth?.role === 'admin')));
});

/**
 * The gate for the one action here that destroys data with no backup: an
 * object-storage bucket and every object in it (#301). Two requirements, both
 * enforced on the server because the dashboard's dialog is only a courtesy:
 *
 *  - an INTERACTIVE session (`interactiveSessionOnly`, i.e. the dashboard):
 *    no API key — the CLI's own included — OAuth token or agent token ever
 *    reaches this, however privileged its role. Destroying a bucket is
 *    dashboard-only; the CLI can delete the app with `--keep-data` instead;
 *  - an explicit `?confirm=<target>` naming what is being destroyed, so a
 *    script or a stray DELETE cannot trigger it by accident.
 *
 * Returns the refusal to send, or null to proceed.
 */
function bucketDestructionRefusal(
  c: Context,
  auth: AuthContext | undefined,
  target: string,
  action: string
): Response | null {
  const gate = interactiveSessionOnly(auth, action);
  if (!gate.ok) {
    return c.json(
      error(
        ErrorCodes.UNAUTHORIZED,
        `${gate.message} Destroying an object-storage bucket can only be done from the dashboard` +
          (action.startsWith('Detaching') ? '.' : ', or pass keepData=true to delete the app and keep the bucket.'),
        { reason: 'dashboard-only' }
      ),
      403
    );
  }
  if (c.req.query('confirm') !== target) {
    return c.json(
      error(
        ErrorCodes.VALIDATION_ERROR,
        `${action} permanently deletes the object-storage bucket and every object in it, with no backup. ` +
          `Repeat the request with ?confirm=${target} to proceed` +
          (action.startsWith('Detaching') ? '.' : ', or pass keepData=true to keep the bucket.'),
        { reason: 'confirmation-required', confirm: target }
      ),
      400
    );
  }
  return null;
}

/** The delete cannot be proven safe: the object-storage allocation store is unreadable. */
function objectStorageUnreadable(c: Context): Response {
  return c.json(
    error(
      ErrorCodes.SERVICE_UNAVAILABLE,
      "The object-storage allocation store is unreadable, so DROP cannot tell whether this app holds a bucket and will not delete it. " +
        'An operator needs to repair the store (data/drop-svc/object-storage.json); to delete the app anyway and keep any bucket it may hold, pass keepData=true.',
      { reason: 'object-storage-unreadable' }
    ),
    503
  );
}

// DELETE /apps/:name - Remove application (group-aware, M4)
apps.delete('/:name', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');

  // M4 (DELETE-during-build guard): a build/hot-reload still holds this app
  // in appsInProgress. Tearing its state down now would wipe the record out
  // from under the in-flight operation — whose later setAppStatus('errored')
  // then no-ops because the app is gone — so the operator sees "not found"
  // instead of "errored". Block until it settles (mirrors the start/restart
  // AppInProgressError -> 409 pattern below, but checked synchronously since
  // there's no teardown operation to catch it from).
  if (getPlatformOps()?.isAppInProgress(name)) {
    return c.json(
      error(ErrorCodes.CONFLICT, `Application '${name}' is building or deploying — retry once it settles`),
      409
    );
  }

  const stateManager = getStateManager();
  const app = stateManager.getApp(name);

  // Group teardown routes here two ways: `:name` is a monorepo GROUP name
  // (the shared `group` tag several apps carry, not itself a registered app),
  // or `:name` is the CONTAINER entry the deploy-from-git path registered —
  // deleting a container as if it were a single app would rm the cloned repo
  // folder and orphan the children, so it always means "delete the group".
  // Require every child accessible (not just one) before tearing down the
  // whole group — same IDOR posture as the single-app canAccess check below.
  if (!app || app.isGroupContainer) {
    if (app?.isGroupContainer && !canAccess(auth, app)) {
      throw new NotFoundError(`Application '${name}' not found`);
    }
    const groupName = app?.isGroupContainer ? (app.group ?? name) : name;
    const groupApps = stateManager.getAllApps().filter(a => a.group === groupName);
    const groupChildren = groupApps.filter(a => !a.isGroupContainer);
    // A container with zero children (failed expansion) is still deletable —
    // removeGroup tears the container entry + folder down via its group tag.
    if (!app && groupChildren.length === 0) {
      throw new NotFoundError(`Application '${name}' not found`);
    }
    // IDOR gate over EVERY entry the teardown will destroy — containers
    // included, since removeGroup tears those down too. Group tags are
    // tenant-influenced (drop.yaml group:/name:), so a crafted collision must
    // not let one user's group delete reach another user's container.
    if (!groupApps.every(a => canAccess(auth, a))) {
      throw new NotFoundError(`Application '${name}' not found`);
    }

    const ops = getPlatformOps();
    if (!ops) {
      return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform operations unavailable'), 503);
    }

    // Group-aware extension of the same guard: the target is the group, not
    // an individual app name, so the top-of-handler check above can't see a
    // child mid-build. Block the whole-group teardown if any child is busy.
    if (groupChildren.some(child => ops.isAppInProgress(child.name))) {
      return c.json(
        error(ErrorCodes.CONFLICT, `Group '${groupName}' has an app building or deploying — retry once it settles`),
        409
      );
    }

    // A group delete destroys every child's bucket too (keepData is not
    // offered here), so it needs the same confirmation as a single app.
    for (const child of groupChildren) {
      const risk = await ops.objectStorageDeleteRisk(child.name);
      if (risk === 'unknown') return objectStorageUnreadable(c);
      if (risk === 'bucket') {
        const refusal = bucketDestructionRefusal(c, auth, name, `Deleting group '${groupName}'`);
        if (refusal) return refusal;
        break;
      }
    }

    const { removed } = await ops.removeGroup(groupName);

    await logActivityFor(auth, {
      action: 'delete',
      appName: groupName,
    });

    return c.json(success({ message: `Group '${groupName}' removed`, removed }));
  }

  if (!canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }

  // An app whose bucket this delete would destroy needs an interactive session
  // and an explicit confirmation — checked before anything is stopped or
  // reserved. `keepData` keeps the bucket, so it is not destruction. An
  // unreadable allocation store cannot be proven safe, but a confirmation
  // would not make it so either (the person has nothing to confirm): the
  // delete is refused with a 503 that says why, and keepData is the way out.
  if (c.req.query('keepData') !== 'true') {
    const risk = (await getPlatformOps()?.objectStorageDeleteRisk(name)) ?? 'none';
    if (risk === 'unknown') return objectStorageUnreadable(c);
    if (risk === 'bucket') {
      const refusal = bucketDestructionRefusal(c, auth, name, `Deleting '${name}'`);
      if (refusal) return refusal;
    }
  }

  // Hold the app against deploy/restart/attach/detach for the whole teardown.
  // Attach and detach both read the object-storage allocation this moves, and
  // the isAppInProgress check at the top is only a read, not a reservation.
  // An unwired platform (standalone ApiServer in tests) has nothing to reserve.
  const deleteOps = getPlatformOps();
  const releaseApp = deleteOps?.tryReserveApp(name) ?? null;
  if (deleteOps && !releaseApp) {
    return c.json(
      error(ErrorCodes.CONFLICT, `Application '${name}' is building or deploying — retry once it settles`),
      409
    );
  }
  try {
    const keepData = c.req.query('keepData') === 'true';

    // Stop the process if running
    const pm = getAppRuntime();
    try {
      await pm.stop(name);
      await pm.delete(name);
    } catch {
      // Process might not exist in PM2
    }

    // Object storage (#301): move the bucket's record off the app's name
    // BEFORE the database drop, the state removal or anything else that can
    // fail — the name is freed by this delete, and a record still sitting on it
    // is what a later registrant would inherit. Revokes the IAM key; the bucket
    // itself drains in the background (or, with keepData, stays for an admin).
    try {
      await deleteOps?.retireObjectStorage(name, { keepData });
    } catch (err) {
      console.warn(`[apps.delete] object storage retirement threw for ${name}:`, err);
    }

    // Dump-then-drop the app's provisioned database (if any) BEFORE removing
    // app state. This must run before stateManager.removeApp so a same-named
    // recreate can't race in and inherit a still-live/retained database.
    // `?keepData=true` skips the drop entirely — the DB is left intact.
    // Non-fatal: a failure here still lets the rest of the delete proceed; the
    // database is simply retained (the safe outcome — see
    // docs/plans/2026-07-07-dump-then-drop-on-delete.md).
    let dbStatus: 'dropped' | 'retained' | 'preserved' | 'none' = 'none';
    if (keepData) {
      dbStatus = 'preserved';
    } else {
      try {
        const provisioner = getDatabaseProvisioner();
        if (!provisioner) {
          // In a running server the provisioner is never null. A null here means
          // the database layer didn't initialise and we're SILENTLY skipping the
          // drop — the exact orphan-leak this feature exists to prevent, and
          // indistinguishable in the response from the legitimate "no database"
          // case. Make it loud instead of collapsing it into 'none'.
          console.warn(
            `[apps.delete] database provisioner unavailable — DB teardown SKIPPED for ${name} (database NOT dropped)`
          );
          dbStatus = 'none';
        } else {
          // Meter, don't refuse: an unmetered create->attach->delete loop
          // reproduces the exact per-owner dump-byte amplification DROP-151
          // Phase 3's detach-limit budget exists to bound — a delete must never
          // be BLOCKED by the budget, so this prunes THIS APP'S OWN oldest
          // dumps first rather than checking the budget. Scoped to
          // `dbNamePrefix` (this app only), never the
          // owner's whole directory — pruning to make room for a delete must
          // not evict a SIBLING app's only surviving dump (the cross-app-
          // eviction finding the per-owner directory layout closes; see
          // detach-limits.ts's module doc). Skipped for an ephemeral app: its
          // dump is skipped below too via `skipBackup` (nothing new is being
          // written that needs room made for it).
          // Read defensively via the null-returning accessor — an
          // uninitialised AppConfigService (tests / early failures) must NOT
          // abort the real drop below; default to "not ephemeral" (pruning
          // still proceeds, which is always safe).
          const isEphemeral = getAppConfigServiceOrNull()?.getConfig(name)?.ephemeral === true;
          if (!isEphemeral) {
            try {
              const ownerDir = provisioner.ownerDumpDir(app.userId);
              const dbNamePrefix = provisioner.dbNameForApp(name);
              await pruneOwnerDumpsToFit(ownerDir, predeleteMaxBytes(), 0, dbNamePrefix);
            } catch (err) {
              // pruneOwnerDumpsToFit is already best-effort per file; this only
              // guards a directory-level throw from blocking the delete itself.
              console.warn(`[apps.delete] dump-budget prune threw for ${name}:`, err);
            }
          }

          const outcome = await provisioner.backupAndDeleteAppDatabase(name, {
            skipBackup: isEphemeral,
            ownerUserId: app.userId ?? null,
          });
          // Re-keyed on databaseDropped, not the combined `dropped` (DROP-151):
          // `dropped` is true only when BOTH the database and its role were
          // dropped, so a database-dropped-but-role-drop-failed outcome used to
          // report 'retained' for a database that was actually gone and no
          // longer tracked anywhere.
          if (outcome.databaseDropped) {
            dbStatus = 'dropped';
          } else if (outcome.reason === 'no database provisioned') {
            dbStatus = 'none';
          } else {
            dbStatus = 'retained';
          }
          // A database that was dropped but whose role survived is a tracked
          // orphan, not a silent no-op — logged distinctly from the "nothing
          // happened" warning below so it isn't lost in an identical message.
          if (outcome.databaseDropped && !outcome.roleDropped) {
            console.warn(
              `[apps.delete] database dropped for ${name} but its role survived (orphaned): ${outcome.reason ?? 'unknown'}`
            );
          }
          // The full reason (which may embed raw pg_dump stderr, i.e. a path leak)
          // is logged server-side only — never returned to the client.
          if (!outcome.databaseDropped && outcome.reason !== 'no database provisioned') {
            console.warn(`[apps.delete] database retained for ${name}: ${outcome.reason}`);
          }
        }
      } catch (err) {
        dbStatus = 'retained';
        console.warn(`[apps.delete] database teardown threw for ${name}:`, err);
      }

      // Free the app's managed-Redis logical DB (FLUSHDB + release the number).
      // Idempotent + fail-soft; a no-op when the app had no Redis. `?keepData=true`
      // skips it (handled by the enclosing `else`).
      try {
        await getRedisProvisioner()?.deprovisionAppRedis(name);
      } catch (err) {
        console.warn(`[apps.delete] redis teardown threw for ${name}:`, err);
      }
    }

    // Remove from state
    await stateManager.removeApp(name);

    // Clean up secrets so a future same-named app doesn't inherit them
    try {
      await getSecretManager().deleteAll(name);
    } catch {
      // Secret manager may not be initialised (tests / early failures)
    }

    // Purge deploy history so a future same-named app doesn't inherit the
    // deleted app's deploy timeline (and, more importantly, its owner-scoped
    // episodes leaking to whoever registers the name next).
    try {
      getDeployTracker().purgeApp(name);
    } catch {
      // Deploy tracker may not be initialised (tests / early failures)
    }

    // The app's key first: a worker's private door may open once the config is gone, and
    // the key must not work by then. A failure is logged, and never stops a delete.
    await revokeAppKey(name);

    // Remove app config (e.g. appconf/webapps/ezsign.yaml)
    try {
      const configService = getAppConfigService();
      await configService.deleteConfig(name);
    } catch {
      // Config may not exist
    }

    // Delete the app folder from the filesystem so the watcher doesn't re-detect it
    if (app.path) {
      try {
        await fs.rm(app.path, { recursive: true, force: true });
      } catch {
        // Folder may already be gone
      }
    }

    // Remove the name-keyed artifacts that live outside the app folder (logs,
    // and DROP_DATA_DIR unless keepData). This route does its own inline
    // teardown rather than calling platform.teardownApp, so without this the
    // previous tenant's logs and persistent data survive under a name that is
    // now free for anyone to re-register. Best-effort — never fails the delete.
    try {
      await getPlatformOps()?.purgeAppArtifacts(name, { keepData });
    } catch {
      // Platform not wired (direct ApiServer construction in tests) or cleanup
      // failed; the delete itself has already succeeded.
    }

    // If this app was a monorepo group child and is now the LAST remaining
    // child of its group, also remove the group's CONTAINER folder
    // (webapps/<group>/, holding the root drop.yaml with `services:`) — left
    // behind, it would regenerate the just-deleted child on the watcher's next
    // scan. The container's own state entry carries the group tag too and must
    // not count as a sibling; with no real children left it goes as well, or it
    // would linger as an invisible orphan.
    if (app.group) {
      const groupApps = stateManager.getAllApps().filter(a => a.group === app.group);
      const remainingSiblings = groupApps.filter(a => !a.isGroupContainer);
      if (remainingSiblings.length === 0) {
        // Only containers the requester may access: group tags are
        // tenant-influenced, so a child delete must not cascade into another
        // user's colliding container entry/folder.
        for (const container of groupApps.filter(a => a.isGroupContainer && canAccess(auth, a))) {
          try {
            await stateManager.removeApp(container.name);
            if (container.path) {
              await fs.rm(container.path, { recursive: true, force: true });
            }
            // The container is detected and built before expansion, so it can
            // have deploy details of its own — and its log directory. This
            // cascade never went through purgeAppArtifacts, so those details
            // kept live name-keyed log offsets with no retention stamp, which
            // also put them outside the serve-time guard.
            await revokeAppKey(container.name);
            await getPlatformOps()?.purgeAppArtifacts(container.name, { keepData });
          } catch {
            // Container entry/folder may already be gone
          }
        }
        try {
          await fs.rm(path.join(getAppsDirectory(), app.group), { recursive: true, force: true });
        } catch {
          // Container folder may already be gone
        }
      }
    }

    await logActivityFor(auth, {
      action: 'delete',
      appName: name,
    });
    return c.json(success({ message: `Application '${name}' removed`, database: dbStatus }));
  } finally {
    releaseApp?.();
  }
});

// POST /apps/:name/start - Start application
apps.post('/:name/start', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const stateManager = getStateManager();
  const app = stateManager.getApp(name);

  if (!app || !canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }

  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform operations unavailable'), 503);
  }

  try {
    // start-on-a-stopped-app and restart are the same platform operation
    // (delete-then-fresh-start with a rebuilt spec); only the activity-log
    // action and response message differ.
    const status = await ops.restartApp(name);
    await logActivityFor(auth, {
      action: 'start',
      appName: name,
    });
    return c.json(success({ message: `Application '${name}' started`, status }));
  } catch (err) {
    if (err instanceof AppSuspendedError) {
      return appSuspendedResponse(c, err);
    }
    if (err instanceof AppInProgressError || err instanceof StaleDependenciesError) {
      return c.json(error(ErrorCodes.CONFLICT, err.message), 409);
    }
    if (err instanceof AppNeedsConfigError) {
      return c.json(
        error(
          ErrorCodes.CONFLICT,
          needsConfigDetail(err, name)
        ),
        409
      );
    }
    if (err instanceof NotSupportedOnWorkerError) throw err;
    const message = err instanceof Error ? err.message : 'Failed to start';
    return c.json(error(ErrorCodes.INTERNAL_ERROR, message), 500);
  }
});

// POST /apps/:name/stop - Stop application
apps.post('/:name/stop', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const stateManager = getStateManager();
  const app = stateManager.getApp(name);

  if (!app || !canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }

  const pm = getAppRuntime();

  try {
    await pm.stop(name);
    await stateManager.setAppStatus(name, 'stopped');

    // Best-effort: a stopped app has no upstream to proxy to, so its Caddy
    // routes should go too (M4 route-leak fix). A later restart re-adds them
    // via the app:started -> handleConfigureRoute handler, so removing them
    // here is safe. Non-fatal — a failure here shouldn't fail the stop.
    try {
      await getRouterService().removeRoutesForApp(name);
    } catch {
      // Router may not be initialised (tests / standalone ApiServer)
    }

    await logActivityFor(auth, {
      action: 'stop',
      appName: name,
    });
    return c.json(success({ message: `Application '${name}' stopped` }));
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to stop';
    return c.json(error(ErrorCodes.INTERNAL_ERROR, message), 500);
  }
});

// POST /apps/:name/restart - Restart application
// POST /:name/promote — put a held build in front of traffic (Step 6d).
//
// Owner or admin only, at role >= `user`, and NEVER an agent token: promotion
// is the human decision the manual mode exists to require. An agent that could
// promote its own build would make the gate a formality — so this checks the
// credential KIND, not just the role, because an agent token can carry a role
// and a scope can carry an app.
apps.post('/:name/promote', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const stateManager = getStateManager();
  const app = stateManager.getApp(name);

  if (!app || !canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }

  // Checked even though auth may be disabled: with auth off there is no agent
  // context to speak of, and with it on this is the whole point of the gate.
  if (auth?.kind === 'agent') {
    return c.json(
      error(
        ErrorCodes.UNAUTHORIZED,
        'Promotion requires a human session. Agent credentials cannot promote a build.'
      ),
      403
    );
  }
  if (auth && auth.role !== 'admin' && auth.role !== 'user') {
    return c.json(error(ErrorCodes.UNAUTHORIZED, 'Promotion requires at least the `user` role'), 403);
  }

  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform operations unavailable'), 503);
  }

  try {
    await ops.promoteApp(name);
    await logActivityFor(auth, {
      action: 'promote',
      appName: name,
    });
    return c.json(success({ app: name, promoted: true }));
  } catch (err) {
    if (err instanceof AppSuspendedError) {
      return appSuspendedResponse(c, err);
    }
    if (err instanceof StaleDependenciesError) {
      return c.json(error(ErrorCodes.CONFLICT, err.message), 409);
    }
    // promoteApp claims the app before it touches anything, so a build that
    // started in the meantime surfaces here (not as a 500).
    if (err instanceof AppInProgressError) {
      return c.json(
        error(ErrorCodes.CONFLICT, `Application '${name}' is building or deploying - retry once it settles`),
        409
      );
    }
    if (err instanceof NotSupportedOnWorkerError) throw err;
    const message = err instanceof Error ? err.message : 'Promote failed';
    if (message.includes('awaiting promotion')) {
      return c.json(error(ErrorCodes.BAD_REQUEST, message), 400);
    }
    return c.json(error(ErrorCodes.INTERNAL_ERROR, message), 500);
  }
});

apps.post('/:name/restart', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const stateManager = getStateManager();
  const app = stateManager.getApp(name);

  if (!app || !canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }

  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform operations unavailable'), 503);
  }

  try {
    const status = await ops.restartApp(name);
    await logActivityFor(auth, {
      action: 'restart',
      appName: name,
    });
    return c.json(success({ message: `Application '${name}' restarted`, status }));
  } catch (err) {
    if (err instanceof AppSuspendedError) {
      return appSuspendedResponse(c, err);
    }
    if (err instanceof AppInProgressError || err instanceof StaleDependenciesError) {
      return c.json(error(ErrorCodes.CONFLICT, err.message), 409);
    }
    if (err instanceof AppNeedsConfigError) {
      return c.json(
        error(
          ErrorCodes.CONFLICT,
          needsConfigDetail(err, name)
        ),
        409
      );
    }
    if (err instanceof NotSupportedOnWorkerError) throw err;
    const message = err instanceof Error ? err.message : 'Failed to restart';
    return c.json(error(ErrorCodes.INTERNAL_ERROR, message), 500);
  }
});

// ============ Explicit redeploy (#359) ============

/** Status and API code for each way an explicit redeploy can be refused. */
const REDEPLOY_REFUSALS: Record<RedeployRefusalCode, { status: 400 | 404 | 409 | 429 | 503 | 507; code: string }> = {
  NOT_FOUND: { status: 404, code: ErrorCodes.NOT_FOUND },
  // The app exists but its folder does not: a conflict with the app's state, not an unknown app (404).
  APP_SOURCE_MISSING: { status: 409, code: 'APP_SOURCE_MISSING' },
  APP_BUSY: { status: 409, code: 'APP_BUSY' },
  APP_STOPPED: { status: 409, code: 'APP_STOPPED' },
  // Rendered by appSuspendedResponse (see redeployRefusalResponse); the entry keeps the Record total.
  APP_SUSPENDED: { status: 409, code: 'APP_SUSPENDED' },
  INVALID_GIT_SOURCE: { status: 400, code: ErrorCodes.VALIDATION_ERROR },
  // Reached only by a caller that skipped the route's resolution to the container.
  REDEPLOY_VIA_CONTAINER: { status: 409, code: 'REDEPLOY_VIA_CONTAINER' },
  SERVICE_UNAVAILABLE: { status: 503, code: ErrorCodes.SERVICE_UNAVAILABLE },
  RATE_LIMITED: { status: 429, code: ErrorCodes.RATE_LIMITED },
  INSUFFICIENT_DISK: { status: 507, code: 'INSUFFICIENT_DISK' },
};

function redeployRefusalResponse(c: Context, refusal: RedeployRefusal, appName: string) {
  if (refusal.code === 'APP_SUSPENDED') {
    return appSuspendedResponse(c, new AppSuspendedError(appName, refusal.suspension, refusal.via));
  }
  const { status, code } = REDEPLOY_REFUSALS[refusal.code];
  if (refusal.retryAfterSeconds !== undefined) c.header('Retry-After', String(refusal.retryAfterSeconds));
  return c.json(
    error(
      code,
      refusal.message,
      refusal.retryAfterSeconds !== undefined ? { retryAfterSeconds: refusal.retryAfterSeconds } : undefined
    ),
    status as 404
  );
}

// POST /apps/:name/redeploy - rebuild an app and swap it in. A git-backed app
// first lands its repository's newest commit (its stored token only: this
// surface has no tokenId to choose one); any other app is rebuilt from the
// source already on disk. The platform waits up to 10s for a builder slot: in
// time the 202 carries the deploy id; otherwise it says `accepted` and the
// redeploy carries on in the background. Either way `follow` (omitted for a
// role-none caller, which cannot read /deploys) is the app + since stream
// (GET /deploys/stream), NOT the by-id stream: between the mint and the build's
// first event the deploy has no episode, and the by-id stream 404s there, while
// the since-stream waits for it (and shows a refusal after the wait). Nothing
// that is slow runs inside the request: a git-backed app is answered
// `accepted` as soon as it is admitted, and its clone, land and build carry
// on in the background (a failure there is a failed deploy on the since-stream).
// A monorepo container is not built: it is re-expanded in the background, and
// the 202 says `group` with the container's name. Its services deploy under
// their own names, so follow them per service; the container's own stream shows
// only a refusal. A service of a git-deployed group is redeployed through its
// container, as /git/redeploy does: the answer then names the container.
apps.post('/:name/redeploy', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');

  // Authorization, git-group resolution and the actor live in redeployFor, shared with the MCP tool.
  const outcome = await redeployFor(auth, name);
  if (outcome.kind === 'not-found') throw new NotFoundError(`Application '${name}' not found`);
  if (outcome.kind === 'unavailable') {
    return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform operations unavailable'), 503);
  }
  const { target, acceptedAt, result, detail } = outcome;
  if ('refused' in result) return redeployRefusalResponse(c, result.refused, target);

  await logActivityFor(auth, { action: 'redeploy', appName: target, detail });
  // A scope-only caller (role 'none') cannot read /deploys at all (its floor is
  // 'readonly'), so a URL into it would only 403: it gets the facts and no link.
  const follow =
    auth?.role === 'none'
      ? undefined
      : `/api/v1/deploys/stream?app=${encodeURIComponent(target)}&since=${encodeURIComponent(acceptedAt)}`;
  if ('group' in result) {
    return c.json(
      success({ group: true, container: result.group.container, acceptedAt, ...(follow ? { follow } : {}) }),
      202
    );
  }
  if ('accepted' in result) {
    return c.json(success({ accepted: true, acceptedAt, ...(follow ? { follow } : {}) }), 202);
  }
  return c.json(success({ deployId: result.started, acceptedAt, ...(follow ? { follow } : {}) }), 202);
});

// ============ Rollback (#296) ============

/** The honest shape of a rollback: what it put back, and what it did not. */
function rollbackReport(meta: RollbackSnapshotMeta) {
  return {
    // 'release': the previous release, deployed at snapshotTakenAt (#298).
    source: meta.kind ?? 'snapshot',
    snapshotTakenAt: meta.takenAt,
    snapshotBytes: meta.bytes,
    restores: ['code', 'build output', 'dependencies', ...(meta.outputDirectory !== undefined ? ['output directory'] : [])],
    doesNotRestore: [...NOT_RESTORED],
  };
}

// GET /apps/:name/rollback - is there a last-good tree to go back to?
apps.get('/:name/rollback', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const app = getStateManager().getApp(name);
  if (!app || !canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }

  const meta = (await getPlatformOps()?.describeRollback(name)) ?? null;
  return c.json(
    success(meta ? { app: name, available: true, ...rollbackReport(meta) } : { app: name, available: false })
  );
});

// POST /apps/:name/rollback - restore the last-good tree and restart, no rebuild
apps.post('/:name/rollback', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const app = getStateManager().getApp(name);
  if (!app || !canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }

  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform operations unavailable'), 503);
  }

  try {
    const { meta, info } = await ops.rollbackApp(name);
    await logActivityFor(auth, {
      action: 'rollback',
      appName: name,
      detail: `to tree captured ${meta.takenAt}`,
    });
    return c.json(
      success({
        message: `Application '${name}' rolled back and restarted`,
        status: info,
        ...rollbackReport(meta),
      })
    );
  } catch (err) {
    if (err instanceof NoRollbackSnapshotError) {
      return c.json(
        error(
          ErrorCodes.CONFLICT,
          `${err.message} A snapshot is taken only when an upload or git redeploy replaces a running app.`
        ),
        409
      );
    }
    if (err instanceof AppSuspendedError) {
      return appSuspendedResponse(c, err);
    }
    if (err instanceof AppInProgressError || err instanceof StaleDependenciesError) {
      return c.json(error(ErrorCodes.CONFLICT, err.message), 409);
    }
    if (err instanceof AppNeedsConfigError) {
      return c.json(error(ErrorCodes.CONFLICT, needsConfigDetail(err, name)), 409);
    }
    if (err instanceof NotSupportedOnWorkerError) throw err;
    const message = err instanceof Error ? err.message : 'Failed to roll back';
    return c.json(error(ErrorCodes.INTERNAL_ERROR, message), 500);
  }
});

/**
 * Backing services attachable via POST /:name/services/:id — a closed set, not
 * "any string". Mirrors `AttachableServiceId` (platform-ops.ts); kept as a
 * separate literal array here (rather than importing a value from a type-only
 * module) so an unrecognized id is rejected with a clear message before ever
 * reaching the platform op.
 */
const ATTACHABLE_SERVICE_IDS = ['postgres', 'redis', 'object-storage'] as const;

// POST /apps/:name/services/:id - Attach a backing service (DROP-151 Phase 2).
// Quota check -> provision -> persist intent -> restart; see
// DropPlatform.attachService for the full ordering and its refusal reasons.
// No detach here (Phase 3) and no GET collection route — that data lives on
// GET /db/:name instead (see db.ts).
apps.post('/:name/services/:id', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const serviceId = c.req.param('id');

  if (!(ATTACHABLE_SERVICE_IDS as readonly string[]).includes(serviceId)) {
    throw new ValidationError(
      `Unknown service '${serviceId}' — must be one of: ${ATTACHABLE_SERVICE_IDS.join(', ')}`
    );
  }

  const stateManager = getStateManager();
  const app = stateManager.getApp(name);

  if (!app || !canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }

  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform operations unavailable'), 503);
  }

  try {
    const result = await ops.attachService(name, serviceId as AttachableServiceId);
    if (!result.attached) {
      // 'service-unavailable' is not a conflict — the instance simply has no
      // such service, permanently and correctly. 503 says "not here", 409
      // would say "you asked at a bad time" and invite a pointless retry.
      const status = result.reason === 'service-unavailable' ? 503 : 409;
      const code =
        result.reason === 'service-unavailable'
          ? ErrorCodes.SERVICE_UNAVAILABLE
          : ErrorCodes.CONFLICT;
      return c.json(error(code, result.detail, { reason: result.reason, quota: result.quota }), status);
    }

    await logActivityFor(auth, {
      action: 'attach-service',
      appName: name,
      detail: serviceId,
    });

    // envVarNames only — NEVER the provisioned values. The Postgres binding
    // is a DSN containing the role's plaintext password.
    return c.json(
      success({ message: `${serviceId} attached to '${name}'`, envVarNames: result.envVarNames })
    );
  } catch (err) {
    if (err instanceof AppSuspendedError) {
      return appSuspendedResponse(c, err);
    }
    if (err instanceof AppInProgressError || err instanceof StaleDependenciesError) {
      return c.json(error(ErrorCodes.CONFLICT, err.message), 409);
    }
    // The restart at the end of an attach runs the secret preflight, so this
    // is reachable — and it matters more here than on a plain restart: by the
    // time it throws, the database and the persisted intent are REAL. Without
    // this branch the caller gets an opaque 500 and never learns which
    // secrets to set, while a database sits provisioned against their quota.
    // The activity entry below is deliberately written for this case too, so
    // an attach that provisioned real resources is never invisible in the
    // audit trail just because the restart parked the app.
    if (err instanceof AppNeedsConfigError) {
      await logActivityFor(auth, { action: 'attach-service', appName: name, detail: serviceId });
      return c.json(
        error(
          ErrorCodes.CONFLICT,
          `'${serviceId}' was attached to '${name}', but the app needs configuration before it ` +
            `can start — ${needsConfigAction(err)}, then restart`
        ),
        409
      );
    }
    // Never return err.message here: the redis tombstone arm
    // (RedisProvisioner.provisionAppRedis) throws with a still-failing
    // client's connection error embedded, and a pg error can embed the
    // Postgres socket path under dropRoot — both leak server filesystem/
    // network layout to a `user`-role tenant. Same posture as the detach
    // route's catch below (deliberately hardened there first) — log the
    // detail server-side, return a fixed message.
    console.warn(`[apps.attach] '${name}'/${serviceId} threw:`, err);
    return c.json(error(ErrorCodes.INTERNAL_ERROR, 'Failed to attach service'), 500);
  }
});

// DELETE /apps/:name/services/:id - Detach a backing service (DROP-151 Phase 3).
// Persist 'detached' intent -> stop if live -> dump-then-drop (postgres) or
// flush-then-free (redis) -> restart iff the app was running; see
// DropPlatform.detachService for the full guard ordering and refusal reasons.
// Same allowlist + canAccess posture as the attach route above.
apps.delete('/:name/services/:id', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const serviceId = c.req.param('id');

  if (!(ATTACHABLE_SERVICE_IDS as readonly string[]).includes(serviceId)) {
    throw new ValidationError(
      `Unknown service '${serviceId}' — must be one of: ${ATTACHABLE_SERVICE_IDS.join(', ')}`
    );
  }

  const stateManager = getStateManager();
  const app = stateManager.getApp(name);

  if (!app || !canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }

  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform operations unavailable'), 503);
  }

  // Detaching object storage deletes the bucket and its objects, with no
  // backup (postgres dumps first; redis is a cache). See bucketDestructionRefusal.
  if (serviceId === 'object-storage') {
    const refusal = bucketDestructionRefusal(c, auth, name, 'Detaching object storage');
    if (refusal) return refusal;
  }

  try {
    const result = await ops.detachService(name, serviceId as AttachableServiceId);

    if (!result.detached) {
      // detach-limit is 429 + Retry-After, not 409 — the client's one useful
      // fact is WHEN to retry (cooldown) or that pruning, not waiting, is
      // what unblocks it (dump-budget, no retryAfterSeconds at all).
      if (result.reason === 'detach-limit') {
        if (result.limit === 'cooldown' && result.retryAfterSeconds !== undefined) {
          c.header('Retry-After', String(result.retryAfterSeconds));
        }
        return c.json(
          error(ErrorCodes.RATE_LIMITED, result.detail, {
            reason: result.reason,
            limit: result.limit,
            retryAfterSeconds: result.retryAfterSeconds,
          }),
          429
        );
      }

      // backup-failed/deprovision-failed happen AFTER 'detached' intent was
      // already persisted (the persist-first invariant) — real state changed
      // even though the deprovision itself didn't complete, so this is
      // audited the same way the attach route's provisioned-but-restart-
      // failed arm is. A REPORTED redis flush failure is no longer a refusal
      // at all — see 'flushed: false' on the success branch below:
      // the allocation was freed and the number tombstoned either way, so a
      // reported-but-failed flush is a real detach, not a refusal, and is
      // audited unconditionally alongside every other success.
      // 'deprovision-failed' is what remains a genuine refusal here: the
      // runtime failing to stop before deprovisioning ever ran, or a THROWN
      // (not just reported) redis error.
      if (result.reason === 'backup-failed' || result.reason === 'deprovision-failed') {
        await logActivityFor(auth, { action: 'detach-service', appName: name, detail: serviceId });
      }

      // 'service-unavailable' is a permanent "not here" -> 503. 'not-found' is
      // a defense-in-depth arm (the app lookup above already 404s on a
      // missing state entry; this only fires on a race) -> 404 for the same
      // reason attach's own missing-app case is a 404, not a 409. Everything
      // else (group-app, no-app-config, credentials-missing, backup-failed,
      // deprovision-failed) -> 409, matching attach's refusal mapping.
      const status =
        result.reason === 'service-unavailable' ? 503 : result.reason === 'not-found' ? 404 : 409;
      const code =
        result.reason === 'service-unavailable'
          ? ErrorCodes.SERVICE_UNAVAILABLE
          : result.reason === 'not-found'
            ? ErrorCodes.NOT_FOUND
            : ErrorCodes.CONFLICT;
      // backup-failed/deprovision-failed is exactly the arm where durable
      // state already changed (the intent was persisted) and the app may be
      // down — dropping `restart`/`missingSecrets` here left the client with
      // no way to tell "detach refused, app untouched" from "detach refused,
      // app failed to come back up and needs a secret".
      const details: Record<string, unknown> = { reason: result.reason };
      if (result.reason === 'backup-failed' || result.reason === 'deprovision-failed') {
        details.restart = result.restart;
        if (result.restart === 'needs-config') {
          details.missingSecrets = result.missingSecrets;
        }
      }
      return c.json(error(code, result.detail, details), status);
    }

    await logActivityFor(auth, { action: 'detach-service', appName: name, detail: serviceId });

    // The result already carries only a BASENAME for backup.file (platform.ts
    // strips the full path/reason before returning) — safe to return verbatim.
    return c.json(success(result));
  } catch (err) {
    if (err instanceof AppInProgressError) {
      return c.json(error(ErrorCodes.CONFLICT, err.message), 409);
    }
    // Never return err.message here: a pg error can embed the Postgres
    // socket path under dropRoot, and an fs error can embed the pre-delete
    // dump path — both leak server filesystem layout to a `user`-role
    // tenant. Same posture as the delete route's refusal to return
    // outcome.reason — log the detail server-side, return a fixed message.
    console.warn(`[apps.detach] '${name}'/${serviceId} threw:`, err);
    return c.json(error(ErrorCodes.INTERNAL_ERROR, 'Failed to detach service'), 500);
  }
});

// GET /apps/:name/access - Admin: read the browser access gate policy.
// Reports what is ENFORCED, not merely what is persisted: an admin must be
// able to tell a recorded policy from a live control.
apps.get('/:name/access', async c => {
  const name = c.req.param('name');
  const refusal = requireAuthForAccessRoutes();
  if (refusal) return c.json(error(ErrorCodes.UNAUTHORIZED, refusal), 401);

  const app = getStateManager().getApp(name);
  if (!app) {
    throw new NotFoundError(`Application '${name}' not found`);
  }
  const unloaded = unloadedConfigResponse(c, name);
  if (unloaded) return unloaded;

  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform operations unavailable'), 503);
  }

  const policy = getAppConfigServiceOrNull()?.getConfig(name)?.access;
  const verdict = await ops.assessAccessGate(name);

  return c.json(
    success({
      access: policy ?? null,
      // What is true of traffic right now.
      enforced: gateEnforced(verdict, Boolean(policy)),
      // What is true of the box, independent of whether a policy exists.
      enforceable: verdict.enforceable,
      blockers: verdict.blockers,
      reasons: verdict.reasons,
      // The platform's own record of whether the last route emission actually
      // installed the guard. Distinct from `enforceable`: the box can be
      // capable and the emission still have failed.
      gateApplied: app.accessGateUnapplied === undefined ? null : !app.accessGateUnapplied,
      // AC3: who has opened it, and when it was last opened at all.
      //
      // Deliberately on THIS route rather than on the app DTO. It is personal
      // data about third parties — the visitor set — and `/apps/*` is reachable
      // by every `readonly` principal and by the app's owner, while this route
      // is admin-only. Source IP is never recorded anywhere, so there is none
      // to leak here.
      lastOpenedAt: app.lastOpenedAt ?? null,
      recentOpeners: app.recentOpeners ?? [],
      owner: app.userId ?? null,
      reviewBy: getAppConfigServiceOrNull()?.getConfig(name)?.reviewBy ?? null,
    })
  );
});

// PUT /apps/:name/access - Admin: gate this app to an explicit list of users.
//
// Refuses (409) when the platform cannot ENFORCE the gate rather than writing
// a policy that would do nothing — the first of the three refusal points; the
// other two are route emission and the boot sweep, which cover the case where
// the box stops satisfying the premise after this write succeeded.
apps.put('/:name/access', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const refusal = requireAuthForAccessRoutes();
  if (refusal) return c.json(error(ErrorCodes.UNAUTHORIZED, refusal), 401);

  const app = getStateManager().getApp(name);
  if (!app) {
    throw new NotFoundError(`Application '${name}' not found`);
  }
  const unloaded = unloadedConfigResponse(c, name);
  if (unloaded) return unloaded;

  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform operations unavailable'), 503);
  }
  // Pre-check, before anything is persisted: a deploy in flight makes the
  // route re-emission below throw, and by then the policy would already be on
  // disk with a 409 telling the caller it was not. The delete route uses the
  // same synchronous pre-check for the same reason.
  if (ops.isAppInProgress(name)) {
    return c.json(error(ErrorCodes.CONFLICT, `Application '${name}' has an operation in progress`), 409);
  }

  // On a worker a widening PUT says so, whatever the gate check below would say.
  const asked = ((await c.req.json().catch(() => null)) as { allow?: unknown } | null)?.allow;
  if (Array.isArray(asked)) {
    getAppConfigService().assertWritable(name, { access: { mode: 'drop-users', allow: asked } });
  }

  // The enforceability refusal comes BEFORE allow-list validation. Reversed,
  // an auth-disabled box answers "Unknown user id(s)" — `getUserById` returns
  // null for everything when there are no credentials — and the operator is
  // told their ids are wrong when the real problem is that the platform has no
  // principals at all, with the structured refusal never firing.
  const verdict = await ops.assessAccessGate(name);
  if (!verdict.enforceable) {
    return c.json(
      {
        success: false,
        error: {
          code: ErrorCodes.CONFLICT,
          message: describeAccessGateRefusal(name, verdict),
          details: { blockers: verdict.blockers, reasons: verdict.reasons },
        },
      },
      409
    );
  }

  const body = (await c.req.json()) as { allow?: unknown };
  const allow = body.allow;

  if (
    !Array.isArray(allow) ||
    !allow.every(id => typeof id === 'string' && id.length > 0 && id.length <= MAX_USER_ID_LENGTH)
  ) {
    throw new ValidationError(
      `allow must be an array of non-empty user id strings (max ${MAX_USER_ID_LENGTH} chars each)`
    );
  }
  if (allow.length > MAX_ACCESS_ALLOW_ENTRIES) {
    throw new ValidationError(
      `allow may contain at most ${MAX_ACCESS_ALLOW_ENTRIES} entries (got ${allow.length})`
    );
  }
  if (new Set(allow).size !== allow.length) {
    throw new ValidationError('allow must not contain duplicate user ids');
  }

  // Validated against the credential store at write time. An unvalidated id is
  // not merely untidy: the list is read on every request the gate handles, and
  // ids that never resolve accumulate silently until nobody can say who a gate
  // actually admits. USER IDs, not usernames — a username can be reassigned.
  const unknown = allow.filter(id => !getUserById(id));
  if (unknown.length > 0) {
    throw new ValidationError(`Unknown user id(s): ${unknown.slice(0, 10).join(', ')}`);
  }

  // A governance review date. Metadata, not authorization — so it goes on the
  // SYSTEM tier with the existing narrowed writers rather than joining the
  // RESTRICTED tier, which exists for fields that decide who may do something
  // and costs a dedicated setter per field.
  const reviewBy = typeof (body as { reviewBy?: unknown }).reviewBy === 'string'
    ? (body as { reviewBy: string }).reviewBy
    : undefined;
  if (reviewBy !== undefined && Number.isNaN(Date.parse(reviewBy))) {
    throw new ValidationError('reviewBy must be an ISO-8601 date');
  }

  // setAccessPolicy, not updateConfig/updateSystemConfig: `access` is a
  // RESTRICTED field that every other writer strips at runtime. It does not
  // create a config when none exists, so an access write against a name that
  // has runtime state but no persisted config refuses rather than minting a
  // skeleton config that the next boot's reconciliation would then treat as a
  // real app.
  //
  // The updater form (DROP-153), not a whole-policy literal: this route replaces
  // the WHOLE `allow` array on every write, and `setAccessPolicy` replaces
  // `access` wholesale.
  //
  // Provenance (`grantedBy`) is NOT built here on purpose. An updater result
  // that omits the key entirely means "I have no opinion", and
  // `setAccessPolicy` then carries provenance forward itself for every id still
  // present in `allow`, dropping it for ids this write removes. That merge used
  // to live in this route as an exported helper every caller had to remember to
  // call — which is the shape `.claude/CLAUDE.md` warns about, since the next
  // writer of `access` would compile clean and one-way convert every
  // owner-authored grant into an unrevokable admin-authored one.
  const updated = await getAppConfigService().setAccessPolicy(name, () => ({
    mode: 'drop-users' as const,
    allow,
  }));
  if (!updated) {
    throw new NotFoundError(`Application '${name}' not found`);
  }
  if (reviewBy !== undefined) {
    await getAppConfigService().updateSystemConfig(name, { reviewBy });
  }

  let applied = true;
  let applyError: string | undefined;
  try {
    // Without this the policy is written and NOTHING in the running Caddyfile
    // changes until the app happens to be redeployed — fail-open in the enable
    // direction, with the dashboard reporting the app as gated.
    await ops.reconfigureRoute(name);
  } catch (err) {
    // The policy is already persisted, so an error STATUS here would describe
    // the opposite of the stored state. Report success-with-`applied: false`
    // and let the state flag (written by the emission path's own catch) carry
    // the same news to the estate view.
    applied = false;
    applyError = err instanceof Error ? err.message : 'Failed to re-emit the route';
  }

  await logActivityFor(auth, { action: 'access-gate-set', appName: name });

  const enforced = applied && gateEnforced(verdict, true);
  return c.json(
    success({
      message: enforced
        ? `Access gate set for '${name}'`
        : `Access policy recorded for '${name}', but it is NOT being enforced`,
      // The persisted value (including the carried-forward `grantedBy`), not
      // a locally-built literal — the two can now differ.
      access: updated.access,
      enforced,
      ...(ACCESS_GATE_ENFORCEMENT_AVAILABLE
        ? {}
        : {
            // Slice 0 ships the policy store and the refusals; nothing emits a
            // guard yet. Saying "gate set" here would be the platform's own
            // API asserting a control that does not exist.
            notEnforcedReason:
              'this build records access policies but does not yet enforce them',
          }),
      ...(applyError ? { applyError } : {}),
    })
  );
});

// DELETE /apps/:name/access - Admin: remove the gate entirely.
//
// Deliberately NOT gated on enforceability: an operator must always be able to
// REMOVE a control, including on a box that can no longer enforce it. Refusing
// here would strand a policy that the platform itself reports as not applied.
apps.delete('/:name/access', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const refusal = requireAuthForAccessRoutes();
  if (refusal) return c.json(error(ErrorCodes.UNAUTHORIZED, refusal), 401);

  const app = getStateManager().getApp(name);
  if (!app) {
    throw new NotFoundError(`Application '${name}' not found`);
  }
  const unloaded = unloadedConfigResponse(c, name);
  if (unloaded) return unloaded;

  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform operations unavailable'), 503);
  }
  // Before the write, for the same reason PUT pre-checks: a 409 after the
  // policy is already gone tells the operator the gate is still in place when
  // it is not — the worst possible direction for this particular lie.
  if (ops.isAppInProgress(name)) {
    return c.json(error(ErrorCodes.CONFLICT, `Application '${name}' has an operation in progress`), 409);
  }

  // `() => undefined` rather than a bare `undefined`: `setAccessPolicy` takes
  // the updater form only, so that no caller can hand it a whole policy literal
  // and silently drop `grantedBy` on the way past.
  const updated = await getAppConfigService().setAccessPolicy(name, () => undefined);
  if (!updated) {
    throw new NotFoundError(`Application '${name}' not found`);
  }
  // The review date belongs to the policy. Leaving it behind means the estate
  // view shows a governance review date against an app that is no longer
  // governed.
  await getAppConfigService().updateSystemConfig(name, { reviewBy: undefined });

  let applyError: string | undefined;
  try {
    await ops.reconfigureRoute(name);
  } catch (err) {
    // The gate is already gone from the store, so the removal SUCCEEDED. Only
    // the re-emission failed, which for a removal leaves a stale guard in
    // Caddy — restrictive, not permissive — so this is reported, not an error.
    applyError = err instanceof Error ? err.message : 'Failed to re-emit the route';
  }

  await logActivityFor(auth, { action: 'access-gate-clear', appName: name });

  return c.json(
    success({
      message: `Access gate removed for '${name}'`,
      ...(applyError ? { applyError } : {}),
    })
  );
});

// GET/POST/DELETE /apps/:name/share — owner-initiated sharing (DROP-153).
// Mounted via `apps.route(...)` rather than a second `v1.route('/apps', …)`
// in server.ts, so `apps.use('/:name/*', validateAppName())` above covers
// these paths too (a second top-level mount would bypass it).
apps.route('/', shareRoutes);

/**
 * Scopes an admin may grant via PUT /:name/capabilities. Deliberately a fixed
 * allowlist (not "any string") — this is the only write path that populates
 * `grantedApiScopes`, which platform.ts mints into a real DROP_API_KEY, so an
 * unrecognized scope must be rejected rather than silently granted.
 * See docs/plans/2026-07-11-scoped-provisioning-token.md.
 */
const GRANTABLE_API_SCOPES = ['users:create'] as const;

/** Revoke the app's DROP API key. False means a usable key may remain. */
async function revokeAppKey(name: string): Promise<boolean> {
  try {
    await revokeAppProvisionKey(name);
    return true;
  } catch (err) {
    console.warn(`[apps] could not revoke the API key of ${name}:`, err);
    return false;
  }
}

// PUT /apps/:name/capabilities - Admin: set/clear the capability scopes DROP
// grants this app's injected DROP_API_KEY (e.g. ['users:create']). Admin-only
// gating is applied in server.ts (authMiddleware('admin')), not here. Persists
// through AppConfigService (source of truth, survives restarts) then restarts
// the app so platform.ts (re)mints and injects the scoped key. An empty array
// clears the grant (and, on the next restart, the injected key).
apps.put('/:name/capabilities', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const stateManager = getStateManager();
  const app = stateManager.getApp(name);

  if (!app) {
    throw new NotFoundError(`Application '${name}' not found`);
  }

  const body = (await c.req.json()) as { scopes?: unknown };
  const scopes = body.scopes;

  if (!Array.isArray(scopes) || !scopes.every(s => typeof s === 'string')) {
    throw new ValidationError('scopes must be an array of strings');
  }

  const unknownScopes = scopes.filter(
    s => !(GRANTABLE_API_SCOPES as readonly string[]).includes(s)
  );
  if (unknownScopes.length > 0) {
    throw new ValidationError(`Unknown scope(s): ${unknownScopes.join(', ')}`);
  }

  // Before the grant is written: the restart below would refuse, but by then the
  // grant (a credential the app is handed on its next start) would already be stored.
  // A refused app may still have its grant NARROWED or cleared (the safe direction,
  // and the only way to take a credential back from a suspended app): the new scopes
  // must be a subset of the stored ones, and nothing is restarted.
  const suspended = suspensionRefusal(name);
  const stored: unknown = getAppConfigService().getConfig(name)?.grantedApiScopes ?? [];
  // A hand-edited value that is not a list is not one the new scopes can be compared with.
  const held = Array.isArray(stored) ? stored : null;
  if (suspended && scopes.some(s => !held?.includes(s))) return appSuspendedResponse(c, suspended);
  // Before the key is revoked below: a grant the store would refuse (a worker) changes nothing.
  getAppConfigService().assertWritable(name, { grantedApiScopes: scopes });

  // The key the app was last started with carries the old, wider scopes, and a restart may
  // be refused or fail: a narrowing revokes it before anything else can. So does clearing,
  // whatever is stored, and a request after a failed revocation, by which time the stored
  // scopes may already be the new ones. Any other unchanged grant keeps its key.
  const narrowing =
    scopes.length === 0 ||
    held === null ||
    held.some(s => !scopes.includes(s)) ||
    owedKeyRevocations.has(name);
  if (narrowing && !(await revokeAppKey(name))) {
    return c.json(
      error(
        ErrorCodes.INTERNAL_ERROR,
        `The API key of '${name}' is disabled until DROP restarts, but that could not be saved, ` +
          'and its scopes were not changed. Send the request again.'
      ),
      500
    );
  }

  // grantedApiScopes is a SYSTEM_CONFIG_FIELD — updateConfig strips it, so
  // this uses its unstripped mirror. updateSystemConfig (not
  // upsertSystemConfig): the null-on-missing check has to happen INSIDE the
  // write, or a hasConfig() pre-check would race a concurrent deleteConfig
  // and an upsert would mint exactly the skeleton config this refusal exists
  // to prevent.
  const updatedConfig = await getAppConfigService().updateSystemConfig(name, {
    grantedApiScopes: scopes,
  });
  if (!updatedConfig) {
    // A config that could not be loaded is not "not found": say what it is. The key is revoked by now.
    const unloaded = unloadedConfigResponse(c, name);
    if (unloaded) return unloaded;
    // App exists in state but has no persisted config yet — nothing to grant against.
    throw new NotFoundError(`Application '${name}' not found`);
  }

  // Here and not at the end: the stored grant has changed, whatever happens next.
  const recorded = logActivityFor(auth, {
    action: 'grant-capabilities',
    appName: name,
    ...(suspended ? { detail: 'Narrowed while the app is suspended; not restarted' } : {}),
  });

  // Again: a start already under way may have minted a key from the old scopes since.
  // Before the record is awaited: a later grant's start would mint its key in that
  // wait, and this revocation would take it.
  const revoking = narrowing ? revokeAppKey(name) : Promise.resolve(true);
  const [, revoked] = await Promise.all([recorded, revoking]);
  if (!revoked) {
    return c.json(
      error(
        ErrorCodes.INTERNAL_ERROR,
        `The scopes of '${name}' were changed. Its API key is disabled until DROP restarts, ` +
          'but that could not be saved. Send the request again.'
      ),
      500
    );
  }

  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform operations unavailable'), 503);
  }

  if (!suspended) {
    try {
      await ops.restartApp(name);
    } catch (err) {
      if (err instanceof AppSuspendedError) {
        return appSuspendedResponse(c, err);
      }
      if (err instanceof AppInProgressError || err instanceof StaleDependenciesError) {
        return c.json(error(ErrorCodes.CONFLICT, err.message), 409);
      }
      if (err instanceof AppNeedsConfigError) {
        return c.json(
          error(
            ErrorCodes.CONFLICT,
            needsConfigDetail(err, name)
          ),
          409
        );
      }
      if (err instanceof NotSupportedOnWorkerError) throw err;
      const message = err instanceof Error ? err.message : 'Failed to restart';
      return c.json(error(ErrorCodes.INTERNAL_ERROR, message), 500);
    }
  }

  return c.json(
    success({
      message:
        scopes.length > 0
          ? `Capabilities granted for '${name}'`
          : `Capabilities cleared for '${name}'`,
      grantedApiScopes: scopes,
    })
  );
});

// PUT /apps/:name/domain - Set (or clear) the custom domain. Records it only:
// it is routed once verified (POST /apps/:name/domain/verify, #302). The
// response carries the status, which lists the DNS record to create.
//
// The shared rules (customDomainProblem) include the platform's own host: it
// is not an app, so the cross-tenant owner map does not cover it, and claiming
// it would put a tenant in front of DROP's own OAuth and MCP endpoints.
apps.put('/:name/domain', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const body = await c.req.json<{ domain?: string }>();
  const app = getStateManager().getApp(name);

  if (!app || !canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }

  const domain = body.domain?.trim() || undefined;
  await setCustomDomain(name, domain);

  return c.json(
    success({
      message: domain
        ? `Domain set to ${domain}. Create a DNS record below, then verify it.`
        : 'Domain removed',
      domain,
      status: await customDomainStatus(name),
    })
  );
});

// GET /apps/:name/domain - The custom domain, the DNS record to create, whether
// DNS points here yet, and the certificate once routed (#302). Read-only.
apps.get('/:name/domain', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const app = getStateManager().getApp(name);
  if (!app || !canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }
  return c.json(success(await customDomainStatus(name)));
});

// POST /apps/:name/domain/verify - Check DNS and, once it points here, route
// the domain so Caddy obtains its certificate (#302). Idempotent: poll it.
apps.post('/:name/domain/verify', async c => {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const name = c.req.param('name');
  const app = getStateManager().getApp(name);
  if (!app || !canAccess(auth, app)) {
    throw new NotFoundError(`Application '${name}' not found`);
  }
  const status = await customDomainStatus(name, { verify: true });
  if (status.state === 'verified') {
    await logActivityFor(auth, { action: 'domain-verified', appName: name, detail: status.domain ?? undefined });
  }
  return c.json(success(status));
});

// POST /:name/migrate-runtime — Admin: move an app between PM2 and Docker.
// Stops the current runtime, updates appconf, and triggers a redeploy via
// app:detected so the platform restarts the app in the new runtime.
apps.post('/:name/migrate-runtime', async c => {
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  if (authCtx && authCtx.role !== 'admin') {
    return c.json(
      error(ErrorCodes.UNAUTHORIZED, 'Admin access required for runtime migration'),
      403
    );
  }

  const appName = c.req.param('name');
  const configService = getAppConfigService();
  const config = configService.getConfig(appName);
  if (!config) {
    return c.json(error(ErrorCodes.NOT_FOUND, `App '${appName}' not found`), 404);
  }

  let body: { targetRuntime?: string } = {};
  try {
    body = await c.req.json();
  } catch {
    // No body — default to docker
  }

  const targetRuntime: RuntimeType = body.targetRuntime === 'pm2' ? 'pm2' : 'docker';

  try {
    const result = await migrateAppRuntime(appName, targetRuntime);

    // Trigger rebuild + restart in the new runtime (only if the app was not
    // intentionally stopped by the user — mirrors platform's own logic).
    const stateManager = getStateManager();
    const appState = stateManager.getApp(appName);
    if (appState?.status !== 'stopped') {
      const appPath = config.path || path.join(getAppsDirectory(), appName);
      eventBus.publish('app:detected', {
        name: appName,
        path: appPath,
        type: config.type,
        timestamp: new Date(),
        // The last app:detected publisher with a real caller behind it. Left
        // unnamed the rebuild keys as watcher automation rather than the admin.
        principalId: authCtx?.principalId,
        actorUserId: authCtx?.userId,
      });
    }

    await logActivityFor(authCtx, {
      action: 'migrate-runtime',
      appName,
    });

    return c.json(
      success({
        appName: result.appName,
        from: result.from,
        to: result.to,
        redeploying: appState?.status !== 'stopped',
      })
    );
  } catch (err) {
    return c.json(
      error(ErrorCodes.INTERNAL_ERROR, err instanceof Error ? err.message : 'Migration failed'),
      500
    );
  }
});

export default apps;
