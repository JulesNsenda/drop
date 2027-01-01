/**
 * Admin Routes
 *
 * Admin-only endpoints for platform management.
 */

import { Hono } from 'hono';
import * as crypto from 'crypto';
import { success, error, ErrorCodes } from '../types';
import { getActivityLog } from '../../managers/activity';
import {
  suspendUser,
  updateUser,
  listUsers,
  isAuthEnabled,
  hasNoWorkingLoginMethod,
  NO_LOGIN_METHOD_WARNING,
  AuthContext,
} from '../middleware/auth';
import { interactiveSessionOnly } from '../access';
import { getStateManager } from '../../managers/app/state-manager';
import { getAppRuntime } from '../../managers/runtime';
import { logActivityFor } from '../../managers/activity';
import { getDiskFreeMb } from '../../utils/disk';
import { getSettingsManager } from '../../managers/settings/settings-manager';
import type { MailSettings } from '../../managers/settings/settings-manager';
import { normalizePublicUrl } from '../../utils/url-validator';
import { getPublicUrl, setPublicUrl, isAccessGateEnabled, getIsolationMode } from '../runtime-config';
import { getMailCredentialStore, clearMailCredential } from '../../managers/mailer/mail-credential';
import { sendMeteredMail } from './mail-quota';
import nodesRoutes from './admin.nodes';
import { getPlatformOps, AppSuspendedError } from '../platform-ops';
import { appSuspendedResponse } from './suspension-response';
import { refusalForApp, childrenOf } from '../../core/suspension-policy';
import { getAppConfigServiceOrNull } from '../../managers/app/app-config';
import {
  getObjectStorageProvisioner,
  getStorageCredentialStore,
  AWS_REGION_RE,
  AllocationStoreCorruptError,
  BUCKET_PREFIX_RE,
} from '../../managers/object-storage';
import type { ObjectStorageSettings } from '../../managers/settings/settings-manager';

const admin = new Hono();

admin.route('/nodes', nodesRoutes);

type SettingsSource = 'stored' | 'env' | 'unset';

/** Shared payload shape for GET /settings and the "cleared" branch of PUT /settings/public-url. */
function buildSettingsPayload(): { publicUrl: string | null; source: SettingsSource; storedPublicUrl: string | null } {
  const storedPublicUrl = getSettingsManager().getStoredPublicUrl() ?? null;
  const source: SettingsSource = storedPublicUrl ? 'stored' : process.env.DROP_PUBLIC_URL ? 'env' : 'unset';
  return {
    publicUrl: getPublicUrl() ?? null,
    source,
    storedPublicUrl,
  };
}

interface GithubWebhookPayload {
  configured: boolean;
  source: SettingsSource;
  payloadUrl: string | null;
}

/**
 * Status block for the GitHub webhook HMAC secret (stored value wins over
 * DROP_GITHUB_WEBHOOK_SECRET — see src/api/routes/git-deploy.ts). Used by
 * GET /admin/settings and by the generate/PUT responses below; never
 * includes the secret value itself.
 */
function buildGithubWebhookPayload(): GithubWebhookPayload {
  const stored = getSettingsManager().getGithubWebhookSecret();
  const source: SettingsSource = stored ? 'stored' : process.env.DROP_GITHUB_WEBHOOK_SECRET ? 'env' : 'unset';
  const publicUrl = getPublicUrl();
  return {
    configured: source !== 'unset',
    source,
    payloadUrl: publicUrl ? `${publicUrl}/api/v1/git/webhook` : null,
  };
}

/**
 * Status block for the non-admin MCP-connector toggle (PRD: multi-user MCP
 * connectors). Kept separate from buildSettingsPayload() — that helper is
 * also used by the "cleared" branch of PUT /settings/public-url, and adding
 * this field there would silently change that endpoint's response shape too.
 */
function buildUserConnectorsPayload(): { enabled: boolean } {
  return { enabled: getSettingsManager().getUserConnectorsEnabled() };
}

/**
 * Status block for the DROP-153 app-sharing toggle. Kept separate from
 * buildUserConnectorsPayload() for the same reason that one is kept separate
 * from buildSettingsPayload() — a distinct product surface with its own
 * default (DISABLED — see the `appSharingEnabled` field comment in
 * SettingsManager), not a variant to fold into an existing payload shape.
 */
function buildAppSharingPayload(): { enabled: boolean } {
  return { enabled: getSettingsManager().getAppSharingEnabled() };
}

/**
 * Status block for the DROP-155 guest-invite toggle.
 *
 * Reported beside `appSharing` rather than inside `mail`, and that placement
 * is the argument for why it is a separate flag at all: this gates a SHARING
 * capability — whether an owner may admit someone with no DROP account — and
 * only incidentally causes mail to be sent. Folding it into the mail payload
 * would file it as a relay setting and invite the next reader to collapse it
 * into `shareNotificationsEnabled`, which gates a strictly smaller thing
 * (mail to an address DROP already holds, put there by an admin).
 */
function buildGuestInvitesPayload(): { enabled: boolean } {
  return { enabled: getSettingsManager().getGuestInvitesEnabled() };
}

interface MailPayload {
  host?: string;
  port?: number;
  secure?: boolean;
  user?: string;
  from?: string;
  shareNotificationsEnabled: boolean;
  /**
   * Whether the mailer currently has a password to authenticate with (env
   * `DROP_SMTP_PASSWORD`, or a structurally-valid stored credential file).
   * Computed via `hasStoredCredential()`, never `resolveMailPassword()` —
   * the latter decrypts the live plaintext into the heap, which this status
   * block has no reason to do just to compute a boolean (see
   * `hasStoredCredential()`'s own doc in `mail-credential.ts`); the
   * plaintext itself must never reach a route response either way. This is
   * honest about the DROP-154 §3 host/credential coupling: changing
   * `smtpHost` clears the stored credential (a different host means the
   * saved password is for a relay that no longer matches), so this flips to
   * `false` immediately after a `PUT /settings/mail` that changes `host` —
   * the route below now calls `clearMailCredential()` explicitly, before
   * persisting the new host, rather than that being an implicit side effect
   * of the settings write.
   */
  credentialConfigured: boolean;
}

/**
 * Status block for the DROP-154 mail settings (SMTP relay config + the
 * `shareNotificationsEnabled` toggle). Kept separate from the other
 * build*Payload() helpers for the same reason those are kept separate from
 * each other — a distinct product surface with its own shape, not a variant
 * to fold into an existing payload. Never includes the password, in any
 * form — see `credentialConfigured` above.
 */
async function buildMailPayload(): Promise<MailPayload> {
  const mail = getSettingsManager().getMailSettings();
  const credentialConfigured = await getMailCredentialStore().hasStoredCredential();
  return {
    host: mail.host,
    port: mail.port,
    secure: mail.secure,
    user: mail.user,
    from: mail.from,
    shareNotificationsEnabled: getSettingsManager().getShareNotificationsEnabled(),
    credentialConfigured,
  };
}

