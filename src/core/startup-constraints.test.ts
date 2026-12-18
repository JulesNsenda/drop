/**
 * Startup constraint tests (M2a).
 *
 * All Docker reachability probes are replaced with a controllable mock so
 * these tests pass on any OS regardless of whether Docker is installed.
 */

import {
  assertApiHosts,
  assertStartupConstraints,
  DEFAULT_API_HOSTS,
  parseApiHosts,
  StartupConstraintError,
  IsolationMode,
} from './startup-constraints';

const dockerOk = jest.fn().mockResolvedValue(undefined);
const dockerFail = jest.fn().mockRejectedValue(
  new StartupConstraintError('Docker daemon is not reachable')
);
const caddyOk = jest.fn().mockResolvedValue(undefined);
const caddyFail = jest.fn().mockRejectedValue(
  new StartupConstraintError('Caddy is required in isolation:docker')
);

describe('assertStartupConstraints', () => {
  beforeEach(() => {
    dockerOk.mockClear();
    dockerFail.mockClear();
    caddyOk.mockClear();
    caddyFail.mockClear();
  });

  describe('happy paths', () => {
    it('none mode with no signup — always passes', async () => {
      await expect(
        assertStartupConstraints(
          { isolation: 'none', allowSignup: false, enableApiAuth: true },
          { checkDocker: dockerOk, checkCaddy: caddyOk }
        )
      ).resolves.toBeUndefined();
      expect(dockerOk).not.toHaveBeenCalled();
    });

    it('docker mode + docker reachable + no signup — passes', async () => {
      await expect(
        assertStartupConstraints(
          { isolation: 'docker', allowSignup: false, enableApiAuth: true },
          { checkDocker: dockerOk, checkCaddy: caddyOk }
        )
      ).resolves.toBeUndefined();
      expect(dockerOk).toHaveBeenCalledTimes(1);
    });

    it('docker mode + signup + auth enabled — passes', async () => {
      await expect(
        assertStartupConstraints(
          { isolation: 'docker', allowSignup: true, enableApiAuth: true },
          { checkDocker: dockerOk, checkCaddy: caddyOk }
        )
      ).resolves.toBeUndefined();
    });
  });

  describe('fail-closed: Docker not reachable in docker mode', () => {
    it('throws StartupConstraintError when Docker is unreachable', async () => {
      await expect(
        assertStartupConstraints(
          { isolation: 'docker', allowSignup: false, enableApiAuth: true },
          { checkDocker: dockerFail, checkCaddy: caddyOk }
        )
      ).rejects.toBeInstanceOf(StartupConstraintError);
    });

    it('error message describes the problem', async () => {
      await expect(
        assertStartupConstraints(
          { isolation: 'docker', allowSignup: false, enableApiAuth: true },
          { checkDocker: dockerFail, checkCaddy: caddyOk }
        )
      ).rejects.toThrow('Docker daemon is not reachable');
    });

    it('does NOT probe Docker in none mode', async () => {
      await assertStartupConstraints(
        { isolation: 'none', allowSignup: false, enableApiAuth: false },
        { checkDocker: dockerFail, checkCaddy: caddyOk }
      );
      expect(dockerFail).not.toHaveBeenCalled();
    });
  });

  describe('fail-closed: signup requires docker mode', () => {
    it('throws when allowSignup is true but isolation is none', async () => {
      await expect(
        assertStartupConstraints(
          { isolation: 'none', allowSignup: true, enableApiAuth: true },
          { checkDocker: dockerOk, checkCaddy: caddyOk }
        )
      ).rejects.toBeInstanceOf(StartupConstraintError);
    });

    it('error message names the violated constraint', async () => {
      await expect(
        assertStartupConstraints(
          { isolation: 'none', allowSignup: true, enableApiAuth: true },
          { checkDocker: dockerOk, checkCaddy: caddyOk }
        )
      ).rejects.toThrow(/allowSignup requires isolation: docker/);
    });
  });

  describe('fail-closed: signup requires auth', () => {
    it('throws when allowSignup is true but auth is disabled', async () => {
      await expect(
        assertStartupConstraints(
          { isolation: 'docker', allowSignup: true, enableApiAuth: false },
          { checkDocker: dockerOk, checkCaddy: caddyOk }
        )
      ).rejects.toBeInstanceOf(StartupConstraintError);
    });

    it('error message names the violated constraint', async () => {
      await expect(
        assertStartupConstraints(
          { isolation: 'docker', allowSignup: true, enableApiAuth: false },
          { checkDocker: dockerOk, checkCaddy: caddyOk }
        )
      ).rejects.toThrow(/allowSignup requires API auth/);
    });
  });

  describe('fail-closed: Caddy required in docker mode', () => {
    it('throws when Caddy is not available in docker mode', async () => {
      await expect(
        assertStartupConstraints(
          { isolation: 'docker', allowSignup: false, enableApiAuth: true },
          { checkDocker: dockerOk, checkCaddy: caddyFail }
        )
      ).rejects.toBeInstanceOf(StartupConstraintError);
    });

    it('error message mentions Caddy', async () => {
      await expect(
        assertStartupConstraints(
          { isolation: 'docker', allowSignup: false, enableApiAuth: true },
          { checkDocker: dockerOk, checkCaddy: caddyFail }
        )
      ).rejects.toThrow(/Caddy is required/);
    });

    it('does NOT probe Caddy in none mode', async () => {
      await assertStartupConstraints(
        { isolation: 'none', allowSignup: false, enableApiAuth: false },
        { checkDocker: dockerFail, checkCaddy: caddyFail }
      );
      expect(caddyFail).not.toHaveBeenCalled();
    });
  });

  describe('check ordering', () => {
    it('docker check runs before signup checks', async () => {
      // docker + allowSignup + no-auth — docker probe fires first
      await expect(
        assertStartupConstraints(
          { isolation: 'docker', allowSignup: true, enableApiAuth: false },
          { checkDocker: dockerFail, checkCaddy: caddyOk }
        )
      ).rejects.toThrow('Docker daemon is not reachable');
    });

    it('Caddy check runs after Docker succeeds', async () => {
      await expect(
        assertStartupConstraints(
          { isolation: 'docker', allowSignup: false, enableApiAuth: true },
          { checkDocker: dockerOk, checkCaddy: caddyFail }
        )
      ).rejects.toThrow(/Caddy is required/);
      expect(dockerOk).toHaveBeenCalledTimes(1);
    });
  });

  describe('IsolationMode type', () => {
    it('only allows none or docker', () => {
      const modes: IsolationMode[] = ['none', 'docker'];
      expect(modes).toHaveLength(2);
    });
  });

  describe('apiHosts (#455)', () => {
    const base = { isolation: 'none' as IsolationMode, allowSignup: false, enableApiAuth: true };
    const opts = { checkDocker: dockerOk, checkCaddy: caddyOk };

    it('accepts a loopback-plus-private list', async () => {
      await expect(
        assertStartupConstraints({ ...base, apiHosts: ['127.0.0.1', '10.99.0.2'] }, opts)
      ).resolves.toBeUndefined();
    });

    it('refuses a bad host before probing Docker', async () => {
      await expect(
        assertStartupConstraints(
          { ...base, isolation: 'docker', apiHosts: ['api.example.com'] },
          opts
        )
      ).rejects.toThrow(StartupConstraintError);
      expect(dockerOk).not.toHaveBeenCalled();
    });

    it('does not check hosts when apiHosts is omitted (API disabled)', async () => {
      await expect(assertStartupConstraints(base, opts)).resolves.toBeUndefined();
    });
  });
});

