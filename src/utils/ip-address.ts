/**
 * IP address helpers shared by the API listener checks (startup constraints,
 * the worker role and the node interface): one spelling per address, what is
 * loopback or a wildcard, and subnet membership over `net.BlockList` (one list
 * per address family).
 *
 * Everything here is pure and none of it throws on a bad input: callers feed it
 * environment values and socket addresses, and a throw would take a listener
 * check down with it.
 */

import { BlockList, isIP } from 'net';

/**
 * One spelling per address, or null when the entry is not a plain IP literal.
 * `::0`, `0:0:0:0:0:0:0:0` and `::` are the same wildcard, and a set
 * comparison on the raw strings would miss it.
 */
export function canonicalHost(host: string): string | null {
  const family = isIP(host);
  if (family === 4) return host;
  if (family !== 6) return null;
  try {
    // WHATWG URL serialises IPv6 canonically (RFC 5952); it throws on a zone id.
    return new URL(`http://[${host}]`).hostname.slice(1, -1);
  } catch {
    return null;
  }
}

/** An address as a socket reports it, without the IPv4-mapped IPv6 prefix (`::ffff:10.99.0.1` becomes `10.99.0.1`). */
export function stripV4Mapped(address: string): string {
  return address.replace(/^::ffff:/i, '');
}

/**
 * Whether an address is the canonical IPv4 or IPv6 loopback. Deliberately
 * narrow: the rest of 127/8 (127.0.0.2) is not what Caddy and the CLI dial, so
 * on a worker it is treated as a private entry, which then fails the interface
 * check rather than being granted the full local surface.
 */
export function isLoopbackHost(host: string): boolean {
  const canonical = canonicalHost(host);
  return canonical === '127.0.0.1' || canonical === '::1';
}

/** Whether an address is the IPv4 or IPv6 wildcard (every interface), in any spelling. */
export function isWildcardHost(host: string): boolean {
  const canonical = canonicalHost(host);
  return canonical === '0.0.0.0' || canonical === '::';
}

/** An IPv4-mapped IPv6 address (`::ffff:a.b.c.d`). Takes the canonical form. */
export function isV4MappedV6(canonical: string): boolean {
  return canonical.startsWith('::ffff:');
}

/** fe80::/10, which cannot be bound without a zone id. Takes the canonical form. */
export function isLinkLocalV6(canonical: string): boolean {
  return isIP(canonical) === 6 && /^fe[89ab][0-9a-f]:/i.test(canonical);
}

/** Whether an address is link-local: fe80::/10 or 169.254.0.0/16. A zone-id or non-IP input is not. */
export function isLinkLocalAddress(address: string): boolean {
  const canonical = canonicalHost(address);
  if (canonical === null) return false;
  return isIP(canonical) === 4 ? canonical.startsWith('169.254.') : isLinkLocalV6(canonical);
}

export interface Cidr {
  address: string;
  prefix: number;
  family: 'ipv4' | 'ipv6';
}

/**
 * Parse `address/prefix` (the form `os.networkInterfaces()` reports), or null
 * for anything that is not one: a missing value, a non-IP address, or a prefix
 * outside its family's range.
 */
export function parseCidr(cidr: unknown): Cidr | null {
  if (typeof cidr !== 'string') return null;
  const [address, prefixText, ...rest] = cidr.split('/');
  if (rest.length > 0 || prefixText === undefined || !/^\d{1,3}$/.test(prefixText)) return null;
  const family = isIP(address);
  const prefix = Number(prefixText);
  if (family === 0 || prefix > (family === 4 ? 32 : 128)) return null;
  return { address, prefix, family: family === 4 ? 'ipv4' : 'ipv6' };
}

/** Whether the two subnets share an address: one contains the other (or they are equal). */
export function cidrsOverlap(a: Cidr, b: Cidr): boolean {
  if (a.family !== b.family) return false;
  try {
    const inA = new BlockList();
    inA.addSubnet(a.address, a.prefix, a.family);
    const inB = new BlockList();
    inB.addSubnet(b.address, b.prefix, b.family);
    return inA.check(b.address, b.family) || inB.check(a.address, a.family);
  } catch {
    return false;
  }
}

/**
 * Subnets kept in one `BlockList` per address family. They must never share a
 * list: `BlockList` matches an IPv4 address against an IPv6 subnet that covers
 * `::ffff:0:0/96` (`::/64`, `::/80`, `::/0`), so one mixed list holding such
 * a v6 subnet would admit every IPv4 source.
 */
export interface SubnetSet {
  readonly ipv4: BlockList;
  readonly ipv6: BlockList;
  /** The subnets the set was built from, so two sets can be compared (`coversSubnets`). */
  readonly cidrs: readonly Cidr[];
}

/** A set holding exactly these subnets, for `subnetSetHas`. */
export function subnetSetOf(cidrs: readonly Cidr[]): SubnetSet {
  const set: SubnetSet = { ipv4: new BlockList(), ipv6: new BlockList(), cidrs: [...cidrs] };
  for (const { address, prefix, family } of cidrs) {
    try {
      set[family].addSubnet(address, prefix, family);
    } catch {
      // a subnet Node rejects names no addresses
    }
  }
  return set;
}

/** Whether every subnet of `inner` lies within a single subnet of `outer`, the same one or a wider one. */
export function coversSubnets(outer: SubnetSet, inner: SubnetSet): boolean {
  // A subnet with no longer a prefix that overlaps another contains it.
  return inner.cidrs.every(c => outer.cidrs.some(d => d.prefix <= c.prefix && cidrsOverlap(c, d)));
}

/**
 * Whether a socket's remote address is inside the list. An IPv4-mapped form is
 * unwrapped first; a missing, unparseable or zone-id address (`%`) is not in
 * any list.
 */
export function subnetSetHas(set: SubnetSet, remoteAddress: string | undefined): boolean {
  if (!remoteAddress || remoteAddress.includes('%')) return false;
  const remote = stripV4Mapped(remoteAddress);
  const family = isIP(remote);
  if (family === 0) return false;
  try {
    // Only the list of the remote's own family: see SubnetSet.
    return family === 4 ? set.ipv4.check(remote, 'ipv4') : set.ipv6.check(remote, 'ipv6');
  } catch {
    return false;
  }
}
