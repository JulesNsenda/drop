/**
 * Sign-in providers' OAuth client secrets (#239), at rest: `sso-client-secrets.json`.
 *
 * Same posture as the SMTP password (`mailer/mail-credential.ts`) and the AWS
 * admin key (`object-storage/credential-store.ts`): its own 0600 file,
 * AES-256-GCM under the platform `encryption.key`, never read back by any
 * route (status reports a boolean), never cached in memory, and a refusal —
 * never a plaintext fallback — when the key is absent.
 *
 * Each secret is BOUND to the `{issuer, clientId}` it was entered for, and a
 * read under any other pair answers "absent". That is what lets the client id
 * be changed without a clear-first ordering rule in the route: the old secret
 * simply stops resolving. The pair is stored beside the ciphertext, so status
 * needs no decrypt, and again inside it, so editing the file cannot re-point a
 * secret at another client.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { writeJsonAtomic } from '../../utils/atomic-write';
import { encrypt, decrypt, loadPlatformMasterKey, EncryptedData } from '../secret/encryption';
import { isSsoProviderId, type SsoProviderId } from './provider-store';

/** `encryption.key` is absent or not 32 bytes: nothing can be stored. */
export class SsoEncryptionKeyUnavailableError extends Error {
  constructor() {
    super('encryption.key is absent or not 32 bytes — refusing to store the client secret');
    this.name = 'SsoEncryptionKeyUnavailableError';
  }
}

const isWindows = process.platform === 'win32';
const DEFAULT_DROP_ROOT = isWindows ? 'C:\\drop' : '/var/drop';

function dropSvcDir(): string {
  return path.join(process.env.DROP_ROOT || DEFAULT_DROP_ROOT, 'data', 'drop-svc');
}

/** The client a secret belongs to. */
export interface SsoClientBinding {
  issuer: string;
  clientId: string;
}

interface StoredClientSecret extends SsoClientBinding {
  secret: EncryptedData;
}

type SecretsFile = Partial<Record<SsoProviderId, StoredClientSecret>>;

function isStoredClientSecret(value: unknown): value is StoredClientSecret {
  const v = value as Record<string, unknown> | null;
  const s = v?.secret as Record<string, unknown> | null | undefined;
  return (
    !!v &&
    typeof v.issuer === 'string' &&
    typeof v.clientId === 'string' &&
    !!s &&
    typeof s.ciphertext === 'string' &&
    typeof s.iv === 'string' &&
    typeof s.tag === 'string'
  );
}

function sameBinding(a: SsoClientBinding, b: SsoClientBinding): boolean {
  return a.issuer === b.issuer && a.clientId === b.clientId;
}

export interface SsoClientSecretStoreConfig {
  secretsFilePath?: string;
  keyFilePath?: string;
}

export class SsoClientSecretStore {
  private readonly secretsFilePath: string;
  private readonly keyFilePath: string;

  constructor(config?: SsoClientSecretStoreConfig) {
    this.secretsFilePath = config?.secretsFilePath || path.join(dropSvcDir(), 'sso-client-secrets.json');
    this.keyFilePath = config?.keyFilePath || path.join(dropSvcDir(), 'encryption.key');
  }

  /**
   * Persist a provider's client secret, encrypted. Throws
   * `SsoEncryptionKeyUnavailableError` when the platform key is unusable, and
   * a plain error when the file exists but cannot be read.
   */
  async set(provider: SsoProviderId, binding: SsoClientBinding, secret: string): Promise<void> {
    const key = await loadPlatformMasterKey(this.keyFilePath);
    if (!key) throw new SsoEncryptionKeyUnavailableError();
    const { issuer, clientId } = binding;
    const file = await this.readForWrite();
    file[provider] = { issuer, clientId, secret: encrypt(JSON.stringify({ issuer, clientId, secret }), key) };
    await fs.mkdir(path.dirname(this.secretsFilePath), { recursive: true, mode: 0o700 });
    await writeJsonAtomic(this.secretsFilePath, file, { mode: 0o600 });
  }

  /**
   * The secret to authenticate `binding`'s client with. Null (never throws)
   * when there is none, it was entered for a different client, or it cannot be
   * decrypted. NEVER put the result in a response.
   */
  async resolve(provider: SsoProviderId, binding: SsoClientBinding): Promise<string | null> {
    const stored = await this.stored(provider);
    if (!stored || !sameBinding(stored, binding)) return null;
    const key = await loadPlatformMasterKey(this.keyFilePath);
    if (!key) return null;
    try {
      const sealed = JSON.parse(decrypt(stored.secret, key)) as Partial<SsoClientBinding> & { secret?: unknown };
      if (sealed.issuer !== binding.issuer || sealed.clientId !== binding.clientId) return null;
      return typeof sealed.secret === 'string' && sealed.secret !== '' ? sealed.secret : null;
    } catch {
      console.error('[sso] Failed to decrypt a stored client secret — treating as absent');
      return null;
    }
  }

  /** Whether a secret is stored for `binding`'s client, without decrypting anything. */
  async isConfigured(provider: SsoProviderId, binding: SsoClientBinding): Promise<boolean> {
    const stored = await this.stored(provider);
    return !!stored && sameBinding(stored, binding);
  }

  /** Forget a provider's secret. Throws when the file exists but cannot be read. */
  async clear(provider: SsoProviderId): Promise<void> {
    const file = await this.readForWrite();
    delete file[provider];
    if (Object.keys(file).length > 0) {
      await writeJsonAtomic(this.secretsFilePath, file, { mode: 0o600 });
      return;
    }
    await fs.unlink(this.secretsFilePath).catch((err: NodeJS.ErrnoException) => {
      if (err?.code !== 'ENOENT') throw err;
    });
  }

  /**
   * The well-formed entries for known providers. Only a MISSING file is empty:
   * one that exists but cannot be read or parsed is `'unreadable'`, which reads
   * treat as absent and writes refuse.
   */
  private async read(): Promise<SecretsFile | 'unreadable'> {
    let raw: string;
    try {
      raw = await fs.readFile(this.secretsFilePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return {};
      console.error('[sso] sso-client-secrets.json cannot be read — treating as absent');
      return 'unreadable';
    }
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown> | null;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      const file: SecretsFile = {};
      for (const [provider, entry] of Object.entries(parsed)) {
        if (isSsoProviderId(provider) && isStoredClientSecret(entry)) file[provider] = entry;
      }
      return file;
    } catch {
      console.error('[sso] sso-client-secrets.json is unreadable — treating as absent');
      return 'unreadable';
    }
  }

  /** `read()` for a writer: refuses rather than overwrite a file nobody could read. */
  private async readForWrite(): Promise<SecretsFile> {
    const file = await this.read();
    if (file === 'unreadable') {
      throw new Error('sso-client-secrets.json exists but cannot be read — refusing to overwrite it');
    }
    return file;
  }

  private async stored(provider: SsoProviderId): Promise<StoredClientSecret | undefined> {
    const file = await this.read();
    return file === 'unreadable' ? undefined : file[provider];
  }
}

let instance: SsoClientSecretStore | null = null;

export function getSsoClientSecretStore(config?: SsoClientSecretStoreConfig): SsoClientSecretStore {
  if (!instance) instance = new SsoClientSecretStore(config);
  return instance;
}

export function resetSsoClientSecretStore(): void {
  instance = null;
}
