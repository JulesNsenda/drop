import * as path from 'path';
import { getSsoProviderStore, resetSsoProviderStore } from './provider-store';
import { getSsoClientSecretStore, resetSsoClientSecretStore } from './client-secret-store';

export {
  SsoProviderStore,
  SSO_ISSUERS,
  SSO_PROVIDER_IDS,
  isSsoProviderId,
  ssoProviderUpdateSchema,
  getSsoProviderStore,
  resetSsoProviderStore,
} from './provider-store';
export type { SsoProviderId, SsoProviderRecord, SsoProviderUpdate } from './provider-store';
export {
  SsoClientSecretStore,
  SsoEncryptionKeyUnavailableError,
  getSsoClientSecretStore,
  resetSsoClientSecretStore,
} from './client-secret-store';
export type { SsoClientBinding } from './client-secret-store';

export function resetSso(): void {
  resetSsoProviderStore();
  resetSsoClientSecretStore();
}

/**
 * Bind both sign-in stores to a platform root and load the provider config.
 * Left to their defaults they read `DROP_ROOT` from the env, which a `--root`
 * boot (or a test platform) does not set. Resets first, like
 * `configureObjectStorage`: whatever bound the singletons before boot held
 * nothing worth keeping.
 */
export async function configureSso(dropRoot: string): Promise<void> {
  const dir = path.join(dropRoot, 'data', 'drop-svc');
  resetSso();
  getSsoClientSecretStore({
    secretsFilePath: path.join(dir, 'sso-client-secrets.json'),
    keyFilePath: path.join(dir, 'encryption.key'),
  });
  await getSsoProviderStore({ providersFilePath: path.join(dir, 'sso-providers.json') }).load();
}
