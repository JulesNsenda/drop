/**
 * Multi-node M1: the node's listener config, handed to a REAL `ApiServer`, opens
 * the private door on the node interface and keeps out a peer that is not inside
 * its subnet. One case takes the config from a real `DropPlatform`, so the
 * platform's own wiring is shown to fit; `platform.node-role.test.ts` pins what
 * it hands over with `../api` mocked.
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

import { ApiServer, type ApiListenConfig } from '../api/server';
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
    return new WorkerNode(settings, {}, { DROP_ROLE: 'worker' }).listenConfig();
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
    await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 2_000))]);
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
    expect(await requestFrom('127.0.0.3', port, '/api/v1/apps')).toMatch(/^HTTP\/1\.1 404/);

    // 127.0.0.1 is outside it: the connection is dropped before a byte is read.
    expect(await requestFrom('127.0.0.1', port, '/api/v1/health')).toBe('');
    expect(server.getRefusalCounts()).toEqual({ private: { requests: 1, connections: 1 } });
    // Three connections later, still only the gate pass has read the interfaces.
    expect(networkInterfaces).toHaveBeenCalledTimes(1);
  });

  itNet('opens from the config a real DropPlatform hands its API server', async () => {
    stubTunnel();
    const tempDir = await fs.mkdtemp(path.join(realOs.tmpdir(), 'drop-private-door-'));
    // The role and the addresses come from the env, as on a real node.
    const saved = ['DROP_ROLE', 'DROP_API_HOST', 'DROP_NODE_INTERFACE'].map(key => [key, process.env[key]] as const);
    try {
      process.env.DROP_ROLE = 'worker';
      process.env.DROP_API_HOST = `127.0.0.1,${TUNNEL}`;
      delete process.env.DROP_NODE_INTERFACE;
      const platform = createPlatform({
        dropRoot: tempDir,
        appsDirectory: path.join(tempDir, 'webapps'),
        logLevel: 'error',
        isolation: 'docker',
        enableApiAuth: true,
        allowSignup: false,
      });
      const port = await freePort();
      const { node } = platform as unknown as { node: WorkerNode };
      server = new ApiServer({ port, listen: node.listenConfig(), enableAuth: false });
      await server.start();
      await server.reevaluate();

      expect(server.getPrivateListenerStatus()).toMatchObject({ state: 'open', addresses: [TUNNEL] });
      expect(await requestFrom('127.0.0.3', port, '/api/v1/health')).toMatch(/^HTTP\/1\.1 200/);
      expect(await requestFrom('127.0.0.1', port, '/api/v1/health')).toBe('');
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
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
