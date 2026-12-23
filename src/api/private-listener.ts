/**
 * PrivateListener: the worker's private (WireGuard) API listeners.
 *
 * Unlike the loopback listeners, which are fatal if they cannot bind, this one
 * is a door the platform opens and shuts as conditions change:
 *
 * - it does nothing until `arm()` (the loopback surface is up) and then only
 *   when told to `reevaluate()`;
 * - it opens only on a gate verdict with no violations, and keeps a connection
 *   only from a peer that verdict admits;
 * - it keeps retrying the bind with backoff, because the tunnel interface may
 *   come up after DROP does;
 * - it re-runs the gate on a slow timer while open: a violation closes it, and
 *   a peer set that drops a subnet cuts the connections already through it;
 * - a failure of any kind closes it and is retried: nothing here can reject,
 *   so it can never fail a boot or crash the process.
 *
 * All evaluation is serialised on one promise chain, so a `reevaluate()` that
 * lands mid-bind waits for it rather than racing it.
 */

import type { serve } from '@hono/node-server';
import type { Socket } from 'net';
import { coversSubnets, subnetSetHas, subnetSetOf, type SubnetSet } from '../utils/ip-address';
import type { ListenerLog, ListenerLogLevel } from './private-surface';

type Listener = ReturnType<typeof serve>;

/** `binding`: none of the addresses is open yet. `partial`: some are, some are not. */
export type PrivateListenerState = 'closed' | 'binding' | 'partial' | 'open';

/** How a pass left the door, and so what its pending timer is for: shut, still binding, or open. */
type Outcome = 'closed' | 'failing' | 'open';

/** What one gate pass found: why the door must stay shut, and whom it admits when open. */
export interface GateVerdict {
  violations: string[];
  /** The admitted peers; an empty set refuses everyone. */
  peers: SubnetSet;
}

export interface PrivateListenerStatus {
  state: PrivateListenerState;
  /** The private addresses currently listening. */
  addresses: string[];
  /**
   * What the last pass acted on, the reason of one that failed included; null
   * before any pass. Closed with no violation now means the next check will try
   * to open the door.
   */
  lastCheck: { violations: string[] } | null;
  /** Why the addresses that are not open yet could not bind: at most one per address. */
  bindErrors: Array<{ address: string; error: string }>;
}

export interface PrivateListenerOptions {
  /** The addresses to open, in order. */
  hosts: string[];
  /**
   * Judge the node now. Required: a default that returned no violations would
   * fail open.
   */
  gate: () => GateVerdict;
  /** Opens one listener, handing each accepted socket to `onConnection`; rejects when the address cannot bind. */
  bind: (host: string, onConnection: (socket: Socket) => void) => Promise<Listener>;
  /** Told of each connection the guard destroyed, so the door can count and log it. */
  onRefused?: (remoteAddress: string | undefined) => void;
  /** Where the listener and its refusals are reported. */
  log?: ListenerLog;
  /**
   * Retry delay while closed or binding: starts at `initialMs` and doubles up to
   * `maxMs` with each of the timer's own retries; a `reevaluate()` call does not
   * advance it.
   */
  backoff?: { initialMs: number; maxMs: number };
  /** How often the gate is re-run while the listener is open (default 60s). Separate from the bind backoff. */
  recheckMs?: number;
}

const DEFAULT_BACKOFF = { initialMs: 2_000, maxMs: 60_000 };
const DEFAULT_RECHECK_MS = 60_000;

export class PrivateListener {
  private readonly hosts: string[];
  private readonly gate: () => GateVerdict;
  private readonly bind: PrivateListenerOptions['bind'];
  private readonly onRefused: (remoteAddress: string | undefined) => void;
  private readonly logSink: ListenerLog;
  private readonly backoff: { initialMs: number; maxMs: number };
  private readonly recheckMs: number;

