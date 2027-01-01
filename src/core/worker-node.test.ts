/**
 * WorkerNode (multi-node M1): the node's identity and host split, the gate
 * verdict, the status it reports and what `start()` logs about it. The listener
 * that acts on the verdict is covered in `src/api/private-listener.test.ts`.
 */
import type { PrivateListenerStatus } from '../api/private-listener';
import type { ApiListenConfig } from '../api/server';
import { subnetSetHas } from '../utils/ip-address';
import type { AppConfig } from '../managers/app/app-config';
import { ORDINARY_APPS, appConfig } from './__testutils__/app-configs';
import { N2_INTERFACES, WG_INTERFACES, iface } from './__testutils__/network-interfaces';
import type { InterfaceMap } from './node-interface';
import { WorkerNode, type AppConfigReader, type WorkerNodeOverrides, type WorkerNodeSettings } from './worker-node';

// Spy on the module WorkerNode calls through, not an ES namespace copy of it.
const realOs: typeof import('os') = require('os');

type WorkerListen = Extract<ApiListenConfig, { role: 'worker' }>;

const WORKER_ENV = { DROP_ROLE: 'worker' };
const HOSTS = ['127.0.0.1', '10.99.0.2'];

function settings(overrides?: Partial<WorkerNodeSettings>): WorkerNodeSettings {
  return { apiHosts: HOSTS, apiPort: 3000, isolation: 'docker', enableApiAuth: true, allowSignup: false, ...overrides };
}

/** A reader of these loaded apps, with every file readable. */
const loaded =
  (configs: () => readonly AppConfig[]): AppConfigReader =>
  () => ({ configs: configs(), unreadableFiles: [] });
const noApps: AppConfigReader = loaded(() => []);

function node(
  env: NodeJS.ProcessEnv = WORKER_ENV,
  overrideSettings?: Partial<WorkerNodeSettings>,
  overrides: WorkerNodeOverrides = {},
  readConfigs: AppConfigReader = noApps
): WorkerNode {
  return new WorkerNode(settings(overrideSettings), overrides, env, readConfigs);
}

/** A node that reads its app configs from `readConfigs`. */
const nodeReading = (readConfigs: AppConfigReader, env: NodeJS.ProcessEnv = WORKER_ENV): WorkerNode =>
  node(env, undefined, {}, readConfigs);

function workerListen(worker: WorkerNode): WorkerListen {
  const listen = worker.listenConfig();
  if (listen.role !== 'worker') throw new Error('expected a worker listen config');
  return listen;
}

function stubInterfaces(interfaces: InterfaceMap = WG_INTERFACES): jest.SpyInstance {
  return jest.spyOn(realOs, 'networkInterfaces').mockReturnValue(interfaces);
}

const roleOf = (worker: WorkerNode): { role: string; roleKnown: boolean } => {
  const { role, roleKnown } = worker.status();
  return { role, roleKnown };
};

