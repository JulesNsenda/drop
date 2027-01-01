/**
 * Sign-in provider configuration (#239), at rest: `sso-providers.json`.
 *
 * The NON-secret half — which providers are switched on and their client ids.
 * The client secret lives encrypted in its own file (`client-secret-store.ts`),
 * the same split the SMTP relay and object storage use.
 *
 * Shaped like `SettingsManager`: loaded once at boot, read through synchronous
 * getters, with a `corrupt` flag every getter checks. An unreadable file
 * therefore answers "no provider", never "whatever the last good read said" —
 * a sign-in surface must not stay open on a store nobody can read.
 *
 * The issuer is CODE, not config. `SSO_ISSUERS` is the only place one comes
 * from, the schema pins a record's `issuer` to it, and no setter accepts one:
 * an admin-settable issuer would let a hijacked admin session point the client
 * secret, and every user's authorization code, at a host it controls.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { z } from 'zod';
import { writeJsonAtomic } from '../../utils/atomic-write';

/** Every provider DROP can sign in with, and the issuer its identities are keyed on. */
export const SSO_ISSUERS = {
  google: 'https://accounts.google.com',
} as const;

export type SsoProviderId = keyof typeof SSO_ISSUERS;

export const SSO_PROVIDER_IDS = Object.keys(SSO_ISSUERS) as SsoProviderId[];

export function isSsoProviderId(value: string): value is SsoProviderId {
  return Object.prototype.hasOwnProperty.call(SSO_ISSUERS, value);
}

/** A Google OAuth client id: letters, digits, dots, underscores and hyphens. */
const clientIdSchema = z.string().regex(/^[A-Za-z0-9._-]{1,255}$/);

const providerSchema = z.object({
  id: z.literal('google'),
  kind: z.literal('google'),
  issuer: z.literal(SSO_ISSUERS.google),
  clientId: clientIdSchema.optional(),
  enabled: z.boolean(),
  // Just-in-time accounts are a later change: nothing reads or writes this
  // block yet, so it can only be off. A file saying otherwise is corrupt.
  jit: z.object({ enabled: z.literal(false) }).default({ enabled: false }),
});

export type SsoProviderRecord = z.infer<typeof providerSchema>;

const storeFileSchema = z.object({
  providers: z
    .array(providerSchema)
    .refine((list) => new Set(list.map((p) => p.id)).size === list.length, 'duplicate provider id'),
});

/**
 * What an admin may change on a provider. `null` clears the client id. Strict:
 * `issuer` and `jit` are not settable, and neither is anything unknown.
 */
export const ssoProviderUpdateSchema = z.strictObject({
  enabled: z.boolean().optional(),
  clientId: z.union([clientIdSchema, z.null()]).optional(),
});

export type SsoProviderUpdate = z.infer<typeof ssoProviderUpdateSchema>;

const isWindows = process.platform === 'win32';
const DEFAULT_DROP_ROOT = isWindows ? 'C:\\drop' : '/var/drop';

function defaultProvidersFilePath(): string {
  const dropRoot = process.env.DROP_ROOT || DEFAULT_DROP_ROOT;
  return path.join(dropRoot, 'data', 'drop-svc', 'sso-providers.json');
}

export interface SsoProviderStoreConfig {
  providersFilePath?: string;
}

export class SsoProviderStore {
  private readonly providersFilePath: string;
  private providers: SsoProviderRecord[] = [];
  // True while the file exists but could not be read or did not validate. A
  // missing file is "nothing configured", not corrupt.
  private corrupt = false;

  constructor(config?: SsoProviderStoreConfig) {
    this.providersFilePath = config?.providersFilePath || defaultProvidersFilePath();
  }

  /** (Re)load from disk. Never throws: a missing file is empty, anything else unreadable is corrupt. */
  async load(): Promise<void> {
    this.corrupt = false;
    this.providers = [];
    let data: string;
    try {
      data = await fs.readFile(this.providersFilePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') this.corrupt = true;
      return;
    }
    try {
      this.providers = storeFileSchema.parse(JSON.parse(data)).providers;
    } catch {
      console.error('[sso] sso-providers.json is unreadable — every sign-in provider is unavailable');
      this.corrupt = true;
    }
  }

  isCorrupt(): boolean {
    return this.corrupt;
  }

  /** The stored record, or undefined when there is none or the store is corrupt. */
  getProvider(id: SsoProviderId): SsoProviderRecord | undefined {
    if (this.corrupt) return undefined;
    return this.providers.find((p) => p.id === id);
  }

  /** Whether any provider is switched on. False when the store is corrupt. */
  anyEnabled(): boolean {
    if (this.corrupt) return false;
    return this.providers.some((p) => p.enabled);
  }

  /**
   * Apply an admin update. Key-presence semantics, like `setMailSettings`: an
   * absent key is untouched, `clientId: null` clears it. Persists before
   * committing in memory. A successful write replaces a corrupt file, so the
   * store recovers through the same PUT that configures it — starting from an
   * empty, disabled record, never from what the unreadable file may have said.
   * The unreadable file is kept beside it (`.corrupt-<timestamp>`), and the
   * result says so, for the caller's audit entry.
   */
  async setProvider(
    id: SsoProviderId,
    update: SsoProviderUpdate
  ): Promise<{ record: SsoProviderRecord; replacedCorrupt: boolean }> {
    const replacedCorrupt = this.corrupt;
    const current = this.getProvider(id);
    const next: SsoProviderRecord = {
      id,
      kind: id,
      issuer: SSO_ISSUERS[id],
      clientId: current?.clientId,
      enabled: current?.enabled ?? false,
      jit: current?.jit ?? { enabled: false },
    };
    if (update.enabled !== undefined) next.enabled = update.enabled;
    if (update.clientId !== undefined) next.clientId = update.clientId ?? undefined;

    const others = this.corrupt ? [] : this.providers.filter((p) => p.id !== id);
    const providers = [...others, next];
    await fs.mkdir(path.dirname(this.providersFilePath), { recursive: true, mode: 0o700 });
    if (replacedCorrupt) {
      // Best-effort: the write below replaces the file either way.
      await fs.rename(this.providersFilePath, `${this.providersFilePath}.corrupt-${Date.now()}`).catch(() => undefined);
    }
    await writeJsonAtomic(this.providersFilePath, { providers }, { mode: 0o600 });
    this.providers = providers;
    this.corrupt = false;
    return { record: next, replacedCorrupt };
  }
}

let instance: SsoProviderStore | null = null;

export function getSsoProviderStore(config?: SsoProviderStoreConfig): SsoProviderStore {
  if (!instance) instance = new SsoProviderStore(config);
  return instance;
}

export function resetSsoProviderStore(): void {
  instance = null;
}