  /** The verdict of the last pass; null before the first. The state and the peer guard are read from it. */
  private verdict: GateVerdict | null = null;
  /** Keyed by address. */
  private readonly bindErrors = new Map<string, Error>();
  private readonly open = new Map<string, Listener>();
  private chain: Promise<void> = Promise.resolve();
  /** A `reevaluate()` pass that is queued and has not started: later calls join it. */
  private queued: Promise<void> | null = null;
  /** The pending timer, and the outcome it was scheduled for. */
  private pending: { timer: NodeJS.Timeout; outcome: Outcome } | null = null;
  /** The delay of the next retry to be scheduled; it grows each time one fires. */
  private delayMs: number;
  private armed = false;
  private stopped = false;
  private lastLogged = '';

  constructor(options: PrivateListenerOptions) {
    this.hosts = options.hosts;
    this.gate = options.gate;
    this.bind = options.bind;
    this.onRefused = options.onRefused ?? (() => undefined);
    this.logSink = options.log ?? (() => undefined);
    this.backoff = options.backoff ?? DEFAULT_BACKOFF;
    this.recheckMs = options.recheckMs ?? DEFAULT_RECHECK_MS;
    this.delayMs = this.backoff.initialMs;
  }

  status(): PrivateListenerStatus {
    return {
      state: this.state(),
      addresses: [...this.open.keys()],
      lastCheck: this.verdict ? { violations: [...this.verdict.violations] } : null,
      bindErrors: this.hosts.flatMap(address => {
        const failure = this.bindErrors.get(address);
        return failure ? [{ address, error: failure.message }] : [];
      }),
    };
  }

  /** Allow evaluation to run. Called once the loopback surface is bound; until then `reevaluate()` is a no-op. */
  arm(): void {
    this.armed = true;
  }

  /**
   * Re-run the gate and bring the listeners in line with it. Resolves once that
   * pass is done (including the first bind attempt); never rejects. Calls made
   * while such a pass is still waiting to start share it. A pass that leaves the
   * door as it was does not move the pending timer.
   */
  reevaluate(): Promise<void> {
    // The waiting pass has yet to read anything, so it sees what prompted this call.
    this.queued ??= this.enqueue();
    return this.queued;
  }

  private enqueue(): Promise<void> {
    // `failClosed` never throws, so the chain is never left rejected and a later
    // evaluation always runs.
    this.chain = this.chain
      .then(() => {
        this.queued = null;
        return this.evaluate();
      })
      .catch(err => this.failClosed(err));
    return this.chain;
  }

  /** Close everything and cancel any pending retry. Final: a stopped listener never reopens. */
  stop(): void {
    this.stopped = true;
    this.clearTimer();
    this.closeAll();
    this.bindErrors.clear();
  }

  private state(): PrivateListenerState {
    if (this.stopped || this.verdict === null || this.verdict.violations.length > 0) return 'closed';
    if (this.open.size === 0) return 'binding';
    return this.open.size === this.hosts.length ? 'open' : 'partial';
  }

