/**
 * Node role resolution and the worker environment checks (multi-node M1).
 */
import { N2_INTERFACES, iface } from './__testutils__/network-interfaces';
import type { InterfaceMap } from './node-interface';
import { resolveNodeRole, splitApiHosts, workerEnvViolations } from './node-role';

/** The knobs a case turns, flat; `input()` puts them into the identity and host split the function takes. */
interface Knobs {
  roleKnown: boolean;
  rawRole?: string;
  isolation: 'none' | 'docker';
  enableApiAuth: boolean;
  allowSignup: boolean;
  privateHosts: string[];
  wildcardListed: boolean;
  apiHostsDefaulted?: boolean;
  nodeInterface: string;
  reservedSubnets: readonly string[];
  interfaces: InterfaceMap;
}

function input(overrides?: Partial<Knobs>): Parameters<typeof workerEnvViolations>[0] {
  const knobs: Knobs = {
    roleKnown: true,
    isolation: 'docker',
    enableApiAuth: true,
    allowSignup: false,
    privateHosts: ['10.99.0.2'],
    wildcardListed: false,
    nodeInterface: 'wg0',
    reservedSubnets: [],
    interfaces: N2_INTERFACES,
    ...overrides,
  };
  const { roleKnown, rawRole, apiHostsDefaulted, nodeInterface, privateHosts, wildcardListed, ...rest } = knobs;
  return {
    identity: { role: 'worker', roleKnown, rawRole, apiHostsDefaulted: apiHostsDefaulted ?? false, nodeInterface },
    hosts: splitApiHosts('worker', ['127.0.0.1', ...privateHosts, ...(wildcardListed ? ['0.0.0.0'] : [])]),
    ...rest,
  };
}

describe('resolveNodeRole', () => {
  it.each([undefined, '', '   ', '\t'])('treats %j as a known standalone', raw => {
    expect(resolveNodeRole(raw)).toEqual({ role: 'standalone', known: true });
  });

  it('accepts standalone and worker, trimmed', () => {
    expect(resolveNodeRole('standalone')).toEqual({ role: 'standalone', known: true });
    expect(resolveNodeRole('worker')).toEqual({ role: 'worker', known: true });
    expect(resolveNodeRole('  worker  ')).toEqual({ role: 'worker', known: true });
  });

  it.each(['Worker', 'WORKER', ' WoRkEr '])('reads %j case-insensitively', raw => {
    expect(resolveNodeRole(raw)).toEqual({ role: 'worker', known: true });
  });

  it('reads Standalone case-insensitively', () => {
    expect(resolveNodeRole('STANDALONE')).toEqual({ role: 'standalone', known: true });
  });

  it.each(['workers', 'control-plane', 'true', '1', 'worker # a comment'])(
    'runs an unrecognised value (%s) as a worker, flagged unknown',
    raw => {
      expect(resolveNodeRole(raw)).toEqual({ role: 'worker', known: false });
    }
  );
});

