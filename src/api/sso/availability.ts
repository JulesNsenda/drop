/**
 * Whether a sign-in provider can be used right now (#239).
 *
 * The ONE predicate. Every surface that offers, starts or completes a sign-in,
 * and the admin settings that report on it, asks here — so "enabled" can never
 * mean one thing on the login page and another at the callback. Nothing is
 * cached: each call reads the live stores and runtime config.
 *
 * An available verdict carries the provider's config, and consumers take it
 * from there only: the issuer, client id and redirect URI a flow runs with are
 * then the ones this check passed.
 */

import { isAuthEnabled } from '../middleware/auth';
import { getPublicUrl } from '../runtime-config';
import { normalizePublicUrl } from '../../utils/url-validator';
import { SSO_ISSUERS, getSsoProviderStore, getSsoClientSecretStore, type SsoProviderId } from '../../managers/sso';

export type SsoUnavailableReason =
  | 'store_corrupt'
  | 'disabled'
  | 'auth_disabled'
  | 'no_client_id'
  /** Enabled and fully configured except for the secret — the state a restored backup is in. */
  | 'secret_missing'
  /** A secret is stored for this client, but it cannot be decrypted (key changed or lost). */
  | 'secret_unreadable'
  | 'no_public_url'
  /** Not https and not loopback, so it cannot carry a redirect URI. */
  | 'public_url_unusable';

export interface SsoAvailableProvider {
  id: SsoProviderId;
  issuer: string;
  clientId: string;
  redirectUri: string;
}

export type SsoAvailability =
  | { available: true; provider: SsoAvailableProvider }
  | { available: false; reason: SsoUnavailableReason };

const unavailable = (reason: SsoUnavailableReason): SsoAvailability => ({ available: false, reason });

/**
 * What to register with the provider, and what a flow sends. Null when no
 * public URL is set or it is unusable. The env's DROP_PUBLIC_URL never went
 * through the admin route's check, so it is normalised here.
 */
export function ssoRedirectUri(providerId: SsoProviderId): string | null {
  const publicUrl = getPublicUrl();
  const normalized = publicUrl ? normalizePublicUrl(publicUrl) : undefined;
  return normalized?.ok ? `${normalized.value}/api/v1/auth/sso/${providerId}/callback` : null;
}

export async function ssoAvailability(providerId: SsoProviderId): Promise<SsoAvailability> {
  const store = getSsoProviderStore();
  if (store.isCorrupt()) return unavailable('store_corrupt');

  const provider = store.getProvider(providerId);
  if (!provider?.enabled) return unavailable('disabled');
  // An IdP login resolves to a DROP user; with auth off there are none.
  if (!isAuthEnabled()) return unavailable('auth_disabled');
  if (!provider.clientId) return unavailable('no_client_id');

  const issuer = SSO_ISSUERS[providerId];
  const binding = { issuer, clientId: provider.clientId };
  const secrets = getSsoClientSecretStore();
  if ((await secrets.resolve(providerId, binding)) === null) {
    return unavailable((await secrets.isConfigured(providerId, binding)) ? 'secret_unreadable' : 'secret_missing');
  }

  const redirectUri = ssoRedirectUri(providerId);
  if (!redirectUri) return unavailable(getPublicUrl() ? 'public_url_unusable' : 'no_public_url');

  // TODO(#239 Item 3b): also require the state-cookie key once state-cookie.ts exists.
  return { available: true, provider: { id: providerId, issuer, clientId: provider.clientId, redirectUri } };
}
