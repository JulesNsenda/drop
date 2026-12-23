/**
 * Multi-node M1: the platform resolves its role once, at construction, logs it
 * in `start()`, and hands the API server the right listener split. Same hand-off pattern as
 * `platform.api-host.test.ts`: `../api` is mocked, so this pins what the
 * platform passes; the listeners themselves are covered in
 * `src/api/server.private-listener.test.ts`.
 *
 * Two kinds of test sit here. The hand-off ones drive the private
 * `startApiServer` directly, with its one side effect stubbed. The real door on
 * a real `ApiServer` is in `platform.private-door.test.ts`. The `start()`
 * ones run the real `platform.start()` up to the first step after
 * `assertStartupConstraints` (`ensureDirectories`, stubbed to reject), which is
 * the furthest `start()` can be driven without booting Postgres and Caddy: they
 * show whether the constraints let a worker through, and what it logged on the way.
 */
import * as path from 'path';
import * as fs from 'fs/promises';

// `platform.ts` reads `os.networkInterfaces()` at call time through the real
// module, so spying on the module itself (not an ES namespace copy) reaches it.
const realOs: typeof import('os') = require('os');

const mockServer = {
  initialize: jest.fn().mockResolvedValue(undefined),
  start: jest.fn().mockResolvedValue(undefined),
  stop: jest.fn().mockResolvedValue(undefined),
  reevaluate: jest.fn().mockResolvedValue(undefined),
  getPrivateListenerStatus: jest.fn(() => ({
    state: 'open',
    addresses: ['10.99.0.2'],
    configured: ['10.99.0.2'],
    violations: [],
    bindErrors: [],
    refused: { requests: 0, connections: 0 },
  })),
};

jest.mock('../api', () => ({
  createApiServer: jest.fn(() => mockServer),
  ApiServer: jest.fn(),
}));

import { createApiServer } from '../api';
import { createPlatform, DropPlatform, PlatformConfig } from './platform';
import { getPlatformOps, resetPlatformOps } from '../api/platform-ops';

interface Internals {
  revokeSuspendedKeys: () => Promise<void>;
  startApiServer: () => Promise<void>;
  nodeStatus: () => { role: string; roleKnown: boolean };
  workerViolations: () => string[];
  ensureDirectories: () => Promise<void>;
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
}

type Iface = ReturnType<typeof realOs.networkInterfaces>;

function entry(address: string, cidr: string, family: 'IPv4' | 'IPv6' = 'IPv4'): Iface[string] {
  return [
    { address, netmask: '', family, mac: '00:00:00:00:00:00', internal: false, cidr } as unknown as NonNullable<Iface[string]>[number],
  ];
}

/** wg0 carries 10.99.0.2/24 and fd99::2/64; nothing else is a valid private address. */
const WG_INTERFACES: Iface = {
  lo: entry('127.0.0.1', '127.0.0.1/8'),
  wg0: [...entry('10.99.0.2', '10.99.0.2/24')!, ...entry('fd99::2', 'fd99::2/64', 'IPv6')!],
  docker0: entry('172.17.0.1', '172.17.0.1/16'),
};

