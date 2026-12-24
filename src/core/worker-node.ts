/**
 * WorkerNode: the one owner of what this node is in a multi-node estate
 * (epic #446, M1): its identity, how `DROP_API_HOST` is split, how the API
 * server is told to listen, whether the private door may open and to whom, and
 * what the node says about itself. The platform holds one and delegates.
 *
 * It keeps no state that changes: every answer is computed from the settings it
 * was given, and the interfaces and app configs of the moment. The
 * `PrivateListener` holds the verdict it acts on.
 *
 * Nothing here refuses a boot (see node-role.ts).
 */

import * as os from 'os';
import type { GateVerdict, PrivateListenerStatus } from '../api/private-listener';
import type { ListenerLog, ListenerLogLevel } from '../api/private-surface';
import type { ApiListenConfig } from '../api/server';
import type { NodeRoleStatus } from '../api/node-wire.types';
import type { AppConfig } from '../managers/app/app-config';
import { DOCKER_RESERVED_SUBNETS } from '../managers/runtime/container-config';
import { subnetSetOf } from '../utils/ip-address';
import { DEFAULT_NODE_INTERFACE, buildPeerSet } from './node-interface';
import {
  resolveNodeRole,
  splitApiHosts,
  unknownRoleMessage,
  workerEnvViolations,
  type ApiHostSplit,
  type NodeIdentity,
} from './node-role';
import { isApiHostUnset, type IsolationMode } from './startup-constraints';
import { workerStateViolations } from './worker-state';

export interface LoadedAppConfigs {
  configs: readonly AppConfig[];
  /** The names of the config files that could not be loaded. */
  unreadableFiles: readonly string[];
}

/**
 * The app configs as loaded right now, or null while they are not loaded: an
 * empty list would read as "no app uses anything a worker does not support".
 */
export type AppConfigReader = () => LoadedAppConfigs | null;

const CONFIGS_NOT_READY =
  'App configs are not loaded, so the apps cannot be checked for features a worker does not support.';

/**
 * The platform settings the node reads, held by reference. `apiHosts` is read
 * once, at construction; the rest are read each time they are needed.
 */
export interface WorkerNodeSettings {
  apiHosts: readonly string[];
  apiPort: number;
  isolation: IsolationMode;
  enableApiAuth: boolean;
  allowSignup: boolean;
}

/** What the caller passed explicitly, which wins over the env. */
export interface WorkerNodeOverrides {
  apiHosts?: readonly string[];
}

export interface BootNotice {
  level: ListenerLogLevel;
  message: string;
}

export class WorkerNode {
  private readonly identity: NodeIdentity;
  /** `DROP_API_HOST` split by what a failed bind means (see `splitApiHosts`). */
  readonly hosts: ApiHostSplit;

  /** Never throws: an unknown `DROP_ROLE` runs as a worker with the flag set, and `bootNotices` says so. */
  constructor(
    private readonly settings: WorkerNodeSettings,
    overrides: WorkerNodeOverrides,
    env: NodeJS.ProcessEnv,
    private readonly readConfigs: AppConfigReader
  ) {
    const resolved = resolveNodeRole(env.DROP_ROLE);
    this.identity = {
      role: resolved.role,
      roleKnown: resolved.known,
      rawRole: env.DROP_ROLE,
      nodeInterface: env.DROP_NODE_INTERFACE?.trim() || DEFAULT_NODE_INTERFACE,
      apiHostsDefaulted: overrides.apiHosts === undefined && isApiHostUnset(env.DROP_API_HOST),
    };
    this.hosts = splitApiHosts(this.identity.role, settings.apiHosts);
  }

  /** True for an unknown `DROP_ROLE` too. */
  get isWorker(): boolean {
    return this.identity.role === 'worker';
  }

  /**
   * How the API server is told to listen. A standalone node binds every
   * `DROP_API_HOST` entry as one fatal listener. A worker binds only its
   * loopback entries that way and hands the rest to the gated, non-fatal
   * private listener. `log` is where that listener and its door report.
   */
  listenConfig(log?: ListenerLog): ApiListenConfig {
    if (this.identity.role !== 'worker') return { role: 'standalone', hosts: [...this.hosts.fatal] };
    return {
      role: 'worker',
      loopbackHosts: [...this.hosts.fatal],
      privateListener: { hosts: [...this.hosts.private], gate: () => this.gate(), log },
    };
  }

  /**
   * One pass of the private door's checks: why it must stay shut, and the peers
   * it admits (nobody while any violation stands). Never throws: checks that
   * cannot run are a violation.
   */
  gate(): GateVerdict {
    try {
      // One snapshot for the checks and for the peer set, so they cannot disagree.
      const interfaces = os.networkInterfaces();
      const violations = [
        ...workerEnvViolations({
          identity: this.identity,
          hosts: this.hosts,
          isolation: this.settings.isolation,
          enableApiAuth: this.settings.enableApiAuth,
          allowSignup: this.settings.allowSignup,
          interfaces,
          reservedSubnets: DOCKER_RESERVED_SUBNETS,
        }),
        ...this.stateViolations(),
      ];
      const peers =
        violations.length === 0 ? buildPeerSet(interfaces, this.identity.nodeInterface) : subnetSetOf([]);
      return { violations, peers };
    } catch (err) {
      const reason = `Worker checks could not run: ${err instanceof Error ? err.message : String(err)}`;
      return { violations: [reason], peers: subnetSetOf([]) };
    }
  }

  /** What the apps use that a worker does not support. */
  private stateViolations(): string[] {
    const loaded = this.readConfigs();
    return loaded === null ? [CONFIGS_NOT_READY] : workerStateViolations(loaded.configs, loaded.unreadableFiles);
  }

  /** Why the private listener may not open right now, for status reads. Writes nothing and never throws. */
  violations(): string[] {
    return this.identity.role === 'worker' ? this.gate().violations : [];
  }

  /** What this node reports about its role and its door, from the API server's listener status and refusal counts. */
  status(
    listener: PrivateListenerStatus | null = null,
    refused: NodeRoleStatus['privateListener']['refused'] = {}
  ): NodeRoleStatus {
    const { role, roleKnown } = this.identity;
    // A worker whose API server has not started has a door, and it is shut.
    const state = role === 'worker' ? (listener?.state ?? 'closed') : 'n/a';
    return {
      role,
      roleKnown,
      privateListener: {
        state,
        configured: [...this.hosts.private],
        addresses: listener?.addresses ?? [],
        violations: this.violations(),
        lastCheck: listener?.lastCheck ?? null,
        bindErrors: listener?.bindErrors ?? [],
        refused,
      },
    };
  }

  /** What `start()` logs about the role and what it did to the bind list. */
  bootNotices(enableApi: boolean): BootNotice[] {
    const { role, roleKnown, rawRole } = this.identity;
    const notices: BootNotice[] = [
      roleKnown
        ? { level: 'info', message: `Node role: ${role}` }
        : { level: 'error', message: unknownRoleMessage(rawRole) },
    ];
    if (enableApi && this.hosts.addedLoopback) {
      notices.push({
        level: 'info',
        message:
          'As a worker the API always listens on 127.0.0.1 (the CLI and Caddy dial it), though DROP_API_HOST does not list it',
      });
    }
    if (enableApi && this.hosts.narrowedWildcard) {
      notices.push({
        level: 'warn',
        message:
          `As a worker the API listens on ${this.hosts.fatal.join(', ')} only, not on every interface: ` +
          `containers' DROP_API_URL (drop-host:${this.settings.apiPort}) will not answer`,
      });
    }
    return notices;
  }
}
