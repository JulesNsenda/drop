/**
 * The public IP addresses this server carries on its own interfaces. A cloud
 * server usually has one; a server behind NAT has none, and cannot know from
 * itself what the internet calls it (`DROP_PUBLIC_IPS` says it then).
 */

import * as os from 'os';
import { isIPv4 } from 'net';
import { isLinkLocalAddress, parseCidr, subnetSetHas, subnetSetOf } from './ip-address';

/** Everything of IPv4 that is not reachable from the internet: private, shared (CGNAT), loopback, test, multicast. */
const NOT_PUBLIC_V4 = subnetSetOf(
  [
    '0.0.0.0/8',
    '10.0.0.0/8',
    '100.64.0.0/10',
    '127.0.0.0/8',
    '169.254.0.0/16',
    '172.16.0.0/12',
    '192.0.0.0/24',
    '192.168.0.0/16',
    '198.18.0.0/15',
    '224.0.0.0/3',
  ].map(cidr => parseCidr(cidr)!)
);

/** Global unicast is 2000::/3, and 2001:db8::/32 in it is for documentation. */
const isPublicV6 = (address: string): boolean =>
  /^[23][0-9a-f]{3}:/i.test(address) && !/^2001:0?db8:/i.test(address) && !isLinkLocalAddress(address);

/** IPv4 when there is any: an IPv6 address is often up without being meant to serve, and DNS records follow this list. */
export function ownPublicAddresses(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string[] {
  const addresses = Object.values(interfaces).flatMap(infos =>
    (infos ?? []).filter(info => !info.internal).map(info => info.address)
  );
  const v4 = addresses.filter(address => isIPv4(address) && !subnetSetHas(NOT_PUBLIC_V4, address));
  return [...new Set(v4.length > 0 ? v4 : addresses.filter(isPublicV6))];
}
