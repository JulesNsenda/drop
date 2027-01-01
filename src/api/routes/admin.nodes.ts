/**
 * `/admin/nodes` (multi-node M2): the workers this server manages. Mounted on
 * the admin routes, so the `/admin/*` floor covers it.
 *
 * Every write needs a person's session: it decides where a worker's admin key is
 * sent, which a leaked API key must not be able to change. No route returns a key.
 *
 * The reads and writes of a worker's apps (M3, M4) repeat the local paths under `/:id`, so the
 * dashboard shows a remote app with the components it has for a local one. The
 * worker is the judge of every write: its refusals are passed on in its words. A
 * refusal by the worker never goes out as a 401: that would sign this server's
 * own user out.
 */

import { Readable } from 'stream';
import { Hono, type Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { logActivityFor, type ActivityEntry } from '../../managers/activity';
import {
  getNodeRegistryOrNull,
  NodeKeyUnavailableError,
  NodeRequestError,
  NodeRefusedError,
  NodeUnavailableError,
  nodeAppOf,
  NodeStoreUnreadableError,
  type NodeInput,
  type NodeWrite,
  type NodeRegistry,
} from '../../managers/node';
import { getStateManager } from '../../managers/app/state-manager';
import { interactiveSessionOnly } from '../access';
import type { AuthContext } from '../middleware/auth';
import { isValidAppName } from '../middleware/validate';
import { isRouteAppName } from '../../utils/app-name';
import { error, ErrorCodes, success } from '../types';
import { APP_DOMAINS_SURFACE_VERSION } from '../private-surface';
import type { CustomDomainState, CustomDomainStatus } from '../custom-domain';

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
    if (err instanceof NodeRefusedError) {
      return c.json(error(err.code, err.message), err.statusCode as ContentfulStatusCode);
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

// ============ Reading a worker's apps (M3) ============

const MAX_LOG_LINES = 5_000;
const MAX_DEPLOYS = 200;

/** A positive whole number from the query, capped; the default for anything else. */
function countOf(value: string | undefined, fallback: number, max: number): number {
  const parsed = parseInt(value ?? '', 10);
  return parsed > 0 ? Math.min(parsed, max) : fallback;
}

/** With authentication off there is no admin, and a worker's key must not serve whoever can reach this API. */
function withWorker(c: Context, run: (registry: NodeRegistry, id: string) => Promise<Response>): Promise<Response> {
  return withRegistry(c, registry => {
    if (!(c.get as Function)('auth')) {
      throw new NodeRefusedError(403, ErrorCodes.UNAUTHORIZED, "Turn authentication on to use a worker's apps from here.");
    }
    return run(registry, c.req.param('id') ?? '');
  });
}

/**
 * Run with the node id and a valid app name, the only parts of a worker path
 * that come from the caller. `isValid` is the rule for an app that is there
 * already; a new one has the stricter `isValidAppName`.
 */
function withApp(
  c: Context,
  app: string | undefined,
  run: (registry: NodeRegistry, id: string, app: string) => Promise<Response>,
  isValid: (name: string) => boolean = isRouteAppName
): Promise<Response> {
  return withWorker(c, (registry, id) => {
    if (app === undefined || !isValid(app)) throw new NodeRequestError('invalid', 'Invalid application name');
    return run(registry, id, app);
  });
}

const unusable = (): NodeUnavailableError => new NodeUnavailableError('bad-response', 'The worker sent an unusable answer.');

nodes.get('/apps', c =>
  withRegistry(c, async registry =>
    // The dashboard of any server asks this, so without authentication (see `withWorker`) it is an empty list.
    c.json(success((c.get as Function)('auth') ? await registry.apps() : { nodes: [], apps: [] }))
  )
);

nodes.get('/:id/apps/:name', c =>
  withApp(c, c.req.param('name'), async (registry, id, name) => {
    const node = { id, name: await registry.nodeName(id) };
    const app = nodeAppOf(await registry.read(id, `/api/v1/apps/${name}`), node);
    if (!app) throw unusable();
    return c.json(success(app));
  })
);

nodes.get('/:id/logs/:name', c =>
  withApp(c, c.req.param('name'), async (registry, id, name) => {
    const lines = countOf(c.req.query('lines'), 100, MAX_LOG_LINES);
    const data = (await registry.read(id, `/api/v1/logs/${name}?lines=${lines}`)) as { logs?: unknown } | undefined;
    if (!Array.isArray(data?.logs)) throw unusable();
    const logs = data.logs.filter((line): line is string => typeof line === 'string');
    return c.json(success({ name, logs, type: 'combined' }));
  })
);

nodes.get('/:id/logs/:name/build', c =>
  withApp(c, c.req.param('name'), async (registry, id, name) => {
    const data = (await registry.read(id, `/api/v1/logs/${name}/build`)) as { log?: unknown } | undefined;
    if (typeof data?.log !== 'string') throw unusable();
    return c.json(success({ name, log: data.log }));
  })
);

nodes.get('/:id/logs/:name/stream', c =>
  withApp(c, c.req.param('name'), async (registry, id, name) => {
    const body = await registry.stream(id, `/api/v1/logs/${name}/stream`, c.req.raw.signal);
    return new Response(Readable.toWeb(body) as ReadableStream, {
      // Ours, whatever the worker sent: its bytes must never be read as a page of this server.
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' },
    });
  })
);

nodes.get('/:id/deploys', c =>
  withApp(c, c.req.query('app'), async (registry, id, app) => {
    const limit = countOf(c.req.query('limit'), MAX_DEPLOYS, MAX_DEPLOYS);
    const data = await registry.read(id, `/api/v1/deploys?app=${app}&limit=${limit}`);
    if (!Array.isArray(data)) throw unusable();
    return c.json(success(data));
  })
);

nodes.get('/:id/apps/:name/rollback', c =>
  withApp(c, c.req.param('name'), async (registry, id, name) => {
    const data = (await registry.read(id, `/api/v1/apps/${name}/rollback`)) as Record<string, unknown> | undefined;
    if (typeof data?.available !== 'boolean') throw unusable();
    const takenAt = typeof data.snapshotTakenAt === 'string' ? data.snapshotTakenAt : undefined;
    return c.json(success({ app: name, available: data.available, snapshotTakenAt: takenAt }));
  })
);

nodes.get('/:id/secrets/:name', c =>
  withApp(c, c.req.param('name'), async (registry, id, name) => {
    const data = (await registry.read(id, `/api/v1/secrets/${name}`)) as { keys?: unknown } | undefined;
    if (!Array.isArray(data?.keys)) throw unusable();
    return c.json(success({ appName: name, keys: data.keys.filter((key): key is string => typeof key === 'string') }));
  })
);

/** The git tokens stored on the worker, to choose one for a deploy. Storing one takes a person's session there. */
nodes.get('/:id/git/tokens', c =>
  withWorker(c, async (registry, id) => {
    const data = await registry.read(id, '/api/v1/git/tokens');
    if (!Array.isArray(data)) throw unusable();
    const tokens = data.filter(t => typeof t?.id === 'string' && typeof t.name === 'string');
    return c.json(success(tokens.map(({ id, name }: { id: string; name: string }) => ({ id, name }))));
  })
);

// ============ Changing a worker's apps (M4) ============

/** What a deploy or redeploy reports to follow it by. The worker's own `follow` path means nothing on this server. */
function followOf(data: unknown): { acceptedAt?: string; deployId?: string } {
  const { acceptedAt, deployId } = (data ?? {}) as Record<string, unknown>;
  return {
    ...(typeof acceptedAt === 'string' ? { acceptedAt } : {}),
    ...(typeof deployId === 'string' ? { deployId } : {}),
  };
}

/** Who asks for a change. */
function changer(c: Context): AuthContext | undefined {
  const auth = (c.get as Function)('auth') as AuthContext | undefined;
  if (auth?.kind === 'agent') {
    throw new NodeRefusedError(403, ErrorCodes.UNAUTHORIZED, 'Agent credentials cannot change apps on another server.');
  }
  return auth;
}

/** Send one change to the worker, and record who made it. The app is named in the detail only: `appName` is a local app's. */
async function change(
  c: Context,
  registry: NodeRegistry,
  id: string,
  app: string,
  action: ActivityEntry['action'],
  request: NodeWrite
): Promise<unknown> {
  const auth = changer(c);
  const node = await registry.nodeName(id);
  const data = await registry.write(id, request);
  await logActivityFor(auth, { action, detail: `${app} on node ${node}` });
  return data;
}

const isLocalApp = (name: string): boolean => {
  const same = (other?: string): boolean => other?.toLowerCase() === name.toLowerCase();
  return getStateManager().getAllApps().some(app => same(app.name) || same(app.group));
};

for (const action of ['start', 'stop', 'restart', 'redeploy', 'rollback', 'promote'] as const) {
  nodes.post(`/:id/apps/:name/${action}`, c =>
    withApp(c, c.req.param('name'), async (registry, id, name) => {
      const data = await change(c, registry, id, name, action, { method: 'POST', path: `/api/v1/apps/${name}/${action}` });
      return c.json(success({ app: name, action, ...followOf(data) }), action === 'redeploy' ? 202 : 200);
    })
  );
}

nodes.delete('/:id/apps/:name', c =>
  withApp(c, c.req.param('name'), async (registry, id, name) => {
    const keep = c.req.query('keepData') === 'true' ? '?keepData=true' : '';
    await change(c, registry, id, name, 'delete', { method: 'DELETE', path: `/api/v1/apps/${name}${keep}` });
    return c.json(success({ removed: name }));
  })
);

nodes.post('/:id/apps/:name/source', c =>
  withApp(c, c.req.param('name'), async (registry, id, name) => {
    const archive = c.req.raw.body;
    if (!archive) throw new NodeRequestError('invalid', 'Request body (gzipped tarball) is required');
    const content = Readable.fromWeb(archive as Parameters<typeof Readable.fromWeb>[0]);
    content.on('error', () => undefined);
    const data = await registry
      .place(id, name, isLocalApp, () =>
        change(c, registry, id, name, 'upload-deploy', {
          method: 'POST',
          path: `/api/v1/apps/${name}/source`,
          body: { type: 'application/gzip', content },
        })
      )
      .catch(err => {
        // Refused before it was sent on: read it anyway, or the sender's connection breaks before the reason arrives.
        content.resume();
        throw err;
      });
    return c.json(success({ app: name, ...followOf(data) }), 202);
  }, isValidAppName)
);

nodes.post('/:id/git/deploy', async c => {
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown> | null;
  const { name, repoUrl, branch, tokenId } = body ?? {};
  // Required here, unlike for a local deploy: it has to be known to be free before the worker clones.
  return withApp(c, typeof name === 'string' ? name : undefined, async (registry, id, app) => {
    const data = await registry.place(id, app, isLocalApp, () =>
      change(c, registry, id, app, 'git-deploy', {
        method: 'POST',
        path: '/api/v1/git/deploy',
        // No push webhook reaches a worker: its door refuses GitHub.
        body: { type: 'application/json', content: JSON.stringify({ name: app, repoUrl, branch, tokenId, autoRedeploy: false }) },
      })
    );
    const deployed = (data as { appName?: unknown } | undefined)?.appName;
    return c.json(success({ appName: typeof deployed === 'string' ? deployed : app }), 201);
  }, isValidAppName);
});

nodes.put('/:id/secrets/:name', async c => {
  const body = (await c.req.json().catch(() => null)) as { key?: unknown; value?: unknown } | null;
  return withApp(c, c.req.param('name'), async (registry, id, name) => {
    await change(c, registry, id, name, 'node-app-env', {
      method: 'PUT',
      path: `/api/v1/secrets/${name}`,
      body: { type: 'application/json', content: JSON.stringify({ key: body?.key, value: body?.value }) },
    });
    return c.json(success({ appName: name, key: body?.key }));
  });
});

nodes.delete('/:id/secrets/:name/:key', c =>
  withApp(c, c.req.param('name'), async (registry, id, name) => {
    const key = c.req.param('key') ?? '';
    if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(key)) throw new NodeRequestError('invalid', 'Invalid variable name');
    await change(c, registry, id, name, 'node-app-env', { method: 'DELETE', path: `/api/v1/secrets/${name}/${key}` });
    return c.json(success({ appName: name, key }));
  })
);

// ============ Custom domains of a worker's apps (M5) ============

const DOMAIN_STATES: readonly CustomDomainState[] = ['none', 'pending', 'verified', 'unverifiable', 'blocked'];

/**
 * What the worker says of a domain, field by field. Its DNS check is against its
 * own public address, and it gets the certificate: this server takes no part in serving it.
 */
function domainStatusOf(raw: unknown, app: string): CustomDomainStatus {
  const data = (raw ?? {}) as Record<string, unknown>;
  const state = DOMAIN_STATES.find(s => s === data.state);
  if (!state) throw unusable();
  const text = (value: unknown): string => (typeof value === 'string' ? value.slice(0, 1_000) : '');
  const dns = data.dns as Record<string, unknown> | null | undefined;
  const certificate = data.certificate as Record<string, unknown> | null | undefined;
  return {
    app,
    domain: text(data.domain) || null,
    state,
    routed: data.routed === true,
    records: (Array.isArray(data.records) ? data.records : []).slice(0, 16).flatMap(record => {
      const type = (['CNAME', 'A', 'AAAA'] as const).find(t => t === record?.type);
      return type ? [{ type, name: text(record.name), value: text(record.value), use: text(record.use) }] : [];
    }),
    dns: dns ? { resolves: dns.resolves === true, pointsHere: dns.pointsHere === true } : null,
    certificate: certificate
      ? { status: text(certificate.status), notAfter: text(certificate.notAfter) || null, issuer: text(certificate.issuer) }
      : null,
    message: text(data.message),
  };
}

nodes.get('/:id/apps/:name/domain', c =>
  withApp(c, c.req.param('name'), async (registry, id, name) =>
    c.json(success(domainStatusOf(await registry.read(id, `/api/v1/apps/${name}/domain`, APP_DOMAINS_SURFACE_VERSION), name)))
  )
);

nodes.put('/:id/apps/:name/domain', async c => {
  const body = (await c.req.json().catch(() => null)) as { domain?: unknown } | null;
  return withApp(c, c.req.param('name'), async (registry, id, name) => {
    const domain = body?.domain ?? '';
    // An unreadable body must not clear the domain.
    if (typeof body !== 'object' || body === null || Array.isArray(body) || typeof domain !== 'string') {
      throw new NodeRequestError('invalid', 'domain must be a string. Leave it out to remove the domain.');
    }
    const data = await change(c, registry, id, name, 'custom-domain-set', {
      method: 'PUT',
      path: `/api/v1/apps/${name}/domain`,
      body: { type: 'application/json', content: JSON.stringify({ domain }) },
      since: APP_DOMAINS_SURFACE_VERSION,
    });
    return c.json(success({ status: domainStatusOf((data as { status?: unknown } | undefined)?.status, name) }));
  });
});

// Recorded only once it is verified: a page may ask again and again until DNS has the record.
nodes.post('/:id/apps/:name/domain/verify', c =>
  withApp(c, c.req.param('name'), async (registry, id, name) => {
    const auth = changer(c);
    const status = domainStatusOf(
      await registry.write(id, {
        method: 'POST',
        path: `/api/v1/apps/${name}/domain/verify`,
        since: APP_DOMAINS_SURFACE_VERSION,
      }),
      name
    );
    if (status.state === 'verified') {
      await logActivityFor(auth, {
        action: 'domain-verified',
        detail: `${status.domain} for ${name} on node ${await registry.nodeName(id)}`,
      });
    }
    return c.json(success(status));
  })
);

export default nodes;
