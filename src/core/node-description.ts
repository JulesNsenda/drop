/**
 * The body of `GET /api/v1/admin/node` (multi-node M1): what `WorkerNode`
 * reports about the role and the private door, plus what the platform knows
 * about the installation. The platform's `nodeStatus()` calls this; the route
 * only serves the result.
 */

import type { NodeApiCompat, NodeRoleStatus, NodeStatus } from '../api/node-wire.types';
import { PRIVATE_SURFACE_VERSION } from '../api/private-surface';
import { getPlatformVersion } from '../utils/version';

/**
 * The multi-node API versions this node speaks. M1 speaks the first and no
 * other. Raise `max` (and `min`, once the old form is gone) only for a change
 * a control plane built for the older version cannot work with: a field of
 * `NodeStatus` removed, renamed or given another meaning, or a route it calls
 * answering in another shape. Something an older control plane can ignore (a
 * new field, a new union member, a new door under `refused`) is not one. A
 * change to which routes a mesh peer may call is `PRIVATE_SURFACE_VERSION`'s.
 */
export const NODE_API_COMPAT: Readonly<NodeApiCompat> = { min: 1, max: 1 };

/** What the platform adds to the node's own report. */
export interface NodeFacts {
  isolation: NodeStatus['isolation'];
  domainSuffix: string;
  publicAddresses: string[];
  instanceId: string | null;
}

export function describeNode(status: NodeRoleStatus, facts: NodeFacts): NodeStatus {
  return {
    role: status.role,
    roleKnown: status.roleKnown,
    version: getPlatformVersion(),
    isolation: facts.isolation,
    domainSuffix: facts.domainSuffix,
    publicAddresses: facts.publicAddresses,
    apiCompat: { ...NODE_API_COMPAT },
    surfaceVersion: PRIVATE_SURFACE_VERSION,
    instanceId: facts.instanceId,
    privateListener: status.privateListener,
    refused: status.refused,
    time: new Date().toISOString(),
  };
}