  private async evaluate(): Promise<void> {
    if (this.stopped || !this.armed) return;
    const verdict = this.gate();
    // Checked before the verdict is stored: anything but two lists fails closed (a string has a `length` too).
    if (!Array.isArray(verdict.violations) || !Array.isArray(verdict.peers?.cidrs)) {
      throw new Error('the gate returned no list of violations or of peers');
    }
    const violated = verdict.violations.length > 0;
    const previous = this.verdict;
    const wasViolated = (previous?.violations.length ?? 0) > 0;
    this.verdict = verdict;
    // A new episode, or a fixed cause, starts the backoff afresh: whatever it
    // had grown to was spent on a different trouble.
    if (violated !== wasViolated) this.resetBackoff();

    if (violated) {
      this.closeAll();
      this.bindErrors.clear();
      this.reportClosed(verdict.violations.join(' | '));
      // Re-run the gate on the same backoff: a violation such as "the address is
      // not on wg0 yet" clears by itself when the tunnel comes up, and nothing
      // else would notice. A violation only the operator can fix just costs one
      // cheap gate call a minute.
      this.schedule();
      return;
    }
    if (this.hosts.length === 0) {
      this.verdict = closedVerdict('No private address is configured to open.');
      this.clearTimer();
      this.transition('Private API listener has no address to open', 'warn');
      return;
    }
    this.applyPeerChange(previous, verdict);
    if (this.open.size === this.hosts.length) {
      this.schedule();
      return;
    }

    const failures = await this.bindMissing();
    // Stopped mid-bind: there is nothing left to report or to retry.
    if (this.stopped) return;

    // Judge by what is open, not by this pass's failures: a server that
    // errored while a later host was still binding is no longer open.
    if (this.open.size === this.hosts.length) {
      this.bindErrors.clear();
      this.resetBackoff();
      this.transition(
        `Private API listener is open on ${[...this.open.keys()].join(', ')} (peers: ${describePeers(verdict.peers)})`,
        'info'
      );
      this.schedule();
      return;
    }
    // No failures means an open server was lost mid-pass: its error is already
    // in bindErrors.
    if (failures.length > 0) {
      // An address already in use is a second process (or a second DROP) holding
      // it: that will not clear by waiting for a tunnel, so it is an error.
      const codes = failures.map(f => errorCode(f) ?? '').sort();
      this.transition(
        `Private API listener is waiting to bind (will keep retrying): ${failures.map(f => f.message).join(' | ')}`,
        codes.includes('EADDRINUSE') ? 'error' : 'warn',
        codes.join(',')
      );
    }
    // A server lost during this pass has its own retry pending: it keeps its delay.
    this.schedule();
  }

  /** Report a changed peer set to whoever reads the log, and cut off anyone it may have left out. */
  private applyPeerChange(previous: GateVerdict | null, next: GateVerdict): void {
    if (!previous || this.open.size === 0) return;
    const narrowed = !coversSubnets(next.peers, previous.peers);
    const widened = !coversSubnets(previous.peers, next.peers);
    if (narrowed || widened) {
      this.log('info', `Private API listener now admits peers from: ${describePeers(next.peers)}`);
    }
    // A peer the new set leaves out must not keep the connection it already
    // has. While every old subnet is still covered, nobody was left out.
    if (narrowed) {
      for (const listener of this.open.values()) this.cutConnections(listener);
    }
  }

  /** Bind every address that is not open yet; resolves to why the others could not. Gives up once stopped. */
  private async bindMissing(): Promise<Error[]> {
    const failures: Error[] = [];
    for (const host of this.hosts) {
      if (this.stopped) break;
      if (this.open.has(host)) continue;
      try {
        // Hosts are IP literals, so `listen()` needs no lookup and always settles: no timeout here.
        const listener = await this.bind(host, socket => this.guard(socket));
        if (this.stopped) {
          this.closeServer(listener);
          break;
        }
        this.open.set(host, listener);
        this.bindErrors.delete(host);
        listener.on('error', err => this.onServerError(host, listener, err));
      } catch (err) {
        // `stop()` has dropped the bind errors: nothing may refill them.
        if (this.stopped) break;
        const failure = asError(err);
        failures.push(failure);
        this.bindErrors.set(host, failure);
      }
    }
    return failures;
  }

  /**
   * Keep a connection only from a peer the stored verdict admits: a source
   * inside the node interface's subnet. That turns away this node's own tenant
   * containers and a neighbour on the provider's network, but a source address
   * is not an identity: Docker masquerades another node's tenant traffic to that
   * node's own WireGuard address, so the runbook's DOCKER-USER rule and M3's
   * peer authentication are what close that path. No verdict, a standing
   * violation or a check that throws refuses the peer. The gate is not run here,
   * so a connection never costs an interface lookup.
   */
  private guard(socket: Socket): void {
    let remote: string | undefined;
    let admitted = false;
    try {
      remote = socket.remoteAddress;
      const verdict = this.verdict;
      admitted =
        !this.stopped && verdict !== null && verdict.violations.length === 0 && subnetSetHas(verdict.peers, remote);
    } catch {
      // a throwing check refuses the peer
    }
    if (admitted) return;
    socket.destroy();
    try {
      this.onRefused(remote);
    } catch {
      // a broken reporter must not break the door
    }
  }

