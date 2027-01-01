/**
 * `/admin/nodes` (multi-node M2): the workers this server manages. Mounted on
 * the admin routes, so the `/admin/*` floor covers it.
 *
 * Every write needs a person's session: it decides where a worker's admin key is
 * sent, which a leaked API key must not be able to change. No route returns a key.
 *
 * The reads of a worker's apps (M3) repeat the local paths under `/:id`, so the
 * dashboard shows a remote app with the components it has for a local one. A
 * refusal by the worker never goes out as a 401: that would sign this server's
 * own user out.
 */

import { Readable } from 'stream';
import { Hono, type Context } from 'hono';
import { logActivityFor } from '../../managers/activity';
import {
  getNodeRegistryOrNull,
  NodeKeyUnavailableError,
  NodeRequestError,
  NodeUnavailableError,
  nodeAppOf,
  NodeStoreUnreadableError,
  type NodeInput,
  type NodeRegistry,
} from '../../managers/node';
import { interactiveSessionOnly } from '../access';
import type { AuthContext } from '../middleware/auth';
import { isValidAppName } from '../middleware/validate';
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
    if (
      err instanceof NodeUnavailableError ||
      err instanceof NodeStoreUnreadableError ||
      err instanceof NodeKeyUnavailableError
    ) {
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

// ============ A worker's apps, read-only (M3) ============

const MAX_LOG_LINES = 5_000;
const MAX_DEPLOYS = 200;

/** A positive whole number from the query, capped; the default for anything else. */
function countOf(value: string | undefined, fallback: number, max: number): number {
  const parsed = parseInt(value ?? '', 10);
  return parsed > 0 ? Math.min(parsed, max) : fallback;
}

/** Run with the node id and a valid app name, the only parts of a worker path that come from the caller. */
function readApp(
  c: Context,
  app: string | undefined,
  run: (registry: NodeRegistry, id: string, app: string) => Promise<Response>
): Promise<Response> {
  return withRegistry(c, registry => {
    if (app === undefined || !isValidAppName(app)) throw new NodeRequestError('invalid', 'Invalid application name');
    return run(registry, c.req.param('id') ?? '', app);
  });
}

const unusable = (): NodeUnavailableError => new NodeUnavailableError('bad-response', 'The worker sent an unusable answer.');

nodes.get('/apps', c => withRegistry(c, async registry => c.json(success(await registry.apps()))));

nodes.get('/:id/apps/:name', c =>
  readApp(c, c.req.param('name'), async (registry, id, name) => {
    const node = { id, name: await registry.nodeName(id) };
    const app = nodeAppOf(await registry.read(id, `/api/v1/apps/${name}`), node);
    if (!app) throw unusable();
    return c.json(success(app));
  })
);

nodes.get('/:id/logs/:name', c =>
  readApp(c, c.req.param('name'), async (registry, id, name) => {
    const lines = countOf(c.req.query('lines'), 100, MAX_LOG_LINES);
    const data = (await registry.read(id, `/api/v1/logs/${name}?lines=${lines}`)) as { logs?: unknown } | undefined;
    if (!Array.isArray(data?.logs)) throw unusable();
    const logs = data.logs.filter((line): line is string => typeof line === 'string');
    return c.json(success({ name, logs, type: 'combined' }));
  })
);

nodes.get('/:id/logs/:name/build', c =>
  readApp(c, c.req.param('name'), async (registry, id, name) => {
    const data = (await registry.read(id, `/api/v1/logs/${name}/build`)) as { log?: unknown } | undefined;
    if (typeof data?.log !== 'string') throw unusable();
    return c.json(success({ name, log: data.log }));
  })
);

nodes.get('/:id/logs/:name/stream', c =>
  readApp(c, c.req.param('name'), async (registry, id, name) => {
    const body = await registry.stream(id, `/api/v1/logs/${name}/stream`, c.req.raw.signal);
    return new Response(Readable.toWeb(body) as ReadableStream, {
      // Ours, whatever the worker sent: its bytes must never be read as a page of this server.
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' },
    });
  })
);

nodes.get('/:id/deploys', c =>
  readApp(c, c.req.query('app'), async (registry, id, app) => {
    const limit = countOf(c.req.query('limit'), MAX_DEPLOYS, MAX_DEPLOYS);
    const data = await registry.read(id, `/api/v1/deploys?app=${app}&limit=${limit}`);
    if (!Array.isArray(data)) throw unusable();
    return c.json(success(data));
  })
);

export default nodes;
