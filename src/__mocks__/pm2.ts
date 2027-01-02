/**
 * In-memory stand-in for PM2 in tests: a daemon that is up and manages nothing.
 *
 * The real module spawns a daemon on first connect. When several Jest workers
 * do that at once, all but one of them hang forever, so any test that reached
 * PM2 (GET /health does) failed at random.
 */
type Callback = (err: Error | null, result?: unknown) => void;

const notFound = (_target: unknown, cb: Callback): void => cb(new Error('process or namespace not found'));

export default {
  connect: (cb: Callback): void => cb(null),
  disconnect: (): void => undefined,
  list: (cb: Callback): void => cb(null, []),
  describe: (_target: unknown, cb: Callback): void => cb(null, []),
  start: (_options: unknown, cb: Callback): void => cb(new Error('PM2 is a stand-in in tests and starts nothing')),
  stop: notFound,
  restart: notFound,
  reload: notFound,
  delete: notFound,
  sendSignalToProcessName: (_signal: unknown, target: unknown, cb: Callback): void => notFound(target, cb),
  flush: (_target: unknown, cb: Callback): void => cb(null),
};