const GITHUB_WEBHOOK_SECRET_MIN_LENGTH = 8;
const GITHUB_WEBHOOK_SECRET_MAX_LENGTH = 256;
// eslint-disable-next-line no-control-regex -- deliberately matching ASCII control chars (incl. DEL) to reject them.
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

/**
 * The request body shape every settings PUT below requires: a JSON object,
 * not null and not an array. Without it a body of `null` or `[]` dereferences
 * a property access into a TypeError that surfaces as a 500 — a poor answer
 * from a validator whose whole contract is "reject rather than coerce".
 */
function isJsonObjectBody(body: unknown): body is Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body);
}

/**
 * Strict boolean field extraction for the two-state policy toggles below
 * (user-connectors, app-sharing): `undefined` means "reject", never "treat
 * as false" — these are not clear-to-fall-back fields like publicUrl or the
 * webhook secret.
 */
function requireBooleanField(body: Record<string, unknown>, field: string): boolean | undefined {
  const value = body[field];
  return typeof value === 'boolean' ? value : undefined;
}

// GET /admin/activity - Activity log (paginated)
admin.get('/activity', async (c) => {
  const limit = parseInt(c.req.query('limit') || '50', 10);
  const offset = parseInt(c.req.query('offset') || '0', 10);

  const log = getActivityLog();
  const { entries, total } = log.getEntries(limit, offset);

  return c.json(success(entries, { total, limit, offset }));
});

// POST /admin/users/:id/suspend - Suspend a user account
// Disables login and stops all their running apps.
admin.post('/users/:id/suspend', async (c) => {
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const userId = c.req.param('id');

  try {
    const suspended = await suspendUser(userId);
    if (!suspended) {
      return c.json(error(ErrorCodes.NOT_FOUND, 'User not found'), 404);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Suspend failed';
    return c.json(error(ErrorCodes.BAD_REQUEST, msg), 400);
  }

  // Stop all running apps owned by this user
  const stateManager = getStateManager();
  const runtime = getAppRuntime();
  const userApps = stateManager.getAllApps().filter((a) => a.userId === userId);
  const stopErrors: string[] = [];
  for (const app of userApps) {
    try {
      await runtime.stop(app.name);
      await stateManager.setAppStatus(app.name, 'stopped');
    } catch (err) {
      stopErrors.push(`${app.name}: ${err instanceof Error ? err.message : 'stop failed'}`);
    }
  }

  await logActivityFor(authCtx, {
    action: 'suspend',
    detail: `Suspended user ${userId}; stopped ${userApps.length} app(s)`,
  });

  return c.json(
    success({
      suspended: true,
      appsStoppedCount: userApps.length - stopErrors.length,
      stopErrors: stopErrors.length > 0 ? stopErrors : undefined,
    })
  );
});

// POST /admin/users/:id/unsuspend - Re-enable a suspended user account
admin.post('/users/:id/unsuspend', async (c) => {
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const userId = c.req.param('id');

  const updated = await updateUser(userId, { enabled: true });
  if (!updated) {
    return c.json(error(ErrorCodes.NOT_FOUND, 'User not found'), 404);
  }

  await logActivityFor(authCtx, {
    action: 'unsuspend',
    detail: `Unsuspended user ${userId}`,
  });

  // A passwordless account whose identities predate the suspension has no way in.
  const warning = hasNoWorkingLoginMethod(userId) ? NO_LOGIN_METHOD_WARNING : undefined;
  return c.json(success({ suspended: false, ...(warning ? { warning } : {}) }));
});

// GET /admin/quota - Platform-wide quota / resource summary (df-style)
admin.get('/quota', async (c) => {
  const stateManager = getStateManager();
  const allApps = stateManager.getAllApps();
  const users = listUsers();

  const appsDir = process.env.DROP_APPS_DIR || '';
  const freeDiskMb = appsDir ? await getDiskFreeMb(appsDir).catch(() => null) : null;

  const byUser = users.map((u) => {
    const uApps = allApps.filter((a) => a.userId === u.id);
    return {
      userId: u.id,
      username: u.username,
      enabled: (u as any).enabled !== false,
      appCount: uApps.length,
      runningCount: uApps.filter((a) => a.status === 'running').length,
    };
  });

  const buildingApps = allApps.filter((a) => a.status === 'building');

  return c.json(
    success({
      apps: {
        total: allApps.length,
        running: allApps.filter((a) => a.status === 'running').length,
        building: buildingApps.length,
        buildingApps: buildingApps.map((a) => a.name),
        errored: allApps.filter((a) => a.status === 'errored').length,
      },
      disk: freeDiskMb !== null ? { freeMb: Math.round(freeDiskMb) } : null,
      byUser,
    })
  );
});

/** Suspensions match names ignoring case, so an app that differs only in case cannot be told apart from this one. */
function caseCollisionMessage(appName: string, names: string[]): string {
  return `'${appName}' differs only in case from ${names.map((n) => `'${n}'`).join(', ')}; suspensions match names ignoring case, so it cannot be changed without affecting them`;
}

// POST /admin/apps/:name/suspend - Take an app down until an admin lifts it
// The suspension is a durable, name-keyed record (see managers/suspension):
// every start path refuses while it exists, so the owner's start does not undo
// it. The body may carry an optional `{ reason }`.
admin.post('/apps/:name/suspend', async (c) => {
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const appName = c.req.param('name');
  const stateManager = getStateManager();
  const app = stateManager.getApp(appName);

  // A folder-dropped container has no state entry of its own, only children.
  if (!app && childrenOf(appName).length === 0) {
    return c.json(error(ErrorCodes.NOT_FOUND, `Application '${appName}' not found`), 404);
  }

  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform operations unavailable'), 503);
  }

  let reason: string | undefined;
  try {
    const body = (await c.req.json()) as { reason?: unknown };
    if (typeof body?.reason === 'string' && body.reason.trim()) reason = body.reason.trim().slice(0, 500);
  } catch {
    // No body, or not JSON: a suspension needs no reason.
  }

  let result;
  try {
    result = await ops.suspendApp(appName, authCtx?.userId ?? 'admin', reason);
  } catch (err) {
    // The record could not be written, so nothing was stopped: say so.
    const message = err instanceof Error ? err.message : 'Suspend failed';
    return c.json(error(ErrorCodes.INTERNAL_ERROR, `Could not suspend '${appName}': ${message}`), 500);
  }

  if ('refused' in result) {
    return c.json(error(ErrorCodes.CONFLICT, caseCollisionMessage(appName, result.names), { names: result.names }), 409);
  }

  await logActivityFor(authCtx, {
    action: 'suspend',
    appName,
    detail:
      (reason ? `App suspended by admin: ${reason}` : 'App suspended by admin') +
      (result.stopErrors && result.stopErrors.length > 0 ? `; NOT fully stopped: ${result.stopErrors.join('; ')}` : ''),
  });

  return c.json(
    success({
      appName,
      suspended: true,
      stopErrors: result.stopErrors && result.stopErrors.length > 0 ? result.stopErrors : undefined,
    })
  );
});

