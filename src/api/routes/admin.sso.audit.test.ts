/**
 * The audit trail of /admin/settings/sso/* (#239), end to end.
 *
 * `audit.test.ts` pins the patterns against a hand-built mount. This suite
 * sends real requests through a booted `ApiServer` with the audit log on, so
 * the patterns are matched against the paths `admin.ts` and `server.ts`
 * actually serve — a pattern written for a URL shape nothing is mounted at
 * matches no request, and only a real mount shows that.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { createUser, createApiKey } from '../middleware/auth';
import { getTestToken } from '../__testutils__/auth';
import { createTestApiServer, teardownTestApiServer, type TestApiServer } from '../__testutils__/api-server';
import { setPublicUrl } from '../runtime-config';
import type { AuditLogEntry } from '../middleware/audit';

const SECRET = 'GOCSPX-audit-test-secret';
const BASE = '/api/v1/admin/settings/sso';

describe('audit trail of the sign-in provider routes (#239)', () => {
  let t: TestApiServer;
  let logDir: string;
  let adminToken: string;

  const jsonHeaders = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });

  const send = (method: string, url: string, body?: unknown, headers: Record<string, string> = jsonHeaders(adminToken)) =>
    t.hono.request(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });

  const readAuditText = async (): Promise<string> => {
    const auditDir = path.join(logDir, 'audit');
    const files = await fs.readdir(auditDir);
    return (await Promise.all(files.map((f) => fs.readFile(path.join(auditDir, f), 'utf-8')))).join('');
  };

  /** The sign-in entries, once `count` of them have reached the file (the stream flushes asynchronously). */
  const ssoEntries = async (count: number): Promise<AuditLogEntry[]> => {
    const started = Date.now();
    let entries: AuditLogEntry[] = [];
    while (Date.now() - started < 5000) {
      entries = (await readAuditText())
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as AuditLogEntry)
        .filter((e) => e.action.startsWith('sso.'));
      if (entries.length >= count) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    return entries;
  };

  beforeEach(async () => {
    delete process.env.DROP_PUBLIC_URL;
    setPublicUrl(undefined);
    logDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-admin-sso-audit-logs-'));
    t = await createTestApiServer({ port: 3264, tempPrefix: 'drop-admin-sso-audit-', config: { logDir } });
    jest.spyOn(console, 'error').mockImplementation();
    await fs.writeFile(path.join(t.tempDir, 'encryption.key'), crypto.randomBytes(32).toString('hex'));
    await createUser({ username: 'root', role: 'admin', credential: { password: 'password123' } });
    adminToken = await getTestToken('root', 'password123');
  });

  afterEach(async () => {
    setPublicUrl(undefined);
    await teardownTestApiServer(t);
    await fs.rm(logDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('audits each write under its own action, attributed to the admin, and never the secret', async () => {
    expect((await send('PUT', `${BASE}/google`, { enabled: true, clientId: 'client-1' })).status).toBe(200);
    expect((await send('PUT', `${BASE}/google/credential`, { clientSecret: SECRET })).status).toBe(200);
    expect((await send('DELETE', `${BASE}/google/credential`)).status).toBe(200);

    const entries = await ssoEntries(3);

    expect(entries.map((e) => [e.action, e.method, e.path, e.statusCode])).toEqual([
      ['sso.provider_set', 'PUT', `${BASE}/google`, 200],
      ['sso.credential_set', 'PUT', `${BASE}/google/credential`, 200],
      ['sso.credential_clear', 'DELETE', `${BASE}/google/credential`, 200],
    ]);
    for (const entry of entries) {
      expect(entry.username).toBe('root');
      expect(entry.role).toBe('admin');
    }
    expect(await readAuditText()).not.toContain(SECRET);
  });

  it('audits a refused write too, with the status it was refused with', async () => {
    const apiKey = (await createApiKey('root-key', 'admin')).key;
    // An API key: authenticated as an admin, refused by the in-router guard.
    const byKey = await send(
      'PUT',
      `${BASE}/google/credential`,
      { clientSecret: SECRET },
      { 'X-API-Key': apiKey, 'Content-Type': 'application/json' }
    );
    expect(byKey.status).toBe(403);
    // Anonymous: refused by the /admin/* role floor.
    const anonymous = await t.hono.request(`${BASE}/google`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    expect(anonymous.status).toBe(401);
    // An unknown provider, and a body the route rejects.
    expect((await send('PUT', `${BASE}/github`, { enabled: true })).status).toBe(404);
    expect((await send('PUT', `${BASE}/google`, { issuer: 'https://evil.example' })).status).toBe(400);

    const entries = await ssoEntries(4);

    expect(entries.map((e) => [e.action, e.path, e.statusCode])).toEqual([
      ['sso.credential_set', `${BASE}/google/credential`, 403],
      ['sso.provider_set', `${BASE}/google`, 401],
      ['sso.provider_set', `${BASE}/github`, 404],
      ['sso.provider_set', `${BASE}/google`, 400],
    ]);
    expect(entries[1].username).toBeUndefined();
    expect(await readAuditText()).not.toContain(SECRET);
  });

  it('does not count a read, or the public-url write beside it, as a sign-in write', async () => {
    expect((await send('GET', '/api/v1/admin/settings')).status).toBe(200);
    expect((await send('PUT', '/api/v1/admin/settings/public-url', { publicUrl: 'https://drop.example.com' })).status).toBe(
      200
    );
    // Written last, so everything before it has reached the stream by the time it shows up.
    expect((await send('PUT', `${BASE}/google`, { enabled: false })).status).toBe(200);

    const entries = await ssoEntries(1);

    expect(entries.map((e) => [e.action, e.path])).toEqual([['sso.provider_set', `${BASE}/google`]]);
  });
});
