/**
 * Multi-node M1: the node's listener config, handed to a REAL `ApiServer`, opens
 * the private door on the node interface and keeps out a peer that is not inside
 * its subnet. One case takes the config from a real `DropPlatform`, so the
 * platform's own wiring is shown to fit; `platform.node-role.test.ts` pins what
 * it hands over with `../api` mocked.
 *
 * The state checks are exercised here too, end to end: a write through the real
 * `AppConfigService`, opened as the platform opens it, moves a real door.
 *
 * A worker's private address is a WireGuard address that does not exist on a
 * test machine, so the tunnel is stood in by `127.0.0.2/31` on a stubbed `wg0`
 * (peers 127.0.0.2 and 127.0.0.3). Both are loopback, so a test can connect from
 * a source address inside the subnet (127.0.0.3) and one outside it (127.0.0.1).
 * macOS binds only 127.0.0.1, so there the network tests are reported as
 * skipped, not passed.
 */
import * as net from 'net';
import * as path from 'path';
import * as fs from 'fs/promises';
import type * as OsModule from 'os';

// `WorkerNode` reads `os.networkInterfaces()` through the real module, so spy on that.
const realOs: typeof OsModule = require('os');
// Likewise the health route's `getAppRuntime()`.
const runtimes: typeof import('../managers/runtime') = require('../managers/runtime');

import { ApiServer, type ApiListenConfig } from '../api/server';
import type { AppRuntime } from '../managers/runtime';
import { getAppConfigService, resetAppConfigService } from '../managers/app/app-config';
import { iface } from './__testutils__/network-interfaces';
import { createPlatform } from './platform';
import { WorkerNode, type WorkerNodeSettings } from './worker-node';
import { freePort } from '../utils/__testutils__/free-port';

const itNet = process.platform === 'darwin' ? it.skip : it;

const TUNNEL = '127.0.0.2';

function stubTunnel(): jest.SpyInstance {
  return jest.spyOn(realOs, 'networkInterfaces').mockReturnValue({
    lo: [iface('127.0.0.1', 'IPv4', { cidr: '127.0.0.1/8', internal: true })],
    wg0: [iface(TUNNEL, 'IPv4', { cidr: `${TUNNEL}/31` })],
  });
}