// POST /admin/apps/:name/unsuspend - Lift an app suspension
// The app is left stopped: its owner starts it deliberately. Human sessions
// only, like the other admin acts an agent credential must not perform.
admin.post('/apps/:name/unsuspend', async (c) => {
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const appName = c.req.param('name');

  if (authCtx || isAuthEnabled()) {
    const gate = interactiveSessionOnly(authCtx, 'Lifting an app suspension');
    if (!gate.ok) return c.json(error(ErrorCodes.UNAUTHORIZED, gate.message), 403);
  }

  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform operations unavailable'), 503);
  }

  let lifted: boolean;
  try {
    const result = await ops.unsuspendApp(appName);
    if ('refused' in result) {
      return c.json(error(ErrorCodes.CONFLICT, caseCollisionMessage(appName, result.names), { names: result.names }), 409);
    }
    lifted = result.unsuspended;
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unsuspend failed';
    return c.json(error(ErrorCodes.INTERNAL_ERROR, `Could not lift the suspension of '${appName}': ${message}`), 500);
  }
  // Lifting a suspension never lifts this one: only repairing or removing the file does.
  const holder = refusalForApp(appName);
  const unloaded =
    holder?.reason === 'config-unreadable' ? new AppSuspendedError(appName, holder.reason) : undefined;
  if (!lifted) {
    if (unloaded) return appSuspendedResponse(c, unloaded);
    // A member of a suspended group has no record of its own: say whose it is.
    const detail =
      holder?.reason === 'record' && holder.via !== undefined
        ? `Application '${appName}' has no suspension of its own: it is suspended because '${holder.via}' is suspended. Lift that one.`
        : `Application '${appName}' is not suspended`;
    return c.json(error(ErrorCodes.NOT_FOUND, detail), 404);
  }

  await logActivityFor(authCtx, {
    action: 'unsuspend',
    appName,
    detail: 'App suspension lifted by admin',
  });

  return c.json(success({ appName, suspended: false, ...(unloaded ? { stillRefused: unloaded.message } : {}) }));
});

// GET /admin/settings - Platform settings: the public base URL / OAuth
// issuer override (PRD-041) plus the GitHub webhook secret status and the
// non-admin MCP-connector toggle.
/**
 * The isolation mode, for the admin surface.
 *
 * `config.isolation` is the single biggest behavioural switch on the platform —
 * it decides whether tenant code runs as a host process under PM2 or in a
 * container, and with it the `DATABASE_URL` shape, `DROP_API_URL`, how health
 * is probed, and whether multi-user mode is allowed at all. Until now it was
 * inferable only from the process environment or from an app's symptoms.
 *
 * Reported READ-ONLY, with the reason attached rather than left to be
 * rediscovered: the platform selects its `AppRuntime` implementation exactly
 * once at boot, and `getAppRuntime()` throws if a different type is later
 * requested. A settings-backed switch would therefore report a mode the running
 * platform is not in — worse than offering no switch. `changeWith` names what
 * an operator must actually do, so the surface answers the question instead of
 * only raising it.
 */
function buildIsolationPayload(): {
  mode: 'none' | 'docker';
  configurable: false;
  changeWith: string;
  note: string;
} {
  return {
    mode: getIsolationMode(),
    configurable: false,
    changeWith: 'DROP_ISOLATION=docker|none (or --isolation), then restart the platform',
    note:
      'Chosen once at startup — the app runtime is selected from it and cannot be swapped ' +
      'while the platform is running. Existing apps move between runtimes with ' +
      '`drop migrate-runtime`.',
  };
}

/**
 * The SQL console's on/off state, for GET /admin/settings.
 *
 * `catalogVisibility` travels WITH the flag rather than living only in a doc:
 * it is the property an operator is accepting by turning this on, and a
 * settings API that reports `{enabled: false}` and nothing else invites the
 * reader to treat it as an ordinary feature toggle.
 */
function buildSqlConsolePayload(): { enabled: boolean; adminOnly: true; catalogVisibility: string } {
  return {
    enabled: getSettingsManager().getSqlConsoleEnabled(),
    adminOnly: true,
    catalogVisibility:
      'Any arbitrary query can read the shared PostgreSQL catalogs, which list every ' +
      'database and role on this server. No privilege setting closes that, which is why ' +
      'the console is admin-only.',
  };
}

admin.get('/settings', async (c) => {
  return c.json(
    success({
      ...buildSettingsPayload(),
      githubWebhook: buildGithubWebhookPayload(),
      userConnectors: buildUserConnectorsPayload(),
      appSharing: buildAppSharingPayload(),
      guestInvites: buildGuestInvitesPayload(),
      mail: await buildMailPayload(),
      isolation: buildIsolationPayload(),
      sqlConsole: buildSqlConsolePayload(),
      objectStorage: await buildObjectStoragePayload(),
    })
  );
});

/**
 * A new public URL changes which tenant hostnames are refused (names under the
 * platform's own host), and routes are otherwise only written on deploy. Re-emit
 * every app that carries drop.yaml `domains` or a verified custom domain so
 * newly covered names stop being served now. Covers every app with a port, not
 * just those declaring domains: a default or group hostname can become the
 * platform host too. Best-effort per app: a deploy in flight writes its own
 * route.
 */
async function reemitHostRoutes(): Promise<void> {
  const ops = getPlatformOps();
  const configs = getAppConfigServiceOrNull();
  if (!ops || !configs) return;
  for (const config of configs.getAllConfigs()) {
    if (!config.port) continue;
    try {
      await ops.reconfigureRoute(config.name);
    } catch {
      // In flight (AppInProgressError) or unroutable; the next deploy re-checks.
    }
  }
}

// PUT /admin/settings/public-url - Set or clear the admin override for
// DROP_PUBLIC_URL (the OAuth issuer/resource base). Security-adjacent:
// validated HTTPS-only (except localhost) via normalizePublicUrl, and a
// bad/empty value fails CLOSED — it never derives an issuer from the Host
// header. Updates both the persisted store and the live runtime config so
// the change takes effect immediately, without a restart.
admin.put('/settings/public-url', async (c) => {
  const body = (await c.req.json()) as { publicUrl?: unknown };
  const input = body.publicUrl;

  if (input === null || input === undefined || input === '') {
    await getSettingsManager().setPublicUrl(undefined);
    setPublicUrl(undefined);
    await reemitHostRoutes();
    return c.json(success(buildSettingsPayload()));
  }

  if (typeof input !== 'string') {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'publicUrl must be a string or null'), 400);
  }

  const result = normalizePublicUrl(input);
  if (!result.ok) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, result.reason), 400);
  }

  await getSettingsManager().setPublicUrl(result.value);
  setPublicUrl(result.value);
  await reemitHostRoutes();

  return c.json(success({ publicUrl: result.value, source: 'stored' as const, storedPublicUrl: result.value }));
});