describe('DropPlatform node role (multi-node M1)', () => {
  let tempDir: string;
  const savedEnv = {
    role: process.env.DROP_ROLE,
    host: process.env.DROP_API_HOST,
    iface: process.env.DROP_NODE_INTERFACE,
  };

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(realOs.tmpdir(), 'drop-node-role-'));
    (createApiServer as jest.Mock).mockClear();
    mockServer.reevaluate.mockClear();
    mockServer.start.mockClear();
    delete process.env.DROP_ROLE;
    delete process.env.DROP_NODE_INTERFACE;
  });

  afterEach(async () => {
    for (const [key, value] of [
      ['DROP_ROLE', savedEnv.role],
      ['DROP_API_HOST', savedEnv.host],
      ['DROP_NODE_INTERFACE', savedEnv.iface],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    jest.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function makePlatform(overrides?: Partial<PlatformConfig>): DropPlatform {
    return createPlatform({
      dropRoot: tempDir,
      appsDirectory: path.join(tempDir, 'webapps'),
      logLevel: 'error',
      enableApiAuth: false,
      ...overrides,
    });
  }

  function stubInterfaces(interfaces: Iface = WG_INTERFACES): jest.SpyInstance {
    return jest.spyOn(realOs, 'networkInterfaces').mockReturnValue(interfaces);
  }

  /** Run the private startApiServer with the one side effect it needs stubbed. */
  async function serverConfigFor(platform: DropPlatform): Promise<Record<string, any>> {
    const internals = platform as unknown as Internals;
    jest.spyOn(internals, 'revokeSuspendedKeys').mockResolvedValue(undefined);
    await internals.startApiServer();
    expect(createApiServer).toHaveBeenCalledTimes(1);
    return (createApiServer as jest.Mock).mock.calls[0][0];
  }

  /** What the platform resolved: `nodeStatus()` reads the one `node` object. */
  function nodeOf(platform: DropPlatform): { role: string; roleKnown: boolean } {
    const { role, roleKnown } = (platform as unknown as Internals).nodeStatus();
    return { role, roleKnown };
  }

  /** Drive `start()` as far as the step after the startup constraints; resolves to what it logged. */
  async function startUntilDirectories(platform: DropPlatform): Promise<{ warns: string[]; infos: string[] }> {
    const internals = platform as unknown as Internals;
    const warns: string[] = [];
    const infos: string[] = [];
    const warn = internals.logger.warn.bind(internals.logger);
    const info = internals.logger.info.bind(internals.logger);
    jest.spyOn(internals.logger, 'warn').mockImplementation((...args: unknown[]) => {
      warns.push(String(args[0]));
      warn(...args);
    });
    jest.spyOn(internals.logger, 'info').mockImplementation((...args: unknown[]) => {
      infos.push(String(args[0]));
      info(...args);
    });
    jest.spyOn(internals, 'ensureDirectories').mockRejectedValue(new Error('reached ensureDirectories'));
    await expect(platform.start()).rejects.toThrow('reached ensureDirectories');
    return { warns, infos };
  }

  describe('role resolution', () => {
    it('is standalone when DROP_ROLE is unset', () => {
      expect(nodeOf(makePlatform())).toEqual({ role: 'standalone', roleKnown: true });
    });

    it('reads DROP_ROLE once, at construction: a later change of the env does not move the node', () => {
      const platform = makePlatform();
      process.env.DROP_ROLE = 'worker'; // set AFTER construction
      expect(nodeOf(platform)).toEqual({ role: 'standalone', roleKnown: true });
    });

    it.each(['worker', 'Worker', 'WORKER', ' worker '])('reads %j as a known worker', raw => {
      process.env.DROP_ROLE = raw;
      expect(nodeOf(makePlatform())).toEqual({ role: 'worker', roleKnown: true });
    });

    it('lets an explicit config role win over the env, and counts it as known', () => {
      process.env.DROP_ROLE = 'wroker';
      expect(nodeOf(makePlatform({ role: 'standalone' }))).toEqual({ role: 'standalone', roleKnown: true });
    });

    it('runs an unknown DROP_ROLE as a worker, flagged unknown, without throwing', () => {
      process.env.DROP_ROLE = 'wroker';
      let platform: DropPlatform | undefined;
      expect(() => (platform = makePlatform())).not.toThrow();
      expect(nodeOf(platform!)).toEqual({ role: 'worker', roleKnown: false });
      expect((platform as unknown as Internals).workerViolations().join('\n')).toMatch(/DROP_ROLE='wroker'/);
    });

    it('logs the role in start(): info for a known one, error for an unknown one', async () => {
      process.env.DROP_ROLE = 'worker';
      const known = await startUntilDirectories(makePlatform({ isolation: 'none', enableApi: false }));
      expect(known.infos).toContain('Node role: worker');

      process.env.DROP_ROLE = 'wroker';
      const platform = makePlatform({ isolation: 'none', enableApi: false });
      const errors: string[] = [];
      const internals = platform as unknown as Internals;
      jest.spyOn(internals.logger, 'error').mockImplementation((...args: unknown[]) => {
        errors.push(String(args[0]));
      });
      jest.spyOn(internals, 'ensureDirectories').mockRejectedValue(new Error('reached ensureDirectories'));
      await expect(platform.start()).rejects.toThrow('reached ensureDirectories');
      expect(errors.some(e => /DROP_ROLE='wroker' is not 'standalone' or 'worker'/.test(e))).toBe(true);
    });

    it('does not refuse to boot over an unknown DROP_ROLE (assertStartupConstraints has no worker refusal)', async () => {
      process.env.DROP_ROLE = 'wroker';
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      // Every worker check fails here (not docker, auth off, no wg0), yet start()
      // must get past assertStartupConstraints.
      const platform = makePlatform({ isolation: 'none', enableApi: true });
      await startUntilDirectories(platform);
      expect(nodeOf(platform).roleKnown).toBe(false);
    });
  });

  describe('start(): a worker never refuses to boot over its API addresses', () => {
    it.each([
      ['a wildcard beside loopback', '127.0.0.1,0.0.0.0'],
      ['an entry that is not an IP', '127.0.0.1,not-an-ip'],
      ['a zone id', '127.0.0.1,fe80::1%wg0'],
      ['a name', '127.0.0.1,wg.example.com'],
      ['an IPv4-mapped address', '127.0.0.1,::ffff:10.99.0.2'],
      ['a duplicate private address', '127.0.0.1,10.99.0.2,10.99.0.2'],
      ['a private address only', '10.99.0.2'],
    ])('gets past assertStartupConstraints with %s', async (_label, hosts) => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = hosts;
      await startUntilDirectories(makePlatform({ isolation: 'none', enableApi: true }));
    });

    it.each([
      ['a wildcard beside loopback', '127.0.0.1,0.0.0.0'],
      ['an entry that is not an IP', '127.0.0.1,not-an-ip'],
    ])('a standalone node still refuses %s, which is what makes the cases above meaningful', async (_label, hosts) => {
      process.env.DROP_API_HOST = hosts;
      const platform = makePlatform({ isolation: 'none', enableApi: true });
      jest.spyOn(platform as unknown as Internals, 'ensureDirectories').mockRejectedValue(new Error('reached ensureDirectories'));
      await expect(platform.start()).rejects.toThrow(/DROP_API_HOST/);
    });

    it('boots a worker whose only loopback entry is ::1: 127.0.0.1 is added, with one info line saying so', async () => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = '::1,10.99.0.2';
      const { infos } = await startUntilDirectories(makePlatform({ isolation: 'none', enableApi: true }));
      expect(infos.filter(i => /always listens on 127\.0\.0\.1/.test(i))).toHaveLength(1);
    });

    it('says nothing about 127.0.0.1 when the worker listed it, nor for a standalone node', async () => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      const listed = await startUntilDirectories(makePlatform({ isolation: 'none', enableApi: true }));
      expect(listed.infos.filter(i => /always listens on 127\.0\.0\.1/.test(i))).toHaveLength(0);

      delete process.env.DROP_ROLE;
      const standalone = await startUntilDirectories(makePlatform({ isolation: 'none', enableApi: true }));
      expect(standalone.infos.filter(i => /always listens on 127\.0\.0\.1/.test(i))).toHaveLength(0);
    });

    it('warns once, naming the DROP_API_URL consequence, when a wildcard is narrowed', async () => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = '127.0.0.1,0.0.0.0';
      const { warns } = await startUntilDirectories(makePlatform({ isolation: 'none', enableApi: true, apiPort: 3456 }));
      const narrowing = warns.filter(w => /listens on 127\.0\.0\.1 only/.test(w));
      expect(narrowing).toHaveLength(1);
      expect(narrowing[0]).toMatch(/DROP_API_URL \(drop-host:3456\) will not answer/);
    });

    it('warns when DROP_API_HOST is unset too (the default is a wildcard)', async () => {
      process.env.DROP_ROLE = 'worker';
      delete process.env.DROP_API_HOST;
      const { warns } = await startUntilDirectories(makePlatform({ isolation: 'none', enableApi: true }));
      expect(warns.filter(w => /listens on 127\.0\.0\.1 only/.test(w))).toHaveLength(1);
    });

    it('does not warn when nothing was narrowed, nor on a standalone node', async () => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      const worker = await startUntilDirectories(makePlatform({ isolation: 'none', enableApi: true }));
      expect(worker.warns.filter(w => /DROP_API_URL/.test(w))).toHaveLength(0);

      delete process.env.DROP_ROLE;
      delete process.env.DROP_API_HOST;
      const standalone = await startUntilDirectories(makePlatform({ isolation: 'none', enableApi: true }));
      expect(standalone.warns.filter(w => /DROP_API_URL/.test(w))).toHaveLength(0);
    });
  });

  describe('listener split handed to the API server', () => {
    it('a worker passes loopback as loopbackHosts and the rest as a gated private listener', async () => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      const { listen } = await serverConfigFor(makePlatform());

      expect(listen.role).toBe('worker');
      expect(listen.loopbackHosts).toEqual(['127.0.0.1']);
      expect(listen.privateListener.hosts).toEqual(['10.99.0.2']);
      expect(typeof listen.privateListener.gate).toBe('function');
      expect(typeof listen.privateListener.acceptPeer).toBe('function');
      expect(typeof listen.privateListener.log).toBe('function');
      expect('hosts' in listen).toBe(false);
    });

    it('a worker keeps every loopback entry fatal, 127.0.0.1 first, including ::1', async () => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = '::1,127.0.0.1,10.99.0.2';
      const { listen } = await serverConfigFor(makePlatform());

      expect(listen.loopbackHosts).toEqual(['127.0.0.1', '::1']);
      expect(listen.privateListener.hosts).toEqual(['10.99.0.2']);
    });

    it('a worker listing only ::1 gets 127.0.0.1 added to its fatal hosts', async () => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = '::1,10.99.0.2';
      const { listen } = await serverConfigFor(makePlatform());

      expect(listen.loopbackHosts).toEqual(['127.0.0.1', '::1']);
      expect(listen.privateListener.hosts).toEqual(['10.99.0.2']);
    });

    it('a worker with no loopback entry falls back to 127.0.0.1 for its fatal host', async () => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = '10.99.0.2';
      const { listen } = await serverConfigFor(makePlatform());

      expect(listen.loopbackHosts).toEqual(['127.0.0.1']);
      expect(listen.privateListener.hosts).toEqual(['10.99.0.2']);
    });

    it('a worker on the default bind never gets the wildcard anywhere, and its gate says why without quoting it', async () => {
      process.env.DROP_ROLE = 'worker';
      delete process.env.DROP_API_HOST;
      const { listen } = await serverConfigFor(makePlatform());

      expect(listen.loopbackHosts).toEqual(['127.0.0.1']);
      expect(listen.privateListener.hosts).toEqual([]);
      const violations: string[] = listen.privateListener.gate();
      const text = violations.join('\n');
      expect(text).toMatch(/DROP_API_HOST is unset, which listens on every interface/);
      expect(text).not.toMatch(/0\.0\.0\.0/);
    });

    it('a wildcard the operator wrote is reported as theirs, and still never bound', async () => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = '127.0.0.1,0.0.0.0,10.99.0.2';
      const { listen } = await serverConfigFor(makePlatform());

      expect(listen.loopbackHosts).toEqual(['127.0.0.1']);
      expect(listen.privateListener.hosts).toEqual(['10.99.0.2']);
      expect(listen.privateListener.gate().join('\n')).toMatch(/lists a wildcard address/);
    });

    it('an explicit apiHosts is never treated as the default, even when the env is unset', async () => {
      process.env.DROP_ROLE = 'worker';
      delete process.env.DROP_API_HOST;
      const { listen } = await serverConfigFor(makePlatform({ apiHosts: ['0.0.0.0'] }));
      expect(listen.privateListener.gate().join('\n')).toMatch(/lists a wildcard address/);
    });

    it('standalone passes the whole list as hosts, and no private listener config', async () => {
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      const { listen } = await serverConfigFor(makePlatform());

      expect(listen).toEqual({ role: 'standalone', hosts: ['127.0.0.1', '10.99.0.2'] });
    });

    it('an unknown DROP_ROLE is handed over as a worker whose gate reports it', async () => {
      process.env.DROP_ROLE = 'wroker';
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      const { listen } = await serverConfigFor(makePlatform());

      expect(listen.role).toBe('worker');
      expect(listen.privateListener.hosts).toEqual(['10.99.0.2']);
      expect(listen.privateListener.gate().join('\n')).toMatch(/DROP_ROLE='wroker'/);
    });
  });

  describe('the API server is told to evaluate only after the ops are wired', () => {
    it('calls reevaluate() after setPlatformOps, and after start()', async () => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      resetPlatformOps();
      let opsWhenEvaluated: ReturnType<typeof getPlatformOps> = null;
      mockServer.reevaluate.mockImplementationOnce(async () => {
        opsWhenEvaluated = getPlatformOps();
      });
      await serverConfigFor(makePlatform());

      expect(mockServer.reevaluate).toHaveBeenCalledTimes(1);
      expect(opsWhenEvaluated).not.toBeNull();
      expect(mockServer.start.mock.invocationCallOrder[0]).toBeLessThan(mockServer.reevaluate.mock.invocationCallOrder[0]);
    });
  });

  describe('workerViolations', () => {
    it('reads live config and the interfaces on this machine', () => {
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      stubInterfaces({ lo: entry('127.0.0.1', '127.0.0.1/8') });
      const platform = makePlatform({ role: 'worker', isolation: 'none', allowSignup: false });
      const violations = (platform as unknown as Internals).workerViolations();

      // No 10.99.0.2 on wg0 here, and the platform is not on docker or auth.
      const text = violations.join('\n');
      expect(text).toMatch(/isolation: docker/);
      expect(text).toMatch(/authentication/);
      expect(text).toMatch(/'10\.99\.0\.2' is not assigned to interface 'wg0'/);
    });

    it('is empty for an n2-shaped worker', () => {
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      stubInterfaces();
      const platform = makePlatform({ role: 'worker', isolation: 'docker', enableApiAuth: true, allowSignup: false });
      expect((platform as unknown as Internals).workerViolations()).toEqual([]);
    });

    it('flags allowSignup, and only that, on an otherwise valid worker', () => {
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      stubInterfaces();
      const platform = makePlatform({ role: 'worker', isolation: 'docker', enableApiAuth: true, allowSignup: true });
      const violations = (platform as unknown as Internals).workerViolations();
      expect(violations).toHaveLength(1);
      expect(violations[0]).toMatch(/signup/);
    });

    it('flags a mesh on drop-net even while no drop-net bridge is visible', () => {
      process.env.DROP_API_HOST = '127.0.0.1,10.83.0.2';
      stubInterfaces({ lo: entry('127.0.0.1', '127.0.0.1/8'), wg0: entry('10.83.0.2', '10.83.0.2/24') });
      const platform = makePlatform({ role: 'worker', isolation: 'docker', enableApiAuth: true, allowSignup: false });
      const violations = (platform as unknown as Internals).workerViolations();
      expect(violations).toHaveLength(1);
      expect(violations[0]).toMatch(/a range docker hands to containers/);
    });

    it('uses DROP_NODE_INTERFACE', () => {
      process.env.DROP_NODE_INTERFACE = 'tun7';
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      stubInterfaces();
      const platform = makePlatform({ role: 'worker' });
      const text = (platform as unknown as Internals).workerViolations().join('\n');
      expect(text).toMatch(/'10\.99\.0\.2' is not assigned to interface 'tun7'/);
    });
  });

  describe('acceptPeer handed to the API server', () => {
    /** The gate and acceptPeer of a worker whose environment is otherwise clean. */
    async function doorFor(
      env: { hosts?: string; iface?: string } = {},
      overrides?: Partial<PlatformConfig>
    ): Promise<{ gate: () => string[]; acceptPeer: (remote: string | undefined) => boolean }> {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = env.hosts ?? '127.0.0.1,10.99.0.2';
      if (env.iface) process.env.DROP_NODE_INTERFACE = env.iface;
      const { listen } = await serverConfigFor(makePlatform({ isolation: 'docker', enableApiAuth: true, ...overrides }));
      return listen.privateListener;
    }

    it('refuses everyone until a gate pass has cached the peer set', async () => {
      stubInterfaces();
      const { acceptPeer } = await doorFor();
      expect(acceptPeer('10.99.0.1')).toBe(false);
    });

    it('accepts a peer inside the subnet of an address on the node interface, after a clean gate pass', async () => {
      stubInterfaces();
      const { gate, acceptPeer } = await doorFor();
      expect(gate()).toEqual([]);
      expect(acceptPeer('10.99.0.1')).toBe(true);
      expect(acceptPeer('10.99.0.254')).toBe(true);
      expect(acceptPeer('fd99::7')).toBe(true);
    });

    it('refuses a peer outside it, including a tenant container on drop-net', async () => {
      stubInterfaces();
      const { gate, acceptPeer } = await doorFor();
      gate();
      expect(acceptPeer('10.99.1.1')).toBe(false);
      expect(acceptPeer('172.17.0.9')).toBe(false);
      expect(acceptPeer('203.0.113.7')).toBe(false);
      expect(acceptPeer('fd98::1')).toBe(false);
    });

    it('strips ::ffff:, and refuses an undefined, unparseable or zone-id address', async () => {
      stubInterfaces();
      const { gate, acceptPeer } = await doorFor();
      gate();
      expect(acceptPeer('::ffff:10.99.0.1')).toBe(true);
      expect(acceptPeer('::ffff:172.17.0.9')).toBe(false);
      expect(acceptPeer(undefined)).toBe(false);
      expect(acceptPeer('')).toBe(false);
      expect(acceptPeer('garbage')).toBe(false);
      expect(acceptPeer('10.99.0.1%wg0')).toBe(false);
    });

    it('does not read the interfaces per connection: it follows the last gate pass', async () => {
      stubInterfaces({ lo: entry('127.0.0.1', '127.0.0.1/8') });
      const { gate, acceptPeer } = await doorFor();
      expect(gate().join('\n')).toMatch(/not assigned to interface 'wg0'/);
      expect(acceptPeer('10.99.0.1')).toBe(false);

      // The tunnel comes up. Until the next pass nothing changes, and no connection reads getifaddrs.
      const networkInterfaces = stubInterfaces();
      networkInterfaces.mockClear();
      expect(acceptPeer('10.99.0.1')).toBe(false);
      expect(networkInterfaces).not.toHaveBeenCalled();

      expect(gate()).toEqual([]);
      expect(acceptPeer('10.99.0.1')).toBe(true);
      expect(networkInterfaces).toHaveBeenCalledTimes(1);
      acceptPeer('10.99.0.2');
      acceptPeer('10.99.0.3');
      expect(networkInterfaces).toHaveBeenCalledTimes(1);
    });

    it('drops the cached set the moment a pass finds a violation', async () => {
      stubInterfaces();
      const { gate, acceptPeer } = await doorFor();
      expect(gate()).toEqual([]);
      expect(acceptPeer('10.99.0.1')).toBe(true);

      stubInterfaces({ lo: entry('127.0.0.1', '127.0.0.1/8') });
      expect(gate()).not.toEqual([]);
      expect(acceptPeer('10.99.0.1')).toBe(false);
    });

    it('caches no set while the environment has a violation (not docker)', async () => {
      stubInterfaces();
      const { gate, acceptPeer } = await doorFor({}, { isolation: 'none' });
      expect(gate().join('\n')).toMatch(/isolation: docker/);
      expect(acceptPeer('10.99.0.1')).toBe(false);
    });

    it('skips a link-local subnet on the node interface: its neighbour is not a tunnel peer', async () => {
      stubInterfaces({
        wg0: [...entry('10.99.0.2', '10.99.0.2/24')!, ...entry('fe80::2', 'fe80::2/64', 'IPv6')!],
      });
      const { gate, acceptPeer } = await doorFor();
      expect(gate()).toEqual([]);
      expect(acceptPeer('10.99.0.1')).toBe(true);
      expect(acceptPeer('fe80::9')).toBe(false);
    });

    it('follows DROP_NODE_INTERFACE', async () => {
      stubInterfaces({ tun7: entry('10.50.0.2', '10.50.0.2/24') });
      const { gate, acceptPeer } = await doorFor({ hosts: '127.0.0.1,10.50.0.2', iface: 'tun7' });
      expect(gate()).toEqual([]);
      expect(acceptPeer('10.50.0.9')).toBe(true);
      expect(acceptPeer('10.99.0.1')).toBe(false);
    });

    it('flags an overlap with another interface as a violation (and so caches no set)', async () => {
      stubInterfaces({
        wg0: entry('10.99.0.2', '10.99.0.2/8'),
        'br-drop': entry('10.83.0.1', '10.83.0.1/24'),
      });
      const { gate, acceptPeer } = await doorFor();
      expect(gate().join('\n')).toMatch(/overlaps 'br-drop'/);
      expect(acceptPeer('10.99.0.1')).toBe(false);
    });
  });

  describe('nodeStatus on the platform-ops seam', () => {
    it('reports the role and the API server private listener status', async () => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      await serverConfigFor(makePlatform());

      expect(getPlatformOps()!.nodeStatus()).toEqual({
        role: 'worker',
        roleKnown: true,
        privateListener: {
          state: 'open',
          addresses: ['10.99.0.2'],
          configured: ['10.99.0.2'],
          violations: [],
          bindErrors: [],
          refused: { requests: 0, connections: 0 },
        },
      });
    });

    it('reports n/a for a standalone node', async () => {
      mockServer.getPrivateListenerStatus.mockReturnValueOnce({
        state: 'n/a',
        addresses: [],
        configured: [],
        violations: [],
        bindErrors: [],
        refused: { requests: 0, connections: 0 },
      });
      await serverConfigFor(makePlatform());

      expect(getPlatformOps()!.nodeStatus()).toEqual({
        role: 'standalone',
        roleKnown: true,
        privateListener: {
          state: 'n/a',
          addresses: [],
          configured: [],
          violations: [],
          bindErrors: [],
          refused: { requests: 0, connections: 0 },
        },
      });
    });
  });

  afterAll(() => {
    resetPlatformOps();
  });
});