  /** Last resort for an evaluation that threw: shut the door and try again later. */
  private failClosed(err: unknown): void {
    try {
      // Shut, with a retry pending, before the thrown value is read: describing it could throw.
      this.verdict = closedVerdict('Private listener error');
      this.closeAll();
      this.bindErrors.clear();
      this.schedule();
      const reason = `Private listener error: ${asError(err).message}`;
      this.verdict = closedVerdict(reason);
      this.reportClosed(reason);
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
    this.bindErrors.set(host, err);
    this.log('error', `Private API listener on ${host} failed and was closed (will retry): ${err.message}`);
    // So the reopening is logged even when its message matches the last one.
    this.lastLogged = '';
    // A new fault: whatever was pending gives way to a retry at the initial delay.
    this.clearTimer();
    this.resetBackoff();
    this.schedule();
  }

  private resetBackoff(): void {
    this.delayMs = this.backoff.initialMs;
  }

  /**
   * Make sure a timer is pending for the way the door now stands. One already
   * pending for the same outcome keeps its due time, or callers asking often
   * would postpone it for ever. A new outcome is scheduled afresh: the re-check
   * while open, a retry otherwise.
   */
  private schedule(): void {
    // A stopped door reads as `closed`, and must not be retried.
    if (this.stopped) return;
    const state = this.state();
    const outcome: Outcome = state === 'binding' || state === 'partial' ? 'failing' : state;
    if (this.pending?.outcome === outcome) return;
    this.clearTimer();
    // While open, the timer is what notices a violation that appears.
    const timer = setTimeout(
      () => {
        this.pending = null;
        // A retry is spent by waiting it out, not by a caller asking again.
        if (outcome !== 'open') this.delayMs = Math.min(this.delayMs * 2, this.backoff.maxMs);
        void this.reevaluate();
      },
      outcome === 'open' ? this.recheckMs : this.delayMs
    );
    timer.unref();
    this.pending = { timer, outcome };
  }

  private clearTimer(): void {
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending = null;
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
    } catch {
      // closing must not throw out of an evaluation
    }
    this.cutConnections(listener);
  }

  private cutConnections(listener: Listener): void {
    try {
      (listener as { closeAllConnections?: () => void }).closeAllConnections?.();
    } catch {
      // nor must this
    }
  }

  /**
   * Say why the door is shut: at `error` once the delay is at its cap, which is
   * no longer a tunnel that is merely late.
   */
  private reportClosed(reason: string): void {
    const level = this.delayMs >= this.backoff.maxMs ? 'error' : 'warn';
    this.transition(`Private API listener is closed: ${reason}`, level);
  }

  /**
   * Log the current state, only when it, its reason or its level changed, never
   * per retry. While binding, the reason is `detail`, not the message.
   */
  private transition(message: string, level: ListenerLogLevel, detail = ''): void {
    const state = this.state();
    const key = state === 'binding' || state === 'partial' ? `${state}:${level}:${detail}` : `${level}:${message}`;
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

/** The subnets as the log names them. */
function describePeers(peers: SubnetSet): string {
  return [...new Set(peers.cidrs.map(c => `${c.address}/${c.prefix}`))].join(', ') || 'nobody';
}

/** A verdict that keeps the door shut for one reason and admits nobody. */
function closedVerdict(reason: string): GateVerdict {
  return { violations: [reason], peers: subnetSetOf([]) };
}

/** Never throws: whatever was thrown, the caller gets an Error it can report. */
function asError(err: unknown): Error {
  try {
    return err instanceof Error ? err : new Error(String(err));
  } catch {
    return new Error('a thrown value that cannot be printed');
  }
}

/** The system error code of a failed bind, whether thrown as it is or wrapped with a `cause`. */
function errorCode(err: Error): string | undefined {
  return ((err.cause ?? err) as NodeJS.ErrnoException).code;
}
