/**
 * `PRIVATE_SURFACE_VERSION` is tied to what the private door admits. A control
 * plane reads the version from `/admin/node` to know which routes a worker
 * offers, so a surface that changes under an unchanged version would make an
 * old worker and a new one look alike.
 */
import { METHODS } from 'http';
import { PRIVATE_SURFACE_PATHS, PRIVATE_SURFACE_VERSION, privateSurfaceAllows } from './private-surface';

interface Surface {
  methods: string[];
  paths: string[];
}

/**
 * What each version admits. Rows are history: a changed surface gets a new
 * version and a new row, and a row that has shipped is never edited.
 */
const SURFACES: Record<number, Surface> = {
  1: { methods: ['GET', 'HEAD'], paths: ['/api/v1/admin/node', '/api/v1/health'] },
  2: {
    methods: ['GET', 'HEAD'],
    paths: [
      '/api/v1/admin/node',
      '/api/v1/apps',
      '/api/v1/apps/:name',
      '/api/v1/deploys',
      '/api/v1/health',
      '/api/v1/logs/:name',
      '/api/v1/logs/:name/build',
      '/api/v1/logs/:name/stream',
    ],
  },
};

/** A listed path as a request for it is written. */
const asked = (path: string): string => path.replace(':name', 'demo');

/** Read off the door's own check, so a method added there is seen as well as a path added to the list. */
function surfaceOfTheDoor(): Surface {
  const paths = [...PRIVATE_SURFACE_PATHS].sort();
  const methods = METHODS.filter(method => paths.some(path => privateSurfaceAllows(method, asked(path)))).sort();
  return { methods, paths };
}

describe('PRIVATE_SURFACE_VERSION', () => {
  it('names the surface the door has: a change to either needs a bump and a new row', () => {
    expect(surfaceOfTheDoor()).toEqual(SURFACES[PRIVATE_SURFACE_VERSION]);
  });

  it('is the newest row', () => {
    expect(PRIVATE_SURFACE_VERSION).toBe(Math.max(...Object.keys(SURFACES).map(Number)));
  });

  it('admits every listed path by every listed method, and no path by another', () => {
    const { methods, paths } = SURFACES[PRIVATE_SURFACE_VERSION];
    for (const path of paths) {
      for (const method of METHODS) {
        expect({ method, path, allowed: privateSurfaceAllows(method, asked(path)) }).toEqual({
          method,
          path,
          allowed: methods.includes(method),
        });
      }
    }
  });
});