// POST /admin/settings/github-webhook-secret/generate - Generate a new random
// GitHub webhook HMAC secret, store it, and reveal it exactly once in this
// response (it never appears in any other response, including GET /settings).
admin.post('/settings/github-webhook-secret/generate', async (c) => {
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;

  const secret = crypto.randomBytes(32).toString('hex');
  await getSettingsManager().setGithubWebhookSecret(secret);

  await logActivityFor(authCtx, {
    action: 'github-webhook-secret-generate',
  });

  return c.json(success({ secret, ...buildGithubWebhookPayload() }));
});

// PUT /admin/settings/github-webhook-secret - Set or clear the stored GitHub
// webhook HMAC secret. `null`/empty/whitespace-only clears it (mirrors
// PUT /settings/public-url — no separate DELETE). The secret value is never
// echoed back, in either the success or the validation-error response.
admin.put('/settings/github-webhook-secret', async (c) => {
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const body = (await c.req.json()) as unknown;

  if (!isJsonObjectBody(body)) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'Request body must be a JSON object'), 400);
  }

  const input = body.secret;

  if (input === null || input === undefined || (typeof input === 'string' && input.trim() === '')) {
    await getSettingsManager().setGithubWebhookSecret(undefined);
    await logActivityFor(authCtx, {
      action: 'github-webhook-secret-clear',
    });
    return c.json(success(buildGithubWebhookPayload()));
  }

  if (typeof input !== 'string') {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'secret must be a string or null'), 400);
  }

  const trimmed = input.trim();
  if (trimmed.length < GITHUB_WEBHOOK_SECRET_MIN_LENGTH) {
    return c.json(
      error(
        ErrorCodes.VALIDATION_ERROR,
        `Secret must be at least ${GITHUB_WEBHOOK_SECRET_MIN_LENGTH} characters — generate one instead`
      ),
      400
    );
  }
  if (trimmed.length > GITHUB_WEBHOOK_SECRET_MAX_LENGTH) {
    return c.json(
      error(ErrorCodes.VALIDATION_ERROR, `Secret must be at most ${GITHUB_WEBHOOK_SECRET_MAX_LENGTH} characters`),
      400
    );
  }
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'Secret must contain only printable characters'), 400);
  }

  await getSettingsManager().setGithubWebhookSecret(trimmed);
  await logActivityFor(authCtx, {
    action: 'github-webhook-secret-set',
  });

  return c.json(success(buildGithubWebhookPayload()));
});

// PUT /admin/settings/user-connectors - Gate whether non-admin (`user`-role)
// accounts may set up a claude.ai MCP connector. Strict boolean: this is a
// two-state policy toggle, not a "clear to fall back" field like publicUrl
// or the webhook secret, so a non-boolean is rejected rather than coerced or
// treated as a clear.
admin.put('/settings/user-connectors', async (c) => {
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const body = (await c.req.json()) as unknown;

  if (!isJsonObjectBody(body)) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'Request body must be a JSON object'), 400);
  }

  const input = requireBooleanField(body, 'enabled');
  if (input === undefined) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'enabled must be a boolean'), 400);
  }

  await getSettingsManager().setUserConnectorsEnabled(input);

  await logActivityFor(authCtx, {
    action: 'user-connectors-set',
    detail: `Non-admin MCP connectors ${input ? 'enabled' : 'disabled'}`,
  });

  return c.json(success(buildUserConnectorsPayload()));
});

// PUT /admin/settings/app-sharing - Gate whether an app's OWNER may share it
// (DROP-153's `/apps/:name/share` routes). Same strict-boolean shape as PUT
// /settings/user-connectors above: a two-state policy toggle, not a
// "clear to fall back" field, so a non-boolean is rejected rather than
// coerced or treated as a clear.
admin.put('/settings/app-sharing', async (c) => {
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const body = (await c.req.json()) as unknown;

  if (!isJsonObjectBody(body)) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'Request body must be a JSON object'), 400);
  }

  const input = requireBooleanField(body, 'enabled');
  if (input === undefined) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'enabled must be a boolean'), 400);
  }

  await getSettingsManager().setAppSharingEnabled(input);

  await logActivityFor(authCtx, {
    action: 'app-sharing-set',
    detail: `App sharing ${input ? 'enabled' : 'disabled'}`,
  });

  // Reported HERE, not as a boot warning: the gate switch is a boot-time env
  // var while this setting is runtime-settable, so the contradiction is
  // created by this request and a boot check could never see it.
  const warning =
    input && !isAccessGateEnabled()
      ? 'App sharing is enabled, but the access gate is switched off ' +
        '(DROP_FEATURE_ACCESS_GATE=false), so sharing an app will be refused until ' +
        'the gate is turned back on and the platform restarted.'
      : undefined;

  return c.json(success({ ...buildAppSharingPayload(), ...(warning ? { warning } : {}) }));
});

// PUT /admin/settings/guest-invites - Gate whether an owner may invite someone
// with NO DROP account (DROP-155's `{ email }` branch on POST /apps/:name/share).
//
// Its OWN route rather than a field on PUT /settings/mail, mirroring
// /settings/app-sharing above: this is a sharing capability, not a relay
// setting. Same strict-boolean shape as its two siblings — a two-state policy
// toggle, not a "clear to fall back" field, so a non-boolean is rejected
// rather than coerced.
admin.put('/settings/guest-invites', async (c) => {
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const body = (await c.req.json()) as unknown;

  if (!isJsonObjectBody(body)) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'Request body must be a JSON object'), 400);
  }

  const input = requireBooleanField(body, 'enabled');
  if (input === undefined) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'enabled must be a boolean'), 400);
  }

  await getSettingsManager().setGuestInvitesEnabled(input);

  await logActivityFor(authCtx, {
    action: 'guest-invites-set',
    detail: `Guest invites ${input ? 'enabled' : 'disabled'}`,
  });

  // TWO contradictions are reachable here, and both are created by this
  // request rather than by boot, so neither could be reported by a startup
  // check. Enabling guest invites while app sharing is off makes the branch
  // unreachable (owners cannot reach /share at all); enabling it with no relay
  // configured means the invite mail cannot be delivered — which is survivable,
  // because the invite URL comes back on the response in exactly that case,
  // but it is not what an operator flipping this switch expects.
  const warnings: string[] = [];
  if (!input) {
    // Said plainly, because the switch does more than its name suggests and an
    // operator reaching for it in an incident needs to know which.
    warnings.push(
      'Guest access is now OFF platform-wide: no new invitations, no redemptions, and every ' +
        'existing guest session stops opening its app immediately. Nothing is deleted — turning ' +
        'this back on restores the guests and grants that were already there.'
    );
  }
  if (input && !getSettingsManager().getAppSharingEnabled()) {
    warnings.push(
      'Guest invites are enabled, but owner-initiated app sharing is disabled, so no owner can ' +
        'reach the invite route until app sharing is turned on.'
    );
  }
  if (input && !getSettingsManager().getMailSettings().host) {
    warnings.push(
      'Guest invites are enabled, but no SMTP relay is configured, so invitation emails cannot ' +
        'be delivered. The invite link is returned to the person who created it instead.'
    );
  }

  return c.json(
    success({
      ...buildGuestInvitesPayload(),
      ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
    })
  );
});

