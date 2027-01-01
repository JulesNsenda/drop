/**
 * The wire shape of `/api/v1/admin/nodes` (multi-node M2): the workers this
 * server manages. A leaf module with zero imports. No field ever carries a
 * node's API key, only whether one is stored.
 */

/**
 * - `healthy`: it answered as the worker that was registered, in a version this server speaks.
 * - `no-tunnel`: its address is not on a tunnel of this server right now, so nothing was sent.
 * - `no-key`: no usable API key is stored for it, so nothing was sent.
 * - `unreachable`: no answer, or not in time.
 * - `unauthorized`: it refused the key.
 * - `not-a-worker`: a DROP that does not run as a worker.
 * - `wrong-node`: not the installation that was registered (or this server, or another registered node).
 * - `incompatible`: it speaks no multi-node API version this server speaks.
 * - `bad-response`: an answer that is not a DROP's node status.
 */
export type ManagedNodeState =
  | 'healthy'
  | 'no-tunnel'
  | 'no-key'
  | 'unreachable'
  | 'unauthorized'
  | 'not-a-worker'
  | 'wrong-node'
  | 'incompatible'
  | 'bad-response';

export interface ManagedNodeStatus {
  state: ManagedNodeState;
  /** What is wrong and what to do about it; absent when healthy. */
  message?: string;
  /** When the node was asked, as an ISO 8601 UTC timestamp. */
  checkedAt: string;
  /** What the node said of itself. Present only when it answered with a usable status. */
  version?: string;
  isolation?: string;
  domainSuffix?: string;
  /** Its public IP addresses. Empty when it has none on itself; absent from a version that does not say. */
  publicAddresses?: string[];
  /** Which reads the worker offers a main server (`PRIVATE_SURFACE_VERSION` there). */
  surfaceVersion?: number;
}

export interface ManagedNode {
  id: string;
  name: string;
  /** Its private (tunnel) address. */
  address: string;
  port: number;
  createdAt: string;
  /** The installation this record is tied to: set by the first successful check. */
  instanceId: string | null;
  /** Whether an API key is stored. The key itself is never returned. */
  keyConfigured: boolean;
  status: ManagedNodeStatus;
}

/** An app on a worker, as this server passes it on. Same meanings as the local app's fields. */
export interface NodeApp {
  node: { id: string; name: string };
  name: string;
  type: string;
  status: string;
  port?: number;
  framework?: string;
  /** Always http(s). */
  url?: string;
  /** Set on the worker, and served once verified there. */
  customDomain?: string;
  createdAt?: string;
  updatedAt?: string;
  lastDeployedAt?: string;
  buildDuration?: number;
  error?: string;
  missingSecrets?: string[];
  group?: string;
  /** Deployed from git, itself or through its monorepo: an upload over it is refused. */
  gitBacked: boolean;
  ownerName?: string;
  memory?: number;
  cpu?: number;
  uptime?: number;
  restarts?: number;
}

/** `GET /admin/nodes/apps`: every worker's apps, and how each worker's part of the list went. */
export interface NodeAppsList {
  /** `healthy` when its apps are in the list; anything else, and they are missing, with `message` saying why. */
  nodes: { id: string; name: string; state: ManagedNodeState; message?: string }[];
  apps: NodeApp[];
}