beforeEach(() => {
  stubInterfaces();
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('role resolution', () => {
  it('is standalone when DROP_ROLE is unset', () => {
    expect(roleOf(node({}))).toEqual({ role: 'standalone', roleKnown: true });
  });

  it('reads DROP_ROLE once, at construction: a later change of the env does not move the node', () => {
    const env: NodeJS.ProcessEnv = {};
    const built = node(env);
    env.DROP_ROLE = 'worker';
    expect(roleOf(built)).toEqual({ role: 'standalone', roleKnown: true });
  });

  it.each(['worker', 'Worker', 'WORKER', ' worker '])('reads %j as a known worker', raw => {
    expect(roleOf(node({ DROP_ROLE: raw }))).toEqual({ role: 'worker', roleKnown: true });
  });

  it('reads DROP_ROLE=standalone as a known standalone node', () => {
    const built = node({ DROP_ROLE: 'standalone' });
    expect(roleOf(built)).toEqual({ role: 'standalone', roleKnown: true });
  });

  it('runs an unknown DROP_ROLE as a worker, flagged unknown, without throwing', () => {
    let built: WorkerNode | undefined;
    expect(() => (built = node({ DROP_ROLE: 'wroker' }))).not.toThrow();
    expect(roleOf(built!)).toEqual({ role: 'worker', roleKnown: false });
    expect(built!.violations().join('\n')).toMatch(/DROP_ROLE='wroker'/);
  });
});

describe('listenConfig', () => {
  it('a worker keeps every loopback entry fatal, 127.0.0.1 first, and hands the rest to the private listener', () => {
    const built = node(WORKER_ENV, { apiHosts: ['::1', '127.0.0.1', '10.99.0.2'] });
    const listen = workerListen(built);

    expect(listen.loopbackHosts).toEqual(['127.0.0.1', '::1']);
    expect(listen.privateListener.hosts).toEqual(['10.99.0.2']);
    expect(built.hosts.fatal).toEqual(['127.0.0.1', '::1']);
  });

  it('reports the sink it was given to the private listener, and wires its gate', () => {
    const log = jest.fn();
    const listen = node().listenConfig(log);
    if (listen.role !== 'worker') throw new Error('expected a worker listen config');

    expect(listen.privateListener.log).toBe(log);
    expect(listen.privateListener.gate().violations).toEqual([]);
  });

  it('a standalone node binds the whole list, with no private listener', () => {
    expect(node({}).listenConfig()).toEqual({ role: 'standalone', hosts: HOSTS });
  });
});

describe('gate', () => {
  const admits = (worker: WorkerNode): ((remote: string | undefined) => boolean) => {
    const { peers } = worker.gate();
    return remote => subnetSetHas(peers, remote);
  };

  it('passes an n2-shaped worker', () => {
    stubInterfaces(N2_INTERFACES);
    expect(node().gate().violations).toEqual([]);
  });

  it('takes one interface snapshot per pass, for the checks and the peers together', () => {
    const networkInterfaces = stubInterfaces();
    networkInterfaces.mockClear();
    const { violations, peers } = node().gate();

    expect(violations).toEqual([]);
    expect(subnetSetHas(peers, '10.99.0.1')).toBe(true);
    expect(networkInterfaces).toHaveBeenCalledTimes(1);
  });

  it('reads the live settings on every pass', () => {
    const live = settings();
    const built = new WorkerNode(live, {}, WORKER_ENV, noApps);
    expect(built.gate().violations).toEqual([]);
    live.allowSignup = true;
    expect(built.gate().violations.join('\n')).toMatch(/signup/);
  });

  it('lists every environment violation of this node', () => {
    stubInterfaces({ lo: [iface('127.0.0.1', 'IPv4', { cidr: '127.0.0.1/8' })] });
    const text = node(WORKER_ENV, { isolation: 'none', enableApiAuth: false }).gate().violations.join('\n');

    expect(text).toMatch(/isolation: docker/);
    expect(text).toMatch(/authentication/);
    expect(text).toMatch(/'10\.99\.0\.2' is not assigned to interface 'wg0'/);
  });

  it('flags allowSignup, and only that, on an otherwise valid worker', () => {
    const violations = node(WORKER_ENV, { allowSignup: true }).gate().violations;
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/signup/);
  });

  it('flags a mesh on drop-net even while no drop-net bridge is visible', () => {
    stubInterfaces({ wg0: [iface('10.83.0.2')] });
    const violations = node(WORKER_ENV, { apiHosts: ['127.0.0.1', '10.83.0.2'] }).gate().violations;
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/a range docker hands to containers/);
  });

  it('follows DROP_NODE_INTERFACE', () => {
    const env = { DROP_ROLE: 'worker', DROP_NODE_INTERFACE: 'tun7' };
    expect(node(env).gate().violations.join('\n')).toMatch(/'10\.99\.0\.2' is not assigned to interface 'tun7'/);

    stubInterfaces({ tun7: [iface('10.50.0.2')] });
    const peer = admits(node(env, { apiHosts: ['127.0.0.1', '10.50.0.2'] }));
    expect(peer('10.50.0.9')).toBe(true);
    expect(peer('10.99.0.1')).toBe(false);
  });

  it.each([
    ['blank', ''],
    ['padded', ' wg0 '],
  ])('takes a %s DROP_NODE_INTERFACE as wg0', (_label, value) => {
    expect(node({ DROP_ROLE: 'worker', DROP_NODE_INTERFACE: value }).gate().violations).toEqual([]);
  });

  it('says a defaulted wildcard is the default, without quoting it', () => {
    const built = node(WORKER_ENV, { apiHosts: ['0.0.0.0'] });
    expect(workerListen(built).privateListener.hosts).toEqual([]);

    const text = built.gate().violations.join('\n');
    expect(text).toMatch(/DROP_API_HOST is unset, which listens on every interface/);
    expect(text).not.toMatch(/0\.0\.0\.0/);
  });

  it.each([
    ['the env names it', { DROP_ROLE: 'worker', DROP_API_HOST: '0.0.0.0' }, {}],
    ['it was passed explicitly', WORKER_ENV, { apiHosts: ['0.0.0.0'] }],
  ])('reports a wildcard as the operator’s own when %s', (_label, env, overrides) => {
    const built = node(env, { apiHosts: ['0.0.0.0'] }, overrides);
    expect(built.gate().violations.join('\n')).toMatch(/lists a wildcard address/);
  });

  describe('the peers it admits', () => {
    it('admits a peer inside a subnet of the node interface, and no other', () => {
      const peer = admits(node());
      expect(peer('10.99.0.1')).toBe(true);
      expect(peer('10.99.0.254')).toBe(true);
      expect(peer('fd99::7')).toBe(true);
      expect(peer('10.99.1.1')).toBe(false);
      expect(peer('172.17.0.9')).toBe(false);
      expect(peer('203.0.113.7')).toBe(false);
      expect(peer('fd98::1')).toBe(false);
    });

    it('strips ::ffff:, and refuses an undefined, unparseable or zone-id address', () => {
      const peer = admits(node());
      expect(peer('::ffff:10.99.0.1')).toBe(true);
      expect(peer('::ffff:172.17.0.9')).toBe(false);
      expect(peer(undefined)).toBe(false);
      expect(peer('')).toBe(false);
      expect(peer('garbage')).toBe(false);
      expect(peer('10.99.0.1%wg0')).toBe(false);
    });

    it('admits nobody while the environment has a violation', () => {
      const { violations, peers } = node(WORKER_ENV, { isolation: 'none' }).gate();
      expect(violations.join('\n')).toMatch(/isolation: docker/);
      expect(peers.cidrs).toEqual([]);
      expect(subnetSetHas(peers, '10.99.0.1')).toBe(false);
    });

    it('skips a link-local subnet on the node interface: its neighbour is not a tunnel peer', () => {
      stubInterfaces({ wg0: [iface('10.99.0.2'), iface('fe80::2', 'IPv6')] });
      expect(node().gate().violations).toEqual([]);
      const peer = admits(node());
      expect(peer('10.99.0.1')).toBe(true);
      expect(peer('fe80::9')).toBe(false);
    });

    it('admits nobody when the node subnet overlaps another interface', () => {
      stubInterfaces({
        wg0: [iface('10.99.0.2', 'IPv4', { cidr: '10.99.0.2/8' })],
        'br-drop': [iface('10.83.0.1')],
      });
      const { violations, peers } = node().gate();
      expect(violations.join('\n')).toMatch(/overlaps 'br-drop'/);
      expect(peers.cidrs).toEqual([]);
    });
  });
});

