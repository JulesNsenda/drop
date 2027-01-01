import * as http from 'http';
import type { AddressInfo } from 'net';
import { Readable } from 'stream';
import { iface, N2_INTERFACES, WG_INTERFACES } from '../../core/__testutils__/network-interfaces';
import { askNode, tunnelProblem } from './node-client';

describe('tunnelProblem', () => {
  it('admits a peer inside a tunnel network, by IPv4 and IPv6', () => {
    expect(tunnelProblem('10.99.0.7', WG_INTERFACES)).toBeNull();
    expect(tunnelProblem('fd99::7', WG_INTERFACES)).toBeNull();
  });

  it.each([
    ['a public address', '198.51.100.4', N2_INTERFACES, /not in the network of a tunnel/],
    ['a private network that is not a tunnel', '10.0.0.9', { enp7s0: [iface('10.0.0.3', 'IPv4', { mac: '96:00:00:00:00:01' })] }, /not a tunnel/],
    ['the tunnel being down', '10.99.0.7', { lo: WG_INTERFACES.lo }, /tunnel is up/],
    ['a single-host tunnel address', '10.99.0.7', { wg0: [iface('10.99.0.1', 'IPv4', { cidr: '10.99.0.1/32' })] }, /not \/32/],
    ['its own address', '10.99.0.2', WG_INTERFACES, /address of this server/],
    [
      'a tunnel whose network another interface shares',
      '10.99.0.7',
      { ...WG_INTERFACES, eth0: [iface('10.99.0.9', 'IPv4', { mac: '96:00:00:00:00:01' })] },
      /also in the network of 'eth0'/,
    ],
  ])('refuses %s', (_what, address, interfaces, message) => {
    expect(tunnelProblem(address, interfaces)).toMatch(message);
  });
});

describe('askNode', () => {
  let server: http.Server;
  let handler: http.RequestListener;
  const seen: http.IncomingMessage[] = [];
  const port = (): number => (server.address() as AddressInfo).port;

  beforeEach(async () => {
    seen.length = 0;
    server = http.createServer((req, res) => {
      seen.push(req);
      handler(req, res);
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  });
  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  /** An upload of `mb` megabytes; `read` counts what was taken from it. */
  const upload = (mb: number) => {
    const taken = { chunks: 0 };
    const content = Readable.from((function* () {
      for (; taken.chunks < mb; taken.chunks++) yield Buffer.alloc(1024 * 1024);
    })());
    return { taken, options: { method: 'POST', body: { type: 'application/gzip', content } } };
  };

  it('returns the refusal of an upload the worker never reads, and lets the sender finish', async () => {
    handler = (_req, res) => {
      res.writeHead(409, { connection: 'close' });
      res.end('{"error":{"code":"CONFLICT"}}', () => res.socket?.destroy());
    };
    const { taken, options } = upload(20);
    expect(await askNode('127.0.0.1', port(), 'k', options)).toMatchObject({ kind: 'answer', statusCode: 409 });
    await new Promise(r => setTimeout(r, 200));
    expect(taken.chunks).toBe(20);
    expect(options.body.content.errored).toBeNull();
  });

  it('sends an upload whole, and ends the request when the sender breaks off', async () => {
    let size = 0;
    handler = (req, res) => {
      req.on('data', (chunk: Buffer) => (size += chunk.length));
      req.on('end', () => res.end('{}'));
      req.on('error', () => undefined);
    };
    expect(await askNode('127.0.0.1', port(), 'k', upload(5).options)).toMatchObject({ kind: 'answer', statusCode: 200 });
    expect(size).toBe(5 * 1024 * 1024);

    const broken = new Readable({ read: () => undefined });
    setTimeout(() => broken.destroy(new Error('gone')), 100);
    const answer = await askNode('127.0.0.1', port(), 'k', { method: 'POST', body: { type: 'x', content: broken } });
    expect(answer.kind).toBe('failed');
  });

  it('sends the key to the one status route and returns the answer', async () => {
    handler = (_req, res) => res.end('{"success":true}');
    expect(await askNode('127.0.0.1', port(), 'k')).toEqual({ kind: 'answer', statusCode: 200, body: { success: true } });
    expect([seen[0].method, seen[0].url, seen[0].headers.authorization]).toEqual(['GET', '/api/v1/admin/node', 'Bearer k']);
  });

  it('does not follow a redirect, which would carry the key elsewhere', async () => {
    handler = (_req, res) => res.writeHead(302, { location: `http://127.0.0.1:${port()}/elsewhere` }).end();
    expect(await askNode('127.0.0.1', port(), 'k')).toMatchObject({ kind: 'answer', statusCode: 302 });
    expect(seen).toHaveLength(1);
  });

  it('gives up at the deadline on a peer that trickles', async () => {
    handler = (_req, res) => {
      const t = setInterval(() => res.write(' '), 10);
      res.on('close', () => clearInterval(t));
    };
    expect(await askNode('127.0.0.1', port(), 'k', { timeoutMs: 150 })).toEqual({ kind: 'failed', reason: 'no answer within 0.15 seconds' });
  });

  it('fails on an answer that is too large, cut short, or not there', async () => {
    handler = (_req, res) => res.end('x'.repeat(70 * 1024));
    expect(await askNode('127.0.0.1', port(), 'k')).toMatchObject({ kind: 'failed', reason: 'the answer is too large' });
    handler = (_req, res) => {
      res.writeHead(200, { 'content-length': '100' });
      res.write('{');
      setTimeout(() => res.destroy(), 20);
    };
    expect(await askNode('127.0.0.1', port(), 'k')).toMatchObject({ kind: 'failed' });
    const gone = port();
    await new Promise(r => server.close(r));
    expect(await askNode('127.0.0.1', gone, 'k')).toEqual({ kind: 'failed', reason: 'ECONNREFUSED' });
  });

  it('reports a key that cannot be a header without throwing or naming it', async () => {
    const answer = await askNode('127.0.0.1', port(), 'bad\nkey');
    expect(answer.kind).toBe('failed');
    expect(JSON.stringify(answer)).not.toContain('bad');
  });
});