const MAIL_PORT_MIN = 1;
const MAIL_PORT_MAX = 65535;

// `,`/`;` are the address-LIST separators `mailer.ts`'s own
// `ADDRESS_SEPARATOR_RE` rejects at send time (nodemailer fans a list out to
// every address it finds). Rejecting them here too, for `from`/`user` only,
// means `PUT /settings/mail {"from":"a@b.c,d@e.f"}` 400s at configuration
// time instead of returning 200 and then failing every subsequent send
// `unavailable` forever with nothing anywhere to explain why — `host` has no
// such reason to reject a comma, so it keeps the plain form.
const MAIL_ADDRESS_SEPARATOR_PATTERN = /[,;]/;

/**
 * Validates one of `MailSettings`' free-text fields (`host`/`user`/`from`):
 * `null` or an empty/whitespace-only string clears the field (mirrors
 * `PUT /settings/github-webhook-secret`'s null-clears shape); a control
 * character (including CR/LF/NUL — `CONTROL_CHAR_PATTERN` covers `\x00-\x1f`)
 * is refused rather than persisted, so a header-injection payload never even
 * reaches disk — `mailer.ts` re-checks independently at send time, but this
 * is the route's own boundary, not a substitute for that one. `from`/`user`
 * additionally reject `,`/`;` via `rejectAddressSeparators` — see
 * `MAIL_ADDRESS_SEPARATOR_PATTERN` above.
 */
function normalizeMailStringField(
  value: unknown,
  opts: { rejectAddressSeparators?: boolean } = {}
): { ok: true; value: string | undefined } | { ok: false } {
  if (value === null) return { ok: true, value: undefined };
  if (typeof value !== 'string') return { ok: false };
  const trimmed = value.trim();
  if (CONTROL_CHAR_PATTERN.test(trimmed)) return { ok: false };
  if (opts.rejectAddressSeparators && MAIL_ADDRESS_SEPARATOR_PATTERN.test(trimmed)) return { ok: false };
  return { ok: true, value: trimmed === '' ? undefined : trimmed };
}

/**
 * Validates and applies one of the two single-address `MailSettings` fields
 * (`user`/`from`) onto `partial`, in place — `user` and `from` differ only in
 * which field they read/write and name in the error, so this is the one
 * place that distinction lives; `host`/`port`/`secure` genuinely differ from
 * each other (and from these two) and stay as their own inline blocks below.
 */
function applyMailAddressField(
  body: Record<string, unknown>,
  field: 'user' | 'from',
  partial: MailSettings
): { ok: true } | { ok: false; message: string } {
  const result = normalizeMailStringField(body[field], { rejectAddressSeparators: true });
  if (!result.ok) {
    return { ok: false, message: `${field} must be a single-address string or null` };
  }
  partial[field] = result.value;
  return { ok: true };
}

/**
 * Guard for the mail routes that can reach or exfiltrate the relay
 * credential (`PUT /settings/mail`, `PUT /settings/mail/credential`,
 * `POST /mail/test`). Mirrors `requireAuthForAccessRoutes`
 * (`access-limits.ts`): the admin role floor for `/admin/*` is applied in
 * `server.ts`, but that registration lives inside
 * `if (this.config.enableAuth && isAuthEnabled())` — so on an auth-disabled
 * box no middleware is registered for these paths at all, and these routes
 * are the only thing standing between an anonymous caller and the operator's
 * real SMTP relay password.
 */
function requireAuthForMailRoutes(): string | null {
  if (!isAuthEnabled()) {
    return 'Mail settings are unavailable when authentication is disabled.';
  }
  return null;
}

