/**
 * The worker's node interface (`DROP_NODE_INTERFACE`, default `wg0`): what a
 * private API address must be assigned to, and which peers that interface's
 * subnets admit.
 *
 * Pure functions over an `os.networkInterfaces()` snapshot passed in, so the
 * platform can take ONE snapshot per gate pass and use it for both the
 * violations and the peer set it caches.
 */

import type * as os from 'os';
import {
  subnetSetHas,
  subnetSetOf,
  type SubnetSet,
  canonicalHost,
  cidrsOverlap,
  isLinkLocalAddress,
  parseCidr,
  type Cidr,
} from '../utils/ip-address';

export type InterfaceMap = NodeJS.Dict<os.NetworkInterfaceInfo[]>;

/** The interface a worker's private addresses must live on (`DROP_NODE_INTERFACE`). */
export const DEFAULT_NODE_INTERFACE = 'wg0';

/** WireGuard and other tun interfaces report no hardware address. */
const NO_HARDWARE_ADDRESS = '00:00:00:00:00:00';

/** The entries of one interface; empty for a missing name, a prototype key or a non-array. */
export function interfaceEntries(interfaces: InterfaceMap, name: string): os.NetworkInterfaceInfo[] {
  if (!Object.hasOwn(interfaces, name)) return [];
  const entries = interfaces[name];
  return Array.isArray(entries) ? entries : [];
}

/** An entry's subnet, or null when it has none usable (no cidr, malformed, or link-local). */
function subnetOf(info: os.NetworkInterfaceInfo | undefined): Cidr | null {
  const cidr = parseCidr(info?.cidr);
  if (cidr === null || typeof info?.address !== 'string' || isLinkLocalAddress(info.address)) return null;
  return cidr;
}

/** The usable subnets among these entries (see `subnetOf`): what the checks judge and the peer set admits. */
function usableSubnets(entries: readonly os.NetworkInterfaceInfo[]): Cidr[] {
  return entries.map(subnetOf).filter((c): c is Cidr => c !== null);
}

/** A /32 (IPv4) or /128 (IPv6): a subnet holding the address and no peer. */
function isSingleHost(cidr: Cidr): boolean {
  return cidr.prefix === (cidr.family === 'ipv4' ? 32 : 128);
}

/**
 * Wider than a mesh needs: /16 (IPv4) or /48 (IPv6). A subnet that wide can
 * swallow a docker network the overlap check cannot see, because
 * `os.networkInterfaces()` omits an idle bridge (docker0 between builds).
 */
const WIDEST_MESH_PREFIX = { ipv4: 16, ipv6: 48 } as const;

/**
 * What is wrong with the node interface as seen by the private addresses
 * (already shaped as valid IP literals), each with its remedy:
 * - the interface is not a tunnel (it has a hardware address);
 * - an address sits on a single-host subnet, which admits no peer;
 * - a subnet is wider than a mesh needs (see WIDEST_MESH_PREFIX);
 * - an address is not assigned to it (the tunnel is down, or the wrong NIC);
 * - one of its subnets overlaps another interface's, so a tenant container or a
 *   neighbour on that network would be inside the peer subnet.
 */
