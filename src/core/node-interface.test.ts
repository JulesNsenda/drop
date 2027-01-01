/**
 * The worker's node interface: which private addresses it may hold, and which
 * peers its subnets admit (multi-node M1).
 */
import {
  DEFAULT_NODE_INTERFACE,
  buildPeerSet,
  interfaceEntries,
  nodeInterfaceViolations,
  type InterfaceMap,
} from './node-interface';
import { subnetSetHas, subnetSetOf } from '../utils/ip-address';
import { DOCKER_DEFAULT_POOLS } from '../managers/runtime/container-config';
import { N2_INTERFACES, iface } from './__testutils__/network-interfaces';

const violationsFor = (
  hosts: string[],
  interfaces: InterfaceMap = N2_INTERFACES,
  nodeInterface = 'wg0'
): string[] => nodeInterfaceViolations({ hosts, nodeInterface, interfaces, reservedSubnets: [] });

it('defaults the node interface to wg0', () => {
  expect(DEFAULT_NODE_INTERFACE).toBe('wg0');
});

describe('nodeInterfaceViolations', () => {
  it('passes an n2-shaped worker', () => {
    expect(violationsFor(['10.99.0.2'])).toEqual([]);
  });

  describe('assignment', () => {
    it("flags drop-net's gateway on a docker bridge", () => {
      const v = violationsFor(['172.18.0.1']);
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/'172\.18\.0\.1' is not assigned to interface 'wg0'/);
    });

    it("flags Hetzner's unencrypted cloud network address", () => {
      const v = violationsFor(['10.0.0.3']);
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/'10\.0\.0\.3' is not assigned to interface 'wg0'/);
    });

    it('flags an address when the interface does not exist at all (tunnel not up)', () => {
      const { wg0: _wg0, ...withoutWg } = N2_INTERFACES;
      const v = violationsFor(['10.99.0.2'], withoutWg);
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/not assigned to interface 'wg0'/);
      expect(v[0]).toMatch(/tunnel is up/);
    });

    it('does not suggest re-pointing the interface as the first remedy', () => {
      const v = violationsFor(['172.18.0.1']);
      expect(v[0]).toMatch(/Check that the tunnel is up/);
      expect(v[0]).toMatch(/only needs setting if the tunnel is not named/);
    });

    it('honours the interface name it is given', () => {
      expect(violationsFor(['10.0.0.3'], N2_INTERFACES, 'enp7s0')).toEqual([]);
      expect(violationsFor(['10.99.0.2'], N2_INTERFACES, 'enp7s0')).toHaveLength(1);
    });

    it('compares IPv6 addresses canonically', () => {
      const interfaces = { wg0: [iface('fd99::2', 'IPv6')] };
      expect(violationsFor(['fd99:0:0:0:0:0:0:2'], interfaces)).toEqual([]);
      expect(violationsFor(['fd99::3'], interfaces)).toHaveLength(1);
    });

    it('flags an address missing from a multi-address interface, once per address', () => {
      expect(violationsFor(['10.99.0.2', '10.99.0.9', '10.99.0.10'])).toHaveLength(2);
    });
  });

  describe('single-host subnets', () => {
    it.each([
      ['IPv4 /32', { wg0: [iface('10.99.0.2', 'IPv4', { cidr: '10.99.0.2/32' })] }, '10.99.0.2'],
      ['IPv6 /128', { wg0: [iface('fd00::2', 'IPv6', { cidr: 'fd00::2/128' })] }, 'fd00::2'],
    ])('flags a tunnel address on a single-host subnet (%s): no peer could reach it', (_label, interfaces, host) => {
      const v = violationsFor([host], interfaces);
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/single-host subnet.*mesh prefix/);
    });

    it('accepts the same address with a mesh prefix', () => {
      const interfaces = { wg0: [iface('fd00::2', 'IPv6', { cidr: 'fd00::2/64' })] };
      expect(violationsFor(['fd00::2'], interfaces)).toEqual([]);
    });
  });

  describe('the node interface must be a tunnel', () => {
    it('flags an interface with a hardware address', () => {
      const interfaces = { wg0: [iface('10.99.0.2', 'IPv4', { mac: '52:54:00:12:34:56' })] };
      const v = violationsFor(['10.99.0.2'], interfaces);
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/interface 'wg0' is not a tunnel interface \(has a hardware address\)/i);
    });
  });

  describe('overlap with another interface', () => {
    const withWg = (wgCidr: string, others: InterfaceMap): InterfaceMap => ({
      wg0: [iface('10.99.0.2', 'IPv4', { cidr: wgCidr })],
      ...others,
    });
    const DROP_NET: InterfaceMap = { 'br-drop': [iface('10.83.0.1', 'IPv4', { cidr: '10.83.0.1/24' })] };

    it.each([
      ['a /8 over drop-net', '10.99.0.2/8'],
      ['a /9 over drop-net', '10.99.0.2/9'],
      ['a /16 that is not over drop-net passes', null],
    ])('%s', (_label, wgCidr) => {
      if (wgCidr === null) {
        expect(violationsFor(['10.99.0.2'], withWg('10.99.0.2/16', DROP_NET))).toEqual([]);
        return;
      }
      const v = violationsFor(['10.99.0.2'], withWg(wgCidr, DROP_NET));
      const overlaps = v.filter(m => /overlaps/.test(m));
      expect(overlaps).toHaveLength(1);
      expect(overlaps[0]).toMatch(/subnet 10\.99\.0\.2\/\d+ overlaps 'br-drop' \(10\.83\.0\.1\/24\)/);
      expect(overlaps[0]).toMatch(/Give the tunnel a subnet no other interface uses/);
      // Both are also wider than a mesh needs.
      expect(v.filter(m => /wider than a mesh needs/.test(m))).toHaveLength(1);
    });

    it('flags 172.16.0.2/12 against docker0 172.17.0.1/16', () => {
      const interfaces: InterfaceMap = {
        wg0: [iface('172.16.0.2', 'IPv4', { cidr: '172.16.0.2/12' })],
        docker0: [iface('172.17.0.1', 'IPv4', { cidr: '172.17.0.1/16' })],
      };
      const v = violationsFor(['172.16.0.2'], interfaces);
      expect(v.filter(m => /overlaps 'docker0'/.test(m))).toHaveLength(1);
    });

    it('flags a /12 even while docker0 is idle and so absent from the interface list', () => {
      const interfaces: InterfaceMap = { wg0: [iface('172.16.0.2', 'IPv4', { cidr: '172.16.0.2/12' })] };
      const v = violationsFor(['172.16.0.2'], interfaces);
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/172\.16\.0\.2\/12 is wider than a mesh needs \(at most \/16\)/);
    });

    it.each([
      ['IPv4 /15', '10.99.0.2', 'IPv4', '10.99.0.2/15', 1],
      ['IPv4 /16', '10.99.0.2', 'IPv4', '10.99.0.2/16', 0],
      ['IPv6 /47', 'fd99::2', 'IPv6', 'fd99::2/47', 1],
      ['IPv6 /48', 'fd99::2', 'IPv6', 'fd99::2/48', 0],
    ] as const)('applies the widest mesh prefix to %s', (_label, address, family, cidr, expected) => {
      const v = violationsFor([address], { wg0: [iface(address, family, { cidr })] });
      expect(v.filter(m => /wider than a mesh needs/.test(m))).toHaveLength(expected);
    });

    it('flags the other direction: another interface whose subnet contains the tunnel address', () => {
      const interfaces = withWg('10.99.0.2/24', { enp7s0: [iface('10.0.0.3', 'IPv4', { cidr: '10.0.0.3/8' })] });
      const v = violationsFor(['10.99.0.2'], interfaces);
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/overlaps 'enp7s0'/);
    });

    it('flags an overlap once per other interface, however many addresses it has', () => {
      const interfaces = withWg('10.99.0.2/8', {
        'br-drop': [iface('10.83.0.1', 'IPv4', { cidr: '10.83.0.1/24' }), iface('10.84.0.1', 'IPv4', { cidr: '10.84.0.1/24' })],
      });
      expect(violationsFor(['10.99.0.2'], interfaces).filter(m => /overlaps/.test(m))).toHaveLength(1);
    });

    it('ignores loopback interfaces', () => {
      const interfaces = withWg('10.99.0.2/24', {
        lo: [iface('10.99.0.9', 'IPv4', { cidr: '10.99.0.9/24', internal: true })],
      });
      expect(violationsFor(['10.99.0.2'], interfaces)).toEqual([]);
    });

    it('ignores link-local entries on both sides: every NIC has its own fe80::/64', () => {
      const interfaces: InterfaceMap = {
        wg0: [iface('10.99.0.2'), iface('fe80::2', 'IPv6')],
        enp1s0: [iface('203.0.113.7'), iface('fe80::2', 'IPv6')],
        zt0: [iface('169.254.1.1', 'IPv4', { cidr: '169.254.1.1/16' })],
      };
      expect(violationsFor(['10.99.0.2'], interfaces)).toEqual([]);
    });

    it('does not compare across families', () => {
      const interfaces: InterfaceMap = {
        wg0: [iface('10.99.0.2')],
        enp1s0: [iface('fd99::7', 'IPv6')],
      };
      expect(violationsFor(['10.99.0.2'], interfaces)).toEqual([]);
    });
  });

  describe('ranges docker hands out, visible or not', () => {
    const RESERVED = ['10.83.0.0/24', ...DOCKER_DEFAULT_POOLS];
    const withReserved = (address: string, cidr: string): string[] =>
      nodeInterfaceViolations({
        hosts: [address],
        nodeInterface: 'wg0',
        interfaces: { wg0: [iface(address, 'IPv4', { cidr })] },
        reservedSubnets: RESERVED,
      });

    it.each([
      ['drop-net, while its bridge is idle', '10.83.0.2', '10.83.0.2/24', /overlaps 10\.83\.0\.0\/24/],
      ['docker0', '172.17.0.2', '172.17.0.2/16', /overlaps 172\.16\.0\.0\/12/],
      ['a user network pool', '192.168.5.2', '192.168.5.2/24', /overlaps 192\.168\.0\.0\/16/],
    ])('flags a mesh subnet coinciding with %s', (_label, address, cidr, pattern) => {
      const v = withReserved(address, cidr);
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(pattern);
      expect(v[0]).toMatch(/a range docker hands to containers/);
    });

    it('passes the n2 mesh', () => {
      expect(withReserved('10.99.0.2', '10.99.0.2/24')).toEqual([]);
    });
  });

  describe('an address with no usable subnet', () => {
    it('is a violation: the door would open yet admit no peer', () => {
      const v = nodeInterfaceViolations({
        hosts: ['10.99.0.2'],
        nodeInterface: 'wg0',
        interfaces: { wg0: [iface('10.99.0.2', 'IPv4', { cidr: null })] },
        reservedSubnets: [],
      });
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/'10\.99\.0\.2' has no usable subnet on 'wg0' \(cidr null\)/);
    });
  });

  describe('the interface lookup', () => {
    it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])('does not read %s off the prototype', name => {
      expect(() => violationsFor(['10.99.0.2'], N2_INTERFACES, name)).not.toThrow();
      expect(violationsFor(['10.99.0.2'], N2_INTERFACES, name).join('\n')).toMatch(/not assigned to interface/);
    });

    it('ignores an interface entry that is not an array', () => {
      const interfaces = { wg0: 'nope' } as unknown as InterfaceMap;
      expect(() => violationsFor(['10.99.0.2'], interfaces)).not.toThrow();
      expect(violationsFor(['10.99.0.2'], interfaces)).toHaveLength(1);
      expect(interfaceEntries(interfaces, 'wg0')).toEqual([]);
    });

    it('never throws on empty inputs', () => {
      expect(() => violationsFor([''], {})).not.toThrow();
      expect(() => violationsFor([], {})).not.toThrow();
    });
  });
});