// PUT /admin/settings/mail - Set (or, per field, clear) the non-secret SMTP
// relay settings plus the shareNotificationsEnabled toggle. NEVER the
// password — see PUT /settings/mail/credential below.
//
// `setMailSettings` distinguishes KEY PRESENCE from value truthiness
// (`{ host: undefined }` deliberately wipes the host) — so `partial` below is
// built field-by-field from what the body actually CONTAINS, never by
// spreading the body in. A field omitted from the body is left untouched.
//
// Every field is validated BEFORE either settings-manager write below, so a
// bad field 400s without any partial mutation — `setMailSettings` is called
// at most once, and only after every field in the body has passed.
//
// The host-change credential clear (DROP-154 Gate 2 §1) is enforced HERE,
// not inside `setMailSettings` — that write is a platform-generic store that
// must not import the mailer (see `setMailSettings`'s own doc). `clearMailCredential()`
// runs BEFORE `setMailSettings()`, and only when it succeeds does the new
// host get persisted: the old ordering (persist-then-clear) would leave the
// new host on disk with the OLD password still valid if the clear then
// failed — exactly the exfiltration path this exists to close (an admin
// repoints `smtpHost` at a host they control, then `POST /admin/mail/test`
// hands them the operator's real relay password via SMTP AUTH).
admin.put('/settings/mail', async (c) => {
  const authRefusal = requireAuthForMailRoutes();
  if (authRefusal) return c.json(error(ErrorCodes.UNAUTHORIZED, authRefusal), 401);

  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const body = (await c.req.json()) as unknown;

  if (!isJsonObjectBody(body)) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'Request body must be a JSON object'), 400);
  }

  const partial: MailSettings = {};

  if ('host' in body) {
    const result = normalizeMailStringField(body.host);
    if (!result.ok) {
      return c.json(error(ErrorCodes.VALIDATION_ERROR, 'host must be a string or null'), 400);
    }
    partial.host = result.value;
  }

  if ('port' in body) {
    const value = body.port;
    if (value === null) {
      partial.port = undefined;
    } else if (typeof value !== 'number' || !Number.isInteger(value) || value < MAIL_PORT_MIN || value > MAIL_PORT_MAX) {
      return c.json(
        error(ErrorCodes.VALIDATION_ERROR, `port must be an integer between ${MAIL_PORT_MIN} and ${MAIL_PORT_MAX}, or null`),
        400
      );
    } else {
      partial.port = value;
    }
  }

  if ('secure' in body) {
    const value = body.secure;
    if (typeof value !== 'boolean') {
      return c.json(error(ErrorCodes.VALIDATION_ERROR, 'secure must be a boolean'), 400);
    }
    partial.secure = value;
  }

  if ('user' in body) {
    const result = applyMailAddressField(body, 'user', partial);
    if (!result.ok) return c.json(error(ErrorCodes.VALIDATION_ERROR, result.message), 400);
  }

  if ('from' in body) {
    const result = applyMailAddressField(body, 'from', partial);
    if (!result.ok) return c.json(error(ErrorCodes.VALIDATION_ERROR, result.message), 400);
  }

  let shareNotificationsEnabled: boolean | undefined;
  if ('shareNotificationsEnabled' in body) {
    shareNotificationsEnabled = requireBooleanField(body, 'shareNotificationsEnabled');
    if (shareNotificationsEnabled === undefined) {
      return c.json(error(ErrorCodes.VALIDATION_ERROR, 'shareNotificationsEnabled must be a boolean'), 400);
    }
  }

  // Ordering is the control (see the handler comment above): the clear must
  // land, and be seen to land, before the new host is ever persisted. Strict
  // `!==` rather than `resolveMailPassword()`'s case-insensitive host
  // comparison — deliberately: a case-only edit (`Smtp.Example.com` ->
  // `smtp.example.com`) still clears here. Over-clearing on a same-host,
  // different-case PUT is a false positive, never a false negative, so it
  // stays on the fail-safe side of this control.
  const hostChanging = 'host' in partial && partial.host !== getSettingsManager().getMailSettings().host;
  if (hostChanging) {
    try {
      await clearMailCredential();
    } catch {
      // Abort — do NOT call setMailSettings below. Leaving the old host (and
      // its now-unclearable credential) on disk is safer than persisting a
      // new host next to a password that was saved for the old one.
      return c.json(
        error(
          ErrorCodes.INTERNAL_ERROR,
          'Failed to clear the stored SMTP credential ahead of the host change. The new host was not saved.'
        ),
        500
      );
    }
  }

  // setMailSettings and setShareNotificationsEnabled are two separate
  // atomic writes on SettingsManager (settings-manager.ts) — a failure
  // between them leaves the notification toggle stale rather than corrupting
  // either write (there is no rollback of the mail-settings write itself;
  // the credential-clear abort above already happens BEFORE either write).
  // Collapsing them into one write would need a combined setter on
  // SettingsManager itself, which this route does not own — kept as two
  // awaited, sequenced writes (mail config first, matching the credential
  // clear's own ordering above) rather than fired in parallel.
  await getSettingsManager().setMailSettings(partial);
  if (shareNotificationsEnabled !== undefined) {
    await getSettingsManager().setShareNotificationsEnabled(shareNotificationsEnabled);
  }

  await logActivityFor(authCtx, {
    action: 'mail-settings-set',
    detail: 'Mail settings updated',
  });

  return c.json(success(await buildMailPayload()));
});

// PUT /admin/settings/mail/credential - Write-only: sets the SMTP relay
// password via the mailer's own encrypted credential store
// (mail-credential.ts). Never read back — GET /settings only ever reports
// `mail.credentialConfigured` (a boolean), never the value.
admin.put('/settings/mail/credential', async (c) => {
  const authRefusal = requireAuthForMailRoutes();
  if (authRefusal) return c.json(error(ErrorCodes.UNAUTHORIZED, authRefusal), 401);

  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const body = (await c.req.json()) as unknown;

  if (!isJsonObjectBody(body)) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'Request body must be a JSON object'), 400);
  }

  const password = body.password;
  if (typeof password !== 'string' || password === '') {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'password must be a non-empty string'), 400);
  }

  try {
    await getMailCredentialStore().setMailPassword(password);
  } catch {
    // Only thrown when encryption.key is absent/wrong-length — an operator
    // environment problem, not a bad request. Mirrors the `no_key` posture
    // POST /auth/mfa/enable already uses for the same underlying key.
    return c.json(
      error(ErrorCodes.INTERNAL_ERROR, 'SMTP encryption key not available. Contact the server operator.'),
      500
    );
  }

  await logActivityFor(authCtx, {
    action: 'mail-settings-set',
    detail: 'SMTP credential set',
  });

  return c.json(success(await buildMailPayload()));
});

// POST /admin/mail/test - Send the fixed `test` template to an admin-supplied
// address to confirm the relay settings actually work. Reports the full
// `MailSendResult`, INCLUDING `failure` when present — unlike every other
// mailer caller in this codebase, this is the one route the enumeration-
// oracle rule in mailer.types.ts's `MailFailureDetail` doc does not apply
// to: the caller is the operator, they own the relay, and they supplied the
// recipient address themselves, so there is no third party to enumerate
// against. Metered by the mail quota (DROP-154 Gate 2 §3) — separately from,
// and in addition to, the dedicated 10/min per-IP bucket in rate-limit.ts:
// that bucket alone would let a caller retained across many IPs (or many
// admin sessions) still dial the operator's real relay 600 times an hour.
admin.post('/mail/test', async (c) => {
  const authRefusal = requireAuthForMailRoutes();
  if (authRefusal) return c.json(error(ErrorCodes.UNAUTHORIZED, authRefusal), 401);

  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const body = (await c.req.json()) as unknown;

  if (!isJsonObjectBody(body)) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'Request body must be a JSON object'), 400);
  }

  const to = body.to;
  if (typeof to !== 'string' || to.trim() === '') {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'to must be a non-empty string'), 400);
  }

  // sendMeteredMail (mail-quota.ts) — the check -> send -> charge-only-if-dialed
  // sequence, shared with apps.share.ts's notifyShareGrant against the same
  // quota singleton. What differs between the two callers is what a REFUSAL
  // means, and that is decided here: this route ADMITS or REFUSES on the quota
  // (a structured 429, mirroring admitDeploy's guardrail shape in
  // deploy-breaker.ts) rather than skipping silently, since sending is this
  // route's entire purpose rather than a best-effort side effect of one.
  const result = await sendMeteredMail(
    { principalId: authCtx?.principalId, actorUserId: authCtx?.userId },
    'test',
    to.trim(),
    { platformUrl: getPublicUrl() ?? '' }
  );
  if (result.status === 'refused') {
    if (result.retryAfterSeconds) c.header('Retry-After', String(result.retryAfterSeconds));
    const message =
      result.reason === 'no_principal'
        ? 'Mail quota unavailable for this request.'
        : 'Mail quota exceeded. Try again later.';
    return c.json(error(ErrorCodes.RATE_LIMITED, message), 429);
  }
  const failure = result.status === 'attempted' ? result.failure : undefined;

  // This module has no ActivityLog write of its own (DROP-154 Gate 2 §4) —
  // every caller owns its own attribution, and admin's own principal is what
  // this row is attributed to. Includes the failure reason (admin-facing
  // only, per MailFailureDetail's doc) so an operator diagnosing a broken
  // relay has it in the audit trail, not just this one response.
  await logActivityFor(authCtx, {
    action: 'mail-test-sent',
    detail: failure
      ? `to=${to.trim()} status=${result.status} failure=${failure.reason}`
      : `to=${to.trim()} status=${result.status}`,
  });

  return c.json(success(failure ? { status: result.status, failure } : { status: result.status }));
});