describe('what the apps use (state checks)', () => {
  const GATED = appConfig('shop', { access: { mode: 'drop-users', allow: [] } });
  const NOT_LOADED = /^App configs are not loaded/;

  it('passes an ordinary worker: docker, plain apps, a database, no access rules', () => {
    stubInterfaces(N2_INTERFACES);
    const { violations, peers } = nodeReading(loaded(() => ORDINARY_APPS)).gate();
    expect(violations).toEqual([]);
    expect(subnetSetHas(peers, '10.99.0.1')).toBe(true);
  });

  it('keeps the door shut, admitting nobody, over one app that uses a feature', () => {
    const { violations, peers } = nodeReading(loaded(() => [...ORDINARY_APPS, GATED])).gate();
    expect(violations).toEqual([expect.stringMatching(/App 'shop': Access rules/)]);
    expect(peers.cidrs).toEqual([]);
  });

  it('lists the environment and the state violations together', () => {
    const violations = node(WORKER_ENV, { allowSignup: true }, {}, loaded(() => [GATED])).gate().violations;
    expect(violations).toHaveLength(2);
    expect(violations[0]).toMatch(/signup/);
    expect(violations[1]).toMatch(/App 'shop'/);
  });

  it('reads the configs again on every pass, for the gate and for status', () => {
    let configs: AppConfig[] = [];
    const built = nodeReading(loaded(() => configs));
    expect(built.gate().violations).toEqual([]);

    configs = [GATED];
    expect(built.gate().violations).toHaveLength(1);
    expect(built.status().privateListener.violations).toHaveLength(1);

    configs = [];
    expect(built.gate().violations).toEqual([]);
  });

  it('keeps the door shut over a config file that could not be loaded, with no app affected', () => {
    const { violations, peers } = nodeReading(() => ({ configs: [], unreadableFiles: ['shop.yaml.unreadable-1'] })).gate();
    expect(violations).toEqual([expect.stringMatching(/shop\.yaml\.unreadable-1 could not be loaded/)]);
    expect(peers.cidrs).toEqual([]);
  });

  it('counts configs that are not loaded as a violation, not as an empty list', () => {
    const built = nodeReading(() => null);
    const { violations, peers } = built.gate();
    expect(violations).toEqual([expect.stringMatching(NOT_LOADED)]);
    expect(peers.cidrs).toEqual([]);
    expect(built.violations()).toEqual([expect.stringMatching(NOT_LOADED)]);
  });

  it('fails closed when the configs cannot be read', () => {
    const { violations, peers } = nodeReading(() => {
      throw new Error('boom');
    }).gate();
    expect(violations).toEqual(['Worker checks could not run: boom']);
    expect(peers.cidrs).toEqual([]);
  });

  it('never reads them on a standalone node', () => {
    const readConfigs = jest.fn(loaded(() => [GATED]));
    const built = nodeReading(readConfigs, {});
    built.listenConfig();
    expect(built.violations()).toEqual([]);
    expect(built.status().privateListener.violations).toEqual([]);
    built.bootNotices(true);
    expect(readConfigs).not.toHaveBeenCalled();
  });

  it('says whether it is a worker, an unknown role included', () => {
    expect(node({}).isWorker).toBe(false);
    expect(node().isWorker).toBe(true);
    expect(node({ DROP_ROLE: 'wroker' }).isWorker).toBe(true);
  });
});

