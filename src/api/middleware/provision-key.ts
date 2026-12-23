/**
 * Revoking an app's DROP API key (its DROP_API_KEY), for the capabilities route,
 * the delete paths and the platform.
 *
 * A module of its own so that its calls into `./auth` go through that module's
 * exports, and replacing one of them is seen here too.
 */
import { appProvisionKeyName, deleteApiKeysByName, isAuthEnabled, owedKeyRevocations } from './auth';

/**
 * Revoke the app's key. Throws when a usable key may remain: the removal could not
 * be saved, or the credentials are not loaded although keys can exist. The app is
 * then in `owedKeyRevocations` until a revocation succeeds.
 */
export async function revokeAppProvisionKey(appName: string, keysCanExist = isAuthEnabled()): Promise<void> {
  try {
    const done = await deleteApiKeysByName(appProvisionKeyName(appName));
    if (!done && keysCanExist) throw new Error('revoke deferred (credentials not loaded)');
  } catch (error) {
    owedKeyRevocations.add(appName);
    throw error;
  }
  owedKeyRevocations.delete(appName);
}
