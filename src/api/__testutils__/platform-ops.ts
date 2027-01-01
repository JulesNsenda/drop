/**
 * Shared `PlatformOps` test double.
 *
 * Every route test that stubs out the platform-ops seam (`platform-ops.ts`)
 * used to hand-roll its own copy of this same 8-field object. Growing the
 * interface for DROP-151 Phase 3 (`getServiceIntent`, `attachService`,
 * `detachService`) forced a +2-line edit into every one of those copies —
 * and a copy that drifts (e.g. a bare `jest.fn()` resolving to `undefined`
 * where a caller expects a typed success shape) makes a test pass for the
 * wrong reason instead of failing loudly. One canonical stub, overridden per
 * test via `overrides`, is what those copies all meant to be.
 *
 * Defaults resolve successfully wherever there is a real shape to resolve
 * to. `restartApp` is the one exception — its `AppProcessInfo` result is
 * asserted on directly by some suites (pid/port/status), so a shared
 * `pid: 1`-style default would be an invented value nobody chose; those
 * suites pass their own `restartApp` override (or wrap this stub in a local
 * `makeOps` that bakes one in) rather than the other way round.
 */

import type {
  PlatformOps,
  AttachServiceResult,
  DetachServiceResult,
  RedeployStart,
  NodeStatus,
} from '../platform-ops';
import type { AccessGateVerdict } from '../../managers/guardrail/access-gate';

export function makePlatformOpsStub(overrides?: Partial<PlatformOps>): PlatformOps {
  return {
    restartApp: jest.fn(),
    suspendApp: jest.fn().mockResolvedValue({ suspended: true, at: '2026-01-01T00:00:00.000Z' }),
    unsuspendApp: jest.fn().mockResolvedValue({ unsuspended: true }),
    // P2-5b. Stubbed rather than omitted so every route test that builds a
    // PlatformOps keeps compiling; the quiesce behaviour itself is covered in
    // platform.quiesce.test.ts against the real platform.
    quiesce: jest.fn().mockResolvedValue({ drained: true, until: 0 }),
    resumeFromQuiesce: jest.fn(),
    isQuiesced: jest.fn().mockReturnValue(false),
    nodeStatus: jest.fn().mockReturnValue({
      role: 'standalone',
      roleKnown: true,
      version: '0.0.0-test',
      isolation: 'none',
      domainSuffix: 'localhost',
      publicAddresses: [],
      apiCompat: { min: 1, max: 1 },
      surfaceVersion: 1,
      instanceId: null,
      time: '2026-01-01T00:00:00.000Z',
      privateListener: {
        state: 'n/a',
        configured: [],
        addresses: [],
        violations: [],
        lastCheck: null,
        bindErrors: [],
      },
      refused: {},
    } satisfies NodeStatus),
    attachService: jest.fn().mockResolvedValue({
      attached: true,
      envVarNames: [],
    } satisfies AttachServiceResult),
    detachService: jest.fn().mockResolvedValue({
      detached: true,
      deprovisioned: true,
      restart: 'restarted',
    } satisfies DetachServiceResult),
    getServiceIntent: jest.fn().mockReturnValue(undefined),
    isAppInProgress: jest.fn().mockReturnValue(false),
    objectStorageDeleteRisk: jest.fn().mockResolvedValue('none'),
    retireObjectStorage: jest.fn().mockResolvedValue(undefined),
    tryReserveApp: jest.fn().mockReturnValue(() => undefined),
    hasLiveBuildContainer: jest.fn().mockResolvedValue(false),
    promoteApp: jest.fn().mockResolvedValue(undefined),
    rollbackApp: jest.fn(),
    describeRollback: jest.fn().mockResolvedValue(null),
    redeployApp: jest.fn().mockResolvedValue({ started: 'stub-deploy-id' } satisfies RedeployStart),
    isGroupBusy: jest.fn().mockReturnValue(false),
    removeGroup: jest.fn().mockResolvedValue({ removed: [] }),
    purgeAppArtifacts: jest.fn().mockResolvedValue(undefined),
    reconfigureRoute: jest.fn().mockResolvedValue(undefined),
    assessAccessGate: jest.fn().mockResolvedValue({
      enforceable: true,
      blockers: [],
      reasons: [],
      featureEnabled: true,
    } satisfies AccessGateVerdict),
    ...overrides,
  };
}
