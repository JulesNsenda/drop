/**
 * The features a worker does not support (multi-node M1): each predicate, and
 * the lines `workerStateViolations` makes of them. That a violation shuts the
 * private door is covered in `worker-node.test.ts` and `platform.private-door.test.ts`;
 * how a config file is loaded, or set aside, in `app-config.test.ts`.
 */
import { ORDINARY_APPS, appConfig } from './__testutils__/app-configs';
import { WORKER_UNSUPPORTED, workerStateViolations, type WorkerUnsupportedFeature } from './worker-state';

const ACCESS = { mode: 'drop-users', allow: [] };
const DROP_MCP = { path: '/mcp', auth: 'drop', source: 'declared' };

function feature(id: WorkerUnsupportedFeature['id']): WorkerUnsupportedFeature {
  return WORKER_UNSUPPORTED.find(f => f.id === id)!;
}

const uses = (id: WorkerUnsupportedFeature['id'], value: unknown): boolean => feature(id).uses(value);

describe('WORKER_UNSUPPORTED', () => {
  it('covers access rules, API scopes and DROP-guarded MCP, each with the field that holds it', () => {
    expect(WORKER_UNSUPPORTED.map(f => [f.id, f.field])).toEqual([
      ['access', 'access'],
      ['api-scopes', 'grantedApiScopes'],
      ['mcp-auth-drop', 'mcp'],
    ]);
  });

  it.each<[string, unknown, boolean]>([
    ['no value', undefined, false],
    ['an empty key in the file', null, false],
    ['a rule that allows nobody', ACCESS, true],
    ['a rule with shares and guests', { ...ACCESS, allow: ['u1'], guests: ['guest:1'] }, true],
    ['a value that is not a rule', 'off', true],
    ['false', false, true],
  ])('access: %s', (_label, value, expected) => {
    expect(uses('access', value)).toBe(expected);
  });

  it.each<[string, unknown, boolean]>([
    ['no value', undefined, false],
    ['an empty key in the file', null, false],
    ['an empty list', [], false],
    ['a granted scope', ['users:create'], true],
    ['a bare string', 'users:create', true],
    ['an empty string', '', true],
  ])('api-scopes: %s', (_label, value, expected) => {
    expect(uses('api-scopes', value)).toBe(expected);
  });

  it.each<[string, unknown, boolean]>([
    ['no value', undefined, false],
    ['an empty key in the file', null, false],
    ['auth none', { path: '/mcp', auth: 'none', source: 'declared' }, false],
    ['a block with no auth', { path: '/mcp' }, false],
    ['an empty auth key', { path: '/mcp', auth: null }, false],
    ['auth drop', DROP_MCP, true],
    ['auth drop on an inferred endpoint', { ...DROP_MCP, source: 'inferred' }, true],
    ['an auth that is neither', { ...DROP_MCP, auth: 'Drop' }, true],
    ['a list', ['drop'], true],
    ['an empty list', [], true],
    ['a bare string', 'drop', true],
    ['false', false, true],
  ])('mcp-auth-drop: %s', (_label, value, expected) => {
    expect(uses('mcp-auth-drop', value)).toBe(expected);
  });

  it('says what is unsupported without naming an app or a remedy, so a refused write can say it too', () => {
    for (const { what, remedy } of WORKER_UNSUPPORTED) {
      expect(what).toMatch(/not supported on a worker\.$/);
      expect(what).not.toContain('shop');
      expect(what).not.toMatch(/\/api\/|data\/|DELETE|PUT/);
      expect(remedy('shop')).toContain('/shop');
    }
  });

  it('says that clearing the scopes restarts the app', () => {
    expect(feature('api-scopes').remedy('shop')).toMatch(/which restarts the app/);
  });

  it('offers deleting the app before stopping DROP for mcp, and says what each costs', () => {
    const remedy = feature('mcp-auth-drop').remedy('shop');
    expect(remedy).toMatch(/^Either delete the app \(DELETE \/api\/v1\/apps\/shop: its secrets and data are lost\)/);
    expect(remedy).not.toMatch(/keepData/);
    expect(remedy.indexOf('delete the app')).toBeLessThan(remedy.indexOf('stop DROP'));
    expect(remedy).toMatch(/stop DROP \(this takes every app offline\)/);
  });
});

