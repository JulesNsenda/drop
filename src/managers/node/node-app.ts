/**
 * What a worker says about its apps, reduced to known fields of the expected
 * type. The worker is another machine: what it sends is shown in this server's
 * dashboard, so a compromised one must not be able to put a `javascript:` link
 * there, or break the page for every other node's apps.
 */

import type { NodeApp } from '../../api/managed-nodes-wire.types';
import { isRouteAppName } from '../../utils/app-name';

const MAX_TEXT = 4_096;

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value.slice(0, MAX_TEXT) : undefined);
const number = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

function webUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The app, or null when it is not one. */
export function nodeAppOf(raw: unknown, node: NodeApp['node']): NodeApp | null {
  const app = (raw ?? {}) as Record<string, unknown>;
  const { name, type, status, missingSecrets } = app;
  if (typeof name !== 'string' || !isRouteAppName(name) || typeof type !== 'string' || typeof status !== 'string') {
    return null;
  }
  return {
    node,
    name,
    type: type.slice(0, 64),
    status: status.slice(0, 64),
    port: number(app.port),
    framework: text(app.framework),
    url: webUrl(app.url),
    customDomain: text(app.customDomain),
    createdAt: text(app.createdAt),
    updatedAt: text(app.updatedAt),
    lastDeployedAt: text(app.lastDeployedAt),
    buildDuration: number(app.buildDuration),
    error: text(app.error),
    missingSecrets: Array.isArray(missingSecrets)
      ? missingSecrets.filter((s): s is string => typeof s === 'string')
      : undefined,
    group: text(app.group),
    gitBacked: (typeof app.gitSource === 'object' && app.gitSource !== null) || app.groupGitBacked === true,
    ownerName: text(app.ownerName),
    memory: number(app.memory),
    cpu: number(app.cpu),
    uptime: number(app.uptime),
    restarts: number(app.restarts),
  };
}
