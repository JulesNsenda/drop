/**
 * The 409 a route answers when the suspension refused the request, shared by
 * every route file that can meet one.
 *
 * A LEAF MODULE, deliberately - the same argument `access-limits.ts` and
 * `mail-quota.ts` make for themselves: a route importing another route is how
 * a require cycle starts, and `git-deploy.ts` had begun importing `apps.ts` for
 * this alone.
 */

import type { Context } from 'hono';
import { error, ErrorCodes } from '../types';
import type { AuthContext } from '../middleware/auth';
import { AppSuspendedError } from '../platform-ops';
import { NotSupportedOnWorkerError } from '../../core/worker-state';

/**
 * 409 for a start the suspension refused. `APP_SUSPENDED` is its own code so a
 * client can tell it from a busy app: retrying will not help until an admin acts.
 * Only an admin is told the suspension store is the reason (as in `suspendedDto`).
 * A hold on another app's account says which in `details`; the store's own reasons
 * never name one.
 */
export function appSuspendedResponse(c: Context, err: AppSuspendedError) {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  const details =
    err.via !== undefined && err.via !== err.appName ? { reason: err.reason, via: err.via } : undefined;
  return c.json(error(err.code, err.messageFor(auth?.role === 'admin'), details), 409);
}

/**
 * The 409 for what the platform refuses outright (a suspension, or a worker), or
 * undefined for any other error. `done` says what the request had already changed.
 */
export function platformRefusalResponse(c: Context, err: unknown, done = ''): Response | undefined {
  if (err instanceof AppSuspendedError) return appSuspendedResponse(c, err);
  if (err instanceof NotSupportedOnWorkerError) {
    const body = error(ErrorCodes.NOT_SUPPORTED_ON_WORKER, `${done}${err.message}`, { feature: err.feature });
    return c.json(body, 409);
  }
  return undefined;
}
