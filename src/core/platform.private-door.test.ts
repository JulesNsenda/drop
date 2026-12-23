/**
 * Multi-node M1: the platform's own listener config, handed to a REAL
 * `ApiServer`, opens the private door on the node interface and keeps out a
 * peer that is not inside its subnet. `platform.node-role.test.ts` pins what the
 * platform hands over (with `../api` mocked); this is the same config on real
 * sockets, so the two halves are shown to fit.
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

// `platform.ts` reads `os.networkInterfaces()` through the real module, so spy on that.
const realOs: typeof OsModule = require('os');

import { ApiServer, type ApiListenConfig } from '../api/server';
import { createPlatform, DropPlatform } from './platform';
import { freePort } from '../utils/__testutils__/free-port';

const itNet = process.platform === 'darwin' ? it.skip : it;

const TUNNEL = '127.0.0.2';

function stubTunnel(): void {
  const entry = (address: string, cidr: string, extra?: object): OsModule.NetworkInterfaceInfo =>
    ({ address, netmask: '', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr, ...extra }) as OsModule.NetworkInterfaceInfo;
  jest.spyOn(realOs, 'networkInterfaces').mockReturnValue({
    lo: [entry('127.0.0.1', '127.0.0.1/8', { internal: true })],
    wg0: [entry(TUNNEL, `${TUNNEL}/31`)],
  });
}

describe('the platform listener config on a real ApiServer', () => {
  let tempDir: string;
  let server: ApiServer | undefined;
  const savedEnv = { role: process.env.DROP_ROLE, host: process.env.DROP_API_HOST, iface: process.env.DROP_NODE_INTERFACE };

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(realOs.tmpdir(), 'drop-private-door-'));
    jest.spyOn(console, 'log').mockImplementation();
    process.env.DROP_ROLE = 'worker';
    process.env.DROP_API_HOST = `127.0.0.1,${TUNNEL}`;
    delete process.env.DROP_NODE_INTERFACE;
  });

  afterEach(async () => {
    await server?.stop();
    server = undefined;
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

  function makePlatform(overrides?: object): DropPlatform {
    return createPlatform({
      dropRoot: tempDir,
      appsDirectory: path.join(tempDir, 'webapps'),
      logLevel: 'error',
      isolation: 'docker',
      enableApiAuth: true,
      allowSignup: false,
      ...overrides,
    });
  }

  /** The config the platform would hand its ApiServer (the private method is the one source of it). */
  function listenConfigOf(platform: DropPlatform): ApiListenConfig {
    return (platform as unknown as { apiListenerConfig: () => ApiListenConfig }).apiListenerConfig();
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
    stubTunnel();
    const port = await freePort();
    server = new ApiServer({ port, listen: listenConfigOf(makePlatform()), enableAuth: false });
    await server.start();
    await server.reevaluate();

    expect(server.getPrivateListenerStatus()).toMatchObject({
      state: 'open',
      addresses: [TUNNEL],
      violations: [],
    });

    // 127.0.0.3 is inside 127.0.0.2/31: admitted, and offered only the private surface.
    const health = await requestFrom('127.0.0.3', port, '/api/v1/health');
    expect(health).toMatch(/^HTTP\/1\.1 200/);
    expect(await requestFrom('127.0.0.3', port, '/api/v1/apps')).toMatch(/^HTTP\/1\.1 404/);

    // 127.0.0.1 is outside it: the connection is dropped before a byte is read.
    expect(await requestFrom('127.0.0.1', port, '/api/v1/health')).toBe('');
    expect(server.getPrivateListenerStatus().refused).toEqual({ requests: 1, connections: 1 });
  });

  itNet('stays closed, and loopback keeps serving, while the platform reports a violation', async () => {
    stubTunnel();
    const port = await freePort();
    server = new ApiServer({
      port,
      listen: listenConfigOf(makePlatform({ isolation: 'none' })),
      enableAuth: false,
    });
    await server.start();
    await server.reevaluate();

    expect(server.getPrivateListenerStatus().state).toBe('closed');
    expect(server.getPrivateListenerStatus().violations.join('\n')).toMatch(/isolation: docker/);
    expect((await fetch(`http://127.0.0.1:${port}/api/v1/health`)).status).toBe(200);
    expect(await requestFrom('127.0.0.3', port, '/api/v1/health')).toBe('');
  });
});
