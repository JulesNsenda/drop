/**
 * Asking a worker what it is (multi-node M2): one `GET /api/v1/admin/node` with
 * the worker's admin API key.
 *
 * The request is plain HTTP; WireGuard encrypts it and proves who the peer is.
 * So the key may only leave through a tunnel, which `tunnelProblem` decides from
 * this server's interfaces before every request: with the tunnel down, the same
 * address would be routed to the default gateway in clear.
 */

import * as http from 'http';
import type * as os from 'os';
import { interfaceEntries, type InterfaceMap } from '../../core/node-interface';
import { canonicalHost, isLinkLocalAddress, parseCidr, subnetSetHas, subnetSetOf } from '../../utils/ip-address';

const NO_HARDWARE_ADDRESS = '00:00:00:00:00:00';
const NODE_STATUS_PATH = '/api/v1/admin/node';
/** For the whole exchange, not per packet: a peer that trickles bytes must not hold a check open. */
const TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 64 * 1024;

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

/** Ask the node for its status. Follows no redirect and never throws; a failure names an error code, never the key. */
export function askNode(address: string, port: number, apiKey: string, timeoutMs = TIMEOUT_MS): Promise<NodeAnswer> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (answer: NodeAnswer): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(answer);
      request?.destroy();
    };
    const deadline = setTimeout(
      () => finish({ kind: 'failed', reason: `no answer within ${timeoutMs / 1000} seconds` }),
      timeoutMs
    );
    let request: http.ClientRequest | undefined;
    try {
      request = http.request(
        {
          host: address,
          port,
          path: NODE_STATUS_PATH,
          method: 'GET',
          agent: false,
          headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        },
        response => {
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) finish({ kind: 'failed', reason: 'the answer is too large' });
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
      request.end();
    } catch (err) {
      finish({ kind: 'failed', reason: codeOf(err) });
    }
  });
}

function codeOf(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? 'the request failed';
}