describe('splitApiHosts', () => {
  it('a standalone node binds everything as fatal, whatever it lists', () => {
    expect(splitApiHosts('standalone', ['127.0.0.1', '10.99.0.2'])).toEqual({
      fatal: ['127.0.0.1', '10.99.0.2'],
      private: [],
      narrowedWildcard: false,
      addedLoopback: false,
    });
    expect(splitApiHosts('standalone', ['0.0.0.0'])).toEqual({
      fatal: ['0.0.0.0'],
      private: [],
      narrowedWildcard: false,
      addedLoopback: false,
    });
  });

  it('a worker keeps loopback fatal and hands the rest to the private listener', () => {
    expect(splitApiHosts('worker', ['127.0.0.1', '10.99.0.2'])).toEqual({
      fatal: ['127.0.0.1'],
      private: ['10.99.0.2'],
      narrowedWildcard: false,
      addedLoopback: false,
    });
  });

  it('a worker always gets 127.0.0.1 first: it is added, once, when only ::1 is listed', () => {
    expect(splitApiHosts('worker', ['::1', '10.99.0.2'])).toEqual({
      fatal: ['127.0.0.1', '::1'],
      private: ['10.99.0.2'],
      narrowedWildcard: false,
      addedLoopback: true,
    });
  });

  it('a worker with no loopback entry at all still gets 127.0.0.1 as its fatal host', () => {
    expect(splitApiHosts('worker', ['10.99.0.2'])).toEqual({
      fatal: ['127.0.0.1'],
      private: ['10.99.0.2'],
      narrowedWildcard: false,
      addedLoopback: true,
    });
  });

  it('dedupes by canonical form and spells loopback canonically', () => {
    const split = splitApiHosts('worker', ['::1', '0:0:0:0:0:0:0:1', '127.0.0.1', '127.0.0.1', '10.99.0.2', 'fd99::2']);
    expect(split.fatal).toEqual(['127.0.0.1', '::1']);
    expect(split.private).toEqual(['10.99.0.2', 'fd99::2']);
    expect(split.addedLoopback).toBe(false);
  });

  it('a worker never listens on a wildcard: it is dropped and reported as narrowed', () => {
    expect(splitApiHosts('worker', ['0.0.0.0'])).toEqual({
      fatal: ['127.0.0.1'],
      private: [],
      narrowedWildcard: true,
      addedLoopback: true,
    });
    expect(splitApiHosts('worker', ['127.0.0.1', '::', '10.99.0.2'])).toEqual({
      fatal: ['127.0.0.1'],
      private: ['10.99.0.2'],
      narrowedWildcard: true,
      addedLoopback: false,
    });
  });

  it('keeps a malformed entry as a private one, to be reported rather than bound as loopback', () => {
    expect(splitApiHosts('worker', ['127.0.0.1', 'not-an-ip']).private).toEqual(['not-an-ip']);
    expect(splitApiHosts('worker', ['127.0.0.1', '127.0.0.2']).private).toEqual(['127.0.0.2']);
  });
});

