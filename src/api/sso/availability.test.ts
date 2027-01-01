/**
 * `ssoAvailability` — one test per input, each starting from a provider that
 * IS available and removing exactly one thing.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { ssoAvailability, ssoRedirectUri } from './availability';
import { buildSsoPayload, enabledSsoRedirectUris, ssoPublicUrlWarning } from './payload';
import { isAuthEnabled } from '../middleware/auth';
import { setPublicUrl } from '../runtime-config';
import { SSO_ISSUERS, getSsoProviderStore, getSsoClientSecretStore, resetSso } from '../../managers/sso';

jest.mock('../middleware/auth', () => ({
  __esModule: true,
  isAuthEnabled: jest.fn(),
}));

describe('ssoAvailability', () => {
  let tmpDir: string;
  let providersFilePath: string;
  const originalEnvUrl = process.env.DROP_PUBLIC_URL;
  const binding = { issuer: SSO_ISSUERS.google, clientId: 'client-1' };

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-sso-availability-test-'));
    providersFilePath = path.join(tmpDir, 'sso-providers.json');
    jest.spyOn(console, 'error').mockImplementation();
    delete process.env.DROP_PUBLIC_URL;

    resetSso();
    getSsoProviderStore({ providersFilePath });
    getSsoClientSecretStore({
      secretsFilePath: path.join(tmpDir, 'sso-client-secrets.json'),
      keyFilePath: path.join(tmpDir, 'encryption.key'),
    });
    await fs.writeFile(path.join(tmpDir, 'encryption.key'), crypto.randomBytes(32).toString('hex'));

    // Everything in place.
    await getSsoProviderStore().setProvider('google', { enabled: true, clientId: binding.clientId });
    await getSsoClientSecretStore().set('google', binding, 'GOCSPX-very-secret');
    setPublicUrl('https://drop.example.com');
    (isAuthEnabled as jest.Mock).mockReturnValue(true);
  });

  afterEach(async () => {
    resetSso();
    setPublicUrl(undefined);
    if (originalEnvUrl === undefined) delete process.env.DROP_PUBLIC_URL;
    else process.env.DROP_PUBLIC_URL = originalEnvUrl;
    jest.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('is available when every input holds, and carries the config a flow runs with', async () => {
    expect(await ssoAvailability('google')).toEqual({
      available: true,
      provider: {
        id: 'google',
        issuer: 'https://accounts.google.com',
        clientId: 'client-1',
        redirectUri: 'https://drop.example.com/api/v1/auth/sso/google/callback',
      },
    });
  });

  it('is available on a loopback http public URL', async () => {
    setPublicUrl('http://localhost:3000');
    expect(await ssoAvailability('google')).toMatchObject({
      available: true,
      provider: { redirectUri: 'http://localhost:3000/api/v1/auth/sso/google/callback' },
    });
  });

  it.todo('requires the state-cookie key (#239 Item 3b)');

  it('disabled: the stored flag is off', async () => {
    await getSsoProviderStore().setProvider('google', { enabled: false });
    expect(await ssoAvailability('google')).toEqual({ available: false, reason: 'disabled' });
  });

  it('disabled: there is no record at all', async () => {
    await fs.rm(providersFilePath);
    await getSsoProviderStore().load();
    expect(await ssoAvailability('google')).toEqual({ available: false, reason: 'disabled' });
  });

  it('store_corrupt: the provider file cannot be read', async () => {
    await fs.writeFile(providersFilePath, '{not json');
    await getSsoProviderStore().load();
    expect(await ssoAvailability('google')).toEqual({ available: false, reason: 'store_corrupt' });
  });

  it('auth_disabled: authentication is off', async () => {
    (isAuthEnabled as jest.Mock).mockReturnValue(false);
    expect(await ssoAvailability('google')).toEqual({ available: false, reason: 'auth_disabled' });
  });

  it('no_client_id: the client id was cleared', async () => {
    await getSsoProviderStore().setProvider('google', { clientId: null });
    expect(await ssoAvailability('google')).toEqual({ available: false, reason: 'no_client_id' });
  });

  it('secret_missing: enabled, but no secret is stored', async () => {
    await getSsoClientSecretStore().clear('google');
    expect(await ssoAvailability('google')).toEqual({ available: false, reason: 'secret_missing' });
  });

  it('secret_missing: the stored secret belongs to a previous client id', async () => {
    await getSsoProviderStore().setProvider('google', { clientId: 'client-2' });
    expect(await ssoAvailability('google')).toEqual({ available: false, reason: 'secret_missing' });
  });

  it('secret_unreadable: a secret is stored, but the platform key has been rotated', async () => {
    await fs.writeFile(path.join(tmpDir, 'encryption.key'), crypto.randomBytes(32).toString('hex'));
    expect(await ssoAvailability('google')).toEqual({ available: false, reason: 'secret_unreadable' });
    // Still reported as configured: something IS stored, it just cannot be used.
    expect((await buildSsoPayload()).google).toMatchObject({
      credentialConfigured: true,
      available: false,
      unavailableReason: 'secret_unreadable',
    });
  });

  it('no_public_url: none is set', async () => {
    setPublicUrl(undefined);
    expect(ssoRedirectUri('google')).toBeNull();
    expect(await ssoAvailability('google')).toEqual({ available: false, reason: 'no_public_url' });
  });

  it('public_url_unusable: an env URL that is neither https nor loopback', async () => {
    setPublicUrl(undefined);
    process.env.DROP_PUBLIC_URL = 'http://drop.example.com';
    expect(await ssoAvailability('google')).toEqual({ available: false, reason: 'public_url_unusable' });
    // Never a redirect URI built from a URL the predicate refuses.
    expect(ssoRedirectUri('google')).toBeNull();
    expect((await buildSsoPayload()).google.redirectUri).toBeNull();
  });

  it('normalises an env public URL into the redirect URI', async () => {
    setPublicUrl(undefined);
    process.env.DROP_PUBLIC_URL = 'https://Drop.Example.com/';
    expect(ssoRedirectUri('google')).toBe('https://drop.example.com/api/v1/auth/sso/google/callback');
    expect(await ssoAvailability('google')).toMatchObject({ available: true });
  });

  describe('buildSsoPayload', () => {
    it('reports an available provider with its redirect URI, and no secret', async () => {
      const payload = await buildSsoPayload();
      expect(payload).toEqual({
        google: {
          enabled: true,
          clientId: 'client-1',
          credentialConfigured: true,
          available: true,
          redirectUri: 'https://drop.example.com/api/v1/auth/sso/google/callback',
        },
      });
      expect(JSON.stringify(payload)).not.toContain('GOCSPX-very-secret');
    });

    it('carries the predicate reason, and credentialConfigured follows the current client id', async () => {
      await getSsoProviderStore().setProvider('google', { clientId: 'client-2' });
      expect((await buildSsoPayload()).google).toMatchObject({
        clientId: 'client-2',
        credentialConfigured: false,
        available: false,
        unavailableReason: 'secret_missing',
      });
    });

    it('reports nothing enabled when the store is corrupt', async () => {
      await fs.writeFile(providersFilePath, '{not json');
      await getSsoProviderStore().load();
      expect((await buildSsoPayload()).google).toEqual({
        enabled: false,
        clientId: null,
        credentialConfigured: false,
        available: false,
        unavailableReason: 'store_corrupt',
        redirectUri: 'https://drop.example.com/api/v1/auth/sso/google/callback',
      });
    });
  });

  describe('ssoPublicUrlWarning', () => {
    it('is undefined while no provider is enabled, whatever the URL does', async () => {
      await getSsoProviderStore().setProvider('google', { enabled: false });
      const before = enabledSsoRedirectUris();
      expect(before).toEqual({});
      setPublicUrl('https://other.example.com');
      expect(ssoPublicUrlWarning(before)).toBeUndefined();
    });

    it('is undefined when the redirect URI did not change', () => {
      const before = enabledSsoRedirectUris();
      setPublicUrl('https://drop.example.com');
      expect(ssoPublicUrlWarning(before)).toBeUndefined();
    });

    it('names the redirect URI when it changed, and the outage when it is gone', () => {
      const before = enabledSsoRedirectUris();
      setPublicUrl('https://other.example.com');
      expect(ssoPublicUrlWarning(before)).toMatch(/redirect URI/);
      setPublicUrl(undefined);
      expect(ssoPublicUrlWarning(before)).toMatch(/unavailable while no usable public URL is set/);
    });
  });
});
