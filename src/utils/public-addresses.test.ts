import type { NetworkInterfaceInfo } from 'os';
import { ownPublicAddresses } from './public-addresses';

const on = (...addresses: string[]): NetworkInterfaceInfo[] =>
  addresses.map(address => ({ address, internal: address === '127.0.0.1' }) as NetworkInterfaceInfo);

describe('ownPublicAddresses', () => {
  it('finds the public address among private, tunnel, Docker and shared ones', () => {
    expect(
      ownPublicAddresses({
        lo: on('127.0.0.1', '::1'),
        eth0: on('203.0.113.20', '2a01:4f8::1', 'fe80::1'),
        eth1: on('10.0.0.3', '100.64.0.9'),
        wg0: on('10.99.0.2'),
        docker0: on('172.17.0.1', '192.168.4.1'),
      })
    ).toEqual(['203.0.113.20']);
  });

  it('takes a global IPv6 address only when there is no public IPv4 one', () => {
    expect(ownPublicAddresses({ eth0: on('10.0.0.3', '2a01:4f8::1', 'fd00::1', 'fe80::1', '2001:db8::1') })).toEqual(['2a01:4f8::1']);
  });

  it('finds none behind NAT', () => {
    expect(ownPublicAddresses({ eth0: on('192.168.1.20', '169.254.1.1') })).toEqual([]);
  });
});