export function nodeInterfaceViolations(input: {
  hosts: readonly string[];
  nodeInterface: string;
  interfaces: InterfaceMap;
  /**
   * Subnets docker may hand out whether or not a bridge for them is up right
   * now (`os.networkInterfaces()` omits an idle bridge): drop-net and docker's
   * default pools. A node subnet overlapping one is a violation.
   */
  reservedSubnets: readonly string[];
}): string[] {
  const { hosts, nodeInterface, interfaces } = input;
  const violations: string[] = [];
  const entries = interfaceEntries(interfaces, nodeInterface);

  if (entries.some(info => info?.mac !== undefined && info.mac !== NO_HARDWARE_ADDRESS)) {
    violations.push(
      `Interface '${nodeInterface}' is not a tunnel interface (has a hardware address), so a private ` +
        `listener on it would not be on the WireGuard network. Set DROP_NODE_INTERFACE to the tunnel's name.`
    );
  }

  for (const host of hosts) {
    const canonical = canonicalHost(host);
    const entry =
      canonical === null
        ? undefined
        : entries.find(info => typeof info?.address === 'string' && canonicalHost(info.address) === canonical);
    const cidr = parseCidr(entry?.cidr);
    if (entry && subnetOf(entry) === null) {
      // No usable subnet means an empty peer set: open, yet refusing everyone.
      violations.push(
        `DROP_API_HOST address '${host}' has no usable subnet on '${nodeInterface}' (cidr ${String(entry.cidr)}), ` +
          `so no peer could be admitted. Check the tunnel's address and netmask.`
      );
    }
    if (entry && cidr !== null && isSingleHost(cidr)) {
      // The peer set admits peers inside this address's subnet, and a /32
      // (/128) holds none: the door would be open yet refuse everyone, the
      // control plane included.
      violations.push(
        `DROP_API_HOST address '${host}' is configured on '${nodeInterface}' as ${entry.cidr}, a single-host ` +
          `subnet, so no peer could reach it. Give the tunnel address the mesh prefix (e.g. 10.99.0.2/24).`
      );
    }
    if (!entry) {
      violations.push(
        `DROP_API_HOST address '${host}' is not assigned to interface '${nodeInterface}'. ` +
          `Check that the tunnel is up and that this is the node's WireGuard address. ` +
          `DROP_NODE_INTERFACE only needs setting if the tunnel is not named '${nodeInterface}'.`
      );
    }
  }

  const nodeSubnets = usableSubnets(entries);
  for (const subnet of nodeSubnets) {
    if (subnet.prefix < WIDEST_MESH_PREFIX[subnet.family]) {
      violations.push(
        `Interface '${nodeInterface}' subnet ${subnet.address}/${subnet.prefix} is wider than a mesh needs ` +
          `(at most /${WIDEST_MESH_PREFIX[subnet.family]}): it could cover a docker network that is idle and so ` +
          `not visible here. Give the tunnel a narrower prefix (e.g. 10.99.0.2/24).`
      );
    }
  }
  violations.push(...overlapViolations(nodeInterface, nodeSubnets, interfaces));
  violations.push(...reservedOverlapViolations(nodeInterface, nodeSubnets, input.reservedSubnets));
  return violations;
}

/**
 * One violation per other interface whose address or subnet shares addresses
 * with a node-interface subnet, in either direction (the node's subnet is the
 * wider one, or the narrower one). Loopback interfaces and link-local entries
 * are skipped: every NIC carries its own fe80::/64.
 */
function overlapViolations(
  nodeInterface: string,
  nodeSubnets: readonly Cidr[],
  interfaces: InterfaceMap
): string[] {
  const violations: string[] = [];

  for (const name of Object.keys(interfaces)) {
    if (name === nodeInterface) continue;
    for (const other of interfaceEntries(interfaces, name)) {
      if (other?.internal === true) continue;
      const otherSubnet = subnetOf(other);
      if (otherSubnet === null) continue;
      const clash = nodeSubnets.find(node => cidrsOverlap(node, otherSubnet));
      if (clash) {
        violations.push(
          `Interface '${nodeInterface}' subnet ${clash.address}/${clash.prefix} overlaps '${name}' (${other.cidr}): ` +
            `a peer on that network would be taken for a tunnel peer. ` +
            `Give the tunnel a subnet no other interface uses (e.g. 10.99.0.2/24).`
        );
        break;
      }
    }
  }
  return violations;
}

function reservedOverlapViolations(
  nodeInterface: string,
  nodeSubnets: readonly Cidr[],
  reserved: readonly string[]
): string[] {
  const violations: string[] = [];
  for (const text of reserved) {
    const range = parseCidr(text);
    if (range === null) continue;
    const clash = nodeSubnets.find(node => cidrsOverlap(node, range));
    if (clash) {
      violations.push(
        `Interface '${nodeInterface}' subnet ${clash.address}/${clash.prefix} overlaps ${text}, a range docker ` +
          `hands to containers: a container there would be taken for a tunnel peer. Give the tunnel a subnet ` +
          `outside it (e.g. 10.99.0.2/24).`
      );
    }
  }
  return violations;
}

/**
 * The subnets of the node interface, the peers a private listener keeps; null
 * when it has none usable (every connection is then refused). Link-local
 * entries are left out: a fe80::/10 or 169.254/16 peer is on the same wire, not
 * a tunnel peer.
 */
export function buildPeerSet(interfaces: InterfaceMap, nodeInterface: string): SubnetSet | null {
  const subnets = usableSubnets(interfaceEntries(interfaces, nodeInterface));
  return subnets.length > 0 ? subnetSetOf(subnets) : null;
}

/** Whether a connecting peer is in the cached peer set. No set, or an unparseable address, refuses. Never throws. */
export function isKnownPeer(peers: SubnetSet | null, remoteAddress: string | undefined): boolean {
  return peers !== null && subnetSetHas(peers, remoteAddress);
}
