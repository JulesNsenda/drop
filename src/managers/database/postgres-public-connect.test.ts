/**
 * PostgreSQL lets every role connect to every database unless told otherwise.
 * DROP takes that away on every start, on both the fresh and the adopted path.
 */

import { PostgresServer } from './postgres-server';

type Notice = [level: 'info' | 'warn', message: string];

interface Internals {
  pool: unknown;
  paths: unknown;
  restrictPublicConnect(): Promise<void>;
}

function build(query?: jest.Mock): { server: PostgresServer; internals: Internals; notices: Notice[] } {
  const notices: Notice[] = [];
  const server = new PostgresServer({
    dropRoot: '/tmp/drop-test',
    onNotice: (level, m) => notices.push([level, m]),
  });
  const internals = server as unknown as Internals;
  if (query) internals.pool = { query };
  return { server, internals, notices };
}

const revokes = (query: jest.Mock): string[] =>
  query.mock.calls.map(([sql]) => String(sql)).filter((sql) => sql.startsWith('REVOKE'));

describe('PostgresServer.restrictPublicConnect', () => {
  it('revokes on every database PUBLIC can connect to, quoting the name', async () => {
    const query = jest.fn(async (sql: string) =>
      sql.startsWith('REVOKE') ? { rows: [] } : { rows: [{ name: 'postgres' }, { name: 'we"ird' }] }
    );
    const { internals, notices } = build(query);
    await internals.restrictPublicConnect();
    expect(revokes(query)).toEqual([
      'REVOKE CONNECT ON DATABASE "postgres" FROM PUBLIC',
      'REVOKE CONNECT ON DATABASE "we""ird" FROM PUBLIC',
    ]);
    expect(notices).toEqual([['info', expect.stringContaining('postgres, we"ird')]]);
  });

  it('does and says nothing once every database is closed', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });
    const { internals, notices } = build(query);
    await internals.restrictPublicConnect();
    expect(revokes(query)).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('warns about a database it cannot close and still closes the rest', async () => {
    const query = jest.fn(async (sql: string) => {
      if (sql.includes('"gone"')) throw new Error('does not exist');
      return { rows: sql.startsWith('REVOKE') ? [] : [{ name: 'gone' }, { name: 'template1' }] };
    });
    const { internals, notices } = build(query);
    await expect(internals.restrictPublicConnect()).resolves.toBeUndefined();
    expect(notices[0]).toEqual(['warn', expect.stringContaining('"gone": does not exist')]);
    expect(notices[1]).toEqual(['info', expect.stringContaining('on: template1.')]);
  });

  it('never throws when the lookup itself fails', async () => {
    const { internals, notices } = build(jest.fn().mockRejectedValue(new Error('boom')));
    await expect(internals.restrictPublicConnect()).resolves.toBeUndefined();
    expect(notices).toEqual([['warn', expect.stringContaining('boom')]]);
  });
});

describe('PostgresServer.createDatabase', () => {
  it('closes a new database to PUBLIC straight away, not at the next start', async () => {
    const query = jest.fn().mockResolvedValue({ rows: [] });
    const { server } = build(query);
    await server.createDatabase('drop_internal');
    expect(query.mock.calls.map(([sql]) => sql)).toEqual([
      'CREATE DATABASE "drop_internal"',
      'REVOKE CONNECT ON DATABASE "drop_internal" FROM PUBLIC',
    ]);
  });
});

describe('PostgresServer.start', () => {
  it.each([
    ['a server it adopts', true],
    ['a server it starts', false],
  ])('restricts public CONNECT on %s', async (_name, alreadyRunning) => {
    const { server, internals } = build();
    internals.paths = {};
    const stub = (method: string, value?: unknown): jest.SpyInstance =>
      jest.spyOn(server as unknown as Record<string, () => Promise<unknown>>, method).mockResolvedValue(value);
    stub('isServerRunning', alreadyRunning);
    for (const m of [
      'resolveActiveSocketDir', 'initializePool', 'secureSuperuser', 'reportServerVersion',
      'cleanupStaleFiles', 'startServer', 'waitForStartup',
    ]) stub(m);
    const restrict = stub('restrictPublicConnect');
    await server.start();
    expect(restrict).toHaveBeenCalledTimes(1);
    expect(server.getStatus()).toBe('running');
  });
});