describe('the WorkerNode listener config on a real ApiServer', () => {
  let server: ApiServer | undefined;

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation();
    // `/health` counts the runtime's apps: the real one would open a PM2 connection
    // that nothing here closes, and the suite would not exit.
    jest
      .spyOn(runtimes, 'getAppRuntime')
      .mockReturnValue({ countManaged: async () => 0 } as unknown as AppRuntime);
  });

  afterEach(async () => {
    await server?.stop();
    server = undefined;
    jest.restoreAllMocks();
  });

  function listenConfig(overrides?: Partial<WorkerNodeSettings>): ApiListenConfig {
    const settings: WorkerNodeSettings = {
      apiHosts: ['127.0.0.1', TUNNEL],
      apiPort: 3000,
      isolation: 'docker',
      enableApiAuth: true,
      allowSignup: false,
      ...overrides,
    };
    const noApps = () => ({ configs: [], unreadableFiles: [] });
    return new WorkerNode(settings, {}, { DROP_ROLE: 'worker' }, noApps).listenConfig();
  }

  /** Connect to the tunnel address from a given source address and send one request; resolves to what came back. */
  async function requestFrom(source: string, port: number, target: string): Promise<string> {
    const socket = net.connect({ host: TUNNEL, port, localAddress: source });
    socket.setEncoding('utf8');
    let received = '';
    socket.on('data', chunk => (received += chunk));
    socket.on('error', () => undefined);
    const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
    socket.on('connect', () => socket.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
    // Unref'd: once the socket has closed, this wait must not hold the process open.
    await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 2_000).unref())]);
    socket.destroy();
    return received;
  }

  itNet('opens on the stand-in tunnel address, serves health to a peer in its subnet, and refuses one outside it', async () => {
    const networkInterfaces = stubTunnel();
    const port = await freePort();
    server = new ApiServer({ port, listen: listenConfig(), enableAuth: false });
    await server.start();
    await server.reevaluate();
    expect(networkInterfaces).toHaveBeenCalledTimes(1);

    expect(server.getPrivateListenerStatus()).toMatchObject({
      state: 'open',
      addresses: [TUNNEL],
      lastCheck: { violations: [] },
    });

    // 127.0.0.3 is inside 127.0.0.2/31: admitted, and offered only the private surface.
    const health = await requestFrom('127.0.0.3', port, '/api/v1/health');
    expect(health).toMatch(/^HTTP\/1\.1 200/);
    expect(await requestFrom('127.0.0.3', port, '/api/v1/secrets/x')).toMatch(/^HTTP\/1\.1 404/);

    // 127.0.0.1 is outside it: the connection is dropped before a byte is read.
    expect(await requestFrom('127.0.0.1', port, '/api/v1/health')).toBe('');
    expect(server.getRefusalCounts()).toEqual({ private: { requests: 1, connections: 1 }, loopback: { requests: 0, connections: 0 } });
    // Three connections later, still only the gate pass has read the interfaces.
    expect(networkInterfaces).toHaveBeenCalledTimes(1);
  });


  describe('with a real DropPlatform', () => {
    const ENV_KEYS = ['DROP_ROLE', 'DROP_API_HOST', 'DROP_NODE_INTERFACE'] as const;
    let saved: Array<readonly [string, string | undefined]>;
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await fs.mkdtemp(path.join(realOs.tmpdir(), 'drop-private-door-'));
      // The role and the addresses come from the env, as on a real node.
      saved = ENV_KEYS.map(key => [key, process.env[key]] as const);
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = `127.0.0.1,${TUNNEL}`;
      delete process.env.DROP_NODE_INTERFACE;
      resetAppConfigService();
    });

    afterEach(async () => {
      resetAppConfigService();
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    interface Internals {
      node: WorkerNode;
      apiServer: ApiServer | null;
      openAppConfigService: () => Promise<void>;
    }

    function makePlatform(dropRoot = tempDir): Internals {
      return createPlatform({
        dropRoot,
        appsDirectory: path.join(dropRoot, 'webapps'),
        logLevel: 'error',
        isolation: 'docker',
        enableApiAuth: true,
        allowSignup: false,
      }) as unknown as Internals;
    }

    /** The server as `startApiServer` leaves it, with timers too slow to move the door during a test. */
    async function serveWithoutTimers(platform: Internals): Promise<{ server: ApiServer; port: number }> {
      const listen = platform.node.listenConfig();
      if (listen.role !== 'worker') throw new Error('expected a worker listen config');
      const port = await freePort();
      const started = new ApiServer({
        port,
        listen: {
          ...listen,
          privateListener: {
            ...listen.privateListener,
            backoff: { initialMs: 60_000, maxMs: 60_000 },
            recheckMs: 60_000,
          },
        },
        enableAuth: false,
      });
      platform.apiServer = started;
      await started.start();
      await started.reevaluate();
      return { server: started, port };
    }

    async function until(predicate: () => boolean): Promise<void> {
      const deadline = Date.now() + 2_000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error('condition not reached in time');
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }

    itNet('opens from the config the platform hands its API server', async () => {
      stubTunnel();
      const platform = makePlatform();
      await platform.openAppConfigService();
      const port = await freePort();
      server = new ApiServer({ port, listen: platform.node.listenConfig(), enableAuth: false });
      await server.start();
      await server.reevaluate();

      expect(server.getPrivateListenerStatus()).toMatchObject({ state: 'open', addresses: [TUNNEL] });
      expect(await requestFrom('127.0.0.3', port, '/api/v1/health')).toMatch(/^HTTP\/1\.1 200/);
      expect(await requestFrom('127.0.0.1', port, '/api/v1/health')).toBe('');
    });

    itNet('stays closed while the platform has not loaded the app configs', async () => {
      stubTunnel();
      ({ server } = await serveWithoutTimers(makePlatform()));

      expect(server.getPrivateListenerStatus()!.state).toBe('closed');
      expect(server.getPrivateListenerStatus()!.lastCheck!.violations).toEqual([
        expect.stringMatching(/App configs are not loaded/),
      ]);
    });

    it('counts app configs that are still loading as not loaded', async () => {
      stubTunnel();
      const platform = makePlatform();
      const loading = platform.openAppConfigService();
      // The service exists by now, and its list is still empty.
      expect(platform.node.violations()).toEqual([expect.stringMatching(/App configs are not loaded/)]);
      await loading;
      expect(platform.node.violations()).toEqual([]);
    });

    itNet('stays closed over a damaged config file until it is removed and DROP restarts', async () => {
      stubTunnel();
      const configDir = path.join(tempDir, 'data', 'appconf', 'webapps');
      await fs.mkdir(configDir, { recursive: true });
      await fs.writeFile(path.join(configDir, 'shop.yaml'), 'access: [unclosed');
      jest.spyOn(console, 'error').mockImplementation();

      const platform = makePlatform();
      await platform.openAppConfigService();
      ({ server } = await serveWithoutTimers(platform));
      expect(server.getPrivateListenerStatus()!.state).toBe('closed');
      const [setAside] = (await fs.readdir(configDir)).filter(f => f.startsWith('shop.yaml.unreadable-'));
      expect(server.getPrivateListenerStatus()!.lastCheck!.violations).toEqual([expect.stringContaining(setAside)]);
      await server.stop();

      // A restart alone changes nothing: the file is still there.
      const restarted = makePlatform();
      await restarted.openAppConfigService();
      expect(restarted.node.violations()).toEqual([expect.stringContaining(setAside)]);

      await fs.rm(path.join(configDir, setAside));
      const repaired = makePlatform();
      await repaired.openAppConfigService();
      ({ server } = await serveWithoutTimers(repaired));
      expect(server.getPrivateListenerStatus()!.state).toBe('open');
    });

    it('gives a second platform its own config service after a load that threw', async () => {
      // A file where the config folder should be, so the load throws.
      const broken = path.join(tempDir, 'data', 'appconf', 'webapps');
      await fs.mkdir(path.dirname(broken), { recursive: true });
      await fs.writeFile(broken, 'not a folder');
      const first = makePlatform();
      const firstReevaluate = jest.fn();
      first.apiServer = { reevaluate: firstReevaluate } as unknown as ApiServer;
      await expect(first.openAppConfigService()).rejects.toThrow();
      // This one was never started, so `stop()` releases nothing.
      first.apiServer = null;
      await (first as unknown as { stop: () => Promise<void> }).stop();
      first.apiServer = { reevaluate: firstReevaluate } as unknown as ApiServer;

      const secondRoot = path.join(tempDir, 'second');
      const second = makePlatform(secondRoot);
      const secondReevaluate = jest.fn();
      second.apiServer = { reevaluate: secondReevaluate } as unknown as ApiServer;
      await second.openAppConfigService();
      await getAppConfigService().upsertConfig('shop', { type: 'nodejs' });
      await new Promise(resolve => setImmediate(resolve));

      await expect(fs.stat(path.join(secondRoot, 'data', 'appconf', 'webapps', 'shop.yaml'))).resolves.toBeDefined();
      expect(secondReevaluate).toHaveBeenCalledTimes(1);
      expect(firstReevaluate).not.toHaveBeenCalled();
    });

    itNet('closes on a violation written at runtime, and reopens once it is gone, on the write alone', async () => {
      stubTunnel();
      const platform = makePlatform();
      await platform.openAppConfigService();
      const configs = getAppConfigService();
      await configs.upsertConfig('shop', { type: 'nodejs' });
      const served = await serveWithoutTimers(platform);
      server = served.server;
      const state = () => served.server.getPrivateListenerStatus()!.state;
      expect(state()).toBe('open');

      // A save plants it, and a save clears it. A worker's store refuses to set a
      // rule, so it is put past the store and published by an ordinary save.
      Object.assign(configs.getConfig('shop')!, { access: { mode: 'drop-users', allow: [] } });
      await configs.updateConfig('shop', { port: 3001 });
      await until(() => state() === 'closed');
      expect(served.server.getPrivateListenerStatus()!.lastCheck!.violations).toEqual([
        expect.stringMatching(/App 'shop': Access rules/),
      ]);
      expect(await requestFrom('127.0.0.3', served.port, '/api/v1/health')).toBe('');
      expect((await fetch(`http://127.0.0.1:${served.port}/api/v1/health`)).status).toBe(200);

      await configs.setAccessPolicy('shop', () => undefined);
      await until(() => state() === 'open');
      expect(await requestFrom('127.0.0.3', served.port, '/api/v1/health')).toMatch(/^HTTP\/1\.1 200/);

      // A delete clears it too.
      Object.assign(configs.getConfig('shop')!, { grantedApiScopes: ['users:create'] });
      await configs.updateConfig('shop', { port: 3002 });
      await until(() => state() === 'closed');
      await configs.deleteConfig('shop');
      await until(() => state() === 'open');
    });

    itNet('leaves a standalone node’s config writes alone', async () => {
      delete process.env.DROP_ROLE;
      const platform = makePlatform();
      const reevaluate = jest.fn();
      platform.apiServer = { reevaluate } as unknown as ApiServer;
      await platform.openAppConfigService();

      await getAppConfigService().upsertSystemConfig('shop', { grantedApiScopes: ['users:create'] });
      await getAppConfigService().deleteConfig('shop');
      await new Promise(resolve => setImmediate(resolve));

      expect(reevaluate).not.toHaveBeenCalled();
    });

    it('a worker’s config writes are a no-op for the door before the API server exists', async () => {
      const platform = makePlatform();
      await platform.openAppConfigService();
      const warn = jest.spyOn(console, 'warn').mockImplementation();

      await getAppConfigService().upsertConfig('shop', { type: 'nodejs' });
      await new Promise(resolve => setImmediate(resolve));

      expect(platform.apiServer).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    });
  });

  itNet('stays closed, and loopback keeps serving, while the platform reports a violation', async () => {
    stubTunnel();
    const port = await freePort();
    server = new ApiServer({
      port,
      listen: listenConfig({ isolation: 'none' }),
      enableAuth: false,
    });
    await server.start();
    await server.reevaluate();

    expect(server.getPrivateListenerStatus()!.state).toBe('closed');
    expect(server.getPrivateListenerStatus()!.lastCheck!.violations.join('\n')).toMatch(/isolation: docker/);
    expect((await fetch(`http://127.0.0.1:${port}/api/v1/health`)).status).toBe(200);
    expect(await requestFrom('127.0.0.3', port, '/api/v1/health')).toBe('');
  });
});
