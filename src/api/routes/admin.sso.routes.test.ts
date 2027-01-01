/**
 * /admin/settings/sso/* (#239), the `sso` block of GET /admin/settings, and
 * the warning PUT /admin/settings/public-url carries while a provider is on.
 *
 * Every route here takes an interactive admin session and nothing else — the
 * refusals for an API key, a non-admin, an anonymous caller and an
 * auth-disabled box are pinned first, because on the auth-disabled box the
 * in-router guard is the ONLY thing in front of these routes.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { ApiServer } from '../server';
import { createUser, createApiKey, resetAuth } from '../middleware/auth';
import { getTestToken } from '../__testutils__/auth';
import { createTestApiServer, teardownTestApiServer, type TestApiServer } from '../__testutils__/api-server';
import { getActivityLog } from '../../managers/activity';
import { setPublicUrl } from '../runtime-config';
import { getSsoProviderStore, getSsoClientSecretStore, resetSso } from '../../managers/sso';

const SECRET = 'GOCSPX-route-test-secret';
const BASE = '/api/v1/admin/settings/sso';

interface ProviderPayload {
  enabled: boolean;
  clientId: string | null;
  credentialConfigured: boolean;
  available: boolean;
  unavailableReason?: string;
  redirectUri: string | null;
}

interface Envelope<T> {
  success: boolean;
  data?: T;
  error?: { code: string; message: string };
}

describe('admin sign-in provider routes (#239)', () => {
  let t: TestApiServer;
  let adminToken: string;

  const jsonHeaders = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

  const putProvider = (body: unknown, provider = 'google') =>
    t.hono.request(`${BASE}/${provider}`, {
      method: 'PUT',
      headers: jsonHeaders(adminToken),
      body: JSON.stringify(body),
    });

  const putCredential = (body: unknown, provider = 'google') =>
    t.hono.request(`${BASE}/${provider}/credential`, {
      method: 'PUT',
      headers: jsonHeaders(adminToken),
      body: JSON.stringify(body),
    });

  const deleteCredential = (provider = 'google') =>
    t.hono.request(`${BASE}/${provider}/credential`, { method: 'DELETE', headers: jsonHeaders(adminToken) });

  const getSettings = () => t.hono.request('/api/v1/admin/settings', { headers: jsonHeaders(adminToken) });

  const putPublicUrl = (publicUrl: unknown) =>
    t.hono.request('/api/v1/admin/settings/public-url', {
      method: 'PUT',
      headers: jsonHeaders(adminToken),
      body: JSON.stringify({ publicUrl }),
    });

  const googleOf = async (res: Response): Promise<ProviderPayload> =>
    ((await res.json()) as Envelope<{ google: ProviderPayload }>).data!.google;

  const writeValidEncryptionKey = () =>
    fs.writeFile(path.join(t.tempDir, 'encryption.key'), crypto.randomBytes(32).toString('hex'));

  const storedFiles = async () =>
    (await fs.readdir(t.tempDir)).filter((name) => name.startsWith('sso-')).sort();

  /** The three writes, as (method, path, body) — for the refusals that apply to all of them. */
  const WRITES: Array<[string, string, unknown]> = [
    ['PUT', `${BASE}/google`, { enabled: true }],
    ['PUT', `${BASE}/google/credential`, { clientSecret: SECRET }],
    ['DELETE', `${BASE}/google/credential`, undefined],
  ];

  beforeEach(async () => {
    delete process.env.DROP_PUBLIC_URL;
    setPublicUrl(undefined);
    t = await createTestApiServer({ port: 3262, tempPrefix: 'drop-admin-sso-route-', activityLog: true });
    jest.spyOn(console, 'error').mockImplementation();
    await createUser({ username: 'root', role: 'admin', credential: { password: 'password123' } });
    adminToken = await getTestToken('root', 'password123');
  });

  afterEach(async () => {
    setPublicUrl(undefined);
    delete process.env.DROP_PUBLIC_URL;
    await teardownTestApiServer(t, { activityLog: true });
  });

  describe('who may call', () => {
    it.each(WRITES)('refuses an admin API key on %s %s: it needs a person', async (method, url, body) => {
      const apiKey = (await createApiKey('root-key', 'admin')).key;
      const res = await t.hono.request(url, {
        method,
        headers: { 'X-API-Key': apiKey, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as Envelope<unknown>).error?.message).toMatch(/requires an interactive session/);
      expect(await storedFiles()).toEqual([]);
    });

    it.each(WRITES)('refuses a non-admin session on %s %s', async (method, url, body) => {
      await createUser({ username: 'dev', role: 'user', credential: { password: 'password123' } });
      const token = await getTestToken('dev', 'password123');
      const res = await t.hono.request(url, {
        method,
        headers: jsonHeaders(token),
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(res.status).toBe(403);
      expect(await storedFiles()).toEqual([]);
    });

    it.each(WRITES)('refuses an anonymous caller on %s %s', async (method, url, body) => {
      const res = await t.hono.request(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(res.status).toBe(401);
      expect(await storedFiles()).toEqual([]);
    });

    describe('with authentication disabled', () => {
      // `v1.use('/admin/*', authMiddleware('admin'))` is registered only when
      // auth is enabled (server.ts), so here nothing but the router's own
      // guard stands in front of these routes.
      let noAuthDir: string;
      let noAuthServer: ApiServer;

      beforeEach(async () => {
        noAuthDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-admin-sso-noauth-'));
        // `isAuthEnabled()` is module state the outer server just set to true.
        resetAuth();
        resetSso();
        getSsoProviderStore({ providersFilePath: path.join(noAuthDir, 'sso-providers.json') });
        getSsoClientSecretStore({
          secretsFilePath: path.join(noAuthDir, 'sso-client-secrets.json'),
          keyFilePath: path.join(noAuthDir, 'encryption.key'),
        });
        await fs.writeFile(path.join(noAuthDir, 'encryption.key'), crypto.randomBytes(32).toString('hex'));
        noAuthServer = new ApiServer({ port: 3263, enableAuth: false });
        await noAuthServer.initialize();
      });

      afterEach(async () => {
        await noAuthServer.stop();
        await fs.rm(noAuthDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      });

      it.each(WRITES)('refuses %s %s and writes nothing', async (method, url, body) => {
        const res = await noAuthServer.getApp().request(url, {
          method,
          headers: { 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        expect(res.status).toBe(403);
        expect(((await res.json()) as Envelope<unknown>).error?.message).toMatch(
          /unavailable when authentication is disabled/
        );
        expect((await fs.readdir(noAuthDir)).sort()).toEqual(['encryption.key']);
      });
    });
  });

  describe('PUT /admin/settings/sso/:provider', () => {
    it('stores enabled and clientId and reports the provider back', async () => {
      const res = await putProvider({ enabled: true, clientId: 'client-1.apps.googleusercontent.com' });
      expect(res.status).toBe(200);
      expect(await googleOf(res)).toEqual({
        enabled: true,
        clientId: 'client-1.apps.googleusercontent.com',
        credentialConfigured: false,
        available: false,
        unavailableReason: 'secret_missing',
        redirectUri: null,
      });
      expect(getSsoProviderStore().getProvider('google')).toMatchObject({
        issuer: 'https://accounts.google.com',
        enabled: true,
        jit: { enabled: false },
      });
    });

    it('leaves a key absent from the body alone, and clears the client id on null', async () => {
      await putProvider({ enabled: true, clientId: 'client-1' });

      expect(await googleOf(await putProvider({ enabled: false }))).toMatchObject({
        enabled: false,
        clientId: 'client-1',
      });
      expect(await googleOf(await putProvider({ clientId: null }))).toMatchObject({ enabled: false, clientId: null });
    });

    it('answers 404 for an unknown provider on every route', async () => {
      for (const res of [
        await putProvider({ enabled: true }, 'github'),
        await putCredential({ clientSecret: SECRET }, 'github'),
        await deleteCredential('github'),
        await putProvider({ enabled: true }, 'constructor'),
      ]) {
        expect(res.status).toBe(404);
        expect(((await res.json()) as Envelope<unknown>).error?.code).toBe('NOT_FOUND');
      }
      expect(await storedFiles()).toEqual([]);
    });

    it.each([
      ['an issuer', { enabled: true, issuer: 'https://evil.example.com' }, /issuer is fixed/],
      ['the pinned issuer itself', { issuer: 'https://accounts.google.com' }, /issuer is fixed/],
      ['a jit block', { enabled: true, jit: { enabled: true } }, /jit cannot be set/],
      ['a jit block that is off', { jit: { enabled: false } }, /jit cannot be set/],
      ['an unknown key', { enabled: true, kind: 'google' }, /Expected only/],
      ['a non-boolean enabled', { enabled: 'true' }, /Expected only/],
      ['a client id with a space', { clientId: 'has space' }, /Expected only/],
      ['an empty client id', { clientId: '' }, /Expected only/],
      ['a client id with a trailing space', { clientId: 'client-1 ' }, /Expected only/],
      ['a client id with a non-breaking space', { clientId: 'client\u00a01' }, /Expected only/],
      ['a non-object body', ['enabled'], /must be a JSON object/],
    ])('rejects %s with 400 and stores nothing', async (_label, body, message) => {
      const res = await putProvider(body);
      expect(res.status).toBe(400);
      const parsed = (await res.json()) as Envelope<unknown>;
      expect(parsed.error?.code).toBe('VALIDATION_ERROR');
      expect(parsed.error?.message).toMatch(message);
      expect(getSsoProviderStore().getProvider('google')).toBeUndefined();
      expect(await storedFiles()).toEqual([]);
    });
  });

  describe('the client secret', () => {
    it('is refused before a client id exists: there is nothing to bind it to', async () => {
      await writeValidEncryptionKey();
      const res = await putCredential({ clientSecret: SECRET });
      expect(res.status).toBe(409);
      expect(await storedFiles()).toEqual([]);
    });

    it('is write-only: stored encrypted, reported as a boolean, and never returned', async () => {
      await writeValidEncryptionKey();
      await putProvider({ enabled: true, clientId: 'client-1' });
      await putPublicUrl('https://drop.example.com');

      const res = await putCredential({ clientSecret: SECRET });
      expect(res.status).toBe(200);
      const putBody = await res.text();
      expect(putBody).not.toContain(SECRET);
      expect((JSON.parse(putBody) as Envelope<{ google: ProviderPayload }>).data!.google).toEqual({
        enabled: true,
        clientId: 'client-1',
        credentialConfigured: true,
        available: true,
        redirectUri: 'https://drop.example.com/api/v1/auth/sso/google/callback',
      });

      const settings = await (await getSettings()).text();
      expect(settings).not.toContain(SECRET);
      expect((JSON.parse(settings) as Envelope<{ sso: { google: ProviderPayload } }>).data!.sso.google).toMatchObject({
        credentialConfigured: true,
        available: true,
      });

      expect(await fs.readFile(path.join(t.tempDir, 'sso-client-secrets.json'), 'utf-8')).not.toContain(SECRET);
      expect(
        await getSsoClientSecretStore().resolve('google', {
          issuer: 'https://accounts.google.com',
          clientId: 'client-1',
        })
      ).toBe(SECRET);
    });

    it('is forgotten when the client id changes: going back to the old id does not revive it', async () => {
      await writeValidEncryptionKey();
      await putProvider({ enabled: true, clientId: 'client-a' });
      await putCredential({ clientSecret: SECRET });

      await putProvider({ clientId: 'client-b' });
      const back = await googleOf(await putProvider({ clientId: 'client-a' }));

      expect(back).toMatchObject({ clientId: 'client-a', credentialConfigured: false, unavailableReason: 'secret_missing' });
      expect(
        await getSsoClientSecretStore().resolve('google', {
          issuer: 'https://accounts.google.com',
          clientId: 'client-a',
        })
      ).toBeNull();
    });

    it('is forgotten when the client id is cleared, and kept when it is re-sent unchanged', async () => {
      await writeValidEncryptionKey();
      await putProvider({ enabled: true, clientId: 'client-a' });
      await putCredential({ clientSecret: SECRET });

      expect(await googleOf(await putProvider({ enabled: true, clientId: 'client-a' }))).toMatchObject({
        credentialConfigured: true,
      });
      await putProvider({ clientId: null });
      expect(await storedFiles()).toEqual(['sso-providers.json']);
    });

    it('still saves a new client id when the old secret cannot be cleared, and that secret does not follow it', async () => {
      await writeValidEncryptionKey();
      await putProvider({ enabled: true, clientId: 'client-a' });
      await putCredential({ clientSecret: SECRET });
      // A secrets file nobody can read: clear() refuses rather than overwrite it.
      await fs.writeFile(path.join(t.tempDir, 'sso-client-secrets.json'), '{not json');

      const res = await putProvider({ clientId: 'client-b' });

      expect(res.status).toBe(200);
      expect(await googleOf(res)).toMatchObject({
        clientId: 'client-b',
        credentialConfigured: false,
        available: false,
        unavailableReason: 'secret_missing',
      });
      const logged = (console.error as jest.Mock).mock.calls.map((c) => String(c[0]));
      expect(logged).toContain('[sso] Could not clear the stored client secret for google');
      expect(JSON.stringify((console.error as jest.Mock).mock.calls)).not.toContain(SECRET);
      expect(await fs.readFile(path.join(t.tempDir, 'sso-client-secrets.json'), 'utf-8')).toBe('{not json');
    });

    it('stops counting once the client id changes', async () => {
      await writeValidEncryptionKey();
      await putProvider({ enabled: true, clientId: 'client-1' });
      await putCredential({ clientSecret: SECRET });

      expect(await googleOf(await putProvider({ clientId: 'client-2' }))).toMatchObject({
        clientId: 'client-2',
        credentialConfigured: false,
        available: false,
        unavailableReason: 'secret_missing',
      });
    });

    it.each([
      ['a missing clientSecret', {}],
      ['an empty clientSecret', { clientSecret: '' }],
      ['a non-string clientSecret', { clientSecret: 12345 }],
      ['a clientSecret with a control character', { clientSecret: 'abc\ndef' }],
      ['an oversized clientSecret', { clientSecret: 'x'.repeat(513) }],
      ['a clientSecret with a trailing space', { clientSecret: `${SECRET} ` }],
      ['a clientSecret with a non-breaking space', { clientSecret: `GOCSPX\u00a0secret` }],
    ])('rejects %s with 400', async (_label, body) => {
      await writeValidEncryptionKey();
      await putProvider({ clientId: 'client-1' });
      const res = await putCredential(body);
      expect(res.status).toBe(400);
      expect(await storedFiles()).toEqual(['sso-providers.json']);
    });

    it('answers 500, without echoing the secret, when the platform key is missing', async () => {
      await putProvider({ clientId: 'client-1' });
      const res = await putCredential({ clientSecret: SECRET });
      expect(res.status).toBe(500);
      expect(await res.text()).not.toContain(SECRET);
      expect(await storedFiles()).toEqual(['sso-providers.json']);
    });

    it('lets any other storage failure reach the error handler, not the missing-key answer', async () => {
      await writeValidEncryptionKey();
      await putProvider({ clientId: 'client-1' });
      await fs.writeFile(path.join(t.tempDir, 'sso-client-secrets.json'), '{not json');

      const res = await putCredential({ clientSecret: SECRET });

      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).not.toMatch(/encryption key not available/);
      expect(text).not.toContain(SECRET);
      expect(await fs.readFile(path.join(t.tempDir, 'sso-client-secrets.json'), 'utf-8')).toBe('{not json');
    });

    it('DELETE forgets it, leaving the provider configured but unavailable', async () => {
      await writeValidEncryptionKey();
      await putProvider({ enabled: true, clientId: 'client-1' });
      await putCredential({ clientSecret: SECRET });

      const res = await deleteCredential();
      expect(res.status).toBe(200);
      expect(await googleOf(res)).toMatchObject({
        enabled: true,
        clientId: 'client-1',
        credentialConfigured: false,
        unavailableReason: 'secret_missing',
      });
    });
  });

  it('logs every write with field names only, attributed to the admin, never the secret', async () => {
    await writeValidEncryptionKey();
    await putProvider({ enabled: true, clientId: 'client-1' });
    await putCredential({ clientSecret: SECRET });
    await deleteCredential();

    const entries = getActivityLog()
      .getEntries(10)
      .entries.filter((e) => e.action === 'sso-settings-set');
    expect(entries.map((e) => e.detail).sort()).toEqual([
      'Sign-in provider google client secret cleared',
      'Sign-in provider google client secret set',
      'Sign-in provider google updated (fields: enabled, clientId)',
    ]);
    for (const entry of entries) {
      expect(entry.username).toBe('root');
      expect(entry.authMethod).toBe('jwt');
    }
    expect(JSON.stringify(entries)).not.toContain(SECRET);
    expect(JSON.stringify(entries)).not.toContain('client-1');
  });

  it('says so in the log when a write replaced an unreadable provider store', async () => {
    await fs.writeFile(path.join(t.tempDir, 'sso-providers.json'), '{not json');
    await getSsoProviderStore().load();

    expect((await putProvider({ enabled: false })).status).toBe(200);

    const entries = getActivityLog()
      .getEntries(10)
      .entries.filter((e) => e.action === 'sso-settings-set');
    expect(entries.map((e) => e.detail)).toEqual([
      'Sign-in provider google updated (fields: enabled) (replaced an unreadable store)',
    ]);
  });

  it.each([
    ['PUT /:provider', `${BASE}/google`],
    ['PUT /:provider/credential', `${BASE}/google/credential`],
  ])('answers 400 for a body that is not JSON on %s, without echoing it', async (_label, url) => {
    const res = await t.hono.request(url, {
      method: 'PUT',
      headers: jsonHeaders(adminToken),
      body: `{"clientSecret": "${SECRET}`,
    });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toMatch(/Request body must be a JSON object/);
    expect(text).not.toContain(SECRET);
    const logged = JSON.stringify((console.error as jest.Mock).mock.calls);
    expect(logged).not.toContain(SECRET);
  });

  it('accepts an empty update as a no-op that creates the disabled record, and logs it as changing nothing', async () => {
    const res = await putProvider({});

    expect(res.status).toBe(200);
    expect(await googleOf(res)).toMatchObject({ enabled: false, clientId: null, unavailableReason: 'disabled' });
    const entries = getActivityLog()
      .getEntries(10)
      .entries.filter((e) => e.action === 'sso-settings-set');
    expect(entries.map((e) => e.detail)).toEqual(['Sign-in provider google updated (fields: none)']);
  });

  it('logs nothing for a refused write', async () => {
    await putProvider({ jit: { enabled: true } });
    await putProvider({ enabled: true }, 'github');
    expect(getActivityLog().getEntries(10).entries.filter((e) => e.action === 'sso-settings-set')).toEqual([]);
  });

  describe('GET /admin/settings', () => {
    it('reports every provider as disabled on a fresh box', async () => {
      const body = (await (await getSettings()).json()) as Envelope<{ sso: Record<string, ProviderPayload> }>;
      expect(body.data!.sso).toEqual({
        google: {
          enabled: false,
          clientId: null,
          credentialConfigured: false,
          available: false,
          unavailableReason: 'disabled',
          redirectUri: null,
        },
      });
    });

    const ssoOf = async (): Promise<ProviderPayload> => {
      const res = await getSettings();
      expect(res.status).toBe(200);
      return ((await res.json()) as Envelope<{ sso: { google: ProviderPayload } }>).data!.sso.google;
    };

    it('names what is still missing at each step of configuring a provider, then reports it available', async () => {
      await putProvider({ enabled: true });
      expect(await ssoOf()).toEqual({
        enabled: true,
        clientId: null,
        credentialConfigured: false,
        available: false,
        unavailableReason: 'no_client_id',
        redirectUri: null,
      });

      await putProvider({ clientId: 'client-1' });
      expect(await ssoOf()).toEqual({
        enabled: true,
        clientId: 'client-1',
        credentialConfigured: false,
        available: false,
        unavailableReason: 'secret_missing',
        redirectUri: null,
      });

      await writeValidEncryptionKey();
      expect((await putCredential({ clientSecret: SECRET })).status).toBe(200);
      expect(await ssoOf()).toEqual({
        enabled: true,
        clientId: 'client-1',
        credentialConfigured: true,
        available: false,
        unavailableReason: 'no_public_url',
        redirectUri: null,
      });

      await putPublicUrl('https://drop.example.com');
      const available = await ssoOf();
      expect(available).toEqual({
        enabled: true,
        clientId: 'client-1',
        credentialConfigured: true,
        available: true,
        redirectUri: 'https://drop.example.com/api/v1/auth/sso/google/callback',
      });
      // Absent, not undefined-valued: the key is not in the response at all.
      expect('unavailableReason' in available).toBe(false);

      await putProvider({ enabled: false });
      expect(await ssoOf()).toMatchObject({ enabled: false, available: false, unavailableReason: 'disabled' });
    });

    it('reports public_url_unusable, and no redirect URI, for an env URL that is neither https nor loopback', async () => {
      await writeValidEncryptionKey();
      await putProvider({ enabled: true, clientId: 'client-1' });
      await putCredential({ clientSecret: SECRET });
      process.env.DROP_PUBLIC_URL = 'http://drop.example.com';

      expect(await ssoOf()).toEqual({
        enabled: true,
        clientId: 'client-1',
        credentialConfigured: true,
        available: false,
        unavailableReason: 'public_url_unusable',
        redirectUri: null,
      });
    });

    it('reports secret_unreadable, still as configured, once the platform key has been replaced', async () => {
      await writeValidEncryptionKey();
      await putProvider({ enabled: true, clientId: 'client-1' });
      await putCredential({ clientSecret: SECRET });
      await putPublicUrl('https://drop.example.com');
      await writeValidEncryptionKey();

      const settings = await (await getSettings()).text();
      expect(settings).not.toContain(SECRET);
      expect((JSON.parse(settings) as Envelope<{ sso: { google: ProviderPayload } }>).data!.sso.google).toEqual({
        enabled: true,
        clientId: 'client-1',
        credentialConfigured: true,
        available: false,
        unavailableReason: 'secret_unreadable',
        redirectUri: 'https://drop.example.com/api/v1/auth/sso/google/callback',
      });
    });

    it('reports store_corrupt, with nothing enabled, and still answers the rest of the settings', async () => {
      await putProvider({ enabled: true, clientId: 'client-1' });
      await fs.writeFile(path.join(t.tempDir, 'sso-providers.json'), '{not json');
      await getSsoProviderStore().load();

      const res = await getSettings();
      expect(res.status).toBe(200);
      const data = ((await res.json()) as Envelope<{ sso: { google: ProviderPayload }; publicUrl: unknown }>).data!;
      expect(data.sso.google).toEqual({
        enabled: false,
        clientId: null,
        credentialConfigured: false,
        available: false,
        unavailableReason: 'store_corrupt',
        redirectUri: null,
      });
      expect(data).toHaveProperty('publicUrl');
    });

    it('reports auth_disabled for an enabled provider on a box with authentication off', async () => {
      const noAuthDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-admin-sso-noauth-get-'));
      resetAuth();
      resetSso();
      getSsoProviderStore({ providersFilePath: path.join(noAuthDir, 'sso-providers.json') });
      getSsoClientSecretStore({
        secretsFilePath: path.join(noAuthDir, 'sso-client-secrets.json'),
        keyFilePath: path.join(noAuthDir, 'encryption.key'),
      });
      // Left behind by a box that had auth on when the provider was configured.
      await getSsoProviderStore().setProvider('google', { enabled: true, clientId: 'client-1' });
      const noAuthServer = new ApiServer({ port: 3265, enableAuth: false });
      await noAuthServer.initialize();
      try {
        const res = await noAuthServer.getApp().request('/api/v1/admin/settings');
        expect(res.status).toBe(200);
        const google = ((await res.json()) as Envelope<{ sso: { google: ProviderPayload } }>).data!.sso.google;
        expect(google).toMatchObject({ enabled: true, available: false, unavailableReason: 'auth_disabled' });
      } finally {
        await noAuthServer.stop();
        await fs.rm(noAuthDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });
  });

  describe('PUT /admin/settings/public-url', () => {
    const warningOf = async (res: Response) =>
      ((await res.json()) as Envelope<{ warning?: string; publicUrl: string | null }>).data!;

    it('carries no warning while no provider is enabled, on either branch', async () => {
      await putProvider({ enabled: false, clientId: 'client-1' });
      expect(await warningOf(await putPublicUrl('https://drop.example.com'))).toEqual({
        publicUrl: 'https://drop.example.com',
        source: 'stored',
        storedPublicUrl: 'https://drop.example.com',
      });
      expect(await warningOf(await putPublicUrl(null))).toEqual({
        publicUrl: null,
        source: 'unset',
        storedPublicUrl: null,
      });
    });

    it('warns on the SET branch when an enabled provider gets a different redirect URI', async () => {
      await putProvider({ enabled: true });
      await putPublicUrl('https://drop.example.com');
      const data = await warningOf(await putPublicUrl('https://other.example.com'));
      expect(data.publicUrl).toBe('https://other.example.com');
      expect(data.warning).toMatch(/redirect URI/);
    });

    it('does not warn when the same URL is saved again', async () => {
      await putProvider({ enabled: true });
      await putPublicUrl('https://drop.example.com');
      const data = await warningOf(await putPublicUrl('https://drop.example.com/'));
      expect(data.publicUrl).toBe('https://drop.example.com');
      expect(data.warning).toBeUndefined();
    });

    it('does not warn when clearing a URL that was never set', async () => {
      await putProvider({ enabled: true });
      expect((await warningOf(await putPublicUrl(null))).warning).toBeUndefined();
    });

    it('warns on the CLEAR branch while a provider is enabled', async () => {
      await putProvider({ enabled: true });
      await putPublicUrl('https://drop.example.com');
      const data = await warningOf(await putPublicUrl(null));
      expect(data.publicUrl).toBeNull();
      expect(data.warning).toMatch(/unavailable while no usable public URL is set/);
    });
  });
});