describe('buildPeerSet', () => {
  const interfaces: InterfaceMap = {
    wg0: [iface('10.99.0.2'), iface('fd99::2', 'IPv6'), iface('fe80::2', 'IPv6'), iface('169.254.9.9', 'IPv4', { cidr: '169.254.9.9/16' })],
    docker0: [iface('172.17.0.1', 'IPv4', { cidr: '172.17.0.1/16' })],
  };
  const peers = buildPeerSet(interfaces, 'wg0');
  const check = (remote: string | undefined, set = peers): boolean => subnetSetHas(set, remote);

  it('accepts a peer inside a subnet of the node interface, IPv4 and IPv6', () => {
    expect(check('10.99.0.1')).toBe(true);
    expect(check('10.99.0.254')).toBe(true);
    expect(check('fd99::1')).toBe(true);
    expect(check('fd99:0:0:0:ffff::1')).toBe(true);
  });

  it('refuses a peer outside it, including another interface on the same host', () => {
    expect(check('10.99.1.1')).toBe(false);
    expect(check('172.17.0.5')).toBe(false);
    expect(check('203.0.113.7')).toBe(false);
    expect(check('fd98::1')).toBe(false);
  });

  it('skips link-local subnets: a fe80:: or 169.254 neighbour is not a tunnel peer', () => {
    expect(check('fe80::1')).toBe(false);
    expect(check('169.254.1.1')).toBe(false);
  });

  it('strips an IPv4-mapped prefix, in any letter case', () => {
    expect(check('::ffff:10.99.0.1')).toBe(true);
    expect(check('::FFFF:10.99.0.1')).toBe(true);
    expect(check('::ffff:172.17.0.5')).toBe(false);
  });

  it('refuses a missing, unparseable or zone-id address', () => {
    expect(check(undefined)).toBe(false);
    expect(check('')).toBe(false);
    expect(check('not-an-ip')).toBe(false);
    expect(check('10.99.0.1%wg0')).toBe(false);
    expect(check('fd99::1%wg0')).toBe(false);
  });

  it('builds an empty set, so refuses everyone, when the interface is missing, has no usable cidr, or is a prototype key', () => {
    expect(buildPeerSet(interfaces, 'wg9').cidrs).toEqual([]);
    expect(buildPeerSet(interfaces, '__proto__').cidrs).toEqual([]);
    expect(buildPeerSet({ wg0: [iface('10.99.0.2', 'IPv4', { cidr: null })] }, 'wg0').cidrs).toEqual([]);
    expect(buildPeerSet({ wg0: [iface('fe80::2', 'IPv6')] }, 'wg0').cidrs).toEqual([]);
    expect(check('10.99.0.1', subnetSetOf([]))).toBe(false);
  });

  it('never matches an IPv4 peer against an IPv6 subnet covering ::ffff:0:0/96', () => {
    // net.BlockList alone admits 172.17.0.2 against ::/64 in one mixed list.
    const peers = buildPeerSet(
      { wg0: [iface('10.99.0.2', 'IPv4', { cidr: '10.99.0.2/24' }), iface('::2', 'IPv6', { cidr: '::2/64' })] },
      'wg0'
    );
    expect(check('172.17.0.2', peers)).toBe(false);
    expect(check('::ffff:172.17.0.2', peers)).toBe(false);
    expect(check('10.99.0.7', peers)).toBe(true);
    expect(check('::5', peers)).toBe(true);
  });

  it('honours the prefix length: a /32 admits only its own address', () => {
    const single = buildPeerSet({ wg0: [iface('10.99.0.2', 'IPv4', { cidr: '10.99.0.2/32' })] }, 'wg0');
    expect(check('10.99.0.2', single)).toBe(true);
    expect(check('10.99.0.1', single)).toBe(false);
  });

  it('ignores a malformed cidr instead of throwing', () => {
    expect(buildPeerSet({ wg0: [iface('10.99.0.2', 'IPv4', { cidr: '10.99.0.2/99' })] }, 'wg0').cidrs).toEqual([]);
    expect(buildPeerSet({ wg0: [iface('10.99.0.2', 'IPv4', { cidr: 'garbage' })] }, 'wg0').cidrs).toEqual([]);
  });
});
