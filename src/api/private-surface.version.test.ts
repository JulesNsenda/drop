/**
 * `PRIVATE_SURFACE_VERSION` is tied to what the private door admits. A control
 * plane reads the version from `/admin/node` to know which routes a worker
 * offers, so a surface that changes under an unchanged version would make an
 * old worker and a new one look alike.
 */
import { METHODS } from 'http';
import {
  PRIVATE_SURFACE_PATHS,
  PRIVATE_SURFACE_VERSION,
  PRIVATE_SURFACE_WRITES,
  privateSurfaceAllows,
} from './private-surface';

const reads = (...paths: string[]): string[] => paths.flatMap(path => [`GET ${path}`, `HEAD ${path}`]);

const V1 = reads('/api/v1/admin/node', '/api/v1/health');
const V2 = [
  ...V1,
  ...reads(
    '/api/v1/apps',
    '/api/v1/apps/:name',
    '/api/v1/deploys',
    '/api/v1/logs/:name',
    '/api/v1/logs/:name/build',
    '/api/v1/logs/:name/stream'
  ),
];

const V3 = [
  ...V2,
  ...reads('/api/v1/apps/:name/rollback', '/api/v1/secrets/:name', '/api/v1/git/tokens'),
  'POST /api/v1/apps/:name/source',
  'POST /api/v1/apps/:name/start',
  'POST /api/v1/apps/:name/stop',
  'POST /api/v1/apps/:name/restart',
  'POST /api/v1/apps/:name/redeploy',
  'POST /api/v1/apps/:name/rollback',
  'POST /api/v1/apps/:name/promote',
  'DELETE /api/v1/apps/:name',
  'POST /api/v1/git/deploy',
  'PUT /api/v1/secrets/:name',
  'DELETE /api/v1/secrets/:name/:key',
];

/**
 * What each version admits. Rows are history: a changed surface gets a new
 * version and a new row, and a row that has shipped is never edited.
 */
const SURFACES: Record<number, string[]> = {
  1: V1,
  2: V2,
  3: V3,
  4: [
    ...V3,
    ...reads('/api/v1/apps/:name/domain'),
    'PUT /api/v1/apps/:name/domain',
    'POST /api/v1/apps/:name/domain/verify',
  ],
};

/** A listed path as a request for it is written. */
const asked = (path: string): string => path.replace(':name', 'demo').replace(':key', 'API_KEY');

/** Read off the door's own check, every method on every listed path, so that one admitted by mistake is seen. */
function surfaceOfTheDoor(): string[] {
  const paths = [...new Set([...PRIVATE_SURFACE_PATHS, ...PRIVATE_SURFACE_WRITES.map(write => write.path)])];
  return paths.flatMap(path =>
    METHODS.filter(method => privateSurfaceAllows(method, asked(path))).map(method => `${method} ${path}`)
  );
}

describe('PRIVATE_SURFACE_VERSION', () => {
  it('names the surface the door has: a change to either needs a bump and a new row', () => {
    expect(surfaceOfTheDoor().sort()).toEqual([...SURFACES[PRIVATE_SURFACE_VERSION]].sort());
  });

  it('is the newest row', () => {
    expect(PRIVATE_SURFACE_VERSION).toBe(Math.max(...Object.keys(SURFACES).map(Number)));
  });
});
