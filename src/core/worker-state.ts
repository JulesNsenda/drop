/**
 * The per-app features a worker does not support (epic #446, M1). One table, so
 * that whatever refuses these features reads the same rules: the private door's
 * gate (`WorkerNode`), the config store's writes, the deploys and the share routes.
 */

import type { AppAccessPolicy, AppConfig } from '../managers/app/app-config';
import { isRouteAppName } from '../utils/app-name';
import { printableName } from '../utils/printable-name';

export interface WorkerUnsupportedFeature {
  id: 'access' | 'api-scopes' | 'mcp-auth-drop';
  /** The `AppConfig` field that holds the feature. */
  field: 'access' | 'grantedApiScopes' | 'mcp';
  /**
   * Whether this value of `field` uses the feature. The file behind it may have
   * been edited by hand, so a value of the wrong shape counts as in use: fail closed.
   */
  uses: (value: unknown) => boolean;
  /**
   * Whether changing `field` from `before` to `after` asks for more of the feature.
   * A worker refuses such a write. Narrowing and clearing are never widening.
   */
  widens: (before: unknown, after: unknown) => boolean;
  /** Why not. True of a stored value and of a refused write alike. */
  what: string;
  /** How to clear the stored value of `app`. */
  remedy: (app: string) => string;
}

/** A field that is not there, or a key with no value in the file. */
const isAbsent = (value: unknown): boolean => value === undefined || value === null;

/** Whether `after` lists something `before` does not. A stored value that is not a list grants nothing. */
function adds(before: unknown, after: unknown): boolean {
  const held = new Set<unknown>(Array.isArray(before) ? before : []);
  return Array.isArray(after) && after.some(item => !held.has(item));
}

function usesMcpAuth(value: unknown): boolean {
  if (isAbsent(value)) return false;
  if (typeof value !== 'object' || Array.isArray(value)) return true;
  const { auth } = value as { auth?: unknown };
  return !isAbsent(auth) && auth !== 'none';
}

export const WORKER_UNSUPPORTED: readonly WorkerUnsupportedFeature[] = [
  {
    // The share grants live in the same policy. A rule that allows nobody is still a gate.
    id: 'access',
    field: 'access',
    uses: value => !isAbsent(value),
    // Setting a rule, or admitting one more account or guest to it.
    widens: (before, after) => {
      if (isAbsent(after)) return false;
      if (isAbsent(before)) return true;
      const was = before as Partial<AppAccessPolicy>;
      const now = after as Partial<AppAccessPolicy>;
      return adds(was.allow, now.allow) || adds(was.guests, now.guests);
    },
    what: 'Access rules and shares are not supported on a worker.',
    remedy: app =>
      `Remove them with DELETE /api/v1/apps/${app}/access (anyone who can reach the app can then open it).`,
  },
  {
    id: 'api-scopes',
    field: 'grantedApiScopes',
    uses: value => !isAbsent(value) && !(Array.isArray(value) && value.length === 0),
    widens: (before, after) => !isAbsent(after) && (!Array.isArray(after) || adds(before, after)),
    what: 'DROP API scopes are not supported on a worker.',
    remedy: app =>
      `Clear them with PUT /api/v1/apps/${app}/capabilities and {"scopes":[]}, which restarts the app.`,
  },
  {
    id: 'mcp-auth-drop',
    field: 'mcp',
    uses: usesMcpAuth,
    widens: (before, after) => usesMcpAuth(after) && !usesMcpAuth(before),
    what: 'mcp.auth: drop is not supported on a worker.',
    remedy: () =>
      'Set mcp.auth: none in drop.yaml and redeploy. With auth: none the endpoint is open unless the app ' +
      'checks callers.',
  },
];

/** What a worker answers a write or a deploy that asks for a feature in the table. */
export class NotSupportedOnWorkerError extends Error {
  readonly code = 'NOT_SUPPORTED_ON_WORKER';

  constructor(readonly feature: WorkerUnsupportedFeature['id']) {
    super(WORKER_UNSUPPORTED.find(f => f.id === feature)!.what);
    this.name = 'NotSupportedOnWorkerError';
  }
}

/**
 * The config store's write policy on a worker: refuse a write that widens a
 * feature in the table. A field the write carries over is not looked at, so an
 * app that already uses one can still be written.
 */
export function workerWriteRefusal(
  before: AppConfig | undefined,
  after: AppConfig
): NotSupportedOnWorkerError | undefined {
  const widened = WORKER_UNSUPPORTED.find(
    ({ field, widens }) => after[field] !== before?.[field] && widens(before?.[field], after[field])
  );
  return widened && new NotSupportedOnWorkerError(widened.id);
}

/** A worker's answer to a deploy whose drop.yaml resolves to this `mcp`, whatever is stored. */
export function workerDeployRefusal(mcp: AppConfig['mcp']): NotSupportedOnWorkerError | undefined {
  return usesMcpAuth(mcp) ? new NotSupportedOnWorkerError('mcp-auth-drop') : undefined;
}

/** Used in place of a remedy that would put an unusable name into a URL or a path. */
const UNNAMEABLE_REMEDY =
  'Its name cannot be used in a URL or a path as it is: clear this in its file under data/appconf/webapps ' +
  'with DROP stopped (this takes every app offline), then start DROP.';

/**
 * One line per app and feature, then one per config file that could not be
 * loaded. Sorted, so that the same state always reads the same and is logged
 * once: by app, and within an app in table order, which is how the `what` texts sort.
 */
export function workerStateViolations(
  configs: readonly AppConfig[],
  unreadableFiles: readonly string[]
): string[] {
  return [...configs.flatMap(violationsOf).sort(), ...unreadableFiles.map(unreadableViolation).sort()];
}

function violationsOf(config: AppConfig): string[] {
  const usable = isRouteAppName(config.name);
  return WORKER_UNSUPPORTED.filter(feature => feature.uses(config[feature.field])).map(feature => {
    const remedy = usable ? feature.remedy(config.name) : UNNAMEABLE_REMEDY;
    return `App '${printableName(config.name)}': ${feature.what} ${remedy}`;
  });
}

function unreadableViolation(file: string): string {
  const shown = printableName(file);
  // A changed name must not be shown as a path: it would point at another file.
  const which = shown === file ? `data/appconf/webapps/${file}` : `'${shown}' in data/appconf/webapps`;
  return (
    `Config file ${which} could not be loaded, so what its app uses cannot be checked, and that app is ` +
    'held: not started, not routed. Stop DROP (this takes every app offline), then repair the file ' +
    "under the app's name ending .yaml (a newer file of that name may exist by then: merge into it, do " +
    'not overwrite it, then delete the set-aside file), or remove it if the app has been deleted since ' +
    "(removing it discards the app's access rule, API scopes and domains). Then restart DROP."
  );
}
