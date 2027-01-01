/**
 * `/admin/nodes` (multi-node M2): the workers this server manages. Mounted on
 * the admin routes, so the `/admin/*` floor covers it.
 *
 * Every write needs a person's session: it decides where a worker's admin key is
 * sent, which a leaked API key must not be able to change. No route returns a key.
 */

import { Hono, type Context } from 'hono';
import { logActivityFor } from '../../managers/activity';
import {
  getNodeRegistryOrNull,
  NodeKeyUnavailableError,
  NodeRequestError,
  NodeStoreUnreadableError,
  type NodeInput,
  type NodeRegistry,
} from '../../managers/node';
import { interactiveSessionOnly } from '../access';
import type { AuthContext } from '../middleware/auth';
import { error, ErrorCodes, success } from '../types';

const nodes = new Hono();

/** Run against the registry, and answer what it refuses. Anything else is the server's own error handler's. */
async function withRegistry(c: Context, run: (registry: NodeRegistry) => Promise<Response>): Promise<Response> {
  const registry = getNodeRegistryOrNull();
  if (!registry) return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, 'Platform not available'), 503);
  try {
    return await run(registry);
  } catch (err) {
    if (err instanceof NodeRequestError) {
      if (err.kind === 'not-found') return c.json(error(ErrorCodes.NOT_FOUND, err.message), 404);
      if (err.kind === 'conflict') return c.json(error(ErrorCodes.CONFLICT, err.message), 409);
      return c.json(error(ErrorCodes.VALIDATION_ERROR, err.message), 400);
    }
    if (err instanceof NodeStoreUnreadableError || err instanceof NodeKeyUnavailableError) {
      return c.json(error(ErrorCodes.SERVICE_UNAVAILABLE, err.message), 503);
    }
    throw err;
  }
}

async function write(
  c: Context,
  run: (registry: NodeRegistry, requester: AuthContext) => Promise<Response>
): Promise<Response> {
  const gate = interactiveSessionOnly((c.get as Function)('auth') as AuthContext | undefined, 'Managing nodes');
  if (!gate.ok) return c.json(error(ErrorCodes.UNAUTHORIZED, gate.message), 403);
  return withRegistry(c, registry => run(registry, gate.requester));
}

async function inputOf(c: Context): Promise<NodeInput> {
  const body: unknown = await c.req.json().catch(() => undefined);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new NodeRequestError('invalid', 'Request body must be a JSON object');
  }
  return body;
}

nodes.get('/', c => withRegistry(c, async registry => c.json(success(await registry.list()))));

nodes.post('/', c =>
  write(c, async (registry, requester) => {
    const node = await registry.add(await inputOf(c));
    await logActivityFor(requester, {
      action: 'node-added',
      detail: `Node ${node.name} (${node.address}:${node.port}) added`,
    });
    return c.json(success(node), 201);
  })
);

nodes.put('/:id', c =>
  write(c, async (registry, requester) => {
    const input = await inputOf(c);
    const node = await registry.update(c.req.param('id') ?? '', input);
    await logActivityFor(requester, {
      action: 'node-updated',
      detail: `Node ${node.name} (${node.address}:${node.port}) changed${input.apiKey === undefined ? '' : ', with a new key'}`,
    });
    return c.json(success(node));
  })
);

nodes.delete('/:id', c =>
  write(c, async (registry, requester) => {
    const removed = await registry.remove(c.req.param('id') ?? '');
    await logActivityFor(requester, { action: 'node-removed', detail: `Node ${removed.name} removed` });
    return c.json(success({ removed: removed.name }));
  })
);

export default nodes;
