/**
 * PrivateListener: the worker's private (WireGuard) API listeners.
 *
 * Unlike the loopback listeners, which are fatal if they cannot bind, this one
 * is a door the platform opens and shuts as conditions change:
 *
 * - it does nothing until `arm()` (the loopback surface is up) and then only
 *   when told to `reevaluate()`;
 * - it opens only while the gate reports no violations;
 * - it keeps retrying the bind with backoff, because the tunnel interface may
 *   come up after DROP does;
 * - it re-runs the gate on a slow timer while open, and closes the moment a
 *   violation appears;
 * - a failure of any kind closes it and is retried: nothing here can reject,
 *   so it can never fail a boot or crash the process.
 *
 * All evaluation is serialised on one promise chain, so a `reevaluate()` that
 * lands mid-bind waits for it rather than racing it.
 */

import type { serve } from '@hono/node-server';
import type { ListenerLog, ListenerLogLevel, RefusedCounts } from './private-surface';

type Listener = ReturnType<typeof serve>;

/**
 * `n/a`: this node has no private listener (standalone).
 * `binding`: none of the addresses is open yet. `partial`: some are, some are not.
 */
export type PrivateListenerState = 'n/a' | 'closed' | 'binding' | 'partial' | 'open';

export interface PrivateListenerStatus {
  state: PrivateListenerState;
  /** The private addresses currently listening. */
  addresses: string[];
  /** The private addresses this node was told to open (whether or not they are open). */
  configured: string[];
  /** Why the gate is closed; empty when it may open. */
  violations: string[];
  /** Why the addresses that are not open yet could not bind. */
  bindErrors: string[];
  /** What the private door has turned away since boot. */
  refused: RefusedCounts;
}

/** What a standalone node reports: it has no private listener. */
export function notApplicableStatus(): PrivateListenerStatus {
  return {
    state: 'n/a',
    addresses: [],
    configured: [],
    violations: [],
    bindErrors: [],
    refused: { requests: 0, connections: 0 },
  };
}

export interface PrivateListenerOptions {
  /** The addresses to open, in order. */
  hosts: string[];
  /** Current worker violations; empty means the listener may open. */
  gate: () => string[];
  /** Opens one listener; rejects when the address cannot bind. */
  bind: (host: string) => Promise<Listener>;
  log?: ListenerLog;
  /**
   * Retry delay while closed or binding: starts at `initialMs`, doubles up to
   * `maxMs`.
   */
  backoff?: { initialMs: number; maxMs: number };
  /** How often the gate is re-run while the listener is open (default 60s). Separate from the bind backoff. */
  recheckMs?: number;
  /** The door's refusal counters, for the status; zero when unset. */
  refused?: () => RefusedCounts;
}

const DEFAULT_BACKOFF = { initialMs: 2_000, maxMs: 60_000 };
const DEFAULT_RECHECK_MS = 60_000;

export class PrivateListener {
  private readonly hosts: string[];
  private readonly gate: () => string[];
  private readonly bind: (host: string) => Promise<Listener>;
  private readonly logSink: ListenerLog;
  private readonly backoff: { initialMs: number; maxMs: number };
  private readonly recheckMs: number;
  private readonly refused: () => RefusedCounts;

  private state: PrivateListenerState = 'closed';
  private violations: string[] = [];
  private bindErrors: string[] = [];
  private readonly open = new Map<string, Listener>();
  private chain: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private delayMs: number;
  private armed = false;
  private stopped = false;
  private lastLogged = '';
  /** The last evaluation found a violation (so the next clear one resets the backoff). */
  private wasViolated = false;
  /** The violation has outlasted the whole backoff and been logged once at error. */
  private escalated = false;