describe('violations (for status reads)', () => {
  it('is what the gate would report now', () => {
    const built = node(WORKER_ENV, { allowSignup: true });
    expect(built.violations()).toEqual(built.gate().violations);
  });

  it('is empty for a standalone node, without reading the interfaces', () => {
    const networkInterfaces = stubInterfaces();
    networkInterfaces.mockClear();
    expect(node({}, { isolation: 'none' }).violations()).toEqual([]);
    expect(networkInterfaces).not.toHaveBeenCalled();
  });

  it('reports, not throws, when the checks cannot run, and the gate admits nobody', () => {
    stubInterfaces().mockImplementation(() => {
      throw new Error('getifaddrs failed');
    });
    expect(node().violations()).toEqual(['Worker checks could not run: getifaddrs failed']);
    const { violations, peers } = node().gate();
    expect(violations).toEqual(['Worker checks could not run: getifaddrs failed']);
    expect(peers.cidrs).toEqual([]);
  });

  it('writes nothing: a verdict already handed out is not touched', () => {
    const built = node();
    const verdict = built.gate();
    stubInterfaces({});
    expect(built.violations()).not.toEqual([]);
    expect(verdict.violations).toEqual([]);
    expect(subnetSetHas(verdict.peers, '10.99.0.1')).toBe(true);
  });
});

