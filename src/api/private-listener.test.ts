/**
 * PrivateListener state machine, against a fake `bind` and fake timers. The
 * real-socket behaviour through ApiServer is in `server.private-listener.test.ts`.
 */
import { EventEmitter } from 'events';
import { PrivateListener } from './private-listener';

type Listener = Awaited<ReturnType<ConstructorParameters<typeof PrivateListener>[0]['bind']>>;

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
  let bindFailures: Map<string, string>;
  let bindCalls: string[];
  let closed: string[];
  let servers: Map<string, FakeServer>;
  let logs: Array<[string, string]>;

  function make(hosts: string[], overrides?: Partial<ConstructorParameters<typeof PrivateListener>[0]>): PrivateListener {
    const pl = new PrivateListener({
      hosts,
      gate: () => violations,
      bind: async host => {
        bindCalls.push(host);
        const failure = bindFailures.get(host);
        if (failure) throw new Error(failure);
        const server = new FakeServer(() => closed.push(host));
        servers.set(host, server);
        return server as unknown as Listener;
      },
      log: (level, message) => logs.push([level, message]),
      backoff: BACKOFF,
      recheckMs: BACKOFF.maxMs,
      ...overrides,
    });
    pl.arm();
    return pl;
  }

  beforeEach(() => {
    jest.useFakeTimers();
    violations = [];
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
      configured: ['10.99.0.2', '10.99.0.3'],
      violations: [],
      bindErrors: [],
      refused: { requests: 0, connections: 0 },
    });
    expect(jest.getTimerCount()).toBe(1);
    pl.stop();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('does nothing until it is armed', async () => {
    const pl = new PrivateListener({
      hosts: ['10.99.0.2'],
      gate: () => [],
      bind: async host => {
        bindCalls.push(host);
        return new FakeServer(() => undefined) as unknown as Listener;
      },
    });
    await pl.reevaluate();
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
      configured: ['10.99.0.2'],
      violations: ['isolation is none'],
      bindErrors: [],
      refused: { requests: 0, connections: 0 },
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
    expect(pl.status()).toMatchObject({ state: 'open', addresses: ['10.99.0.2'], violations: [] });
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
    expect(logs.filter(([level, m]) => level === 'error' && /still closed.*signup is on/.test(m))).toHaveLength(1);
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
    expect(pl.status()).toMatchObject({ state: 'closed', addresses: [], violations: ['an app has an access gate'] });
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
    expect(pl.status().violations[0]).toMatch(/boom/);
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
    expect(pl.status().violations[0]).toMatch(/plain string/);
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
    expect(pl.status().bindErrors.join(' ')).toMatch(/no such address/);
    pl.stop();
  });

  it('fails closed, and keeps retrying, when an evaluation itself throws', async () => {
    let broken = true;
    const pl = make(['10.99.0.2'], {
      // not an array: `.length` throws outside the gate's own try
      gate: () => (broken ? (undefined as unknown as string[]) : []),
    });
    await expect(pl.reevaluate()).resolves.toBeUndefined();
    expect(pl.status().state).toBe('closed');
    expect(pl.status().violations[0]).toMatch(/^Private listener error: /);
    expect(logs.some(([level, m]) => level === 'error' && /Private listener error/.test(m))).toBe(true);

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
    expect(pl.status().violations).toEqual(['No private address is configured to open.']);
    expect(pl.status().configured).toEqual([]);
    pl.stop();
  });

  it('retries a failed bind with doubling backoff, capped, and opens when the address appears', async () => {
    bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
    const pl = make(['10.99.0.2']);
    await pl.reevaluate();
    expect(pl.status().state).toBe('binding');
    expect(pl.status().bindErrors).toEqual(['listen EADDRNOTAVAIL']);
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
    expect(pl.status()).toMatchObject({ state: 'open', addresses: ['10.99.0.2'], violations: [], bindErrors: [] });
    pl.stop();
  });

  it('logs the failure once per state change, not once per retry', async () => {
    bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
    const pl = make(['10.99.0.2']);
    await pl.reevaluate();
    await jest.advanceTimersByTimeAsync(20_000);
    expect(bindCalls.length).toBeGreaterThan(3);
    expect(logs.filter(([, m]) => /waiting to bind/.test(m))).toHaveLength(1);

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
    bindFailures.set('10.99.0.3', 'listen EADDRINUSE: address already in use 10.99.0.3:3000');
    const taken = make(['10.99.0.3']);
    await taken.reevaluate();
    expect(logs.find(([, m]) => /waiting to bind/.test(m))![0]).toBe('error');
    taken.stop();
  });

  it('reports partial, with the failed host in bindErrors, when only some hosts are open', async () => {
    bindFailures.set('10.99.0.3', 'listen EADDRNOTAVAIL');
    const pl = make(['10.99.0.2', '10.99.0.3']);
    await pl.reevaluate();
    expect(pl.status()).toEqual({
      state: 'partial',
      addresses: ['10.99.0.2'],
      configured: ['10.99.0.2', '10.99.0.3'],
      violations: [],
      bindErrors: ['listen EADDRNOTAVAIL'],
      refused: { requests: 0, connections: 0 },
    });

    await jest.advanceTimersByTimeAsync(1_000);
    expect(bindCalls).toEqual(['10.99.0.2', '10.99.0.3', '10.99.0.3']);

    bindFailures.clear();
    await jest.advanceTimersByTimeAsync(2_000);
    expect(pl.status()).toMatchObject({ state: 'open', addresses: ['10.99.0.2', '10.99.0.3'], bindErrors: [] });
    expect(bindCalls.filter(h => h === '10.99.0.2')).toHaveLength(1);
    pl.stop();
  });

  it('closes a partly-open listener when a violation appears, and stops retrying the bind', async () => {
    bindFailures.set('10.99.0.3', 'listen EADDRNOTAVAIL');
    const pl = make(['10.99.0.2', '10.99.0.3']);
    await pl.reevaluate();

    violations = ['signup is on'];
    await pl.reevaluate();
    expect(pl.status()).toMatchObject({ state: 'closed', addresses: [], violations: ['signup is on'], bindErrors: [] });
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

  it('reports the door’s refusal counters in its status', async () => {
    let counts = { requests: 0, connections: 0 };
    const pl = make(['10.99.0.2'], { refused: () => counts });
    await pl.reevaluate();
    expect(pl.status().refused).toEqual({ requests: 0, connections: 0 });
    counts = { requests: 3, connections: 1 };
    expect(pl.status().refused).toEqual({ requests: 3, connections: 1 });
    pl.stop();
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
      expect(pl.status()).toMatchObject({ state: 'closed', addresses: [], violations: ['an app has an access gate'] });
      expect(closed).toEqual(['10.99.0.2']);
      pl.stop();
    });

    it('re-checks on recheckMs, not on the bind backoff cap', async () => {
      let calls = 0;
      const pl = make(['10.99.0.2'], {
        recheckMs: 10_000,
        gate: () => {
          calls++;
          return [];
        },
      });
      await pl.reevaluate();
      expect(calls).toBe(1);
      await jest.advanceTimersByTimeAsync(BACKOFF.maxMs * 2); // 8s: past the backoff cap, before recheckMs
      expect(calls).toBe(1);
      await jest.advanceTimersByTimeAsync(2_000);
      expect(calls).toBe(2);
      pl.stop();
    });

    it('defaults the re-check to 60s', async () => {
      let calls = 0;
      const pl = make(['10.99.0.2'], {
        recheckMs: undefined,
        gate: () => {
          calls++;
          return [];
        },
      });
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(59_999);
      expect(calls).toBe(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(calls).toBe(2);
      pl.stop();
    });

    it('stays open, and keeps checking, while the gate stays clear', async () => {
      let calls = 0;
      const pl = make(['10.99.0.2'], {
        gate: () => {
          calls++;
          return [];
        },
      });
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(BACKOFF.maxMs * 3);
      expect(calls).toBe(4);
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
        bindErrors: ['10.99.0.3: read ECONNRESET'],
      });
      expect(logs.some(([level, m]) => level === 'error' && /10\.99\.0\.3 failed and was closed.*ECONNRESET/.test(m))).toBe(true);

      await jest.advanceTimersByTimeAsync(1_000);
      expect(pl.status()).toMatchObject({ state: 'open', addresses: ['10.99.0.2', '10.99.0.3'], bindErrors: [] });
      expect(bindCalls.filter(h => h === '10.99.0.3')).toHaveLength(2);
      pl.stop();
    });

    it('an error on one open server while another is still binding is not wiped by the late success', async () => {
      let release: (l: Listener) => void = () => undefined;
      const pl = make(['10.99.0.2', '10.99.0.3'], {
        bind: host => {
          bindCalls.push(host);
          if (host === '10.99.0.3') return new Promise<Listener>(resolve => (release = resolve));
          const server = new FakeServer(() => closed.push(host));
          servers.set(host, server);
          return Promise.resolve(server as unknown as Listener);
        },
      });
      const pending = pl.reevaluate();
      await jest.advanceTimersByTimeAsync(0); // 10.99.0.2 is open, 10.99.0.3 is mid-bind

      servers.get('10.99.0.2')!.emit('error', new Error('read ECONNRESET'));
      release(new FakeServer(() => closed.push('10.99.0.3')) as unknown as Listener);
      await pending;

      expect(pl.status()).toMatchObject({
        state: 'partial',
        addresses: ['10.99.0.3'],
        bindErrors: ['10.99.0.2: read ECONNRESET'],
      });
      expect(logs.filter(([, m]) => /waiting to bind/.test(m))).toHaveLength(0);

      // ... and the retry brings the lost one back.
      await jest.advanceTimersByTimeAsync(1_000);
      expect(pl.status()).toMatchObject({ state: 'open', addresses: ['10.99.0.3', '10.99.0.2'], bindErrors: [] });
      pl.stop();
    });

    it('keeps a server error from the same pass when another host then fails to bind', async () => {
      let release: (l: Listener) => void = () => undefined;
      let reject: (e: Error) => void = () => undefined;
      const pl = make(['10.99.0.2', '10.99.0.3'], {
        bind: host => {
          bindCalls.push(host);
          if (host === '10.99.0.3') return new Promise<Listener>((_res, rej) => (reject = rej));
          const server = new FakeServer(() => closed.push(host));
          servers.set(host, server);
          return Promise.resolve(server as unknown as Listener);
        },
      });
      void release;
      const pending = pl.reevaluate();
      await jest.advanceTimersByTimeAsync(0);
      servers.get('10.99.0.2')!.emit('error', new Error('accept EMFILE'));
      reject(new Error('listen EADDRNOTAVAIL 10.99.0.3'));
      await pending;

      expect(pl.status()).toMatchObject({
        state: 'binding',
        addresses: [],
        bindErrors: ['10.99.0.2: accept EMFILE', 'listen EADDRNOTAVAIL 10.99.0.3'],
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

    it('retries a server error at the initial delay even when another host has grown the backoff', async () => {
      const pl = make(['10.99.0.2', '10.99.0.3']);
      bindFailures.set('10.99.0.3', 'listen EADDRNOTAVAIL');
      await pl.reevaluate();
      // Grow the bind backoff for 10.99.0.3 to its cap: 1s, 2s, 4s.
      await jest.advanceTimersByTimeAsync(1_000 + 2_000 + 4_000);
      expect(pl.status().state).toBe('partial');

      const before = bindCalls.filter(h => h === '10.99.0.2').length;
      servers.get('10.99.0.2')!.emit('error', new Error('accept EMFILE'));
      await jest.advanceTimersByTimeAsync(1_000);
      expect(bindCalls.filter(h => h === '10.99.0.2').length).toBe(before + 1);
      pl.stop();
    });

    it('a late error on a server that was already dropped is absorbed', async () => {
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      const old = servers.get('10.99.0.2')!;

      violations = ['signup is on'];
      await pl.reevaluate();
      expect(() => old.emit('error', new Error('late'))).not.toThrow();
      expect(pl.status().state).toBe('closed');
      expect(closed).toEqual(['10.99.0.2']);
      pl.stop();
    });
  });

  describe('backoff', () => {
    it('does not escalate at once when a violation appears after bind failures had grown the delay to its cap', async () => {
      bindFailures.set('10.99.0.2', 'listen EADDRNOTAVAIL');
      const pl = make(['10.99.0.2']);
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(15_000); // the retry delay is at its 4s cap
      expect(pl.status().state).toBe('binding');
      expect(logs.filter(([level]) => level === 'error')).toHaveLength(0);

      violations = ['signup is on'];
      await jest.advanceTimersByTimeAsync(4_000);
      expect(pl.status().state).toBe('closed');
      expect(logs.filter(([level]) => level === 'error')).toHaveLength(0);
      expect(logs.filter(([level, m]) => level === 'warn' && /signup is on/.test(m))).toHaveLength(1);

      // The violation is escalated only after it has itself outlasted the backoff.
      await jest.advanceTimersByTimeAsync(20_000);
      expect(logs.filter(([level, m]) => level === 'error' && /still closed.*signup is on/.test(m))).toHaveLength(1);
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

  describe('stop', () => {
    it('clears the retry timer, closes listeners, and never reopens', async () => {
      bindFailures.set('10.99.0.3', 'listen EADDRNOTAVAIL');
      const pl = make(['10.99.0.2', '10.99.0.3']);
      await pl.reevaluate();
      expect(jest.getTimerCount()).toBe(1);

      pl.stop();
      expect(jest.getTimerCount()).toBe(0);
      expect(closed).toEqual(['10.99.0.2']);
      expect(pl.status()).toMatchObject({ state: 'closed', addresses: [], violations: [] });

      bindFailures.clear();
      await pl.reevaluate();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(pl.status().state).toBe('closed');
      expect(bindCalls).toEqual(['10.99.0.2', '10.99.0.3']);
    });

    it('closes a listener whose bind finishes after stop', async () => {
      let release: (l: Listener) => void = () => undefined;
      const pl = make(['10.99.0.2'], { bind: () => new Promise<Listener>(resolve => (release = resolve)) });
      const pending = pl.reevaluate();
      await jest.advanceTimersByTimeAsync(0); // let the bind start
      pl.stop();
      const late = new FakeServer(() => closed.push('late'));
      release(late as unknown as Listener);
      await pending;

      expect(closed).toEqual(['late']);
      expect(late.connectionsClosed).toBe(1);
      expect(pl.status().addresses).toEqual([]);
    });

    it('with a single host, a stop during a bind that then fails leaves it closed and with no timer', async () => {
      let fail: (e: Error) => void = () => undefined;
      const pl = make(['10.99.0.2'], {
        bind: host => {
          bindCalls.push(host);
          return new Promise<Listener>((_resolve, reject) => (fail = reject));
        },
      });
      const pending = pl.reevaluate();
      await jest.advanceTimersByTimeAsync(0);
      expect(bindCalls).toEqual(['10.99.0.2']);

      pl.stop();
      fail(new Error('listen EADDRNOTAVAIL'));
      await pending;

      // Only the check after the loop stops this pass from scheduling a retry
      // and reporting `binding`: the loop ends right after its one host.
      expect(pl.status().state).toBe('closed');
      expect(jest.getTimerCount()).toBe(0);
    });

    it('binds nothing further when stopped during a bind that then fails', async () => {
      let fail: (e: Error) => void = () => undefined;
      const pl = make(['10.99.0.2', '10.99.0.3'], {
        bind: host => {
          bindCalls.push(host);
          return new Promise<Listener>((_resolve, reject) => (fail = reject));
        },
      });
      const pending = pl.reevaluate();
      await jest.advanceTimersByTimeAsync(0);
      expect(bindCalls).toEqual(['10.99.0.2']);

      pl.stop();
      fail(new Error('listen EADDRNOTAVAIL'));
      await pending;

      expect(bindCalls).toEqual(['10.99.0.2']);
      expect(jest.getTimerCount()).toBe(0);
      expect(pl.status().state).toBe('closed');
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
      gate: () => ['wg0 is down'],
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
      gate: () => [],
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
