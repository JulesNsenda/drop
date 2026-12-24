/**
 * Node role: standalone, or worker in a multi-node estate (epic #446, M1).
 *
 * A worker is a full DROP that listens on loopback with its whole surface and,
 * only while every worker check passes, on a private (WireGuard) address.
 *
 * Nothing in this file refuses a boot. A worker whose checks fail still boots:
 * the private door stays closed and everything else (Caddy, Postgres, Redis,
 * every tenant) keeps running. The checks are a pure function of live inputs so
 * the platform can re-run them and `/admin/node` can say why the door is shut.
 */

import type { InterfaceMap } from './node-interface';
import { nodeInterfaceViolations } from './node-interface';
import { canonicalHost, isLinkLocalV6, isLoopbackHost, isV4MappedV6, isWildcardHost } from '../utils/ip-address';
import type { IsolationMode } from './startup-constraints';

export type NodeRole = 'standalone' | 'worker';

/**
 * Resolve `DROP_ROLE`. Unset or blank is `standalone`; `standalone` or `worker`
 * (trimmed, in any letter case) is taken as written. Anything else runs as a
 * worker with `known: false`: the fail-safe direction, because a worker's
 * private listener stays closed until the operator fixes the value, whereas an
 * unknown value read as `standalone` would silently stay as open as ever.
 * Never throws.
 */
export function resolveNodeRole(raw: string | undefined): { role: NodeRole; known: boolean } {
  const value = raw?.trim().toLowerCase() ?? '';
  if (value === '' || value === 'standalone') return { role: 'standalone', known: true };
  if (value === 'worker') return { role: 'worker', known: true };
  return { role: 'worker', known: false };
}

/** What this node is, from `DROP_ROLE`, `DROP_NODE_INTERFACE` and `DROP_API_HOST`; resolved once and never reassigned. */
export interface NodeIdentity {
  role: NodeRole;
  /** False when `DROP_ROLE` was neither `standalone` nor `worker` (the node then runs as a worker). */
  roleKnown: boolean;
  /** The `DROP_ROLE` value as written, for the message about an unknown one. */
  rawRole: string | undefined;
  /** `DROP_NODE_INTERFACE`: the interface every private host must be assigned to. */
  nodeInterface: string;
  /** `DROP_API_HOST` was unset or blank and no `apiHosts` was passed: a wildcard in the list is the default, not the operator's. */
  apiHostsDefaulted: boolean;
}

/** What the boot log and the violation list both say about an unrecognised `DROP_ROLE`. */
export function unknownRoleMessage(raw: string | undefined): string {
  return (
    `DROP_ROLE='${raw ?? ''}' is not 'standalone' or 'worker': running as a worker with its private API ` +
    `listener closed, and the dashboard and API cannot be reached through Caddy. Set DROP_ROLE=worker. To run standalone instead, unset DROP_ROLE AND set ` +
    `DROP_API_HOST=127.0.0.1: a standalone node binds every listed address with the full API, and refuses ` +
    `to boot if one is missing.`
  );
}

export interface ApiHostSplit {
  /**
   * Bound as one fatal listener each: a failure refuses the boot (unchanged
   * from 1.8.4). For a worker always `127.0.0.1` plus any other loopback
   * entry, in canonical spelling and without duplicates.
   */
  fatal: string[];
  /** Owned by the gated, non-fatal private listener. Always empty for a standalone node. */
  private: string[];
  /** A worker listed a wildcard, which was dropped from both lists. */
  narrowedWildcard: boolean;
  /** A worker did not list `127.0.0.1`, so it was added to `fatal`: the CLI and Caddy dial it. */
  addedLoopback: boolean;
}

/**
 * Split `DROP_API_HOST` by what happens when an address cannot bind.
 *
 * A standalone node binds every entry as one fatal listener. A worker binds
 * only loopback that way (always `127.0.0.1`, which the CLI and Caddy need,
 * plus any other loopback entry) and hands every other entry to the private
 * listener. A wildcard goes to neither: a worker never listens on every
 * interface, and the private listener is told about it as a violation instead.
 */