describe('status', () => {
  const OPEN: PrivateListenerStatus = {
    state: 'partial',
    addresses: ['10.99.0.2'],
    lastCheck: { violations: [] },
    bindErrors: [{ address: '10.99.0.3', error: 'listen EADDRNOTAVAIL' }],
  };

  it('combines the listener status with the refusal counts of each door', () => {
    expect(node().status(OPEN, { private: { requests: 3, connections: 1 } })).toEqual({
      role: 'worker',
      roleKnown: true,
      privateListener: {
        state: 'partial',
        configured: ['10.99.0.2'],
        addresses: ['10.99.0.2'],
        violations: [],
        lastCheck: { violations: [] },
        bindErrors: [{ address: '10.99.0.3', error: 'listen EADDRNOTAVAIL' }],
      },
      refused: { private: { requests: 3, connections: 1 } },
    });
  });

  it('lists the violations of now, not those of the listener’s last pass', () => {
    const stale: PrivateListenerStatus = { ...OPEN, state: 'closed', lastCheck: { violations: ['wg0 was down'] } };
    expect(node().status(stale).privateListener.violations).toEqual([]);
    expect(node(WORKER_ENV, { allowSignup: true }).status(OPEN).privateListener.violations.join()).toMatch(/signup/);
  });

  it('reports what the last pass acted on, even once the cause has cleared', () => {
    const lastCheck = { violations: ['wg0 was down', 'and more'] };
    expect(node().status({ ...OPEN, state: 'closed', lastCheck }).privateListener).toMatchObject({
      violations: [],
      lastCheck,
    });
  });

  it('has no last check before the listener has run a pass', () => {
    expect(node().status().privateListener.lastCheck).toBeNull();
    expect(node().status({ ...OPEN, state: 'closed', lastCheck: null }).privateListener.lastCheck).toBeNull();
  });

  it('is closed, not n/a, for a worker whose API server has not started', () => {
    expect(node().status()).toMatchObject({
      privateListener: { state: 'closed', configured: ['10.99.0.2'], addresses: [], bindErrors: [] },
      refused: {},
    });
  });

  it('is n/a for a standalone node', () => {
    expect(node({}).status(null, {})).toEqual({
      role: 'standalone',
      roleKnown: true,
      privateListener: {
        state: 'n/a',
        configured: [],
        addresses: [],
        violations: [],
        lastCheck: null,
        bindErrors: [],
      },
      refused: {},
    });
  });
});

describe('bootNotices', () => {
  const texts = (worker: WorkerNode, level: string, enableApi = true): string[] =>
    worker
      .bootNotices(enableApi)
      .filter(n => n.level === level)
      .map(n => n.message);

  it('names a known role at info, and nothing else for a standalone node', () => {
    expect(node({}).bootNotices(true)).toEqual([{ level: 'info', message: 'Node role: standalone' }]);
    expect(node().bootNotices(true)).toEqual([{ level: 'info', message: 'Node role: worker' }]);
  });

  it('logs an unknown role at error, in the words the violation list uses', () => {
    const built = node({ DROP_ROLE: 'wroker' });
    const [message] = texts(built, 'error');
    expect(message).toMatch(/DROP_ROLE='wroker' is not 'standalone' or 'worker'/);
    expect(built.violations()).toContain(message);
  });

  it('says once that 127.0.0.1 was added', () => {
    const built = node(WORKER_ENV, { apiHosts: ['::1', '10.99.0.2'] });
    expect(texts(built, 'info').filter(m => /always listens on 127\.0\.0\.1/.test(m))).toHaveLength(1);
    expect(texts(built, 'info', false)).toEqual(['Node role: worker']);
  });

  it('warns that a narrowed wildcard breaks DROP_API_URL, only when the API runs', () => {
    const built = node(WORKER_ENV, { apiHosts: ['127.0.0.1', '0.0.0.0'], apiPort: 3456 });
    expect(texts(built, 'warn')).toHaveLength(1);
    expect(texts(built, 'warn')[0]).toMatch(/listens on 127\.0\.0\.1 only.*DROP_API_URL \(drop-host:3456\) will not answer/);
    expect(texts(built, 'warn', false)).toEqual([]);
  });
});
