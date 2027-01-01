/**
 * Sign-in provider settings (#239), mounted by `admin.ts` at `/settings/sso`.
 *
 * The admin role floor comes from the `/admin/*` registration in `server.ts`.
 * On top of it every route here takes a BROWSER SESSION, or nothing: these
 * decide who can sign in to the platform and hold an OAuth client secret, so
 * an API key or agent token must not be able to reconfigure them.
 * `interactiveSessionOnly` also fails closed with no auth context, which is
 * what refuses these routes on an auth-disabled box — where no `/admin/*`
 * floor is registered at all.
 *
 * This file must never import `admin.ts` (it is imported BY it).
 */

import { Hono } from 'hono';
import { success, error, ErrorCodes } from '../types';
import { AuthContext } from '../middleware/auth';
import { interactiveSessionOnly } from '../access';
import { logActivityFor } from '../../managers/activity';
import {
  SSO_ISSUERS,
  SsoEncryptionKeyUnavailableError,
  getSsoProviderStore,
  getSsoClientSecretStore,
  isSsoProviderId,
  ssoProviderUpdateSchema,
} from '../../managers/sso';
import { buildSsoPayload } from '../sso/payload';

const ssoAdmin = new Hono();

/** Printable ASCII, no spaces: a pasted secret with a stray space or NBSP is refused, not stored. */
const CLIENT_SECRET_PATTERN = /^[\x21-\x7e]{1,512}$/;

function isJsonObjectBody(body: unknown): body is Record<string, unknown> {
  return typeof body === 'object' && body !== null && !Array.isArray(body);
}

ssoAdmin.use('*', async (c, next) => {
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const gate = interactiveSessionOnly(authCtx, 'Configuring sign-in providers');
  if (!gate.ok) return c.json(error(ErrorCodes.UNAUTHORIZED, gate.message), 403);
  return next();
});

function unknownProvider(provider: string) {
  return error(ErrorCodes.NOT_FOUND, `Unknown sign-in provider '${provider}'`);
}

// PUT /admin/settings/sso/:provider - enabled / clientId. A key absent from
// the body is left alone; `clientId: null` clears it. The issuer is fixed per
// provider (managers/sso/provider-store.ts) and is refused here, and so is
// `jit`: just-in-time accounts get their write path together with their gate.
//
// A stored secret is bound to the client it was entered for and stops
// resolving for any other; changing the client id also forgets it.
ssoAdmin.put('/:provider', async (c) => {
  const provider = c.req.param('provider');
  if (!isSsoProviderId(provider)) return c.json(unknownProvider(provider), 404);
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const body = (await c.req.json().catch(() => undefined)) as unknown;
  if (!isJsonObjectBody(body)) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'Request body must be a JSON object'), 400);
  }
  if ('issuer' in body) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'issuer is fixed for each provider and cannot be set'), 400);
  }
  if ('jit' in body) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'jit cannot be set'), 400);
  }
  const update = ssoProviderUpdateSchema.safeParse(body);
  if (!update.success) {
    return c.json(
      error(
        ErrorCodes.VALIDATION_ERROR,
        'Expected only enabled (a boolean) and clientId (1-255 letters, digits, dots, underscores or hyphens, or null)'
      ),
      400
    );
  }

  const store = getSsoProviderStore();
  const previousClientId = store.getProvider(provider)?.clientId;
  const { record, replacedCorrupt } = await store.setProvider(provider, update.data);
  if (record.clientId !== previousClientId) {
    // The old client's secret no longer resolves (it is bound to that client),
    // but it must not come back if the old id is ever set again.
    await getSsoClientSecretStore()
      .clear(provider)
      .catch(() => console.error(`[sso] Could not clear the stored client secret for ${provider}`));
  }
  const fields = Object.keys(update.data).join(', ') || 'none';
  await logActivityFor(authCtx, {
    action: 'sso-settings-set',
    detail:
      `Sign-in provider ${provider} updated (fields: ${fields})` +
      (replacedCorrupt ? ' (replaced an unreadable store)' : ''),
  });
  return c.json(success(await buildSsoPayload()));
});

// PUT /admin/settings/sso/:provider/credential - write-only OAuth client
// secret, stored encrypted and bound to the provider's current client id
// (managers/sso/client-secret-store.ts). Never read back.
ssoAdmin.put('/:provider/credential', async (c) => {
  const provider = c.req.param('provider');
  if (!isSsoProviderId(provider)) return c.json(unknownProvider(provider), 404);
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  const body = (await c.req.json().catch(() => undefined)) as unknown;
  if (!isJsonObjectBody(body)) {
    return c.json(error(ErrorCodes.VALIDATION_ERROR, 'Request body must be a JSON object'), 400);
  }
  const { clientSecret } = body;
  if (typeof clientSecret !== 'string' || !CLIENT_SECRET_PATTERN.test(clientSecret)) {
    return c.json(
      error(ErrorCodes.VALIDATION_ERROR, 'clientSecret must be 1-512 printable ASCII characters with no spaces'),
      400
    );
  }

  const record = getSsoProviderStore().getProvider(provider);
  if (!record?.clientId) {
    return c.json(
      error(ErrorCodes.CONFLICT, `Set the client id for '${provider}' first: a client secret is stored against it.`),
      409
    );
  }

  try {
    const binding = { issuer: SSO_ISSUERS[provider], clientId: record.clientId };
    await getSsoClientSecretStore().set(provider, binding, clientSecret);
  } catch (err) {
    // Only the missing key is answered here; anything else is the error handler's.
    if (!(err instanceof SsoEncryptionKeyUnavailableError)) throw err;
    return c.json(
      error(ErrorCodes.INTERNAL_ERROR, 'Sign-in encryption key not available. Contact the server operator.'),
      500
    );
  }
  await logActivityFor(authCtx, {
    action: 'sso-settings-set',
    detail: `Sign-in provider ${provider} client secret set`,
  });
  return c.json(success(await buildSsoPayload()));
});

// DELETE /admin/settings/sso/:provider/credential - forget the stored client
// secret. The provider stays configured but unavailable until one is set again.
ssoAdmin.delete('/:provider/credential', async (c) => {
  const provider = c.req.param('provider');
  if (!isSsoProviderId(provider)) return c.json(unknownProvider(provider), 404);
  const authCtx = (c.get as Function)('auth') as AuthContext | undefined;
  await getSsoClientSecretStore().clear(provider);
  await logActivityFor(authCtx, {
    action: 'sso-settings-set',
    detail: `Sign-in provider ${provider} client secret cleared`,
  });
  return c.json(success(await buildSsoPayload()));
});

export default ssoAdmin;
