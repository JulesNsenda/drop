import {
  subnetSetHas,
  subnetSetOf,
  canonicalHost,
  cidrsOverlap,
  coversSubnets,
  isLinkLocalAddress,
  isLinkLocalV6,
  isLoopbackHost,
  isWildcardHost,
  parseCidr,
  stripV4Mapped,
} from './ip-address';

describe('canonicalHost', () => {
  it('keeps an IPv4 literal as written', () => {
    expect(canonicalHost('10.99.0.2')).toBe('10.99.0.2');
  });

  it('gives every spelling of an IPv6 address one form', () => {
    expect(canonicalHost('0:0:0:0:0:0:0:1')).toBe('::1');
    expect(canonicalHost('::0')).toBe('::');
    expect(canonicalHost('FD99:0:0:0:0:0:0:2')).toBe('fd99::2');
  });

  it.each(['localhost', 'example.com', '', 'fe80::1%wg0', '10.99.0.2/24', '1.2.3'])('refuses %j', host => {
    expect(canonicalHost(host)).toBeNull();
  });
});

describe('stripV4Mapped', () => {
  it('unwraps an IPv4-mapped address in any letter case, and leaves the rest alone', () => {
    expect(stripV4Mapped('::ffff:10.99.0.1')).toBe('10.99.0.1');
    expect(stripV4Mapped('::FFFF:10.99.0.1')).toBe('10.99.0.1');
    expect(stripV4Mapped('10.99.0.1')).toBe('10.99.0.1');
    expect(stripV4Mapped('fd99::1')).toBe('fd99::1');
  });
});

describe('isLoopbackHost', () => {
  it.each(['127.0.0.1', '::1', '0:0:0:0:0:0:0:1'])('%s is loopback', host => {
    expect(isLoopbackHost(host)).toBe(true);
  });

  it.each(['127.0.0.2', '10.99.0.2', '0.0.0.0', '::', 'localhost', '::ffff:127.0.0.1', ''])(
    '%j is not loopback',
    host => {
      expect(isLoopbackHost(host)).toBe(false);
    }
  );
});

describe('isWildcardHost', () => {
  it.each(['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::0'])('%s is a wildcard', host => {
    expect(isWildcardHost(host)).toBe(true);
  });

  it.each(['127.0.0.1', '::1', '10.99.0.2', 'localhost', '', '::ffff:0.0.0.0'])('%j is not', host => {
    expect(isWildcardHost(host)).toBe(false);
  });
});

describe('link-local', () => {
  it.each(['fe80::1', 'febf::2', 'FE80:0:0:0:0:0:0:1'])('%s is fe80::/10', host => {
    expect(isLinkLocalAddress(host)).toBe(true);
    expect(isLinkLocalV6(canonicalHost(host) as string)).toBe(true);
  });

  it.each(['169.254.0.1', '169.254.255.254'])('%s is 169.254/16', host => {
    expect(isLinkLocalAddress(host)).toBe(true);
  });

  it.each(['fec0::2', 'fd99::2', '10.99.0.2', '169.253.0.1', '170.254.0.1', 'garbage', '', 'fe80::1%wg0'])(
    '%j is not link-local',
    host => {
      expect(isLinkLocalAddress(host)).toBe(false);
    }
  );
});

describe('parseCidr', () => {
  it('parses both families', () => {
    expect(parseCidr('10.99.0.2/24')).toEqual({ address: '10.99.0.2', prefix: 24, family: 'ipv4' });
    expect(parseCidr('fd99::2/64')).toEqual({ address: 'fd99::2', prefix: 64, family: 'ipv6' });
    expect(parseCidr('10.99.0.2/0')).toMatchObject({ prefix: 0 });
    expect(parseCidr('fd99::2/128')).toMatchObject({ prefix: 128 });
  });

  it.each([null, undefined, 42, '', 'garbage', '10.99.0.2', '10.99.0.2/', '10.99.0.2/33', 'fd99::2/129', '10.99.0.2/-1', '10.99.0.2/2/4', 'x/24', '10.99.0.2/ 24'])(
    'refuses %j',
    cidr => {
      expect(parseCidr(cidr)).toBeNull();
    }
  );
});

