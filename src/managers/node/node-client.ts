/**
 * Talking to a worker (multi-node M2 to M4): requests to its private door, with
 * the worker's admin API key.
 *
 * The request is plain HTTP; WireGuard encrypts it and proves who the peer is.
 * So the key may only leave through a tunnel, which `tunnelProblem` decides from
 * this server's interfaces before every request: with the tunnel down, the same
 * address would be routed to the default gateway in clear.
 */

import * as http from 'http';
import type * as os from 'os';
import type { Readable } from 'stream';
import { interfaceEntries, type InterfaceMap } from '../../core/node-interface';
import { canonicalHost, isLinkLocalAddress, parseCidr, subnetSetHas, subnetSetOf } from '../../utils/ip-address';

const NO_HARDWARE_ADDRESS = '00:00:00:00:00:00';
const NODE_STATUS_PATH = '/api/v1/admin/node';
/** For the whole exchange, not per packet: a peer that trickles bytes must not hold a check open. */
const TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 64 * 1024;
/** How long a silent stream may go before the kernel asks whether the worker is still there. */
const STREAM_KEEPALIVE_MS = 15_000;
/**
 * How long a worker gets to refuse an upload on its headers alone. Most refusals
 * are made then, and one that comes while the file is being sent is lost: the
 * worker closes the connection with data unread, which discards its answer.
 */
const REFUSAL_WAIT_MS = 1_000;

/** Why the address cannot be reached through a tunnel of this server right now, or null when it can. */
export function tunnelProblem(address: string, interfaces: InterfaceMap): string | null {
  const covers = (info: os.NetworkInterfaceInfo): boolean => {
    const cidr = parseCidr(info.cidr);
    return cidr !== null && !isLinkLocalAddress(info.address) && subnetSetHas(subnetSetOf([cidr]), address);
  };
  let tunnel = false;
  for (const name of Object.keys(interfaces)) {
    for (const info of interfaceEntries(interfaces, name)) {
      if (canonicalHost(info.address) === canonicalHost(address)) {
        return `${address} is an address of this server, not of another one.`;
      }
      if (!covers(info)) continue;
      // The kernel may prefer this one, and it does not encrypt.
      if (info.internal || info.mac !== NO_HARDWARE_ADDRESS) {
        return `${address} is also in the network of '${name}', which is not a tunnel, so the key was not sent.`;
      }
      tunnel = true;
    }
  }
  if (tunnel) return null;
  return (
    `${address} is not in the network of a tunnel on this server, so the key was not sent. Check that the tunnel ` +
    'is up, and that its address here has the mesh prefix (e.g. 10.99.0.1/24, not /32).'
  );
}

export type NodeAnswer =
  | { kind: 'answer'; statusCode: number; body: unknown }
  | { kind: 'failed'; reason: string };

export interface AskOptions {
  /** Path and query; the node's status when left out. */
  path?: string;
  timeoutMs?: number;
  maxBytes?: number;
  /** `GET` when left out. */
  method?: string;
  /** A stream is passed on as it arrives and never held here. */
  body?: { type: string; content: string | Readable };
}

/** Ask the node, for its status by default. Follows no redirect and never throws; a failure names an error code, never the key. */
export function askNode(address: string, port: number, apiKey: string, options: AskOptions = {}): Promise<NodeAnswer> {
  const { path = NODE_STATUS_PATH, timeoutMs = TIMEOUT_MS, maxBytes = MAX_BODY_BYTES, method = 'GET', body: sent } = options;
  return new Promise(resolve => {
    let request: http.ClientRequest | undefined;
    const upload = sent && typeof sent.content !== 'string' ? sent.content : undefined;
    // Read to its end, not destroyed: that would cut the connection of whoever
    // is uploading, before the answer reaches them.
    let sendBody: NodeJS.Timeout | undefined;
    const stopSending = (): void => {
      clearTimeout(sendBody);
      if (!upload || !request) return;
      upload.unpipe(request);
      upload.resume();
    };
    let settled = false;
    const finish = (answer: NodeAnswer): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      stopSending();
      resolve(answer);
      request?.destroy();
    };
    const deadline = setTimeout(
      () => finish({ kind: 'failed', reason: `no answer within ${timeoutMs / 1000} seconds` }),
      timeoutMs
    );
    try {
      request = http.request(
        {
          host: address,
          port,
          path,
          method,
          agent: false,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: 'application/json',
            ...(sent ? { 'Content-Type': sent.type } : {}),
          },
        },
        response => {
          stopSending();
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) finish({ kind: 'failed', reason: 'the answer is too large' });
            else chunks.push(chunk);
          });
          response.on('end', () => {
            let body: unknown;
            try {
              body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              body = undefined;
            }
            finish({ kind: 'answer', statusCode: response.statusCode ?? 0, body });
          });
          response.on('error', err => finish({ kind: 'failed', reason: codeOf(err) }));
          response.on('close', () => finish({ kind: 'failed', reason: 'the connection closed early' }));
        }
      );
      request.on('error', err => finish({ kind: 'failed', reason: codeOf(err) }));
      if (upload) {
        // Cut short by its sender: the worker must not take the part for the whole.
        upload.on('error', err => finish({ kind: 'failed', reason: codeOf(err) }));
        request.flushHeaders();
        const to = request;
        sendBody = setTimeout(() => upload.pipe(to), REFUSAL_WAIT_MS);
      } else {
        request.end(sent?.content as string | undefined);
      }
    } catch (err) {
      finish({ kind: 'failed', reason: codeOf(err) });
    }
  });
}

export type NodeStream =
  | { kind: 'stream'; statusCode: number; body: http.IncomingMessage }
  | { kind: 'failed'; reason: string };

/**
 * Open a stream from the node. The timeout covers the wait for its headers; after
 * that the stream lives until either end closes it or `signal` aborts it.
 */
export function streamNode(
  address: string,
  port: number,
  apiKey: string,
  options: { path: string; signal: AbortSignal; timeoutMs?: number }
): Promise<NodeStream> {
  const { path, signal, timeoutMs = TIMEOUT_MS } = options;
  return new Promise(resolve => {
    try {
      const request = http.request(
        {
          host: address,
          port,
          path,
          method: 'GET',
          agent: false,
          headers: { Authorization: `Bearer ${apiKey}`, Accept: 'text/event-stream' },
          signal,
        },
        response => {
          clearTimeout(deadline);
          resolve({ kind: 'stream', statusCode: response.statusCode ?? 0, body: response });
        }
      );
      const deadline = setTimeout(() => {
        resolve({ kind: 'failed', reason: `no answer within ${timeoutMs / 1000} seconds` });
        request.destroy();
      }, timeoutMs);
      // A quiet app sends nothing for hours, so only the connection itself can tell that the worker is gone.
      request.on('socket', socket => socket.setKeepAlive(true, STREAM_KEEPALIVE_MS));
      // Stays attached: an error after the headers is the reader's to see, on the response.
      request.on('error', err => {
        clearTimeout(deadline);
        resolve({ kind: 'failed', reason: codeOf(err) });
      });
      request.end();
    } catch (err) {
      resolve({ kind: 'failed', reason: codeOf(err) });
    }
  });
}

function codeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? 'the request failed';
}