describe('workerStateViolations', () => {
  it('passes an ordinary worker, and a node with no apps', () => {
    expect(workerStateViolations(ORDINARY_APPS, [])).toEqual([]);
    expect(workerStateViolations([], [])).toEqual([]);
  });

  it('names the app, what is unsupported and the remedy for each feature', () => {
    const lines = workerStateViolations(
      [appConfig('shop', { access: ACCESS, grantedApiScopes: ['users:create'], mcp: DROP_MCP })],
      []
    );
    expect(lines).toEqual(
      WORKER_UNSUPPORTED.map(f => `App 'shop': ${f.what} ${f.remedy('shop')}`)
    );
    expect(lines[0]).toMatch(/DELETE \/api\/v1\/apps\/shop\/access/);
    expect(lines[1]).toMatch(/PUT \/api\/v1\/apps\/shop\/capabilities and \{"scopes":\[\]\}/);
    expect(lines[2]).toMatch(/data\/appconf\/webapps\/shop\.yaml/);
  });

  it('gives one line per app and feature, by app and then by feature, whatever order it is given them in', () => {
    const apps = [
      appConfig('zulu', { access: ACCESS }),
      appConfig('plain'),
      appConfig('al-2', { access: ACCESS }),
      appConfig('al', { mcp: DROP_MCP, grantedApiScopes: ['users:create'], access: ACCESS }),
    ];
    const lines = workerStateViolations(apps, []);

    expect(lines.map(line => line.match(/^App '([^']+)'/)![1])).toEqual(['al', 'al', 'al', 'al-2', 'zulu']);
    expect(lines[0]).toMatch(/Access rules/);
    expect(lines[1]).toMatch(/DROP API scopes/);
    expect(lines[2]).toMatch(/mcp\.auth/);
    expect(workerStateViolations([...apps].reverse(), [])).toEqual(lines);
  });

  it.each<[string, string]>([
    ['log-forging characters', 'x\n[ERROR] forged | \u001b[2J\u2028'],
    ['two dots, which the routes refuse', 'my..shop'],
    ['a space', 'my shop'],
    ['more characters than the API takes', 'y'.repeat(65)],
    ['a path', '../shop'],
  ])('builds no URL or path from a name with %s', (_label, name) => {
    const lines = workerStateViolations(
      [appConfig(name, { access: ACCESS, grantedApiScopes: ['users:create'], mcp: DROP_MCP })],
      []
    );
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line).not.toMatch(/[\n\u001b\u2028|[\]]|\/api\/|\.yaml/);
      expect(line).toMatch(/cannot be used in a URL or a path.*stop|cannot be used in a URL or a path.*DROP stopped/);
    }
  });

  it.each(['my.app', '_worker', '-cache', 'y'.repeat(64)])(
    'gives %s, which the routes accept, the normal remedies',
    name => {
      const lines = workerStateViolations(
        [appConfig(name, { access: ACCESS, grantedApiScopes: ['users:create'], mcp: DROP_MCP })],
        []
      );
      expect(lines).toEqual(WORKER_UNSUPPORTED.map(f => `App '${name}': ${f.what} ${f.remedy(name)}`));
    }
  );

  it('gives one line per config file that could not be loaded, after the apps, ending with the restart', () => {
    const lines = workerStateViolations(
      [appConfig('shop', { access: ACCESS })],
      ['web.yaml.unreadable-200', 'api.yml.unreadable-100']
    );

    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^App 'shop'/);
    expect(lines[1]).toMatch(/data\/appconf\/webapps\/api\.yml\.unreadable-100 could not be loaded/);
    expect(lines[2]).toMatch(/data\/appconf\/webapps\/web\.yaml\.unreadable-200 could not be loaded/);
    expect(lines[1]).toMatch(/may be running without its access rule/);
    expect(lines[1]).toMatch(/Stop DROP \(this takes every app offline\), then repair the file/);
    expect(lines[1]).toMatch(/newer file of that name may exist by then/);
    expect(lines[1]).toMatch(/do not overwrite it, then delete the set-aside file\)/);
    expect(lines[1]).toMatch(/remove it if the app has been deleted since\. Then restart DROP\.$/);
  });

  it('shows an unusual file name safely, and not as a path', () => {
    const [line] = workerStateViolations([], ['a b\n.yaml.unreadable-1']);
    expect(line).toContain("'a?b?.yaml.unreadable-1' in data/appconf/webapps");
    expect(line).not.toMatch(/\n|data\/appconf\/webapps\/a/);
  });
});
