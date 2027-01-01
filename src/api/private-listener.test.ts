/**
 * PrivateListener state machine, against a fake `bind` and fake timers. The
 * real-socket behaviour through ApiServer is in `server.private-listener.test.ts`.
 */
import { EventEmitter } from 'events';
import type { Socket } from 'net';
import { gateVerdict } from './__testutils__/gate-verdict';
import { PrivateListener, type GateVerdict } from './private-listener';

type Listener = Awaited<ReturnType<ConstructorParameters<typeof PrivateListener>[0]['bind']>>;

// The module private-listener calls through, not an ES namespace copy of it, so it can be spied on.
const ipAddress: typeof import('../utils/ip-address') = require('../utils/ip-address');

/** What `serve()` returns, as far as PrivateListener touches it. */
class FakeServer extends EventEmitter {
  closeCalls = 0;
  connectionsClosed = 0;
  constructor(private readonly onClose: () => void) {
    super();
  }
  close(): void {
    this.closeCalls++;
    this.onClose();
  }
  closeAllConnections(): void {
    this.connectionsClosed++;
  }
}

describe('PrivateListener', () => {
  const BACKOFF = { initialMs: 1_000, maxMs: 4_000 };
  let violations: string[];
  let peers: string[];
  let guards: Map<string, (socket: Socket) => void>;
  let bindFailures: Map<string, string | Error>;
  let bindCalls: string[];
  let closed: string[];
  let servers: Map<string, FakeServer>;
  let logs: Array<[string, string]>;

  function make(hosts: string[], overrides?: Partial<ConstructorParameters<typeof PrivateListener>[0]>): PrivateListener {
    const pl = new PrivateListener({
      hosts,
      gate: () => gateVerdict(violations, peers),
      bind: async (host, onConnection) => {
        bindCalls.push(host);
        guards.set(host, onConnection);
        const failure = bindFailures.get(host);
        if (failure) throw typeof failure === 'string' ? new Error(failure) : failure;
        return fakeServer(host) as unknown as Listener;
      },
      log: (level, message) => logs.push([level, message]),
      backoff: BACKOFF,
      recheckMs: BACKOFF.maxMs,
      ...overrides,
    });
    pl.arm();
    return pl;
  }

  /** A server for `host`, the latest one of which `servers` holds. */
  function fakeServer(host: string): FakeServer {
    const server = new FakeServer(() => closed.push(host));
    servers.set(host, server);
    return server;
  }

  /**
   * A `bind` that holds `heldHost` until the test settles it, and opens any other
   * address at once.
   */
  function heldBind(heldHost: string): {
    bind: (host: string) => Promise<Listener>;
    open: () => FakeServer;
    fail: (error: Error) => void;
  } {
    let resolve: (listener: Listener) => void = () => undefined;
    let reject: (error: Error) => void = () => undefined;
    return {
      bind: host => {
        bindCalls.push(host);
        if (host !== heldHost) return Promise.resolve(fakeServer(host) as unknown as Listener);
        return new Promise<Listener>((res, rej) => {
          resolve = res;
          reject = rej;
        });
      },
      open: () => {
        const server = fakeServer(heldHost);
        resolve(server as unknown as Listener);
        return server;
      },
      fail: error => reject(error),
    };
  }

  /** A gate that records when it ran, in ms since it was made, and answers with `answer`. */
  function timedGate(answer: () => GateVerdict = () => gateVerdict(violations, peers)): {
    gate: () => GateVerdict;
    at: number[];
  } {
    const at: number[] = [];
    const start = Date.now();
    return {
      at,
      gate: () => {
        at.push(Date.now() - start);
        return answer();
      },
    };
  }

  function socket(remoteAddress: string | undefined): Socket & { destroy: jest.Mock } {
    return { remoteAddress, destroy: jest.fn() } as unknown as Socket & { destroy: jest.Mock };
  }

  /** Hand a connection to the guard of an open server; true when it was left alone. */
  function admits(remote: string | undefined, host = '10.99.0.2'): boolean {
    const connection = socket(remote);
    guards.get(host)!(connection);
    return connection.destroy.mock.calls.length === 0;
  }

  /** An Error whose message throws when read; `onRead` sees the moment it is. */
  function unreadableError(onRead: () => void = () => undefined): Error {
    return Object.defineProperty(new Error(), 'message', {
      get: () => {
        onRead();
        throw new Error('no message');
      },
    });
  }

  beforeEach(() => {
    jest.useFakeTimers();
    violations = [];
    peers = ['10.99.0.0/24'];
    guards = new Map();
    bindFailures = new Map();
    bindCalls = [];
    closed = [];
    servers = new Map();
    logs = [];
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('opens every host when the gate is clear, and keeps one slow re-check timer', async () => {
    const pl = make(['10.99.0.2', '10.99.0.3']);
    await pl.reevaluate();

    expect(pl.status()).toEqual({
      state: 'open',
      addresses: ['10.99.0.2', '10.99.0.3'],
      lastCheck: { violations: [] },
      bindErrors: [],
    });
    expect(jest.getTimerCount()).toBe(1);
    pl.stop();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does nothing until it is armed', async () => {
    const pl = new PrivateListener({
      hosts: ['10.99.0.2'],
      gate: () => gateVerdict(),
      bind: async host => {
        bindCalls.push(host);
        return new FakeServer(() => undefined) as unknown as Listener;
      },
    });
    await pl.reevaluate();
    expect(pl.status().lastCheck).toBeNull();
    expect(bindCalls).toEqual([]);
    expect(pl.status().state).toBe('closed');

    pl.arm();
    await pl.reevaluate();
    expect(pl.status().state).toBe('open');
    pl.stop();
  });

  it('stays closed and binds nothing while the gate reports violations', async () => {
    violations = ['isolation is none'];
    const pl = make(['10.99.0.2']);
    await pl.reevaluate();

    expect(pl.status()).toEqual({
      state: 'closed',
      addresses: [],
      lastCheck: { violations: ['isolation is none'] },
      bindErrors: [],
    });
    expect(bindCalls).toEqual([]);
    pl.stop();
  });

  it('opens on its own once a violation clears, with no reevaluate call (wg0 coming up late)', async () => {
    violations = ['10.99.0.2 is not assigned to interface wg0'];
    const pl = make(['10.99.0.2']);
    await pl.reevaluate();
    await jest.advanceTimersByTimeAsync(3_000);
    expect(pl.status().state).toBe('closed');
    expect(bindCalls).toEqual([]);

    violations = [];
    await jest.advanceTimersByTimeAsync(4_000);
    expect(pl.status()).toMatchObject({ state: 'open', addresses: ['10.99.0.2'], lastCheck: { violations: [] } });
    pl.stop();
  });

  it('logs a persistent violation once at warn, not once per re-check', async () => {
    violations = ['signup is on'];
    const pl = make(['10.99.0.2']);
    await pl.reevaluate();
    await jest.advanceTimersByTimeAsync(2_500); // stays below the backoff cap
    const lines = logs.filter(([, m]) => /signup is on/.test(m));
    expect(lines).toHaveLength(1);
    expect(lines[0][0]).toBe('warn');
    pl.stop();
  });

  it('escalates a violation that outlasts the whole backoff to error, exactly once', async () => {
    violations = ['signup is on'];
    const pl = make(['10.99.0.2']);
    await pl.reevaluate();
    await jest.advanceTimersByTimeAsync(60_000);

    expect(logs.filter(([level]) => level === 'error')).toHaveLength(1);
    expect(logs.filter(([level, m]) => level === 'error' && /is closed:.*signup is on/.test(m))).toHaveLength(1);
    expect(logs.filter(([level]) => level === 'warn')).toHaveLength(1);
    pl.stop();
  });

  it('escalates again for a new violation after the old one cleared', async () => {
    violations = ['signup is on'];
    const pl = make(['10.99.0.2']);
    await pl.reevaluate();
    await jest.advanceTimersByTimeAsync(20_000);
    expect(logs.filter(([level]) => level === 'error')).toHaveLength(1);

    violations = [];
    await jest.advanceTimersByTimeAsync(4_000);
    expect(pl.status().state).toBe('open');

    violations = ['auth is off'];
    await jest.advanceTimersByTimeAsync(4_000); // the slow re-check notices
    await jest.advanceTimersByTimeAsync(30_000);
    expect(logs.filter(([level, m]) => level === 'error' && /auth is off/.test(m))).toHaveLength(1);
    pl.stop();
  });

  it('opens once the violation clears, and closes again when one appears', async () => {
    violations = ['not on wg0'];
    const pl = make(['10.99.0.2']);
    await pl.reevaluate();
    expect(pl.status().state).toBe('closed');

    violations = [];
    await pl.reevaluate();
    expect(pl.status().state).toBe('open');

    violations = ['an app has an access gate'];
    await pl.reevaluate();
    expect(pl.status()).toMatchObject({ state: 'closed', addresses: [], lastCheck: { violations: ['an app has an access gate'] } });
    expect(closed).toEqual(['10.99.0.2']);
    expect(servers.get('10.99.0.2')!.connectionsClosed).toBe(1);
    pl.stop();
  });

  it('treats a throwing gate as a violation instead of rejecting', async () => {
    const pl = make(['10.99.0.2'], {
      gate: () => {
        throw new Error('boom');
      },
    });
    await expect(pl.reevaluate()).resolves.toBeUndefined();
    expect(pl.status().state).toBe('closed');
    expect(pl.status().lastCheck!.violations[0]).toMatch(/boom/);
    pl.stop();
  });

  it('reports a gate that throws a non-Error value as a violation', async () => {
    const pl = make(['10.99.0.2'], {
      gate: () => {
        throw 'plain string';
      },
    });
    await pl.reevaluate();
    expect(pl.status().state).toBe('closed');
    expect(pl.status().lastCheck!.violations[0]).toMatch(/plain string/);
    pl.stop();
  });

  it('records a bind that rejects with a non-Error value, and keeps retrying', async () => {
    const pl = make(['10.99.0.2'], {
      bind: async () => {
        throw 'no such address';
      },
    });
    await pl.reevaluate();
    expect(pl.status().state).toBe('binding');
    expect(pl.status().bindErrors).toEqual([{ address: '10.99.0.2', error: 'no such address' }]);
    pl.stop();
  });

  it('fails closed, and keeps retrying, when an evaluation itself throws', async () => {
    let broken = true;
    const pl = make(['10.99.0.2'], {
      // not a verdict: reading it throws outside the gate's own try
      gate: () => (broken ? (undefined as unknown as GateVerdict) : gateVerdict()),
    });
    await expect(pl.reevaluate()).resolves.toBeUndefined();
    expect(pl.status().state).toBe('closed');
    expect(pl.status().lastCheck!.violations[0]).toMatch(/^Private listener error: /);
    expect(logs.some(([level, m]) => level === 'warn' && /Private listener error/.test(m))).toBe(true);

    broken = false;
    await jest.advanceTimersByTimeAsync(1_000);
    expect(pl.status().state).toBe('open');
    pl.stop();
  });

  it('survives a throwing log: the chain stays alive and a later reevaluate still runs the gate', async () => {
    const pl = make(['10.99.0.2'], {
      log: () => {
        throw new Error('log sink is broken');
      },
    });
    violations = ['not on wg0'];
    await expect(pl.reevaluate()).resolves.toBeUndefined();
    expect(pl.status().state).toBe('closed');

    violations = [];
    await expect(pl.reevaluate()).resolves.toBeUndefined();
    expect(pl.status().state).toBe('open');
    pl.stop();
  });

  it('closes with a reason when it has no address to open, even when the gate is clear', async () => {
    const pl = make([]);
    await pl.reevaluate();
    expect(pl.status().state).toBe('closed');
    expect(pl.status().lastCheck!.violations).toEqual(['No private address is configured to open.']);
    pl.stop();
  });

  it('with no host, warns once and leaves no timer pending, not even an earlier one', async () => {
    violations = ['wg0 is down'];
    const pl = make([]);
    await pl.reevaluate();
    expect(jest.getTimerCount()).toBe(1);

    violations = [];
    await pl.reevaluate();
    await pl.reevaluate();
    expect(jest.getTimerCount()).toBe(0);
    expect(logs.filter(([, m]) => /no address/.test(m))).toEqual([
      ['warn', 'Private API listener has no address to open'],
    ]);
    pl.stop();
  });

  it('retries a failed bind with doubling backoff, capped, and opens when the address appears', async () => {
    bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
    const pl = make(['10.99.0.2']);
    await pl.reevaluate();
    expect(pl.status().state).toBe('binding');
    expect(pl.status().bindErrors).toEqual([{ address: '10.99.0.2', error: 'listen EADDRNOTAVAIL' }]);
    expect(bindCalls).toHaveLength(1);

    await jest.advanceTimersByTimeAsync(999);
    expect(bindCalls).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1); // 1s
    expect(bindCalls).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(2_000); // then 2s
    expect(bindCalls).toHaveLength(3);
    await jest.advanceTimersByTimeAsync(4_000); // then 4s (the cap)
    expect(bindCalls).toHaveLength(4);
    await jest.advanceTimersByTimeAsync(4_000); // stays at the cap
    expect(bindCalls).toHaveLength(5);
    expect(pl.status().state).toBe('binding');

    bindFailures.clear();
    await jest.advanceTimersByTimeAsync(4_000);
    expect(pl.status()).toMatchObject({ state: 'open', addresses: ['10.99.0.2'], lastCheck: { violations: [] }, bindErrors: [] });
    pl.stop();
  });

  it('logs the failure once per state change, not once per retry', async () => {
    bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
    const pl = make(['10.99.0.2']);
    await pl.reevaluate();
    await jest.advanceTimersByTimeAsync(20_000);
    expect(bindCalls.length).toBeGreaterThan(3);
    // once at warn, and once at error when it has lasted to the cap
    expect(logs.filter(([, m]) => /waiting to bind/.test(m)).map(([level]) => level)).toEqual(['warn', 'error']);

    bindFailures.clear();
    await jest.advanceTimersByTimeAsync(4_000);
    expect(logs.filter(([, m]) => /is open/.test(m))).toHaveLength(1);
    pl.stop();
  });

  it('logs a bind that is merely late at warn, but an address already in use at error', async () => {
    bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL: address not available');
    const late = make(['10.99.0.2']);
    await late.reevaluate();
    expect(logs.find(([, m]) => /waiting to bind/.test(m))![0]).toBe('warn');
    late.stop();

    logs = [];
    // Wrapped as ApiServer's listen() does it: the system error is the cause.
    bindFailures.set(
      '10.99.0.3',
      new Error('listen EADDRINUSE: address already in use 10.99.0.3:3000', { cause: { code: 'EADDRINUSE' } })
    );
    const taken = make(['10.99.0.3']);
    await taken.reevaluate();
    expect(logs.find(([, m]) => /waiting to bind/.test(m))![0]).toBe('error');
    taken.stop();

    // One taken address is enough, whatever keeps the others shut.
    logs = [];
    bindFailures.set('10.99.0.2', new Error('listen EADDRNOTAVAIL', { cause: { code: 'EADDRNOTAVAIL' } }));
    const mixed = make(['10.99.0.2', '10.99.0.3']);
    await mixed.reevaluate();
    expect(logs.find(([, m]) => /waiting to bind/.test(m))![0]).toBe('error');
    mixed.stop();
  });

  it('logs a bind failure at error once it has lasted until the delay is at its cap', async () => {
    bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
    const pl = make(['10.99.0.2']);
    await pl.reevaluate();
    await jest.advanceTimersByTimeAsync(1_000); // the delay is 2s
    expect(logs.filter(([level]) => level === 'error')).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(2_000); // and now 4s, its cap
    expect(logs.filter(([level]) => level === 'error')).toEqual([
      ['error', expect.stringMatching(/waiting to bind.*EADDRNOTAVAIL/)],
    ]);
    pl.stop();
  });

  it('reads the level from the error’s code, not from its text', async () => {
    bindFailures.set('10.99.0.2', 'a message that merely mentions EADDRINUSE');
    const text = make(['10.99.0.2']);
    await text.reevaluate();
    expect(logs.find(([, m]) => /waiting to bind/.test(m))![0]).toBe('warn');
    text.stop();

    logs = [];
    bindFailures.set('10.99.0.3', Object.assign(new Error('in use'), { code: 'EADDRINUSE' }));
    const unwrapped = make(['10.99.0.3']);
    await unwrapped.reevaluate();
    expect(logs.find(([, m]) => /waiting to bind/.test(m))![0]).toBe('error');
    unwrapped.stop();
  });

  it('holds one current error per host, however often it fails', async () => {
    bindFailures.set('10.99.0.2', 'first');
    const pl = make(['10.99.0.2']);
    await pl.reevaluate();
    bindFailures.set('10.99.0.2', 'second');
    await jest.advanceTimersByTimeAsync(1_000);
    await jest.advanceTimersByTimeAsync(2_000);
    expect(pl.status().bindErrors).toEqual([{ address: '10.99.0.2', error: 'second' }]);
    pl.stop();
  });

  it('replaces a host’s server error with its later bind error', async () => {
    const pl = make(['10.99.0.2']);
    await pl.reevaluate();
    bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
    servers.get('10.99.0.2')!.emit('error', new Error('accept EMFILE'));
    expect(pl.status().bindErrors).toEqual([{ address: '10.99.0.2', error: 'accept EMFILE' }]);

    await jest.advanceTimersByTimeAsync(1_000);
    expect(pl.status().bindErrors).toEqual([{ address: '10.99.0.2', error: 'listen EADDRNOTAVAIL' }]);
    pl.stop();
  });

  it('reports partial, with the failed host in bindErrors, when only some hosts are open', async () => {
    bindFailures.set('10.99.0.3', 'listen EADDRNOTAVAIL');
    const pl = make(['10.99.0.2', '10.99.0.3']);
    await pl.reevaluate();
    expect(pl.status()).toEqual({
      state: 'partial',
      addresses: ['10.99.0.2'],
      lastCheck: { violations: [] },
      bindErrors: [{ address: '10.99.0.3', error: 'listen EADDRNOTAVAIL' }],
    });

    await jest.advanceTimersByTimeAsync(1_000);
    expect(bindCalls).toEqual(['10.99.0.2', '10.99.0.3', '10.99.0.3']);

    bindFailures.clear();
    await jest.advanceTimersByTimeAsync(2_000);
    expect(pl.status()).toMatchObject({ state: 'open', addresses: ['10.99.0.2', '10.99.0.3'], bindErrors: [] });
    expect(bindCalls.filter(h => h === '10.99.0.2')).toHaveLength(1);
    pl.stop();
  });

  it('names the open addresses and their peers while others are still binding', async () => {
    bindFailures.set('10.99.0.3', 'listen EADDRNOTAVAIL');
    const pl = make(['10.99.0.2', '10.99.0.3']);
    await pl.reevaluate();
    expect(logs).toEqual([
      [
        'warn',
        'Private API listener is partly open on 10.99.0.2 (peers: 10.99.0.0/24), ' +
          'waiting to bind (will keep retrying): 10.99.0.3: listen EADDRNOTAVAIL',
      ],
    ]);
    pl.stop();
  });

  it('says it again when the same failure leaves a different set open', async () => {
    const held = heldBind('10.99.0.4');
    const pl = make(['10.99.0.2', '10.99.0.3', '10.99.0.4'], { bind: held.bind });
    const pending = pl.reevaluate();
    await jest.advanceTimersByTimeAsync(0);
    servers.get('10.99.0.2')!.emit('error', new Error('accept EMFILE'));
    held.fail(new Error('listen EADDRNOTAVAIL'));
    await pending;

    await jest.advanceTimersByTimeAsync(BACKOFF.initialMs); // 10.99.0.2 is back
    held.fail(new Error('listen EADDRNOTAVAIL'));
    await jest.advanceTimersByTimeAsync(0);

    const waiting = logs.filter(([, m]) => /waiting to bind/.test(m));
    expect(waiting).toEqual([
      ['warn', expect.stringContaining('partly open on 10.99.0.3 (')],
      ['warn', expect.stringContaining('partly open on 10.99.0.3, 10.99.0.2 (')],
    ]);
    pl.stop();
  });

  const unreadableCode = Object.defineProperty(new Error('no code to read'), 'code', {
    get: () => {
      throw new Error('no code');
    },
  });

  it.each([
    ['message', unreadableError(), 'an error that could not be read'],
    ['code', unreadableCode, 'no code to read'],
  ])('keeps the healthy address open when another cannot bind and its %s cannot be read', async (_label, thrown, shown) => {
    bindFailures.set('10.99.0.3', thrown);
    const pl = make(['10.99.0.2', '10.99.0.3']);
    await pl.reevaluate();
    await jest.advanceTimersByTimeAsync(3_000); // retries at 1s and 3s
    expect(pl.status()).toMatchObject({
      state: 'partial',
      addresses: ['10.99.0.2'],
      bindErrors: [{ address: '10.99.0.3', error: shown }],
    });
    expect(closed).toEqual([]);
    await jest.advanceTimersByTimeAsync(3_999); // the delay has grown to 4s
    expect(bindCalls.filter(h => h === '10.99.0.3')).toHaveLength(3);
    expect(logs.filter(([, m]) => /waiting to bind/.test(m)).map(([level]) => level)).toEqual(['warn', 'error']);
    pl.stop();
  });

  it('answers status() while a later bind is pending after one that cannot be read', async () => {
    const held = heldBind('10.99.0.3');
    const pl = make(['10.99.0.2', '10.99.0.3'], {
      bind: host => (host === '10.99.0.2' ? Promise.reject(unreadableError()) : held.bind(host)),
    });
    const pending = pl.reevaluate();
    await jest.advanceTimersByTimeAsync(0);
    expect(pl.status().bindErrors).toEqual([{ address: '10.99.0.2', error: 'an error that could not be read' }]);
    held.open();
    await pending;
    expect(pl.status().state).toBe('partial');
    pl.stop();
  });

  it('logs again when two addresses swap their causes', async () => {
    const failure = (code: string): Error => Object.assign(new Error(`listen ${code}`), { code });
    bindFailures.set('10.99.0.2', failure('EADDRNOTAVAIL'));
    bindFailures.set('10.99.0.3', failure('EACCES'));
    // a cap out of reach, so only the causes change the line
    const pl = make(['10.99.0.2', '10.99.0.3'], { backoff: { initialMs: 1_000, maxMs: 64_000 } });
    await pl.reevaluate();

    bindFailures.set('10.99.0.2', failure('EACCES'));
    bindFailures.set('10.99.0.3', failure('EADDRNOTAVAIL'));
    await jest.advanceTimersByTimeAsync(1_000);
    expect(logs.map(([, m]) => m.split('(will keep retrying): ')[1])).toEqual([
      '10.99.0.2: listen EADDRNOTAVAIL | 10.99.0.3: listen EACCES',
      '10.99.0.2: listen EACCES | 10.99.0.3: listen EADDRNOTAVAIL',
    ]);
    pl.stop();
  });

  it('closes a partly-open listener when a violation appears, and stops retrying the bind', async () => {
    bindFailures.set('10.99.0.3', 'listen EADDRNOTAVAIL');
    const pl = make(['10.99.0.2', '10.99.0.3']);
    await pl.reevaluate();

    violations = ['signup is on'];
    await pl.reevaluate();
    expect(pl.status()).toMatchObject({ state: 'closed', addresses: [], lastCheck: { violations: ['signup is on'] }, bindErrors: [] });
    expect(closed).toEqual(['10.99.0.2']);
    expect(bindCalls).toEqual(['10.99.0.2', '10.99.0.3']);
    // Only the gate re-check is pending now; the failed host is no longer retried.
    await jest.advanceTimersByTimeAsync(10_000);
    expect(bindCalls).toEqual(['10.99.0.2', '10.99.0.3']);
    pl.stop();
  });

  it('a retry that finds a new violation closes instead of binding', async () => {
    bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
    const pl = make(['10.99.0.2']);
    await pl.reevaluate();

    violations = ['mcp auth is drop'];
    bindFailures.clear();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(pl.status().state).toBe('closed');
    expect(bindCalls).toHaveLength(1);
    pl.stop();
  });

  describe('the peer guard', () => {
    it('keeps a peer inside the verdict’s subnets and destroys, and reports, anyone else', async () => {
      const refused: Array<string | undefined> = [];
      const pl = make(['10.99.0.2'], { onRefused: remote => refused.push(remote) });
      await pl.reevaluate();

      expect(admits('10.99.0.7')).toBe(true);
      expect(admits('172.17.0.9')).toBe(false);
      expect(admits(undefined)).toBe(false);
      expect(refused).toEqual(['172.17.0.9', undefined]);
      pl.stop();
    });

    it('never runs the gate for a connection', async () => {
      const gate = jest.fn(() => gateVerdict([], peers));
      const pl = make(['10.99.0.2'], { gate });
      await pl.reevaluate();
      admits('10.99.0.7');
      admits('172.17.0.9');
      expect(gate).toHaveBeenCalledTimes(1);
      pl.stop();
    });

    it('refuses everyone on an empty peer set', async () => {
      peers = [];
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      expect(pl.status().state).toBe('open');
      expect(admits('10.99.0.7')).toBe(false);
      pl.stop();
    });

    it('refuses everyone while violations stand, even a peer the set still names', async () => {
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      violations = ['signup is on'];
      await pl.reevaluate();
      expect(admits('10.99.0.7')).toBe(false);
      pl.stop();
    });

    it('refuses everyone once stopped', async () => {
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      pl.stop();
      expect(admits('10.99.0.7')).toBe(false);
    });

    it('refuses, without throwing, when a check throws', async () => {
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      expect(admits('10.99.0.7')).toBe(true);

      const check = jest.spyOn(ipAddress, 'subnetSetHas').mockImplementation(() => {
        throw new Error('check failed');
      });
      expect(admits('10.99.0.7')).toBe(false);
      expect(pl.status().state).toBe('open');
      check.mockRestore();
      pl.stop();
    });

    it('judges by the verdict as it was returned, whatever the gate does to it later', async () => {
      const verdict = gateVerdict([], peers);
      const pl = make(['10.99.0.2'], { gate: () => verdict });
      await pl.reevaluate();

      verdict.violations.push('signup is on');
      verdict.peers = gateVerdict().peers;
      expect(pl.status()).toMatchObject({ state: 'open', lastCheck: { violations: [] } });
      expect(admits('10.99.0.7')).toBe(true);
      pl.stop();
    });

    it('still destroys the socket when the reporter throws', async () => {
      const pl = make(['10.99.0.2'], {
        onRefused: () => {
          throw new Error('reporter is broken');
        },
      });
      await pl.reevaluate();
      expect(admits('172.17.0.9')).toBe(false);
      pl.stop();
    });
  });

  describe('when the peer set changes', () => {
    const cut = (host: string): number => servers.get(host)!.connectionsClosed;

    it('cuts the connections through every open server, and leaves the servers open', async () => {
      const pl = make(['10.99.0.2', '10.99.0.3']);
      await pl.reevaluate();

      peers = ['10.99.0.0/25'];
      await pl.reevaluate();
      expect([cut('10.99.0.2'), cut('10.99.0.3')]).toEqual([1, 1]);
      expect(logs).toContainEqual(['info', 'Private API listener now admits peers from: 10.99.0.0/25']);
      expect(closed).toEqual([]);
      expect(pl.status()).toMatchObject({ state: 'open', addresses: ['10.99.0.2', '10.99.0.3'] });
      expect(bindCalls).toHaveLength(2);
      pl.stop();
    });

    it('does it on the slow re-check too', async () => {
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      peers = ['10.50.0.0/24'];
      await jest.advanceTimersByTimeAsync(BACKOFF.maxMs);
      expect(cut('10.99.0.2')).toBe(1);
      pl.stop();
    });

    it('does it while only partly open', async () => {
      bindFailures.set('10.99.0.3', 'listen EADDRNOTAVAIL');
      const pl = make(['10.99.0.2', '10.99.0.3']);
      await pl.reevaluate();
      peers = [];
      await pl.reevaluate();
      expect(cut('10.99.0.2')).toBe(1);
      expect(pl.status().state).toBe('partial');
      pl.stop();
    });

    it.each([
      ['widens to cover the old subnet', ['10.99.0.0/20']],
      ['gains a subnet', ['10.99.0.0/24', 'fd99::2/64']],
    ])('leaves connections alone when the set %s, and says so', async (_label, next) => {
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      peers = next;
      await pl.reevaluate();
      expect(cut('10.99.0.2')).toBe(0);
      expect(logs.filter(([level, m]) => level === 'info' && /now admits peers from/.test(m))).toEqual([
        ['info', `Private API listener now admits peers from: ${next.join(', ')}`],
      ]);
      pl.stop();
    });

    it('says nothing of a new peer set on the first open after a violation', async () => {
      violations = ['wg0 is down'];
      // as the real gate: nobody is admitted while a violation stands
      const pl = make(['10.99.0.2'], { gate: () => gateVerdict(violations, violations.length ? [] : peers) });
      await pl.reevaluate();
      violations = [];
      await pl.reevaluate();
      expect(pl.status().state).toBe('open');
      expect(logs.filter(([, m]) => /now admits peers/.test(m))).toEqual([]);
      pl.stop();
    });

    it('names the peers in the line that says where it is open', async () => {
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      expect(logs).toContainEqual(['info', 'Private API listener is open on 10.99.0.2 (peers: 10.99.0.0/24)']);
      pl.stop();
    });

    it('leaves connections alone while the set is the same, however it is written', async () => {
      peers = ['10.99.0.2/24', 'fd99::2/64'];
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();

      await pl.reevaluate();
      peers = ['fd99::9/64', '10.99.0.3/24'];
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(BACKOFF.maxMs * 2);
      expect(cut('10.99.0.2')).toBe(0);
      expect(logs.filter(([, m]) => /now admits peers/.test(m))).toEqual([]);
      pl.stop();
    });

    it('notices a change the gate made inside the object it returned before', async () => {
      const verdict = gateVerdict([], peers);
      const pl = make(['10.99.0.2'], { gate: () => verdict });
      await pl.reevaluate();

      verdict.peers.cidrs[0].address = '10.50.0.0';
      await pl.reevaluate();
      expect(cut('10.99.0.2')).toBe(1);
      expect(logs).toContainEqual(['info', 'Private API listener now admits peers from: 10.50.0.0/24']);
      expect(admits('10.50.0.7')).toBe(true);
      pl.stop();
    });

    it('judges later connections by the new set', async () => {
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      peers = ['10.50.0.0/24'];
      await pl.reevaluate();

      expect(admits('10.99.0.7')).toBe(false);
      expect(admits('10.50.0.7')).toBe(true);
      pl.stop();
    });
  });

  describe('while open', () => {
    it('re-runs the gate on the slow timer and closes on a violation nobody told it about', async () => {
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      expect(pl.status().state).toBe('open');

      violations = ['an app has an access gate'];
      await jest.advanceTimersByTimeAsync(BACKOFF.maxMs - 1);
      expect(pl.status().state).toBe('open');
      await jest.advanceTimersByTimeAsync(1);
      expect(pl.status()).toMatchObject({ state: 'closed', addresses: [], lastCheck: { violations: ['an app has an access gate'] } });
      expect(closed).toEqual(['10.99.0.2']);
      pl.stop();
    });

    it('re-checks on recheckMs, not on the bind backoff cap', async () => {
      const gate = jest.fn(() => gateVerdict());
      const pl = make(['10.99.0.2'], { recheckMs: 10_000, gate });
      await pl.reevaluate();
      expect(gate).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(BACKOFF.maxMs * 2); // 8s: past the backoff cap, before recheckMs
      expect(gate).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(2_000);
      expect(gate).toHaveBeenCalledTimes(2);
      pl.stop();
    });

    it('defaults the re-check to 60s', async () => {
      const gate = jest.fn(() => gateVerdict());
      const pl = make(['10.99.0.2'], { recheckMs: undefined, gate });
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(59_999);
      expect(gate).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(gate).toHaveBeenCalledTimes(2);
      pl.stop();
    });

    it('stays open, and keeps checking, while the gate stays clear', async () => {
      const gate = jest.fn(() => gateVerdict());
      const pl = make(['10.99.0.2'], { gate });
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(BACKOFF.maxMs * 3);
      expect(gate).toHaveBeenCalledTimes(4);
      expect(bindCalls).toEqual(['10.99.0.2']);
      expect(pl.status().state).toBe('open');
      pl.stop();
    });

    it('an error event on an open server closes it, does not crash, and retries the bind', async () => {
      const pl = make(['10.99.0.2', '10.99.0.3']);
      await pl.reevaluate();
      const failing = servers.get('10.99.0.3')!;

      expect(() => failing.emit('error', new Error('read ECONNRESET'))).not.toThrow();
      expect(closed).toEqual(['10.99.0.3']);
      expect(failing.connectionsClosed).toBe(1);
      expect(pl.status()).toMatchObject({
        state: 'partial',
        addresses: ['10.99.0.2'],
        bindErrors: [{ address: '10.99.0.3', error: 'read ECONNRESET' }],
      });
      expect(logs.some(([level, m]) => level === 'error' && /10\.99\.0\.3 failed and was closed.*ECONNRESET/.test(m))).toBe(true);

      await jest.advanceTimersByTimeAsync(1_000);
      expect(pl.status()).toMatchObject({ state: 'open', addresses: ['10.99.0.2', '10.99.0.3'], bindErrors: [] });
      expect(bindCalls.filter(h => h === '10.99.0.3')).toHaveLength(2);
      pl.stop();
    });

    it.each([
      ['undefined', undefined, 'undefined'],
      ['an error whose message cannot be read', 'unreadable', 'an error that could not be read'],
      ['unprintable', Object.create(null), 'a thrown value that cannot be printed'],
    ])('takes a server error that is %s without throwing', async (_label, value, shown) => {
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();

      const error = value === 'unreadable' ? unreadableError() : value;
      expect(() => servers.get('10.99.0.2')!.emit('error', error)).not.toThrow();
      expect(pl.status()).toMatchObject({ state: 'binding', bindErrors: [{ address: '10.99.0.2', error: shown }] });
      expect(logs[logs.length - 1]).toEqual(['error', expect.stringContaining(`(will retry): ${shown}`)]);
      await jest.advanceTimersByTimeAsync(BACKOFF.initialMs);
      expect(pl.status().state).toBe('open');
      pl.stop();
    });

    it('schedules the retry before it logs a server error', async () => {
      const log = jest.fn();
      const pl = make(['10.99.0.2'], { log });
      await pl.reevaluate();
      const scheduled = jest.spyOn(global, 'setTimeout');
      log.mockClear();

      servers.get('10.99.0.2')!.emit('error', new Error('accept EMFILE'));
      expect(scheduled).toHaveBeenCalledTimes(1);
      expect(scheduled.mock.invocationCallOrder[0]).toBeLessThan(log.mock.invocationCallOrder[0]);
      scheduled.mockRestore();
      pl.stop();
    });

    it('an error on one open server while another is still binding is not wiped by the late success', async () => {
      const held = heldBind('10.99.0.3');
      const pl = make(['10.99.0.2', '10.99.0.3'], { bind: held.bind });
      const pending = pl.reevaluate();
      await jest.advanceTimersByTimeAsync(0); // 10.99.0.2 is open, 10.99.0.3 is mid-bind

      servers.get('10.99.0.2')!.emit('error', new Error('read ECONNRESET'));
      held.open();
      await pending;

      expect(pl.status()).toMatchObject({
        state: 'partial',
        addresses: ['10.99.0.3'],
        bindErrors: [{ address: '10.99.0.2', error: 'read ECONNRESET' }],
      });
      // no bind failed in this pass, and the door is still left partly open
      expect(logs.filter(([, m]) => /waiting to bind/.test(m))).toEqual([
        [
          'warn',
          'Private API listener is partly open on 10.99.0.3 (peers: 10.99.0.0/24), ' +
            'waiting to bind (will keep retrying): 10.99.0.2: read ECONNRESET',
        ],
      ]);

      // ... and the retry brings the lost one back.
      await jest.advanceTimersByTimeAsync(1_000);
      expect(pl.status()).toMatchObject({ state: 'open', addresses: ['10.99.0.3', '10.99.0.2'], bindErrors: [] });
      pl.stop();
    });

    it('keeps a server error from the same pass when another host then fails to bind', async () => {
      const held = heldBind('10.99.0.3');
      const pl = make(['10.99.0.2', '10.99.0.3'], { bind: held.bind });
      const pending = pl.reevaluate();
      await jest.advanceTimersByTimeAsync(0);
      servers.get('10.99.0.2')!.emit('error', new Error('accept EMFILE'));
      held.fail(new Error('listen EADDRNOTAVAIL 10.99.0.3'));
      await pending;

      expect(pl.status()).toMatchObject({
        state: 'binding',
        addresses: [],
        bindErrors: [
          { address: '10.99.0.2', error: 'accept EMFILE' },
          { address: '10.99.0.3', error: 'listen EADDRNOTAVAIL 10.99.0.3' },
        ],
      });
      pl.stop();
    });

    it('logs the reopening after a server error, even when its message matches the last one', async () => {
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      servers.get('10.99.0.2')!.emit('error', new Error('accept EMFILE'));
      await jest.advanceTimersByTimeAsync(1_000);

      expect(pl.status().state).toBe('open');
      const opens = logs.filter(([level, m]) => level === 'info' && /is open on 10\.99\.0\.2/.test(m));
      expect(opens).toHaveLength(2);
      expect(logs[logs.length - 1][1]).toMatch(/is open on 10\.99\.0\.2/);
      pl.stop();
    });

    it('retries a server error on a partly open door when the pending retry was due', async () => {
      const pl = make(['10.99.0.2', '10.99.0.3']);
      bindFailures.set('10.99.0.3', 'listen EADDRNOTAVAIL');
      await pl.reevaluate();
      // Grow the bind backoff for 10.99.0.3 to its cap: 1s, 2s, 4s.
      await jest.advanceTimersByTimeAsync(1_000 + 2_000 + 4_000);
      expect(pl.status().state).toBe('partial');

      await jest.advanceTimersByTimeAsync(2_000); // the next retry is 2s away
      const before = bindCalls.filter(h => h === '10.99.0.2').length;
      servers.get('10.99.0.2')!.emit('error', new Error('accept EMFILE'));
      await jest.advanceTimersByTimeAsync(1_999);
      expect(bindCalls.filter(h => h === '10.99.0.2')).toHaveLength(before);
      await jest.advanceTimersByTimeAsync(1);
      expect(bindCalls.filter(h => h === '10.99.0.2')).toHaveLength(before + 1);
      pl.stop();
    });

    it('a late error on a server that was already dropped is absorbed', async () => {
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      const old = servers.get('10.99.0.2')!;

      violations = ['signup is on'];
      await pl.reevaluate();
      violations = [];
      await pl.reevaluate();
      const replacement = servers.get('10.99.0.2')!;
      expect(() => old.emit('error', new Error('late'))).not.toThrow();
      expect(pl.status()).toMatchObject({ state: 'open', addresses: ['10.99.0.2'], bindErrors: [] });
      expect([replacement.closeCalls, replacement.connectionsClosed]).toEqual([0, 0]);
      expect(closed).toEqual(['10.99.0.2']);
      pl.stop();
    });
  });

  describe('backoff', () => {
    /** Fail the open server and expect the next bind exactly `delay` later. */
    async function failServerAndExpectBindIn(delay: number): Promise<void> {
      servers.get('10.99.0.2')!.emit('error', new Error('accept EMFILE'));
      const before = bindCalls.length;
      await jest.advanceTimersByTimeAsync(delay - 1);
      expect(bindCalls).toHaveLength(before);
      await jest.advanceTimersByTimeAsync(1);
      expect(bindCalls).toHaveLength(before + 1);
    }

    it('backs off to the cap when the server fails each time it opens', async () => {
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      for (const delay of [1_000, 2_000, 4_000, 4_000]) await failServerAndExpectBindIn(delay);
      pl.stop();
    });

    it.each([
      ['a full re-check: the retry is back at the initial delay', BACKOFF.maxMs, 1_000],
      ['just short of one: the delay it had reached stands', BACKOFF.maxMs - 1, 4_000],
    ])('a door that stayed open for %s', async (_label, openFor, delay) => {
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      for (const earlier of [1_000, 2_000]) await failServerAndExpectBindIn(earlier);
      await jest.advanceTimersByTimeAsync(openFor);
      await failServerAndExpectBindIn(delay);
      pl.stop();
    });

    it('does not escalate at once when a violation appears after bind failures had grown the delay to its cap', async () => {
      bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(15_000); // the retry delay is at its 4s cap
      expect(pl.status().state).toBe('binding');
      // the bind failure's own line, for having lasted to the cap
      const bindError = [['error', expect.stringMatching(/waiting to bind/)]];
      expect(logs.filter(([level]) => level === 'error')).toEqual(bindError);

      violations = ['signup is on'];
      await jest.advanceTimersByTimeAsync(4_000);
      expect(pl.status().state).toBe('closed');
      expect(logs.filter(([level]) => level === 'error')).toEqual(bindError);
      expect(logs.filter(([level, m]) => level === 'warn' && /signup is on/.test(m))).toHaveLength(1);

      // The violation is escalated only after it has itself outlasted the backoff.
      await jest.advanceTimersByTimeAsync(20_000);
      expect(logs.filter(([level, m]) => level === 'error' && /is closed:.*signup is on/.test(m))).toHaveLength(1);
      pl.stop();
    });

    it('starts afresh when a violation clears, not from the delay it had grown to', async () => {
      violations = ['wg0 is down'];
      bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
      const pl = make(['10.99.0.2']);
      await pl.reevaluate(); // gate runs at t=0, 1s, 3s, 7s...: the delay has reached its 4s cap
      await jest.advanceTimersByTimeAsync(3_500);
      expect(bindCalls).toEqual([]);

      violations = [];
      await jest.advanceTimersByTimeAsync(3_500); // t=7s: the gate is clear, the first bind fails
      expect(bindCalls).toHaveLength(1);

      await jest.advanceTimersByTimeAsync(999);
      expect(bindCalls).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1); // the initial 1s, not the 4s it had grown to
      expect(bindCalls).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(1_999);
      expect(bindCalls).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(1); // then it doubles as usual: 2s
      expect(bindCalls).toHaveLength(3);
      pl.stop();
    });
  });

  describe('a reevaluate() call', () => {
    const errors = (): string[] => logs.filter(([level]) => level === 'error').map(([, m]) => m);

    it('shares a pass that has not started yet', async () => {
      const gate = jest.fn(() => gateVerdict(violations, peers));
      const pl = make(['10.99.0.2'], { gate });
      const burst = Array.from({ length: 10 }, () => pl.reevaluate());
      expect(new Set(burst).size).toBe(1);
      await Promise.all(burst);
      expect(gate).toHaveBeenCalledTimes(1);
      pl.stop();
    });

    it('made after a pass has started causes another pass', async () => {
      const held = heldBind('10.99.0.2');
      const gate = jest.fn(() => gateVerdict(violations, peers));
      const pl = make(['10.99.0.2'], { gate, bind: held.bind });
      const first = pl.reevaluate();
      await jest.advanceTimersByTimeAsync(0); // the pass is mid-bind
      violations = ['signup is on'];
      const second = pl.reevaluate();
      held.open();
      await Promise.all([first, second]);

      expect(gate).toHaveBeenCalledTimes(2);
      expect(pl.status().state).toBe('closed');
      pl.stop();
    });

    it('does not spend the backoff or escalate, however often it is made', async () => {
      violations = ['wg0 is down'];
      const gate = jest.fn(() => gateVerdict(violations, peers));
      const pl = make(['10.99.0.2'], { gate });
      for (let i = 0; i < 10; i++) await pl.reevaluate();
      expect(errors()).toEqual([]);

      gate.mockClear();
      await jest.advanceTimersByTimeAsync(BACKOFF.initialMs - 1);
      expect(gate).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(gate).toHaveBeenCalledTimes(1);
      // one retry spent by then, whatever the calls: the next is twice the initial delay
      await jest.advanceTimersByTimeAsync(2 * BACKOFF.initialMs);
      expect(gate).toHaveBeenCalledTimes(2);
      pl.stop();
    });

    it('binds when it may, and leaves the next retry at the initial delay', async () => {
      bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
      const pl = make(['10.99.0.2']);
      for (let i = 0; i < 5; i++) await pl.reevaluate();
      expect(bindCalls).toHaveLength(5);

      await jest.advanceTimersByTimeAsync(BACKOFF.initialMs);
      expect(bindCalls).toHaveLength(6);
      pl.stop();
    });

    it('schedules at the delay already reached, without resetting it', async () => {
      bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(3_000); // retries at 1s and 3s: the delay is now 4s
      await pl.reevaluate();
      const before = bindCalls.length;
      await jest.advanceTimersByTimeAsync(3_999);
      expect(bindCalls).toHaveLength(before);
      await jest.advanceTimersByTimeAsync(1);
      expect(bindCalls).toHaveLength(before + 1);
      pl.stop();
    });
  });

  describe('a reevaluate() call and the pending timer', () => {
    /** When the timer's own passes ran, with a caller asking every 500ms in between for 20s. */
    async function askOften(
      overrides: Partial<ConstructorParameters<typeof PrivateListener>[0]> = {}
    ): Promise<{ pl: PrivateListener; timedAt: number[]; errorAt: number | undefined }> {
      let asking = false;
      const timed = timedGate();
      const start = Date.now();
      let errorAt: number | undefined;
      const pl = make(['10.99.0.2'], {
        gate: () => (asking ? gateVerdict(violations, peers) : timed.gate()),
        ...overrides,
      });
      const ask = async (): Promise<void> => {
        asking = true;
        await pl.reevaluate();
        asking = false;
      };
      await ask();
      for (let at = 500; at <= 20_000; at += 500) {
        await jest.advanceTimersByTimeAsync(500);
        if (errorAt === undefined && logs.some(([level]) => level === 'error')) errorAt = Date.now() - start;
        await ask();
      }
      return { pl, timedAt: timed.at, errorAt };
    }

    it('does not postpone the retry of a held violation: it backs off and reaches error on time', async () => {
      violations = ['signup is on'];
      const { pl, timedAt, errorAt } = await askOften();

      expect(timedAt).toEqual([1_000, 3_000, 7_000, 11_000, 15_000, 19_000]);
      expect(errorAt).toBe(3_000);
      expect(logs.filter(([level, m]) => level === 'error' && /is closed:.*signup is on/.test(m))).toHaveLength(1);
      pl.stop();
    });

    it('does not spend the backoff when the timer fires while a call’s pass is still binding', async () => {
      const tunnel = heldBind('10.99.0.2');
      const fail = (): void => tunnel.fail(new Error('listen EADDRNOTAVAIL'));
      const gate = jest.fn(() => gateVerdict(violations, peers));
      const pl = make(['10.99.0.2'], {
        gate,
        // a cap far enough away that overspending would show
        backoff: { initialMs: 1_000, maxMs: 64_000 },
        bind: tunnel.bind,
      });
      const attempt = async (): Promise<void> => {
        const pass = pl.reevaluate();
        await jest.advanceTimersByTimeAsync(0);
        fail();
        await pass;
      };
      await attempt(); // a retry 1s away

      const held = pl.reevaluate();
      await jest.advanceTimersByTimeAsync(1_000); // it fires while this pass is mid-bind
      const joined = Array.from({ length: 5 }, () => pl.reevaluate());
      fail();
      await held;
      await jest.advanceTimersByTimeAsync(0); // the timer's own pass is now binding
      fail();
      await Promise.all(joined);
      for (let i = 0; i < 5; i++) await attempt();

      await nextPassIn(gate, 2_000);
      fail();
      await jest.advanceTimersByTimeAsync(0);
      await nextPassIn(gate, 4_000);
      pl.stop();
    });

    it('does not postpone the retry of a failing bind', async () => {
      bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
      const { pl, timedAt } = await askOften();
      expect(timedAt).toEqual([1_000, 3_000, 7_000, 11_000, 15_000, 19_000]);
      pl.stop();
    });

    it('does not postpone the re-check of an open listener', async () => {
      const { pl, timedAt } = await askOften({ recheckMs: 6_000 });
      expect(timedAt).toEqual([6_000, 12_000, 18_000]);
      pl.stop();
    });

    /** A listener whose gate calls are counted, with a re-check slow enough to tell from a retry. */
    function counted(): { pl: PrivateListener; gate: jest.Mock } {
      const gate = jest.fn(() => gateVerdict(violations, peers));
      return { pl: make(['10.99.0.2'], { gate, recheckMs: 10_000 }), gate };
    }

    /** The next timer pass runs exactly `delay` from now. */
    async function nextPassIn(gate: jest.Mock, delay: number): Promise<void> {
      gate.mockClear();
      await jest.advanceTimersByTimeAsync(delay - 1);
      expect(gate).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(gate).toHaveBeenCalledTimes(1);
    }

    it('that finds the violation gone opens at once, and re-checks from then', async () => {
      violations = ['wg0 is down'];
      const { pl, gate } = counted();
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(3_500); // a 4s retry is pending

      violations = [];
      await pl.reevaluate();
      expect(pl.status().state).toBe('open');
      await nextPassIn(gate, 10_000);
      pl.stop();
    });

    it('that finds a new violation on an open listener retries at the initial delay', async () => {
      const { pl, gate } = counted();
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(2_000); // the re-check is 8s away

      violations = ['signup is on'];
      await pl.reevaluate();
      expect(pl.status().state).toBe('closed');
      await nextPassIn(gate, BACKOFF.initialMs);
      pl.stop();
    });

    it('that finds the violation gone but cannot bind retries at the initial delay', async () => {
      violations = ['wg0 is down'];
      const { pl, gate } = counted();
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(3_500); // a 4s retry is pending

      violations = [];
      bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
      await pl.reevaluate();
      expect(pl.status().state).toBe('binding');
      await nextPassIn(gate, BACKOFF.initialMs);
      pl.stop();
    });

    it('that fails an evaluation on an open listener retries at the initial delay', async () => {
      let broken = false;
      const gate = jest.fn(() => (broken ? (undefined as unknown as GateVerdict) : gateVerdict([], peers)));
      const pl = make(['10.99.0.2'], { gate, recheckMs: 10_000 });
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(2_000);

      broken = true;
      await pl.reevaluate();
      expect(pl.status().state).toBe('closed');
      await nextPassIn(gate, BACKOFF.initialMs);
      pl.stop();
    });
  });

  describe('what the retries log', () => {
    const lines = (level: string, pattern: RegExp): number =>
      logs.filter(([l, m]) => l === level && pattern.test(m)).length;

    it('reports a new violation at error after an earlier one was, without restarting the backoff', async () => {
      violations = ['signup is on'];
      const gate = jest.fn(() => gateVerdict(violations, peers));
      const pl = make(['10.99.0.2'], { gate });
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(3_000); // escalated at the cap
      expect(lines('error', /is closed:.*signup is on/)).toBe(1);

      violations = ['auth is off'];
      gate.mockClear();
      await jest.advanceTimersByTimeAsync(4_000);
      expect(lines('error', /is closed:.*auth is off/)).toBe(1);
      await jest.advanceTimersByTimeAsync(BACKOFF.initialMs);
      expect(gate).toHaveBeenCalledTimes(1); // still on the 4s delay
      await jest.advanceTimersByTimeAsync(20_000);
      expect(lines('error', /is closed:/)).toBe(2);
      pl.stop();
    });

    it('logs a new violation that a call finds at the cap once, at error', async () => {
      violations = ['signup is on'];
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(3_000); // escalated at the cap

      violations = ['auth is off'];
      await pl.reevaluate();
      expect(lines('error', /is closed:.*auth is off/)).toBe(1);
      expect(lines('warn', /auth is off/)).toBe(0);

      await jest.advanceTimersByTimeAsync(8_000);
      expect(lines('error', /auth is off/)).toBe(1);
      pl.stop();
    });

    it('logs a bind failure again when its error code changes, not when only its text does', async () => {
      const failure = (text: string, code: string): Error => Object.assign(new Error(text), { code });
      bindFailures.set('10.99.0.2', failure('no address yet', 'EADDRNOTAVAIL'));
      // a cap out of reach, so only the code changes the line
      const pl = make(['10.99.0.2'], { backoff: { initialMs: 1_000, maxMs: 64_000 } });
      await pl.reevaluate();
      bindFailures.set('10.99.0.2', failure('still no address', 'EADDRNOTAVAIL'));
      await jest.advanceTimersByTimeAsync(1_000);
      expect(lines('warn', /waiting to bind/)).toBe(1);

      bindFailures.set('10.99.0.2', failure('not permitted', 'EACCES'));
      await jest.advanceTimersByTimeAsync(2_000);
      expect(lines('warn', /waiting to bind.*not permitted/)).toBe(1);
      pl.stop();
    });

    it('keeps the retry a server error scheduled when another host’s bind then fails', async () => {
      const held = heldBind('10.99.0.3');
      const pl = make(['10.99.0.2', '10.99.0.3'], { bind: held.bind });
      const pending = pl.reevaluate();
      await jest.advanceTimersByTimeAsync(0);
      servers.get('10.99.0.2')!.emit('error', new Error('accept EMFILE'));
      await jest.advanceTimersByTimeAsync(500);
      held.fail(new Error('listen EADDRNOTAVAIL'));
      await pending;

      await jest.advanceTimersByTimeAsync(500); // 1s after the server error
      expect(bindCalls.filter(h => h === '10.99.0.2')).toHaveLength(2);
      pl.stop();
    });

    it('clears only the recovered host’s error when two were failing', async () => {
      bindFailures.set('10.99.0.2', 'first');
      bindFailures.set('10.99.0.3', 'second');
      const pl = make(['10.99.0.2', '10.99.0.3']);
      await pl.reevaluate();
      expect(pl.status().bindErrors).toHaveLength(2);

      bindFailures.delete('10.99.0.2');
      await jest.advanceTimersByTimeAsync(1_000);
      expect(pl.status()).toMatchObject({
        state: 'partial',
        bindErrors: [{ address: '10.99.0.3', error: 'second' }],
      });
      pl.stop();
    });
  });

  describe('when an evaluation fails while open', () => {
    let broken: boolean;
    const gate = (): GateVerdict => (broken ? (undefined as unknown as GateVerdict) : gateVerdict(violations, peers));

    beforeEach(() => {
      broken = false;
    });

    it('shuts the door and its connections, logs the fault once per level, and logs the reopening', async () => {
      const pl = make(['10.99.0.2'], { gate });
      await pl.reevaluate();
      const first = servers.get('10.99.0.2')!;

      broken = true;
      await pl.reevaluate();
      expect(pl.status()).toMatchObject({ state: 'closed', addresses: [], bindErrors: [] });
      expect([first.closeCalls, first.connectionsClosed]).toEqual([1, 1]);
      await jest.advanceTimersByTimeAsync(30_000);
      expect(logs.filter(([, m]) => /Private listener error/.test(m)).map(([level]) => level)).toEqual(['warn', 'error']);

      broken = false;
      await jest.advanceTimersByTimeAsync(4_000);
      expect(pl.status().state).toBe('open');
      expect(logs.filter(([level, m]) => level === 'info' && /is open on 10\.99\.0\.2/.test(m))).toHaveLength(2);
      pl.stop();
    });

    it('drops the bind errors it held', async () => {
      bindFailures.set('10.99.0.3', 'listen EADDRNOTAVAIL');
      const pl = make(['10.99.0.2', '10.99.0.3'], { gate });
      await pl.reevaluate();
      expect(pl.status().bindErrors).toHaveLength(1);

      broken = true;
      await pl.reevaluate();
      expect(pl.status()).toMatchObject({ state: 'closed', addresses: [], bindErrors: [] });
      pl.stop();
    });

    it.each([
      ['cannot be printed', Object.create(null), 'Private listener error: a thrown value that cannot be printed'],
      ['is an error whose message throws', unreadableError(), 'Private listener error'],
    ])('shuts the door, with a retry pending, when the thrown value %s', async (_label, thrown, reason) => {
      const pl = make(['10.99.0.2'], {
        gate: () => {
          if (broken) throw thrown;
          return gateVerdict(violations, peers);
        },
      });
      await pl.reevaluate();
      const first = servers.get('10.99.0.2')!;

      broken = true;
      await pl.reevaluate();
      expect(pl.status()).toMatchObject({ state: 'closed', addresses: [], lastCheck: { violations: [reason] } });
      expect([first.closeCalls, first.connectionsClosed]).toEqual([1, 1]);
      expect(jest.getTimerCount()).toBe(1);

      broken = false;
      await jest.advanceTimersByTimeAsync(BACKOFF.initialMs);
      expect(pl.status().state).toBe('open');
      pl.stop();
    });

    it('logs a fault whose message cannot be read, once at warn and once at error', async () => {
      const pl = make(['10.99.0.2'], {
        gate: () => {
          throw unreadableError();
        },
      });
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(20_000);
      const line = 'Private API listener is closed: Private listener error';
      expect(logs).toEqual([
        ['warn', line],
        ['error', line],
      ]);
      pl.stop();
    });

    it('starts a fresh backoff on a door nothing had shut, though bind failures had grown the delay', async () => {
      bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
      const timed = timedGate(gate);
      const pl = make(['10.99.0.2'], { gate: timed.gate });
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(3_000); // the delay has reached its 4s cap

      broken = true;
      await pl.reevaluate();
      expect(logs[logs.length - 1]).toEqual([
        'warn',
        expect.stringMatching(/is closed: Private listener error/),
      ]);
      timed.at.length = 0;
      await jest.advanceTimersByTimeAsync(BACKOFF.initialMs);
      expect(timed.at).toEqual([3_000 + BACKOFF.initialMs]);
      pl.stop();
    });

    it('keeps the backoff for a fault on a door a violation had already shut', async () => {
      violations = ['signup is on'];
      const timed = timedGate(gate);
      const pl = make(['10.99.0.2'], { gate: timed.gate });
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(3_000); // at the cap

      broken = true;
      await pl.reevaluate();
      expect(logs[logs.length - 1]).toEqual(['error', expect.stringMatching(/is closed: Private listener error/)]);
      pl.stop();
    });

    it('backs off a lasting fault', async () => {
      const { gate, at } = timedGate(() => {
        throw new Error('boom');
      });
      const pl = make(['10.99.0.2'], { gate });
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(11_000);
      expect(at).toEqual([0, 1_000, 3_000, 7_000, 11_000]);
      pl.stop();
    });

    it('retries at the initial delay, though bind failures had grown the backoff before the door opened', async () => {
      bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
      const timed = timedGate(gate);
      const { at } = timed;
      const pl = make(['10.99.0.2'], { gate: timed.gate, recheckMs: 10_000 });
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(3_000); // the delay has reached its 4s cap
      bindFailures.clear();
      await pl.reevaluate();
      expect(pl.status().state).toBe('open');

      broken = true;
      await pl.reevaluate();
      at.length = 0;
      await jest.advanceTimersByTimeAsync(BACKOFF.initialMs);
      expect(at).toEqual([3_000 + BACKOFF.initialMs]);
      pl.stop();
    });

    it.each([
      ['missing', undefined],
      ['without their list', {}],
      ['a list holding no subnet', { cidrs: [null] }],
    ])('never opens on a verdict whose peers are %s, and backs off', async (_label, value) => {
      const { gate, at } = timedGate(() => ({ violations: [], peers: value as unknown as GateVerdict['peers'] }));
      const pl = make(['10.99.0.2'], { gate });
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(7_000);
      expect(pl.status().state).toBe('closed');
      expect(pl.status().lastCheck!.violations).toEqual([
        'Private listener error: the gate returned no list of violations or of peers',
      ]);
      expect(bindCalls).toEqual([]);
      expect(at).toEqual([0, 1_000, 3_000, 7_000]);
      pl.stop();
    });

    it.each([
      ['an empty string', ''],
      ['missing', undefined],
      ['a plain object', {}],
    ])('fails closed on a verdict whose violations are %s', async (_label, value) => {
      const pl = make(['10.99.0.2'], {
        gate: () => ({ ...gateVerdict([], peers), violations: value as unknown as string[] }),
      });
      await pl.reevaluate();
      expect(pl.status().state).toBe('closed');
      expect(pl.status().lastCheck!.violations).toHaveLength(1);
      expect(pl.status().lastCheck!.violations[0]).toMatch(/^Private listener error: /);
      expect(bindCalls).toEqual([]);
      pl.stop();
    });
  });

  describe('stop', () => {
    it('clears the retry timer, closes listeners, and never reopens', async () => {
      bindFailures.set('10.99.0.3', 'listen EADDRNOTAVAIL');
      const pl = make(['10.99.0.2', '10.99.0.3']);
      await pl.reevaluate();
      expect(jest.getTimerCount()).toBe(1);

      expect(pl.status().bindErrors).toHaveLength(1);

      pl.stop();
      expect(jest.getTimerCount()).toBe(0);
      expect(closed).toEqual(['10.99.0.2']);
      expect(pl.status()).toMatchObject({ state: 'closed', addresses: [], lastCheck: { violations: [] }, bindErrors: [] });

      bindFailures.clear();
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(pl.status().state).toBe('closed');
      expect(bindCalls).toEqual(['10.99.0.2', '10.99.0.3']);
    });

    it('closes a listener whose bind finishes after stop', async () => {
      const held = heldBind('10.99.0.2');
      const pl = make(['10.99.0.2'], { bind: held.bind });
      const pending = pl.reevaluate();
      await jest.advanceTimersByTimeAsync(0); // let the bind start
      pl.stop();
      const late = held.open();
      await pending;

      expect(closed).toEqual(['10.99.0.2']);
      expect(late.connectionsClosed).toBe(1);
      expect(pl.status().addresses).toEqual([]);
    });

    it('with a single host, a stop during a bind that then fails leaves it closed and with no timer', async () => {
      const held = heldBind('10.99.0.2');
      const pl = make(['10.99.0.2'], { bind: held.bind });
      const pending = pl.reevaluate();
      await jest.advanceTimersByTimeAsync(0);
      expect(bindCalls).toEqual(['10.99.0.2']);

      pl.stop();
      held.fail(new Error('listen EADDRNOTAVAIL'));
      await pending;

      expect(pl.status()).toMatchObject({ state: 'closed', bindErrors: [] });
      expect(jest.getTimerCount()).toBe(0);
    });

    it('binds nothing further when stopped during a bind that then fails', async () => {
      const held = heldBind('10.99.0.2');
      const pl = make(['10.99.0.2', '10.99.0.3'], { bind: held.bind });
      const pending = pl.reevaluate();
      await jest.advanceTimersByTimeAsync(0);
      expect(bindCalls).toEqual(['10.99.0.2']);

      pl.stop();
      held.fail(new Error('listen EADDRNOTAVAIL'));
      await pending;

      expect(bindCalls).toEqual(['10.99.0.2']);
      expect(jest.getTimerCount()).toBe(0);
      expect(pl.status()).toMatchObject({ state: 'closed', bindErrors: [] });
    });

    it('logs nothing when stopped mid-bind, though an earlier host had failed', async () => {
      const held = heldBind('10.99.0.3');
      const pl = make(['10.99.0.2', '10.99.0.3'], {
        bind: host =>
          host === '10.99.0.2' ? Promise.reject(new Error('listen EADDRNOTAVAIL')) : held.bind(host),
      });
      const pending = pl.reevaluate();
      await jest.advanceTimersByTimeAsync(0);

      pl.stop();
      held.fail(new Error('listen EADDRNOTAVAIL'));
      await pending;

      expect(logs).toEqual([]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('leaves no timer when an evaluation fails after stop', async () => {
      const pl: PrivateListener = make(['10.99.0.2'], {
        gate: () => {
          pl.stop();
          throw new Error('boom');
        },
      });
      await pl.reevaluate();
      expect(pl.status().state).toBe('closed');
      expect(jest.getTimerCount()).toBe(0);
    });
  });
});

describe('PrivateListener timers (real clock)', () => {
  /** Every timer the listener starts, so a test can inspect it without reaching into private state. */
  function watchTimers(): { started: () => NodeJS.Timeout[]; restore: () => void } {
    const spy = jest.spyOn(global, 'setTimeout');
    return {
      started: () => spy.mock.results.map(r => r.value as NodeJS.Timeout),
      restore: () => spy.mockRestore(),
    };
  }

  it('never keeps the process alive: the retry timer is unref’d', async () => {
    const timers = watchTimers();
    const pl = new PrivateListener({
      hosts: ['10.99.0.2'],
      gate: () => gateVerdict(['wg0 is down']),
      bind: async () => {
        throw new Error('unreachable');
      },
    });
    pl.arm();
    await pl.reevaluate();

    expect(timers.started()).toHaveLength(1);
    expect(timers.started()[0].hasRef()).toBe(false);
    pl.stop();
    timers.restore();
  });

  it('the slow re-check timer is unref’d too', async () => {
    const timers = watchTimers();
    const pl = new PrivateListener({
      hosts: ['10.99.0.2'],
      gate: () => gateVerdict(),
      bind: async () => new FakeServer(() => undefined) as unknown as Listener,
    });
    pl.arm();
    await pl.reevaluate();
    expect(pl.status().state).toBe('open');

    expect(timers.started()).toHaveLength(1);
    expect(timers.started()[0].hasRef()).toBe(false);
    pl.stop();
    timers.restore();
  });
});
