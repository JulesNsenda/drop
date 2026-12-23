/**
 * Multi-node M1: the platform builds its `WorkerNode` at construction, logs its
 * notices in `start()`, and hands the API server the right listener split. The
 * node's own behaviour is in `worker-node.test.ts`. Same hand-off pattern as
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

// `WorkerNode` reads `os.networkInterfaces()` at call time through the real
// module, so spying on the module itself (not an ES namespace copy) reaches it.
const realOs: typeof import('os') = require('os');

const mockServer = {
  initialize: jest.fn().mockResolvedValue(undefined),
  start: jest.fn().mockResolvedValue(undefined),
  stop: jest.fn().mockResolvedValue(undefined),
  reevaluate: jest.fn().mockResolvedValue(undefined),
  getPrivateListenerStatus: jest.fn((): object | null => ({
    state: 'open',
    addresses: ['10.99.0.2'],
    lastCheck: { violations: [] },
    bindErrors: [],
  })),
  getRefusalCounts: jest.fn((): object => ({ private: { requests: 0, connections: 0 } })),
};

jest.mock('../api', () => ({
  createApiServer: jest.fn(() => mockServer),
  ApiServer: jest.fn(),
}));

import { createApiServer } from '../api';
import { WG_INTERFACES } from './__testutils__/network-interfaces';
import { eventBus } from './event-bus';
import { createPlatform, DropPlatform, PlatformConfig } from './platform';
import { getPlatformOps, resetPlatformOps } from '../api/platform-ops';

interface Internals {
  revokeSuspendedKeys: () => Promise<void>;
  startApiServer: () => Promise<void>;
  ensureDirectories: () => Promise<void>;
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
}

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

  function stubInterfaces(): jest.SpyInstance {
    return jest.spyOn(realOs, 'networkInterfaces').mockReturnValue(WG_INTERFACES);
  }

  /** Run the private startApiServer with the one side effect it needs stubbed. */
  async function serverConfigFor(platform: DropPlatform): Promise<Record<string, any>> {
    const internals = platform as unknown as Internals;
    jest.spyOn(internals, 'revokeSuspendedKeys').mockResolvedValue(undefined);
    await internals.startApiServer();
    expect(createApiServer).toHaveBeenCalledTimes(1);
    return (createApiServer as jest.Mock).mock.calls[0][0];
  }

  /** Drive `start()` as far as the step after the startup constraints; resolves to what it logged. */
  async function startUntilDirectories(
    platform: DropPlatform
  ): Promise<{ errors: string[]; warns: string[]; infos: string[] }> {
    const internals = platform as unknown as Internals;
    const logged = { errors: [] as string[], warns: [] as string[], infos: [] as string[] };
    for (const [level, lines] of [
      ['error', logged.errors],
      ['warn', logged.warns],
      ['info', logged.infos],
    ] as const) {
      const original = internals.logger[level].bind(internals.logger);
      jest.spyOn(internals.logger, level).mockImplementation((...args: unknown[]) => {
        lines.push(String(args[0]));
        original(...args);
      });
    }
    jest.spyOn(internals, 'ensureDirectories').mockRejectedValue(new Error('reached ensureDirectories'));
    await expect(platform.start()).rejects.toThrow('reached ensureDirectories');
    return logged;
  }

  describe('role at start()', () => {
    it('keeps the role and interface out of the platform config', async () => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_NODE_INTERFACE = 'tun7';
      const seen: Array<Record<string, unknown>> = [];
      const unsubscribe = eventBus.subscribe('platform:starting', ({ config }) => {
        seen.push(config);
      });
      try {
        await startUntilDirectories(makePlatform({ enableApi: false }));
      } finally {
        unsubscribe();
      }

      expect(seen).toHaveLength(1);
      expect(seen[0]).toHaveProperty('apiHosts');
      expect(seen[0]).not.toHaveProperty('role');
      expect(seen[0]).not.toHaveProperty('nodeInterface');
      const platform = makePlatform();
      expect(platform.getConfig()).not.toHaveProperty('role');
      expect(platform.getConfig()).not.toHaveProperty('nodeInterface');
    });

    it('hands DROP_ROLE and DROP_NODE_INTERFACE to the node', async () => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_NODE_INTERFACE = 'tun7';
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      stubInterfaces();
      const { listen } = await serverConfigFor(makePlatform({ isolation: 'docker', enableApiAuth: true }));
      expect(listen.role).toBe('worker');
      expect(listen.privateListener.gate().violations.join('\n')).toMatch(/not assigned to interface 'tun7'/);
    });

    it('logs the role in start(): info for a known one, error for an unknown one', async () => {
      process.env.DROP_ROLE = 'worker';
      const known = await startUntilDirectories(makePlatform({ isolation: 'none', enableApi: false }));
      expect(known.infos).toContain('Node role: worker');

      process.env.DROP_ROLE = 'wroker';
      const unknown = await startUntilDirectories(makePlatform({ isolation: 'none', enableApi: false }));
      expect(unknown.errors.some(e => /DROP_ROLE='wroker' is not 'standalone' or 'worker'/.test(e))).toBe(true);
    });

    it('does not refuse to boot over an unknown DROP_ROLE (assertStartupConstraints has no worker refusal)', async () => {
      process.env.DROP_ROLE = 'wroker';
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      // Every worker check fails here (not docker, auth off, no wg0), yet start()
      // must get past assertStartupConstraints.
      const { errors } = await startUntilDirectories(makePlatform({ isolation: 'none', enableApi: true }));
      expect(errors.some(e => /DROP_ROLE='wroker' is not/.test(e))).toBe(true);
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
      expect(typeof listen.privateListener.log).toBe('function');
      expect('hosts' in listen).toBe(false);
    });

    interface SplitCase {
      title: string;
      /** `DROP_API_HOST`; left out, it is unset. */
      env?: string;
      apiHosts?: string[];
      loopback: string[];
      tunnel: string[];
      /** What the gate's violations must, and must not, say. */
      says?: RegExp;
      never?: RegExp;
    }

    it.each<SplitCase>([
      {
        title: 'keeps every loopback entry fatal, 127.0.0.1 first, including ::1',
        env: '::1,127.0.0.1,10.99.0.2',
        loopback: ['127.0.0.1', '::1'],
        tunnel: ['10.99.0.2'],
      },
      {
        title: 'listing only ::1 gets 127.0.0.1 added to its fatal hosts',
        env: '::1,10.99.0.2',
        loopback: ['127.0.0.1', '::1'],
        tunnel: ['10.99.0.2'],
      },
      {
        title: 'with no loopback entry falls back to 127.0.0.1 for its fatal host',
        env: '10.99.0.2',
        loopback: ['127.0.0.1'],
        tunnel: ['10.99.0.2'],
      },
      {
        title: 'on the default bind never gets the wildcard anywhere, and its gate says why without quoting it',
        loopback: ['127.0.0.1'],
        tunnel: [],
        says: /DROP_API_HOST is unset, which listens on every interface/,
        never: /0\.0\.0\.0/,
      },
      {
        title: 'told a wildcard by the operator reports it as theirs, and still never binds it',
        env: '127.0.0.1,0.0.0.0,10.99.0.2',
        loopback: ['127.0.0.1'],
        tunnel: ['10.99.0.2'],
        says: /lists a wildcard address/,
      },
      {
        title: 'given apiHosts explicitly is never treated as on the default, even with the env unset',
        apiHosts: ['0.0.0.0'],
        loopback: ['127.0.0.1'],
        tunnel: [],
        says: /lists a wildcard address/,
      },
    ])('a worker $title', async ({ env, apiHosts, loopback, tunnel, says, never }) => {
      process.env.DROP_ROLE = 'worker';
      if (env === undefined) delete process.env.DROP_API_HOST;
      else process.env.DROP_API_HOST = env;
      const { listen } = await serverConfigFor(makePlatform(apiHosts && { apiHosts }));

      expect(listen.loopbackHosts).toEqual(loopback);
      expect(listen.privateListener.hosts).toEqual(tunnel);
      const text = listen.privateListener.gate().violations.join('\n');
      if (says) expect(text).toMatch(says);
      if (never) expect(text).not.toMatch(never);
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
      expect(listen.privateListener.gate().violations.join('\n')).toMatch(/DROP_ROLE='wroker'/);
    });
  });

  it('passes the listener’s log lines to the platform logger at their own level', async () => {
    process.env.DROP_ROLE = 'worker';
    process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
    const platform = makePlatform();
    const { listen } = await serverConfigFor(platform);
    const { logger } = platform as unknown as Internals;
    const error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);

    listen.privateListener.log('error', 'still closed');

    expect(error).toHaveBeenCalledWith('still closed', 'API');
    expect(warn).not.toHaveBeenCalled();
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

  describe('nodeStatus on the platform-ops seam', () => {
    it('reports the role, the listener status and the refusal counts of the API server', async () => {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
      stubInterfaces();
      await serverConfigFor(makePlatform({ isolation: 'docker', enableApiAuth: true }));

      expect(getPlatformOps()!.nodeStatus()).toEqual({
        role: 'worker',
        roleKnown: true,
        privateListener: {
          state: 'open',
          addresses: ['10.99.0.2'],
          configured: ['10.99.0.2'],
          violations: [],
          lastCheck: { violations: [] },
          bindErrors: [],
          refused: { private: { requests: 0, connections: 0 } },
        },
      });
    });

    it('reports n/a for a standalone node', async () => {
      mockServer.getPrivateListenerStatus.mockReturnValueOnce(null);
      mockServer.getRefusalCounts.mockReturnValueOnce({});
      await serverConfigFor(makePlatform());

      expect(getPlatformOps()!.nodeStatus()).toEqual({
        role: 'standalone',
        roleKnown: true,
        privateListener: {
          state: 'n/a',
          addresses: [],
          configured: [],
          violations: [],
          lastCheck: null,
          bindErrors: [],
          refused: {},
        },
      });
    });
  });

  afterAll(() => {
    resetPlatformOps();
  });
});
