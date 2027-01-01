/**
 * #455: `DROP_API_HOST` reaches the API server.
 *
 * The bug was in this wiring, not in the server: `startApiServer` passed a
 * hardcoded `0.0.0.0`, so the env setting `docs/DOCKER-ISOLATION.md` promised
 * as hardening did nothing. The real listeners are covered in
 * `src/api/server.test.ts`; this suite pins the hand-off between them.
 */
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs/promises';

jest.mock('../api', () => ({
  createApiServer: jest.fn(() => ({
    initialize: jest.fn().mockResolvedValue(undefined),
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    reevaluate: jest.fn().mockResolvedValue(undefined),
  })),
  ApiServer: jest.fn(),
}));

import { createApiServer } from '../api';
import { createPlatform, DropPlatform, PlatformConfig } from './platform';

describe('DropPlatform API bind addresses (#455)', () => {
  let tempDir: string;
  const savedEnv = process.env.DROP_API_HOST;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'drop-api-host-'));
    (createApiServer as jest.Mock).mockClear();
  });

  afterEach(async () => {
    if (savedEnv === undefined) delete process.env.DROP_API_HOST;
    else process.env.DROP_API_HOST = savedEnv;
    jest.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function makePlatform(overrides?: Partial<PlatformConfig>): DropPlatform {
    return createPlatform({
      dropRoot: tempDir,
      appsDirectory: path.join(tempDir, 'webapps'),
      logLevel: 'error',
      enableApiAuth: false,
      ...overrides,
    });
  }

  /** Run the private startApiServer with the one side effect it needs from boot stubbed. */
  async function hostsPassedToServer(platform: DropPlatform): Promise<unknown> {
    const internals = platform as unknown as {
      revokeSuspendedKeys: () => Promise<void>;
      startApiServer: () => Promise<void>;
    };
    jest.spyOn(internals, 'revokeSuspendedKeys').mockResolvedValue(undefined);
    await internals.startApiServer();
    expect(createApiServer).toHaveBeenCalledTimes(1);
    return (createApiServer as jest.Mock).mock.calls[0][0].listen.hosts;
  }

  it('passes the DROP_API_HOST list through to the API server', async () => {
    process.env.DROP_API_HOST = '127.0.0.1, 10.99.0.2';
    expect(await hostsPassedToServer(makePlatform())).toEqual(['127.0.0.1', '10.99.0.2']);
  });

  it('keeps listening on every interface when DROP_API_HOST is unset', async () => {
    delete process.env.DROP_API_HOST;
    expect(await hostsPassedToServer(makePlatform())).toEqual(['0.0.0.0']);
  });

  it('an explicit apiHosts: undefined does not erase the env list', async () => {
    process.env.DROP_API_HOST = '127.0.0.1,10.99.0.2';
    expect(await hostsPassedToServer(makePlatform({ apiHosts: undefined }))).toEqual(['127.0.0.1', '10.99.0.2']);
  });

  it('prefers an explicit apiHosts over the env', async () => {
    process.env.DROP_API_HOST = '10.99.0.2';
    expect(await hostsPassedToServer(makePlatform({ apiHosts: ['127.0.0.1'] }))).toEqual(['127.0.0.1']);
  });
});