  constructor(options: PrivateListenerOptions) {
    this.hosts = options.hosts;
    this.gate = options.gate;
    this.bind = options.bind;
    this.logSink = options.log ?? (() => undefined);
    this.backoff = options.backoff ?? DEFAULT_BACKOFF;
    this.recheckMs = options.recheckMs ?? DEFAULT_RECHECK_MS;
    this.refused = options.refused ?? (() => ({ requests: 0, connections: 0 }));
    this.delayMs = this.backoff.initialMs;
  }

  status(): PrivateListenerStatus {
    return {
      state: this.state,
      addresses: [...this.open.keys()],
      configured: [...this.hosts],
      violations: [...this.violations],
      bindErrors: [...this.bindErrors],
      refused: this.refused(),
    };
  }

  /** Allow evaluation to run. Called once the loopback surface is bound; until then `reevaluate()` is a no-op. */
  arm(): void {
    this.armed = true;
  }

  /**
   * Re-run the gate and bring the listeners in line with it. Resolves once that
   * pass is done (including the first bind attempt); never rejects.
   */
  reevaluate(): Promise<void> {
    // `failClosed` never throws, so the chain is never left rejected and a later
    // evaluation always runs.
    this.chain = this.chain.then(() => this.evaluate()).catch(err => this.failClosed(err));
    return this.chain;
  }

  /** Close everything and cancel any pending retry. Final: a stopped listener never reopens. */
  stop(): void {
    this.stopped = true;
    this.clearTimer();
    this.closeAll();
    this.state = 'closed';
  }