/**
 * Deploy quiesce (P2-5b) — `drop backup`'s way to hold the pipeline still.
 *
 * `drop backup` runs as its own process (usually from cron), so it cannot reach
 * into the platform's `appsInProgress` directly. It authenticates with the
 * `cli-local` admin key the platform writes on start and calls these two
 * routes around the snapshot.
 *
 * The window is a LEASE with a ceiling enforced platform-side, not a boolean.
 * The caller can be SIGKILLed mid-backup; a boolean would leave the box
 * refusing every deploy until a human noticed. The worst case here is deploys
 * deferring for the rest of the requested window — and the watcher DEFERS
 * rather than dropping, so nothing is lost either way.
 */
admin.post('/quiesce', async (c) => {
  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.INTERNAL_ERROR, 'Platform not available'), 503);
  }

  const body = await c.req.json().catch(() => ({}) as Record<string, unknown>);
  const requested = Number((body as Record<string, unknown>).seconds ?? 300);
  if (!Number.isFinite(requested) || requested <= 0) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'seconds must be a positive number'), 400);
  }

  const result = await ops.quiesce(requested * 1000);
  await logActivityFor((c.get as Function)('auth') as AuthContext | undefined, {
    action: 'backup-quiesce',
    detail: `${Math.round(requested)}s, drained=${result.drained}`,
  });

  // `drained: false` is reported, never hidden: it means a deploy outlived the
  // drain window, so the caller's snapshot may straddle it. A backup that
  // silently claims consistency it does not have is the failure this whole
  // mechanism exists to prevent.
  return c.json(
    success({
      quiesced: true,
      drained: result.drained,
      until: new Date(result.until).toISOString(),
    })
  );
});

admin.delete('/quiesce', async (c) => {
  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.INTERNAL_ERROR, 'Platform not available'), 503);
  }

  ops.resumeFromQuiesce();
  await logActivityFor((c.get as Function)('auth') as AuthContext | undefined, {
    action: 'backup-resume',
    detail: 'released',
  });

  return c.json(success({ quiesced: false }));
});

/**
 * GET /admin/node — what this node is, and why its private listener is or is
 * not open (multi-node M1). The platform composes the body.
 *
 * Read-only, and not `interactiveSessionOnly`: this is the one admin route a
 * worker's private door admits, and what calls it there holds an admin API key.
 */
admin.get('/node', (c) => {
  const ops = getPlatformOps();
  if (!ops) {
    return c.json(error(ErrorCodes.INTERNAL_ERROR, 'Platform not available'), 503);
  }

  return c.json(success(ops.nodeStatus()));
});

/**
 * PUT /admin/settings/sql-console — the conscious acceptance the database
 * panel's query console requires (DROP-163).
 *
 * Off by default, and unlike the app-sharing toggle it is not off merely
 * because it is new. `pg_catalog` and the shared catalogs are world-readable
 * and no privilege configuration can close them, so any principal running
 * arbitrary SQL can enumerate every database and role on this server. The
 * console is admin-only on top of this, which is what makes that tolerable —
 * an admin can already list every app — but the operator still has to turn it
 * on knowing the property exists.
 */
admin.put('/settings/sql-console', async (c) => {
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const body = (await c.req.json().catch(() => undefined)) as unknown;

  if (!isJsonObjectBody(body)) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'Request body must be a JSON object'), 400);
  }

  const input = requireBooleanField(body, 'enabled');
  if (input === undefined) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'enabled must be a boolean'), 400);
  }

  await getSettingsManager().setSqlConsoleEnabled(input);

  await logActivityFor(authCtx, {
    action: 'sql-console-set',
    detail: `SQL console ${input ? 'enabled' : 'disabled'}`,
  });

  return c.json(success(buildSqlConsolePayload()));
});

// ============ Object storage (#301) ============

/**
 * The object-storage status an admin sees. The credential is reported as a
 * boolean only; it is never returned, from here or anywhere.
 */
async function buildObjectStoragePayload() {
  const settings = getSettingsManager().getObjectStorageSettings();
  const provisioner = getObjectStorageProvisioner();
  const availability = await provisioner.availability();
  let appsWithStorage: number | null = null;
  try {
    appsWithStorage = (await provisioner.listAllocations()).length;
  } catch {
    appsWithStorage = null; // allocation store unreadable — reported, not thrown
  }
  return {
    provider: 'aws' as const,
    enabled: settings.enabled ?? false,
    region: settings.region ?? null,
    bucketPrefix: settings.bucketPrefix ?? null,
    credentialConfigured: await getStorageCredentialStore().isConfigured(),
    available: availability.available,
    ...(availability.available ? {} : { unavailableReason: availability.reason }),
    appsWithStorage,
  };
}

/**
 * The storage routes can create resources that bill to the operator's AWS
 * account and hold its admin key, so — like the mail routes — they refuse
 * outright on an auth-disabled box, where no /admin/* role floor is
 * registered at all.
 */
function requireAuthForStorageRoutes(): string | null {
  return isAuthEnabled() ? null : 'Object storage settings are unavailable when authentication is disabled.';
}

// PUT /admin/settings/object-storage - enabled / region / bucketPrefix. A key
// absent from the body is left alone; `null` clears region or prefix. No
// endpoint field, on purpose: see object-storage/aws-provider.ts.
admin.put('/settings/object-storage', async (c) => {
  const authRefusal = requireAuthForStorageRoutes();
  if (authRefusal) return c.json(error(ErrorCodes.UNAUTHORIZED, authRefusal), 401);
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const body = (await c.req.json()) as unknown;
  if (!isJsonObjectBody(body)) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'Request body must be a JSON object'), 400);
  }

  const partial: ObjectStorageSettings = {};
  if ('enabled' in body) {
    const enabled = requireBooleanField(body, 'enabled');
    if (enabled === undefined) {
      return c.json(error(ErrorCodes.VALIDATION_ERROR, 'enabled must be a boolean'), 400);
    }
    partial.enabled = enabled;
  }
  if ('region' in body) {
    const region = body.region;
    if (region !== null && (typeof region !== 'string' || !AWS_REGION_RE.test(region))) {
      return c.json(error(ErrorCodes.VALIDATION_ERROR, 'region must be an AWS region code such as eu-central-1, or null'), 400);
    }
    partial.region = region ?? undefined;
  }
  if ('bucketPrefix' in body) {
    const prefix = body.bucketPrefix;
    if (prefix !== null && (typeof prefix !== 'string' || !BUCKET_PREFIX_RE.test(prefix))) {
      return c.json(
        error(
          ErrorCodes.VALIDATION_ERROR,
          'bucketPrefix must be 1-20 lowercase letters, digits or hyphens, starting and ending with a letter or digit, or null'
        ),
        400
      );
    }
    partial.bucketPrefix = prefix ?? undefined;
  }

  await getSettingsManager().setObjectStorageSettings(partial);
  await logActivityFor(authCtx, { action: 'object-storage-settings-set', detail: 'Object storage settings updated' });
  return c.json(success(await buildObjectStoragePayload()));
});

