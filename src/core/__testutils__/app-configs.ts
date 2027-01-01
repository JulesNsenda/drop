/** `AppConfig` fixtures for the worker role suites. */
import type { AppConfig } from '../../managers/app/app-config';

/** A running docker app and nothing more, plus `extra`. */
export function appConfig(name: string, extra: Record<string, unknown> = {}): AppConfig {
  return {
    name,
    type: 'nodejs',
    runtime: 'docker',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  } as AppConfig;
}

/** An ordinary worker's apps: plain ones, one with a database, and the near misses of each feature. */
export const ORDINARY_APPS: AppConfig[] = [
  appConfig('web', { port: 3001, hostname: 'web.localhost', domains: ['web.example.com'] }),
  appConfig('api', { port: 3002, services: { postgres: 'attached' }, env: { NODE_ENV: 'production' } }),
  appConfig('tools', { grantedApiScopes: [], access: undefined }),
  appConfig('agent', { mcp: { path: '/mcp', auth: 'none', source: 'inferred' } }),
];