describe('cidrsOverlap', () => {
  const c = (cidr: string) => parseCidr(cidr)!;

  it.each([
    ['equal', '10.99.0.2/24', '10.99.0.7/24'],
    ['the first contains the second', '10.0.0.2/8', '10.83.0.1/24'],
    ['the second contains the first', '10.83.0.1/24', '10.0.0.2/8'],
    ['an address inside a wider subnet', '172.16.0.2/12', '172.17.0.1/16'],
    ['IPv6', 'fd99::2/64', 'fd99::7/48'],
  ])('overlap: %s', (_label, a, b) => {
    expect(cidrsOverlap(c(a), c(b))).toBe(true);
  });

  it.each([
    ['neighbouring /24s', '10.99.0.2/24', '10.99.1.2/24'],
    ['unrelated', '10.99.0.2/24', '172.17.0.1/16'],
    ['IPv6', 'fd99::2/64', 'fd98::2/64'],
    ['different families', '10.99.0.2/24', 'fd99::2/64'],
  ])('disjoint: %s', (_label, a, b) => {
    expect(cidrsOverlap(c(a), c(b))).toBe(false);
  });
});

describe('coversSubnets', () => {
  const set = (...cidrs: string[]) => subnetSetOf(cidrs.map(text => parseCidr(text)!));

  it.each([
    ['the same subnet', ['10.99.0.3/24'], ['10.99.0.2/24']],
    ['a wider one', ['10.99.0.2/20'], ['10.99.0.2/24']],
    ['one more beside it', ['10.99.0.2/24', 'fd99::2/64'], ['10.99.0.2/24']],
    ['nothing to cover', [], []],
  ])('covers with %s', (_label, outer, inner) => {
    expect(coversSubnets(set(...outer), set(...inner))).toBe(true);
  });

  it('covers both ways whatever the order, repeats or host bits', () => {
    const a = set('10.99.0.2/24', 'fd99::2/64');
    const b = set('fd99::9/64', '10.99.0.3/24', '10.99.0.2/24');
    expect([coversSubnets(a, b), coversSubnets(b, a)]).toEqual([true, true]);
  });

  it.each([
    ['a narrower one', ['10.99.0.2/25'], ['10.99.0.2/24']],
    ['another network', ['10.99.1.2/24'], ['10.99.0.2/24']],
    ['the other family', ['fd99::2/64'], ['10.99.0.2/24']],
    ['one of two gone', ['10.99.0.2/24'], ['10.99.0.2/24', 'fd99::2/64']],
    ['nothing', [], ['10.99.0.2/24']],
  ])('does not cover with %s', (_label, outer, inner) => {
    expect(coversSubnets(set(...outer), set(...inner))).toBe(false);
  });
});

describe('subnetSetHas', () => {
  const list = subnetSetOf([parseCidr('10.99.0.2/24')!, parseCidr('fd99::2/64')!]);

  it('finds an address in either family, unwrapping an IPv4-mapped one', () => {
    expect(subnetSetHas(list, '10.99.0.1')).toBe(true);
    expect(subnetSetHas(list, '::ffff:10.99.0.200')).toBe(true);
    expect(subnetSetHas(list, 'fd99::abcd')).toBe(true);
  });

  it('refuses an address outside it, a missing one, garbage, and anything with a zone id', () => {
    expect(subnetSetHas(list, '10.99.1.1')).toBe(false);
    expect(subnetSetHas(list, undefined)).toBe(false);
    expect(subnetSetHas(list, '')).toBe(false);
    expect(subnetSetHas(list, 'garbage')).toBe(false);
    expect(subnetSetHas(list, 'fd99::1%wg0')).toBe(false);
    expect(subnetSetHas(list, '10.99.0.1%wg0')).toBe(false);
  });
});