describe('parseApiHosts', () => {
  it('defaults to every interface only when unset or empty', () => {
    expect(parseApiHosts(undefined)).toEqual(['0.0.0.0']);
    expect(parseApiHosts('')).toEqual(['0.0.0.0']);
    expect(parseApiHosts('  ')).toEqual(['0.0.0.0']);
  });

  it('parses a set value that lists nothing to [], never the wide default', () => {
    // e.g. a template's `${LO},${WG_ADDR}` with both variables unset.
    expect(parseApiHosts(',')).toEqual([]);
    expect(parseApiHosts(' , ')).toEqual([]);
    expect(() => assertApiHosts(parseApiHosts(','))).toThrow(/lists no address/);
  });

  it('splits a comma list and trims each entry', () => {
    expect(parseApiHosts('127.0.0.1')).toEqual(['127.0.0.1']);
    expect(parseApiHosts(' 127.0.0.1 , 10.99.0.2,')).toEqual(['127.0.0.1', '10.99.0.2']);
  });

  it('returns a fresh array, never the shared default', () => {
    const hosts = parseApiHosts(undefined);
    hosts.push('127.0.0.1');
    expect(DEFAULT_API_HOSTS).toEqual(['0.0.0.0']);
  });
});

describe('assertApiHosts', () => {
  it.each([
    [['0.0.0.0']],
    [['::']],
    [['::0']],
    [['127.0.0.1']],
    [['::1', '127.0.0.1', '10.99.0.2']],
  ])('accepts %j', hosts => {
    expect(() => assertApiHosts(hosts)).not.toThrow();
  });

  it.each([
    [[], /lists no address/],
    [['localhost'], /'localhost' is not a plain IP address/],
    [['api.example.com'], /'api\.example\.com' is not a plain IP address/],
    [['127.0.0.1:3000'], /not a plain IP address/],
    [['127.0.0.1', '::ffff:127.0.0.1'], /not a plain IP address/],
    [['::ffff:0.0.0.0'], /not a plain IP address/],
    [['127.0.0.1', 'fe80::1%eth0'], /not a plain IP address/],
    [['127.0.0.1', '127.0.0.1'], /more than once/],
    [['127.0.0.1', '::1', '0:0:0:0:0:0:0:1'], /'0:0:0:0:0:0:0:1' more than once/],
    [['0.0.0.0', '127.0.0.1'], /combines '0\.0\.0\.0'/],
    [['127.0.0.1', '::'], /combines '::'/],
    [['127.0.0.1', '::0'], /combines '::'/],
    [['127.0.0.1', '0:0:0:0:0:0:0:0'], /combines '::'/],
    [['10.99.0.2'], /must include 127\.0\.0\.1/],
    [['::1'], /must include 127\.0\.0\.1/],
  ])('refuses %j', (hosts, message) => {
    expect(() => assertApiHosts(hosts as string[])).toThrow(StartupConstraintError);
    expect(() => assertApiHosts(hosts as string[])).toThrow(message as RegExp);
  });
});