// PUT /admin/settings/object-storage/credential - write-only AWS admin key
// pair, stored encrypted (object-storage/credential-store.ts). Never read back.
admin.put('/settings/object-storage/credential', async (c) => {
  const authRefusal = requireAuthForStorageRoutes();
  if (authRefusal) return c.json(error(ErrorCodes.UNAUTHORIZED, authRefusal), 401);
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const body = (await c.req.json()) as unknown;
  if (!isJsonObjectBody(body)) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'Request body must be a JSON object'), 400);
  }
  const { accessKeyId, secretAccessKey } = body;
  if (typeof accessKeyId !== 'string' || !/^[A-Z0-9]{16,128}$/.test(accessKeyId)) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'accessKeyId must be an AWS access key id'), 400);
  }
  if (typeof secretAccessKey !== 'string' || secretAccessKey.length < 16) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'secretAccessKey must be a non-empty AWS secret access key'), 400);
  }

  try {
    await getStorageCredentialStore().set({ accessKeyId, secretAccessKey });
  } catch {
    return c.json(
      error(ErrorCodes.INTERNAL_ERROR, 'Storage encryption key not available. Contact the server operator.'),
      500
    );
  }
  await logActivityFor(authCtx, { action: 'object-storage-settings-set', detail: 'Object storage credential set' });
  return c.json(success(await buildObjectStoragePayload()));
});

// DELETE /admin/settings/object-storage/credential - forget the stored key.
// Existing buckets are untouched; new ones cannot be created until one is set.
admin.delete('/settings/object-storage/credential', async (c) => {
  const authRefusal = requireAuthForStorageRoutes();
  if (authRefusal) return c.json(error(ErrorCodes.UNAUTHORIZED, authRefusal), 401);
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  await getStorageCredentialStore().clear();
  await logActivityFor(authCtx, { action: 'object-storage-settings-set', detail: 'Object storage credential cleared' });
  return c.json(success(await buildObjectStoragePayload()));
});

// POST /admin/object-storage/test - confirm the credential works (STS
// GetCallerIdentity: reads nothing, creates nothing). Reports the AWS account
// on success and only the AWS error NAME on failure. Its own rate-limit bucket
// (server.ts): it dials AWS with the operator's key.
admin.post('/object-storage/test', async (c) => {
  const authRefusal = requireAuthForStorageRoutes();
  if (authRefusal) return c.json(error(ErrorCodes.UNAUTHORIZED, authRefusal), 401);
  return c.json(success(await getObjectStorageProvisioner().testConnection()));
});

// GET /admin/object-storage/retired - buckets whose app was deleted and which
// DROP did not destroy: `kept` ones (a keepData delete — the bucket is the
// owner's data, nobody else is allowed to remove it) and teardown failures the
// sweep is still retrying. They still bill the operator, and still count
// against their owner's cap. Metadata only: no key exists on these records.
admin.get('/object-storage/retired', async (c) => {
  const authRefusal = requireAuthForStorageRoutes();
  if (authRefusal) return c.json(error(ErrorCodes.UNAUTHORIZED, authRefusal), 401);
  try {
    const records = await getObjectStorageProvisioner().listRetiredRecords();
    return c.json(
      success({
        retired: records.map(({ id, allocation }) => ({
          id,
          appName: allocation.appName,
          bucket: allocation.bucket,
          region: allocation.region,
          ownerUserId: allocation.ownerUserId ?? null,
          retiredAt: allocation.retired?.at ?? null,
          reason: allocation.retired?.reason ?? null,
          accessRevoked: allocation.accessRevoked === true,
          quarantined: allocation.quarantined === true,
        })),
      })
    );
  } catch (err) {
    if (err instanceof AllocationStoreCorruptError) {
      return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'The object-storage allocation store is unreadable.'), 503);
    }
    throw err;
  }
});

// DELETE /admin/object-storage/retired/:id - DESTROY a kept bucket: every
// object, then the bucket. The only way a `kept` record ever goes away.
admin.delete('/object-storage/retired/:id', async (c) => {
  const authRefusal = requireAuthForStorageRoutes();
  if (authRefusal) return c.json(error(ErrorCodes.UNAUTHORIZED, authRefusal), 401);
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const id = c.req.param('id');
  // The most destructive call in the platform: every object, then the bucket,
  // with no backup. Same bar as detaching or deleting an app that holds one —
  // a person at an interactive session who names what is being destroyed — so
  // neither a stolen API key nor a script's slip can do it.
  const gate = interactiveSessionOnly(authCtx, 'Destroying a kept bucket');
  if (!gate.ok) return c.json(error(ErrorCodes.UNAUTHORIZED, gate.message), 403);
  if (c.req.query('confirm') !== id) {
    return c.json(
      error(
        ErrorCodes.VALIDATION_ERROR,
        `Destroying a kept bucket permanently deletes it and every object in it, with no backup. Repeat the request with ?confirm=${id} to proceed.`,
        { reason: 'confirmation-required', confirm: id }
      ),
      400
    );
  }
  let result;
  try {
    result = await getObjectStorageProvisioner().destroyRetired(id);
  } catch (err) {
    if (err instanceof AllocationStoreCorruptError) {
      return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'The object-storage allocation store is unreadable.'), 503);
    }
    // The AWS error NAME only — a raw message can carry request detail.
    return c.json(
      error(ErrorCodes.SERVICE_UNAVAILABLE, `The bucket could not be removed (${(err as { name?: string })?.name || 'Error'}); retry once AWS is reachable.`),
      503
    );
  }
  if (!result) return c.json(error(ErrorCodes.NOT_FOUND, 'No such retired bucket'), 404);
  await logActivityFor(authCtx, { action: 'object-storage-bucket-destroyed', detail: `Destroyed retired bucket ${id}` });
  return c.json(success({ destroyed: true, objectsDeleted: result.objectsDeleted, bucketDeleted: result.bucketDeleted }));
});

export default admin;
