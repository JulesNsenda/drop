/**
 * The node status wire shape (multi-node M1): the body of
 * `GET /api/v1/admin/node`. `WorkerNode` reports the role and private listener
 * part (`NodeRoleStatus`); the platform's `nodeStatus()` composes the rest, not
 * the route. A leaf module with zero imports, like `services-wire.types.ts`, so
 * it does not follow the listener's internals.
 *
 * A consumer must tolerate what it does not know: a new member of a string
 * union here (a state, a role) and a new key in a keyed record (a door under
 * `refused`). A newer node may send either to an older control plane, and
 * neither is a reason to bump `apiCompat`.
 */

/**
 * `n/a`: this node has no private listener (standalone).
 * `binding`: none of the addresses is open yet. `partial`: some are, some are not.
 */
export type NodePrivateListenerState = 'n/a' | 'closed' | 'binding' | 'partial' | 'open';

/**
 * The restricted doors whose refusals are counted. `private`: the private
 * listener. `loopback`: a worker's loopback listeners, for the requests that
 * were not plainly local, such as one a proxy (Caddy) forwarded to them.
 */
export type NodeDoor = 'private' | 'loopback';

/** What one door has turned away since boot. */
export interface NodeDoorRefusals {
  requests: number;
  connections: number;
}

/** An address that is not open, and why. */
export interface NodeBindError {
  address: string;
  error: string;
}

/** The multi-node API versions a node speaks, both ends included. */
export interface NodeApiCompat {
  min: number;
  max: number;
}

export interface NodeRoleStatus {
  role: 'standalone' | 'worker';
  /** False when `DROP_ROLE` was not recognised, so the node runs as a worker. */
  roleKnown: boolean;
  privateListener: {
    state: NodePrivateListenerState;
    /** The private addresses this node was told to open (whether or not they are open). */
    configured: string[];
    /** The private addresses currently listening. */
    addresses: string[];
    /** Why the door may not open right now, checked for this read; empty when it may. */
    violations: string[];
    /**
     * What the listener's last pass acted on, the reason of one that failed
     * included; null on a standalone node and before any pass. `violations` is
     * now, `lastCheck.violations` is what the door last acted on: `closed` with
     * an empty live list means the next check will try to open it.
     */
    lastCheck: { violations: string[] } | null;
    /** Why the addresses that are not open yet could not bind. */
    bindErrors: NodeBindError[];
  };
  /** Refusals per door since boot; empty on a standalone node, which restricts none. */
  refused: Partial<Record<NodeDoor, NodeDoorRefusals>>;
}

/** Holds no secret and no path, apart from what a violation names to tell the operator what to fix. */
export interface NodeStatus extends NodeRoleStatus {
  /** The DROP release this node runs. */
  version: string;
  isolation: 'none' | 'docker';
  domainSuffix: string;
  /** Where DNS records for its apps should point: `DROP_PUBLIC_IPS`, else its interfaces. Empty behind NAT. */
  publicAddresses: string[];
  apiCompat: NodeApiCompat;
  /** Which set of routes the private door offers; it changes whenever that set does. */
  surfaceVersion: number;
  /**
   * This installation's id, minted at its first boot. Null when the node's file
   * for it cannot be used. An identifier, not an authenticator: knowing it
   * proves nothing about a caller.
   */
  instanceId: string | null;
  /** This node's clock at the read, as an ISO 8601 UTC timestamp. */
  time: string;
}
