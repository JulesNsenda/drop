/**
 * The node status wire shape (multi-node M1): the role and private listener
 * part of `GET /api/v1/admin/node`. The platform's `nodeStatus()` returns it and
 * composes the rest of that payload, not the route. A leaf module with zero
 * imports, like `services-wire.types.ts`, so it does not follow the listener's
 * internals.
 */

/**
 * `n/a`: this node has no private listener (standalone).
 * `binding`: none of the addresses is open yet. `partial`: some are, some are not.
 */
export type NodePrivateListenerState = 'n/a' | 'closed' | 'binding' | 'partial' | 'open';

/**
 * The restricted doors whose refusals are counted. `private`: the private
 * listener. `loopback`: a worker's loopback listeners, for the requests a proxy
 * (Caddy) forwarded to them.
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

export interface NodeStatus {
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
    /** Refusals per door; empty on a standalone node. */
    refused: Partial<Record<NodeDoor, NodeDoorRefusals>>;
  };
}
