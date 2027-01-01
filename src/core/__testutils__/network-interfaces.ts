/** `os.networkInterfaces()` fixtures for the worker role suites. */
import type * as os from 'os';
import type { InterfaceMap } from '../node-interface';

/** One interface entry; a tunnel by default (no hardware address, a /24 or /64). */
export function iface(
  address: string,
  family: 'IPv4' | 'IPv6' = 'IPv4',
  extra?: Partial<os.NetworkInterfaceInfo>
): os.NetworkInterfaceInfo {
  return {
    address,
    netmask: family === 'IPv4' ? '255.255.255.0' : 'ffff:ffff:ffff:ffff::',
    family,
    mac: '00:00:00:00:00:00',
    internal: false,
    cidr: family === 'IPv4' ? `${address}/24` : `${address}/64`,
    ...extra,
  } as os.NetworkInterfaceInfo;
}

/** n2's shape: wg0 carries 10.99.0.2, docker and Hetzner networks exist beside it. */
export const N2_INTERFACES: InterfaceMap = {
  lo: [iface('127.0.0.1', 'IPv4', { cidr: '127.0.0.1/8', internal: true }), iface('::1', 'IPv6', { cidr: '::1/128', internal: true })],
  enp1s0: [iface('203.0.113.7'), iface('fe80::1', 'IPv6')],
  enp7s0: [iface('10.0.0.3')],
  wg0: [iface('10.99.0.2'), iface('fe80::2', 'IPv6')],
  docker0: [iface('172.17.0.1', 'IPv4', { cidr: '172.17.0.1/16' })],
  'br-0123456789ab': [iface('172.18.0.1', 'IPv4', { cidr: '172.18.0.1/16' })],
};

/** A clean worker's: wg0 carries 10.99.0.2/24 and fd99::2/64, and docker0 sits beside it. */
export const WG_INTERFACES: InterfaceMap = {
  lo: [iface('127.0.0.1', 'IPv4', { cidr: '127.0.0.1/8', internal: true })],
  wg0: [iface('10.99.0.2'), iface('fd99::2', 'IPv6')],
  docker0: [iface('172.17.0.1', 'IPv4', { cidr: '172.17.0.1/16' })],
};