  private async evaluate(): Promise<void> {
    if (this.stopped || !this.armed) return;
    this.clearTimer();
    try {
      this.violations = this.gate();
    } catch (err) {
      this.violations = [`Worker checks could not run: ${err instanceof Error ? err.message : String(err)}`];
    }

    if (this.violations.length > 0) {
      this.closeAll();
      this.bindErrors = [];
      if (!this.wasViolated) {
        // A new episode: the backoff may have grown on bind failures before it,
        // and must not make this one look as if it had already waited it out.
        this.delayMs = this.backoff.initialMs;
        this.escalated = false;
      }
      this.wasViolated = true;
      this.transition('closed', `Private API listener is closed: ${this.violations.join(' | ')}`, 'warn');
      // Re-run the gate on the same backoff: a violation such as "the address is
      // not on wg0 yet" clears by itself when the tunnel comes up, and nothing
      // else would notice. A violation only the operator can fix just costs one
      // cheap gate call a minute. Still shut once the backoff has run out is no
      // longer a tunnel that is merely late, so say so once, at error.
      const atCap = this.delayMs >= this.backoff.maxMs;
      this.scheduleRetry();
      if (atCap && !this.escalated) {
        this.escalated = true;
        this.log('error', `Private API listener is still closed: ${this.violations.join(' | ')}`);
      }
      return;
    }
    if (this.wasViolated) {
      // The cause was fixed: the next bind failure starts its backoff afresh.
      this.wasViolated = false;
      this.escalated = false;
      this.delayMs = this.backoff.initialMs;
    }
    if (this.hosts.length === 0) {
      this.violations = ['No private address is configured to open.'];
      this.transition('closed', 'Private API listener has no address to open', 'warn');
      return;
    }
    if (this.open.size === this.hosts.length) {
      this.scheduleRecheck();
      return;
    }

    const failures: string[] = [];
    for (const host of this.hosts) {
      if (this.stopped) return;
      if (this.open.has(host)) continue;
      this.state = this.open.size > 0 ? 'partial' : 'binding';
      try {
        const listener = await this.bind(host);
        if (this.stopped) {
          this.closeServer(listener);
          return;
        }
        this.open.set(host, listener);
        listener.on('error', err => this.onServerError(host, listener, err));
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err));
      }
    }
    if (this.stopped) return;

    // Judge by what is open, not by this pass's failures: a server that
    // errored while a later host was still binding is no longer open.
    if (this.open.size === this.hosts.length) {
      this.bindErrors = [];
      this.delayMs = this.backoff.initialMs;
      this.transition('open', `Private API listener is open on ${[...this.open.keys()].join(', ')}`, 'info');
      this.scheduleRecheck();
      return;
    }
    if (failures.length === 0) {
      // Nothing failed to bind, so an open server was lost mid-pass: its error
      // is already in bindErrors, and the retry it scheduled is what reopens it.
      this.state = this.open.size > 0 ? 'partial' : 'binding';
      if (this.timer === null) this.scheduleRetry();
      return;
    }
    // Keep the server error of any host that is still not open.
    const serverErrors = this.bindErrors.filter(e => this.hosts.some(h => e.startsWith(`${h}: `) && !this.open.has(h)));
    this.bindErrors = [...serverErrors, ...failures];
    // An address already in use is a second process (or a second DROP) holding
    // it: that will not clear by waiting for a tunnel, so it is an error.
    const level = failures.some(f => /EADDRINUSE/.test(f)) ? 'error' : 'warn';
    this.transition(
      this.open.size > 0 ? 'partial' : 'binding',
      `Private API listener is waiting to bind (will keep retrying): ${failures.join(' | ')}`,
      level
    );
    this.scheduleRetry();
  }

  /** Last resort for an evaluation that threw: shut the door and try again later. */
  private failClosed(err: unknown): void {
    try {
      this.closeAll();
      this.violations = [`Private listener error: ${err instanceof Error ? err.message : String(err)}`];
      this.bindErrors = [];
      this.wasViolated = true;
      this.state = 'closed';
      this.log('error', `Private API listener is closed: ${this.violations.join(' | ')}`);
      this.clearTimer();
      if (!this.stopped) this.scheduleRetry();
    } catch {
      // nothing more can be done, and nothing here may reject
    }
  }

  /** A listener that failed after it opened: drop that one and re-evaluate on the retry timer. */
  private onServerError(host: string, listener: Listener, err: Error): void {
    if (this.open.get(host) !== listener) return;
    this.open.delete(host);
    this.closeServer(listener);
    if (this.stopped) return;
    this.bindErrors = [`${host}: ${err.message}`];
    this.state = this.open.size > 0 ? 'partial' : 'binding';
    this.log('error', `Private API listener on ${host} failed and was closed (will retry): ${err.message}`);
    // So the reopening is logged even when its message matches the last one.
    this.lastLogged = '';
    this.clearTimer();
    this.delayMs = this.backoff.initialMs;
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    const delay = this.delayMs;
    this.delayMs = Math.min(this.delayMs * 2, this.backoff.maxMs);
    this.startTimer(delay);
  }

  /** While open, the gate is re-run on its own cadence: nothing else notices a violation that appears. */
  private scheduleRecheck(): void {
    this.startTimer(this.recheckMs);
  }

  private startTimer(delay: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.reevaluate();
    }, delay);
    this.timer.unref();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private closeAll(): void {
    for (const listener of this.open.values()) this.closeServer(listener);
    this.open.clear();
  }

  /**
   * Shut one door, including connections already through it: `close()` alone
   * only stops NEW connections, and a keep-alive caller would keep its access
   * after a violation closed the listener.
   */
  private closeServer(listener: Listener): void {
    try {
      listener.close();
      (listener as { closeAllConnections?: () => void }).closeAllConnections?.();
    } catch {
      // closing must not throw out of an evaluation
    }
  }

  /** Set the state, logging only when the state or its reason changed, never per retry. */
  private transition(state: PrivateListenerState, message: string, level: ListenerLogLevel): void {
    this.state = state;
    const key = state === 'binding' || state === 'partial' ? `${state}:${level}` : message;
    if (key === this.lastLogged) return;
    this.lastLogged = key;
    this.log(level, message);
  }

  /** A broken log sink must not break the state machine. */
  private log(level: ListenerLogLevel, message: string): void {
    try {
      this.logSink(level, message);
    } catch {
      // swallowed on purpose
    }
  }
}