export function splitApiHosts(role: NodeRole, apiHosts: readonly string[]): ApiHostSplit {
  if (role !== 'worker') {
    return { fatal: [...apiHosts], private: [], narrowedWildcard: false, addedLoopback: false };
  }
  const loopback = apiHosts.filter(isLoopbackHost).map(host => canonicalHost(host) as string);
  return {
    fatal: [...new Set(['127.0.0.1', ...loopback])],
    private: apiHosts.filter(h => !isLoopbackHost(h) && !isWildcardHost(h)),
    narrowedWildcard: apiHosts.some(isWildcardHost),
    addedLoopback: !loopback.includes('127.0.0.1'),
  };
}

export interface WorkerEnvInput {
  identity: NodeIdentity;
  /** `splitApiHosts(...)` of `DROP_API_HOST`. */
  hosts: ApiHostSplit;
  isolation: IsolationMode;
  enableApiAuth: boolean;
  allowSignup: boolean;
  /** `os.networkInterfaces()`, passed in so the check stays pure. */
  interfaces: InterfaceMap;
  /** Ranges docker allocates from (drop-net, default pools): a node subnet must not overlap them. */
  reservedSubnets: readonly string[];
}

/**
 * What is wrong with one private entry as written, or null when it is a usable
 * IP literal. `seen` holds the canonical forms already accepted, to catch a
 * duplicate spelled differently.
 */
function privateEntryProblem(host: string, seen: Set<string>): string | null {
  if (host.includes('%')) {
    return `DROP_API_HOST address '${host}' has a zone id (%). Use the interface's global address instead.`;
  }
  const canonical = canonicalHost(host);
  if (canonical === null) {
    return `DROP_API_HOST entry '${host}' is not an IP address literal. Use the node's WireGuard address (e.g. 10.99.0.2).`;
  }
  if (isV4MappedV6(canonical)) {
    return `DROP_API_HOST entry '${host}' is an IPv4-mapped IPv6 address. Use the plain IPv4 form.`;
  }
  if (isLinkLocalV6(canonical)) {
    return `DROP_API_HOST address '${host}' is link-local (fe80::/10), which needs a zone id to bind. Use the interface's global address instead.`;
  }
  if (seen.has(canonical)) {
    return `DROP_API_HOST lists '${host}' more than once. Remove the duplicate.`;
  }
  seen.add(canonical);
  return null;
}

/**
 * Every environment check a worker must pass before its private listener may
 * open, each violation with its remedy. Empty means the environment is fine.
 * Pure and never throws: it runs at boot and again whenever the platform
 * re-evaluates, and a throw would take the loopback surface down with it.
 */
export function workerEnvViolations(input: WorkerEnvInput): string[] {
  const { identity, hosts } = input;
  const violations: string[] = [];

  if (!identity.roleKnown) {
    violations.push(unknownRoleMessage(identity.rawRole));
  }
  if (input.isolation !== 'docker') {
    violations.push(
      `A worker requires isolation: docker but isolation is '${input.isolation}'. Set DROP_ISOLATION=docker.`
    );
  }
  if (!input.enableApiAuth) {
    violations.push('A worker requires API authentication. Remove DROP_DISABLE_AUTH / set DROP_ENABLE_API_AUTH=true.');
  }
  if (input.allowSignup) {
    violations.push('A worker must not allow self-service signup. Disable DROP_ALLOW_SIGNUP.');
  }

  if (hosts.narrowedWildcard) {
    violations.push(
      (identity.apiHostsDefaulted
        ? `DROP_API_HOST is unset, which listens on every interface. `
        : `DROP_API_HOST lists a wildcard address, which listens on every interface. `) +
        `List 127.0.0.1 and the WireGuard address instead (e.g. 127.0.0.1,10.99.0.2).`
    );
  } else if (hosts.private.length === 0) {
    violations.push(
      'No private address in DROP_API_HOST, so there is nothing for the private listener to open. ' +
        'List 127.0.0.1 and the WireGuard address (e.g. 127.0.0.1,10.99.0.2).'
    );
  }

  const seen = new Set<string>();
  const wellFormed: string[] = [];
  for (const host of hosts.private) {
    const problem = privateEntryProblem(host, seen);
    if (problem !== null) violations.push(problem);
    else wellFormed.push(host);
  }

  if (wellFormed.length > 0) {
    violations.push(
      ...nodeInterfaceViolations({
        hosts: wellFormed,
        nodeInterface: identity.nodeInterface,
        interfaces: input.interfaces,
        reservedSubnets: input.reservedSubnets,
      })
    );
  }

  return violations;
}
