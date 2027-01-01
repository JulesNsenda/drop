/**
 * The `sso` block of `GET /admin/settings` (#239), and the warning a public-URL
 * change carries while a provider is switched on. Never includes a client
 * secret — only whether one is stored for the current client.
 */

import {
  SSO_ISSUERS,
  SSO_PROVIDER_IDS,
  getSsoProviderStore,
  getSsoClientSecretStore,
  type SsoProviderId,
} from '../../managers/sso';
import { ssoAvailability, ssoRedirectUri, type SsoUnavailableReason } from './availability';

export interface SsoProviderPayload {
  enabled: boolean;
  clientId: string | null;
  credentialConfigured: boolean;
  available: boolean;
  unavailableReason?: SsoUnavailableReason;
  /** What to register with the provider. Null until a usable public URL is set. */
  redirectUri: string | null;
}

export type SsoPayload = Record<SsoProviderId, SsoProviderPayload>;

export async function buildSsoPayload(): Promise<SsoPayload> {
  const payload = {} as SsoPayload;
  for (const id of SSO_PROVIDER_IDS) {
    const provider = getSsoProviderStore().getProvider(id);
    const availability = await ssoAvailability(id);
    payload[id] = {
      enabled: provider?.enabled ?? false,
      clientId: provider?.clientId ?? null,
      credentialConfigured: provider?.clientId
        ? await getSsoClientSecretStore().isConfigured(id, { issuer: SSO_ISSUERS[id], clientId: provider.clientId })
        : false,
      available: availability.available,
      ...(availability.available ? {} : { unavailableReason: availability.reason }),
      redirectUri: ssoRedirectUri(id),
    };
  }
  return payload;
}

/** Each ENABLED provider's redirect URI right now. Taken before a public-URL write, compared after. */
export type SsoRedirectUris = Partial<Record<SsoProviderId, string | null>>;

export function enabledSsoRedirectUris(): SsoRedirectUris {
  const uris: SsoRedirectUris = {};
  for (const id of SSO_PROVIDER_IDS) {
    if (getSsoProviderStore().getProvider(id)?.enabled) uris[id] = ssoRedirectUri(id);
  }
  return uris;
}

/**
 * A provider's redirect URI is derived from the public URL, and the provider
 * only honours the one registered with it — so a change breaks sign-in until
 * the registration follows. Undefined when no enabled provider's redirect URI
 * differs from `before` (nothing enabled, or the same URL saved again).
 */
export function ssoPublicUrlWarning(before: SsoRedirectUris): string | undefined {
  const after = enabledSsoRedirectUris();
  const changed = SSO_PROVIDER_IDS.filter((id) => id in after && after[id] !== before[id]);
  if (changed.length === 0) return undefined;
  return changed.some((id) => after[id] === null)
    ? 'A sign-in provider is enabled, but sign-in is unavailable while no usable public URL is set.'
    : 'A sign-in provider is enabled, and its redirect URI follows the public URL. Register the ' +
        'new redirect URI with the provider (GET /admin/settings reports it), or sign-in will fail.';
}
