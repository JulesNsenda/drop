/**
 * The body of `GET /api/v1/admin/node` (multi-node M1): what `WorkerNode`
 * reports about the role and the private door, plus what the platform knows
 * about the installation. The platform's `nodeStatus()` calls this; the route
 * only serves the result.
 */

import type { NodeApiCompat, NodeRoleStatus, NodeStatus } from '../api/node-wire.types';
import { PRIVATE_SURFACE_VERSION } from '../api/private-surface';
import { getPlatformVersion } from '../utils/version';

/** M1 speaks the first multi-node API version and no other. */
export const NODE_API_COMPAT: Readonly<NodeApiCompat> = { min: 1, max: 1 };

/** What the platform adds to the node's own report. */
export interface NodeFacts {
  isolation: NodeStatus['isolation'];
  domainSuffix: string;
  instanceId: string | null;
}

export function describeNode(status: NodeRoleStatus, facts: NodeFacts): NodeStatus {
  return {
    role: status.role,
    roleKnown: status.roleKnown,
    version: getPlatformVersion(),
    isolation: facts.isolation,
    domainSuffix: facts.domainSuffix,
    apiCompat: { ...NODE_API_COMPAT },
    surfaceVersion: PRIVATE_SURFACE_VERSION,
    instanceId: facts.instanceId,
    privateListener: status.privateListener,
    time: new Date().toISOString(),
  };
}