describe('workerEnvViolations', () => {
  it('passes an n2-shaped worker', () => {
    expect(workerEnvViolations(input())).toEqual([]);
  });

  it('passes an interface problem through: a single-host tunnel subnet', () => {
    const interfaces = { wg0: [iface('10.99.0.2', 'IPv4', { cidr: '10.99.0.2/32' })] };
    const v = workerEnvViolations(input({ interfaces }));
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/single-host subnet/);
  });

  it('passes an interface problem through: a subnet overlapping another interface', () => {
    const interfaces = {
      wg0: [iface('10.99.0.2', 'IPv4', { cidr: '10.99.0.2/24' })],
      'br-drop': [iface('10.99.0.1', 'IPv4', { cidr: '10.99.0.1/28' })],
    };
    const v = workerEnvViolations(input({ interfaces }));
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/overlaps 'br-drop'/);
  });

  it('flags an unknown DROP_ROLE and names the value', () => {
    const v = workerEnvViolations(input({ roleKnown: false, rawRole: 'wroker' }));
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/DROP_ROLE='wroker'/);
    expect(v[0]).toMatch(/DROP_ROLE=worker/);
  });

  it('tells an operator going back to standalone to bind loopback only', () => {
    const [message] = workerEnvViolations(input({ roleKnown: false, rawRole: 'wroker' }));
    expect(message).toMatch(/^DROP_ROLE='wroker' is not 'standalone' or 'worker'/);
    expect(message).toMatch(/unset DROP_ROLE AND set DROP_API_HOST=127\.0\.0\.1/);
  });

  it('flags a node that is not on docker isolation', () => {
    const v = workerEnvViolations(input({ isolation: 'none' }));
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/isolation: docker.*'none'.*DROP_ISOLATION=docker/);
  });

  it('flags disabled auth', () => {
    const v = workerEnvViolations(input({ enableApiAuth: false }));
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/authentication.*DROP_ENABLE_API_AUTH/);
  });

  it('flags signup', () => {
    const v = workerEnvViolations(input({ allowSignup: true }));
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/signup.*DROP_ALLOW_SIGNUP/);
  });

  it('explains a worker with nothing but loopback (no private address)', () => {
    const v = workerEnvViolations(input({ privateHosts: [] }));
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/No private address in DROP_API_HOST/);
  });

  describe('a wildcard in DROP_API_HOST', () => {
    it('is one violation, not also a "no private address" complaint', () => {
      const v = workerEnvViolations(input({ privateHosts: [], wildcardListed: true }));
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/every interface/);
      expect(v[0]).toMatch(/wildcard address/);
    });

    it('still accepts a valid address listed beside it', () => {
      const v = workerEnvViolations(input({ wildcardListed: true }));
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/every interface/);
    });

    it('does not quote 0.0.0.0 as the operator-written value when DROP_API_HOST was unset', () => {
      const v = workerEnvViolations(input({ privateHosts: [], wildcardListed: true, apiHostsDefaulted: true }));
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/DROP_API_HOST is unset/);
      expect(v[0]).not.toMatch(/0\.0\.0\.0/);
      expect(v[0]).not.toMatch(/lists a wildcard/);
    });
  });

  it('passes an interface problem through: an address that is not on the node interface', () => {
    const v = workerEnvViolations(input({ privateHosts: ['172.18.0.1'] }));
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/'172\.18\.0\.1' is not assigned to interface 'wg0'/);
  });

  it('honours DROP_NODE_INTERFACE', () => {
    expect(workerEnvViolations(input({ privateHosts: ['10.0.0.3'], nodeInterface: 'enp7s0' }))).toEqual([]);
    expect(workerEnvViolations(input({ nodeInterface: 'enp7s0' }))).toHaveLength(1);
  });

  describe('private entry shape', () => {
    it('flags an entry that is not an IP literal, once, without an interface complaint', () => {
      const v = workerEnvViolations(input({ privateHosts: ['wg.example.com'] }));
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/'wg\.example\.com' is not an IP address literal/);
    });

    it('flags an IPv4-mapped IPv6 address', () => {
      const v = workerEnvViolations(input({ privateHosts: ['::ffff:10.99.0.2'] }));
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/IPv4-mapped/);
    });

    it('flags a zone id', () => {
      const v = workerEnvViolations(input({ privateHosts: ['fe80::1%wg0'] }));
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/zone id/);
    });

    it.each(['fe80::1', 'FE80:0:0:0:0:0:0:1', 'febf::2'])('flags the link-local address %s', host => {
      const v = workerEnvViolations(input({ privateHosts: [host] }));
      expect(v).toHaveLength(1);
      expect(v[0]).toMatch(/link-local/);
    });

    it('does not mistake fec0:: (site-local) or fd99:: for link-local', () => {
      const interfaces = { wg0: [iface('fec0::2', 'IPv6'), iface('fd99::2', 'IPv6')] };
      expect(workerEnvViolations(input({ privateHosts: ['fec0::2', 'fd99::2'], interfaces }))).toEqual([]);
    });

    it('flags a duplicate, including one spelled differently', () => {
      const interfaces = { wg0: [iface('fd99::2', 'IPv6'), iface('10.99.0.2')] };
      const same = workerEnvViolations(input({ privateHosts: ['10.99.0.2', '10.99.0.2'], interfaces }));
      expect(same).toHaveLength(1);
      expect(same[0]).toMatch(/more than once/);
      const spelled = workerEnvViolations(input({ privateHosts: ['fd99::2', 'fd99:0:0:0:0:0:0:2'], interfaces }));
      expect(spelled).toHaveLength(1);
      expect(spelled[0]).toMatch(/more than once/);
    });
  });

  it('does not look at the interface when no private address is listed', () => {
    const interfaces = { wg0: [iface('10.99.0.2', 'IPv4', { mac: '52:54:00:12:34:56' })] };
    expect(workerEnvViolations(input({ privateHosts: [], wildcardListed: true, interfaces }))).toHaveLength(1);
  });

  it('returns every violation together, with a remedy in each', () => {
    const v = workerEnvViolations(
      input({
        roleKnown: false,
        rawRole: 'x',
        isolation: 'none',
        enableApiAuth: false,
        allowSignup: true,
        privateHosts: ['172.18.0.1'],
        wildcardListed: true,
      })
    );
    expect(v).toHaveLength(6);
    for (const message of v) expect(message).toMatch(/Set |Use |List |Remove |Disable |Check /);
  });

  it('never throws on empty inputs', () => {
    expect(() => workerEnvViolations(input({ interfaces: {}, privateHosts: [''] }))).not.toThrow();
  });
});
