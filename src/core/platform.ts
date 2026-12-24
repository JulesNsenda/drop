/**
 * DROP Platform - Main orchestrator for the DROP PaaS
 *
 * This is the central coordinator that initializes and manages all
 * DROP services and their lifecycle.
 */

import * as path from 'path';
import * as fs from 'fs/promises';
import * as yaml from 'yaml';
import * as crypto from 'crypto';
import { EventBus, eventBus, Unsubscribe, AppDeletedPayload, AppDetectedPayload } from './event-bus';
import { platformHostProblem, platformHostWarning } from '../utils/reserved-hosts';
import { isValidEnvVarName } from '../utils/env-var-names';
import { getPublicUrl } from '../api/runtime-config';
import type { DeployFailureReason, DeployTriggerTag } from './event-bus/event-bus.types';
import { WatcherService } from './watcher';
// Imported from the concrete file, NOT the './watcher' barrel: several test
// suites mock './watcher' wholesale (only exporting WatcherService), and this
// constant is read at platform.ts module-load time — going through the
// barrel would make loading this module depend on every consumer's mock
// shape. watcher.config.ts itself has no WatcherService dependency, so this
// stays a live import (no drift) without dragging chokidar/WatcherService in.
import { DEFAULT_IGNORE_PATTERNS } from './watcher/watcher.config';
import {
  DetectorService,
  getDetector,
  parseDropYaml,
  type DropYamlParseResult,
  DetectionResult,
  DropYamlConfig,
  AppType,
  detectMcp,
  readMcpInputs,
} from './detector';
import { getProcfileWebCommand } from './detector/procfile';
import { BuilderService, getBuilder, resetBuilder } from './builder';
import { RouterService, RouteConflictError, getRouterService, resetRouterService, type CaddyReloadOutcome } from './router';
import type { McpAuthConfig } from './router/router.types';
import { NotSupportedOnWorkerError, workerWriteRefusal } from './worker-state';
import { asksForDropGuard } from './detector/mcp-detect';
import { isDeepStrictEqual } from 'util';
import { AppRuntime, AppProcessInfo, AppStartSpec, getAppRuntime, resetAppRuntime } from '../managers/runtime';
import {
  instanceName,
  instanceRef,
  appNameOfInstance,
  isInstanceName,
  type InstanceSlot,
} from '../managers/runtime/instance';
import {
  AppStateManager,
  AppStatus,
  getStateManager,
  resetStateManager,
} from '../managers/app/state-manager';
import { SettingsManager, getSettingsManager, resetSettingsManager } from '../managers/settings/settings-manager';
import {
  AppConfig,
  AppConfigService,
  getAppConfigService,
  resetAppConfigService,
  unreadableRemedy,
} from '../managers/app/app-config';
import type {
  AppRelease,
  RestrictedConfigField,
  SystemConfigField,
} from '../managers/app/app-config';
import {
  PostgresServer,
  getPostgresServer,
  resetPostgresServer,
  DatabaseProvisioner,
  getDatabaseProvisioner,
  resetDatabaseProvisioner,
} from '../managers/database';
import {
  RedisServer,
  getRedisServer,
  resetRedisServer,
  RedisProvisioner,
  getRedisProvisioner,
  resetRedisProvisioner,
} from '../managers/redis';
import {
  ObjectStorageProvisioner,
  ObjectStorageDetachIncompleteError,
  ObjectStorageIncarnationError,
  ObjectStorageUnavailableError,
  APP_OWNED_AWS_NAMES,
  configureObjectStorage,
  resetObjectStorageProvisioner,
  resetStorageCredentialStore,
} from '../managers/object-storage';
import { assertNever } from '../utils/assert-never';
import { CaddyServer, getCaddyServer, resetCaddyServer } from '../managers/router';
import { SecretManager, getSecretManager, resetSecretManager } from '../managers/secret';
import { WebhookManager, getWebhookManager, resetWebhookManager } from './webhooks';
import { gitManifestDir, gitManifestPath } from './git-deploy/land';
import type { TokenCaller } from './git-deploy/git-deploy.types';
import { resolveGitBackedName } from './git-backed';
import {
  GitDeployService,
  getGitDeployService,
  resetGitDeployService,
  gitCheckoutCaps,
  deployActorOfInfo,
  publishRedeployUpdate,
} from './git-deploy';
import { UploadDeployService, getUploadDeployService, resetUploadDeployService } from './upload-deploy';
import { getActivityLog, resetActivityLog } from '../managers/activity';
import { tryLogActivity } from '../managers/activity';
import {
  promotionModeFor,
  shouldHoldForPromotion,
  type PromotionMode,
} from '../managers/guardrail/promotion';
import {
  getPrincipalQuota,
  resetPrincipalQuota,
  getMailQuota,
  getInviteQuota,
  resetInviteQuota,
  resetMailQuota,
  QuotaExceededError,
} from '../managers/guardrail/principal-quota';
import { isExpired } from '../managers/guardrail/ephemeral';
import { checkDetachCooldown, checkDumpByteBudget } from '../managers/guardrail/detach-limits';
import {
  planIdleSweep,
  createIdleSweepState,
  dryRunSweeps,
  idleWindowMs,
  type IdleSweepState,
} from '../managers/guardrail/idle-reaper';
import {
  findOverCeiling,
  measureTree,
  toMb,
  configuredCeilingBytes,
  DISK_SWEEP_INTERVAL_MS,
} from '../managers/guardrail/disk-ceiling';
import {
  initRollbackStore,
  resetRollbackStore,
  getRollbackStore,
  NoRollbackSnapshotError,
} from '../managers/rollback';
import type { RollbackSnapshotMeta } from '../managers/rollback';
import { ReleaseStore, wantsReleases } from '../managers/release';
import {
  getDeployBreaker,
  guardrailKeysFor,
  checkGuardrailKeys,
  resetDeployBreaker,
  admitDeploy,
  DeployRefusedError,
  type GuardrailKey,
  type DeployActorInfo,
} from '../managers/guardrail/deploy-breaker';
import {
  getDeployTracker,
  resetDeployTracker,
  getDeployDetailStore,
  resetDeployDetailStore,
} from '../managers/deploy-tracker';
import { ApiServer, createApiServer } from '../api';
import {
  AppInProgressError,
  AppManifestInvalidError,
  AppNeedsConfigError,
  AppSuspendedError,
  type AppSuspendedReason,
  needsConfigAction,
  StaleDependenciesError,
  setPlatformOps,
  resetPlatformOps,
  type AttachableServiceId,
  type AttachServiceResult,
  type DetachServiceOutcome,
  type DetachServiceResult,
  type DetachServiceRestartOutcome,
  type RedeployRefusal,
  type RedeployStart,
  type SuspendAppResult,
  type UnsuspendAppResult,
} from '../api/platform-ops';
import { planSecretPreflight, generateSecretValue } from '../managers/secret/secret-preflight';
import { Logger, createLogger } from '../utils/logger';
import { isPathWithin } from '../utils/paths';
import { syncTree, DEFAULT_PRESERVE } from '../utils/tree-sync';
import { readTenantFile } from '../utils/tenant-file';
import { parseDropYamlContent } from './detector/drop-yaml-parser';
import {
  validateDomain,
  validateDomainFormat,
  isLocalhostDomain,
} from '../utils/domain-validator';
import {
  appProvisionKeyName,
  createApiKey,
  deleteApiKeysByName,
  deleteUngrantedProvisionKeys,
  isAdminPrincipalId,
  owedKeyRevocations,
} from '../api/middleware/auth';
import { revokeAppProvisionKey } from '../api/middleware/provision-key';
import { printableName } from '../utils/printable-name';
import { caseVariantsOf, isNameTaken } from './app-names';
import { isReservedName } from '../managers/runtime/platform-containers';
import { resetDeployReservations } from './deploy-reservations';
// The STRICT name pattern (the API's), not the folder-drop parser's looser
// check: this decides whether a name is safe to write into a Caddy literal.
import { isValidAppName } from '../api/middleware/validate';
import {
  IsolationMode,
  assertStartupConstraints,
  DEFAULT_API_HOSTS,
  parseApiHosts,
  reportDaemonHardening,
} from './startup-constraints';
import { WorkerNode } from './worker-node';
import { describeNode } from './node-description';
import { loadNodeInstanceId } from './node-instance';
import {
  createContainerExecCommand,
  hasBuildContainer,
  reapBuildContainers,
} from './builder/container-build-runner';
import {
  NODE_MODULES_ASIDE_DIR,
  PRE_MARKER_DOCKER_TOOLCHAIN,
  backfillToolchainMarker,
  checkTree,
  removeAsideDir,
  resetToolchainProbeCache,
  restoreParkedTree,
  toolchainIdFor,
} from './builder/toolchain';
import { NODE_MODULES_BUILD_TYPES, NODE_RUNTIME_TYPES } from './builder/node-types';
import { writeJsonAtomic } from '../utils/atomic-write';
import { migrateAllToDocker } from '../managers/runtime/runtime-migrator';
import {
  CONTAINER_DATA_DIR,
  HOST_ALIAS,
  containerPolicyFingerprint,
} from '../managers/runtime/container-config';
import { buildNginxConf } from '../utils/nginx-conf';
import { BuildLogService, getBuildLogService, resetBuildLogService } from '../managers/build-log/build-log';
import {
  LogRetentionService,
  getLogRetentionService,
  resetLogRetentionService,
} from '../managers/log-retention/log-retention';
import { hasEnoughDisk, getMinFreeDiskMb } from '../utils/disk';
import { getAccessLog, resetAccessLog } from '../managers/access-log/access-log';
import { getAppGuestManager, resetAppGuests } from '../managers/app-guest';
import { getSuspensionStore, resetSuspensionStore } from '../managers/suspension';
import {
  refusalForApp,
  refusalForExpansion,
  holdsApp,
  hasUnreadableConfig,
  hostClaims,
  childrenOf,
  enforcementTargets,
  isStillEnforced,
  isSuspendedOrphan,
  recordedNames,
  suspendedOrphans,
  suspensionStoreUnavailable,
  settleSetFor,
  claimedAgainst,
  refusalCauseOf,
  refusalEpisodeCode,
  preSwapEpisodeCode,
  sameNameIgnoringCase,
  StartRefused,
  type StartRefusalCause,
} from './suspension-policy';
import { sessionCookieName as appSessionCookieName } from '../api/app-access/names';
import {
  assessAccessGate,
  describeAccessGateRefusal,
  resolveHttpsEffective,
  isGateApplied,
  gateEnforced as computeGateEnforced,
  ACCESS_GATE_ENFORCEMENT_AVAILABLE,
  type AccessGateVerdict,
} from '../managers/guardrail/access-gate';
// Imported from the concrete file, NOT the '../managers/runtime' barrel: five
// platform test suites mock that barrel wholesale and would hand back
// `undefined` for anything they did not list -- the same reason
// DEFAULT_IGNORE_PATTERNS is imported from watcher.config.ts above.
import {
  getTenantNetworkIsolation,
  probeTenantNetworkIsolation,
} from '../managers/runtime/container-manager';
import { probePort, probeHttp } from '../utils/http-probe';

/** See PlatformConfig.bootReconcileMode. */
export type BootReconcileMode = 'off' | 'observe' | 'on';

/**
 * Parses DROP_BOOT_RECONCILE. Accepts the literal mode names plus common
 * boolean spellings for the plan's kill switch (`DROP_BOOT_RECONCILE=false`)
 * so an operator writing `=true`/`=false` gets the side they expect rather
 * than a silent 'off'. An unrecognized value warns and falls back to 'off' —
 * the safest, today-unchanged default.
 */
function parseBootReconcileMode(raw: string | undefined): BootReconcileMode {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === 'off' || value === 'false' || value === '0' || value === 'no') {
    return 'off';
  }
  if (value === 'observe') {
    return 'observe';
  }
  if (value === 'on' || value === 'true' || value === '1' || value === 'yes') {
    return 'on';
  }
  console.warn(`[platform] Unrecognized DROP_BOOT_RECONCILE value '${raw}', defaulting to 'off'`);
  return 'off';
}

export interface PlatformConfig {
  /** Root directory for DROP */
  dropRoot: string;
  /** Directory where apps are dropped */
  appsDirectory: string;
  /** Log level */
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  /** Default port range start */
  portRangeStart: number;
  /** Default port range end */
  portRangeEnd: number;
  /** Auto-build on detection */
  autoBuild: boolean;
  /** Auto-start after build */
  autoStart: boolean;
  /** Caddyfile path for router */
  caddyfilePath: string;
  /** Enable HTTPS for apps */
  enableHttps: boolean;
  /** ACME email for Let's Encrypt certificates */
  acmeEmail?: string;
  /** Use ACME staging (for testing) */
  acmeStaging?: boolean;
  /** Default domain suffix (e.g., "example.com" for apps at myapp.example.com) */
  domainSuffix?: string;
  /** DNS provider for DNS-01 challenge (wildcard certs) */
  dnsProvider?: 'cloudflare' | 'route53' | 'digitalocean' | 'godaddy';
  /** DNS provider credentials */
  dnsCredentials?: {
    apiToken?: string;
    zoneId?: string;
    accessKey?: string;
    secretKey?: string;
  };
  /** Use wildcard certificate for all apps */
  wildcardCert?: boolean;
  /** Enable API server */
  enableApi: boolean;
  /** API server port */
  apiPort: number;
  /**
   * Addresses the API listens on, one listener each (`DROP_API_HOST`, a
   * comma-separated list; default `0.0.0.0`). Validated at start by
   * `assertApiHosts`.
   */
  apiHosts: string[];
  /** Enable API authentication */
  enableApiAuth: boolean;
  /**
   * Operator kill switch for the DROP-152 browser access gate
   * (`DROP_FEATURE_ACCESS_GATE`). Default true — a security control's off
   * switch defaults to keeping the control ON; defaulting it off would
   * silently disarm a control that is live in production while policies
   * stay on disk and simply stop being enforced. Read by
   * `assessAccessGate`, the boot sweep, and forwarded to the API via
   * `ApiServerConfig.accessGateEnabled`.
   */
  enableAccessGate: boolean;
  /** Maximum apps per user (0 = unlimited) */
  maxAppsPerUser: number;
  /**
   * App isolation mode.
   * - 'none'   — default; apps run as PM2 processes on the host. Single-user /
   *              fully-trusted. signup cannot be enabled in this mode.
   * - 'docker' — apps build and run in containers. Required for multi-user.
   *              Linux-first; Windows via Docker Desktop is dev/best-effort only.
   */
  isolation: IsolationMode;
  /**
   * Allow new users to self-register via POST /auth/signup.
   * Requires isolation: 'docker' and auth enabled — enforced at startup.
   * Default false; enable with DROP_ALLOW_SIGNUP=true.
   */
  allowSignup: boolean;
  /** Max databases a single user may provision (0 = unlimited). */
  maxDbsPerUser: number;
  /** Run the bundled managed Redis (per-app logical DB + injected REDIS_URL). Default true. */
  enableRedis: boolean;
  /** Host TCP port for the managed Redis instance (default 6380). */
  redisPort: number;
  /** Max managed-Redis logical DBs a single user may provision (0 = unlimited). */
  maxRedisPerUser: number;
  /**
   * Max object-storage buckets a single user may attach (0 = unlimited) —
   * #301. Each one is a bucket in the OPERATOR's AWS account, billed to them.
   */
  maxObjectStoragePerUser: number;
  /**
   * Run the secret preflight (PRD-051): before starting an app, auto-generate
   * declared generatable secrets and PARK the app in `needs-config` if a
   * declared-required secret is missing, instead of letting it crash-loop.
   * Default true; the escape hatch is DROP_ENABLE_SECRET_PREFLIGHT=false.
   */
  enableSecretPreflight: boolean;
  /**
   * Refuse to start an app whose `drop.yaml` exists but does not parse
   * (DROP-130 Q1). The preflight above can only gate on secrets it can SEE:
   * every `parseDropYaml` caller reads `cfg.success ? cfg.config?.x :
   * undefined`, so a manifest with a typo yields `declaredSecrets = undefined`,
   * `planSecretPreflight` reports nothing missing, and the app starts
   * unconfigured — precisely what the preflight exists to prevent. Once the
   * parse has failed we cannot know whether secrets were declared, so refusing
   * is the only sound answer.
   *
   * **Default false, deliberately.** The blast radius is real and cannot be
   * measured from a development box: an app whose manifest is already
   * malformed deploys today and would refuse to start after. DROP-130's own
   * recommendation was to ship the warning (item 9, done), read the resulting
   * `drop.yaml failed to parse` lines off the live fleet, and only then flip
   * this. Turn it on with DROP_STRICT_MANIFEST=true once that log is clean.
   */
  strictManifest: boolean;
  /**
   * Boot reconciliation (M1): stops the watcher's initial scan from
   * fabricating `app:detected` — and therefore a full rebuild — for every
   * existing app dir on every platform restart.
   * - 'off'     — default; today's behaviour, unchanged, no boot-reconcile logs.
   * - 'observe' — computes and LOGS the skip/redeploy decision it would make
   *               per app, but changes nothing (validates the logic against a
   *               real fleet before flipping the default).
   * - 'on'      — acts on the decision: an already-running app with an
   *               unchanged source signature is routing-reconciled only (no
   *               detect/install/build/runtime.start); anything ambiguous
   *               still redeploys in full.
   * Settable via DROP_BOOT_RECONCILE in /etc/drop/drop.env — the kill switch
   * lives there, not in code, so backing out is edit-and-restart.
   */
  bootReconcileMode: BootReconcileMode;
  /** Global limit on simultaneous builds (0 = unlimited). */
  maxConcurrentBuilds: number;
  /**
   * Global cap on concurrently running apps (0 = unlimited).
   * In docker mode on a 4 GB server, each app container uses ~256 MB by
   * default, so 10 apps fills ~2.5 GB — set this to prevent OOM thrashing.
   * Default 0 (unlimited) for PM2 mode; set DROP_MAX_CONCURRENT_APPS in
   * drop.env when running with docker isolation.
   */
  maxConcurrentApps: number;
  /**
   * Per-app memory cap in MB (0 = no platform-set cap — the default). When > 0
   * it becomes PM2's max_memory_restart (process restarted on exceed — the
   * closest degraded equivalent to a hard limit, so a runaway can't OOM the
   * host) and the container --memory limit in docker mode.
   *
   * Opt-in by default (0) on purpose: forcing a cap would silently kill
   * existing PM2 apps that legitimately use more, and would override docker's
   * own tuned 256 MB container default. Operators enable it via
   * DROP_MAX_MEMORY_MB_PER_APP once they know their apps' real footprint;
   * multi-tenant (docker) installs should set it. When 0, docker containers
   * keep ContainerManager's 256 MB default.
   */
  maxMemoryMbPerApp: number;
  /**
   * Per-app CPU cap in cores (0 = no platform-set cap — the default). Honored
   * in docker mode (--cpus); PM2 cannot enforce CPU limits so it is ignored
   * there. When 0, docker keeps ContainerManager's 0.5-core default.
   */
  maxCpusPerApp: number;
  /**
   * Delete log files under data/logs older than this many days (min 1).
   * Bounds disk usage from per-app, Caddy, build, and platform logs. Default 14.
   */
  logRetentionDays: number;
  /**
   * Rotate the platform log at startup once it exceeds this many MB
   * (0 = never). Default 50.
   */
  logMaxFileMb: number;
  /**
   * Cap on the compressed (as-uploaded) archive size for
   * `POST /apps/:name/source` (PRD-039), in MB. Enforced by the route's own
   * incremental byte counter while streaming to disk — never trusts
   * Content-Length. Default 100.
   */
  maxUploadSizeMb: number;
  /**
   * Cap on the cumulative decompressed size of an uploaded archive, in MB.
   * Enforced by `UploadDeployService`/`extractTarball` mid-extraction (aborts
   * as soon as the cap is crossed, not post-hoc). Distinct from
   * `maxUploadSizeMb`, which bounds the compressed upload itself. Default 1024.
   */
  maxUploadUnpackedMb: number;
}

// Determine platform-appropriate defaults
const isWindows = process.platform === 'win32';
const DEFAULT_DROP_ROOT = isWindows ? 'C:\\drop' : '/var/drop';
const DEFAULT_APPS_DIR = isWindows ? 'C:\\drop\\data\\webapps' : '/var/drop/data/webapps';
const DEFAULT_CADDYFILE = isWindows
  ? 'C:\\drop\\data\\appconf\\Caddyfile'
  : '/var/drop/data/appconf/Caddyfile';

const DEFAULT_CONFIG: PlatformConfig = {
  dropRoot: DEFAULT_DROP_ROOT,
  appsDirectory: DEFAULT_APPS_DIR,
  logLevel: 'info',
  portRangeStart: 3001,
  portRangeEnd: 3999,
  autoBuild: true,
  autoStart: true,
  caddyfilePath: DEFAULT_CADDYFILE,
  enableHttps: false,
  acmeEmail: undefined,
  acmeStaging: false,
  domainSuffix: 'localhost',
  dnsProvider: undefined,
  dnsCredentials: undefined,
  wildcardCert: false,
  enableApi: true,
  apiPort: 3000,
  apiHosts: [...DEFAULT_API_HOSTS],
  enableApiAuth: process.env.DROP_DISABLE_AUTH !== 'true',
  enableAccessGate: process.env.DROP_FEATURE_ACCESS_GATE !== 'false',
  maxAppsPerUser: parseInt(process.env.DROP_MAX_APPS_PER_USER || '5', 10),
  isolation: (process.env.DROP_ISOLATION as IsolationMode) ?? 'none',
  allowSignup: process.env.DROP_ALLOW_SIGNUP === 'true',
  maxDbsPerUser: parseInt(process.env.DROP_MAX_DBS_PER_USER || '3', 10),
  enableRedis: process.env.DROP_ENABLE_REDIS !== 'false',
  redisPort: parseInt(process.env.DROP_REDIS_PORT || '6380', 10),
  maxRedisPerUser: parseInt(process.env.DROP_MAX_REDIS_PER_USER || '3', 10),
  maxObjectStoragePerUser: parseInt(process.env.DROP_MAX_OBJECT_STORAGE_PER_USER || '3', 10),
  enableSecretPreflight: process.env.DROP_ENABLE_SECRET_PREFLIGHT !== 'false',
  strictManifest: process.env.DROP_STRICT_MANIFEST === 'true',
  bootReconcileMode: parseBootReconcileMode(process.env.DROP_BOOT_RECONCILE),
  maxConcurrentBuilds: parseInt(process.env.DROP_MAX_CONCURRENT_BUILDS || '3', 10),
  maxConcurrentApps: parseInt(process.env.DROP_MAX_CONCURRENT_APPS || '0', 10),
  maxMemoryMbPerApp: parseInt(process.env.DROP_MAX_MEMORY_MB_PER_APP || '0', 10),
  maxCpusPerApp: parseFloat(process.env.DROP_MAX_CPUS_PER_APP || '0'),
  logRetentionDays: parseInt(process.env.DROP_LOG_RETENTION_DAYS || '14', 10),
  logMaxFileMb: parseInt(process.env.DROP_LOG_MAX_FILE_MB || '50', 10),
  maxUploadSizeMb: parseInt(process.env.DROP_MAX_UPLOAD_SIZE_MB || '100', 10),
  maxUploadUnpackedMb: parseInt(process.env.DROP_MAX_UPLOAD_UNPACKED_MB || '1024', 10),
};

/**
 * Directory names skipped when computing an app's source-mtime signature
 * (see computeSourceMtimeMs) — derived from the watcher's own ignore globs
 * (`**\/<name>\/**`, imported straight from watcher.config.ts, see the
 * DEFAULT_IGNORE_PATTERNS import above) so the two can never drift apart.
 * File-level ignore patterns (e.g. `**\/*.log`) don't apply to a directory
 * walk and are dropped; a build's writes to a plain file inside the source
 * tree (not a whole ignored dir) still counts toward the signature, which is
 * intentional — see decideBootReconciliation's fail-toward-redeploy doctrine.
 */
const BOOT_RECONCILE_IGNORE_DIRS = new Set(
  DEFAULT_IGNORE_PATTERNS
    .map((p) => p.match(/^\*\*\/(.+)\/\*\*$/)?.[1])
    .filter((name): name is string => Boolean(name))
);

/**
 * Bounds on computeSourceMtimeMs's recursive walk (M1 review item F): under
 * isolation 'none' a tenant controls their own app directory and could
 * otherwise hold platform startup hostage with a huge/deep tree, since the
 * walk runs serially per app inside start(), before the API server comes up.
 * Exceeding any bound fails the scan (caught by the caller) — fail toward
 * redeploying, never toward a false "unchanged" from a partial scan.
 */
const BOOT_RECONCILE_SCAN_MAX_DEPTH = 12;
const BOOT_RECONCILE_SCAN_MAX_ENTRIES = 20_000;
const BOOT_RECONCILE_SCAN_TIMEOUT_MS = 5_000;

/**
 * Max apps decided concurrently during boot reconciliation (M1 review item 9,
 * round-2 diff pass) — see reconcileAppsOnBoot's doc comment for why the
 * decide/act split exists and why there is no global deadline alongside this.
 */
const BOOT_RECONCILE_CONCURRENCY = 4;

/** Cap on reading a materialized monorepo child's own drop.yaml (see readChildDropYaml). */
const MAX_CHILD_DROP_YAML_BYTES = 256 * 1024;

/**
 * Fingerprint of what a group child was materialized from: the container, the
 * service path, the child drop.yaml exactly as rendered, and the service
 * subtree as the copy sees it (`treeHash`).
 */
function groupSourceFingerprint(
  repoName: string,
  servicePath: string,
  renderedChildYaml: string,
  treeHash: string
): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([repoName, servicePath, renderedChildYaml, treeHash]))
    .digest('hex');
}

/**
 * A source-tree scan result (M1 review item 2, round-2 diff pass): a SHA-256
 * hash over the sorted (relativePath, mtimeMs, size) tuple of every file/dir
 * in the app's source tree, plus the newest mtime's path for the log line
 * only. The ORIGINAL signal — the max mtime alone — missed a deletion or
 * rename that didn't touch whichever file held that max, and missed a
 * replaced file whose (tar/upload-archived) mtime happened to land below it;
 * both are exactly the tar/upload redeploy path this exists to protect,
 * since git clone and the monorepo copy always write fresh mtimes. The hash
 * has no notion of "before/after" — any difference in the tuple set redeploys.
 */
export interface SourceSignature {
  hash: string;
  /** Path of the newest file/dir relative to the app root, e.g. 'src/index.ts' — diagnostics only, not part of the comparison. */
  newestPath: string;
}

export type BootReconcileAction = 'leave' | 'skip' | 'redeploy';

export interface BootReconcileDecision {
  action: BootReconcileAction;
  reason: string;
}

/**
 * The cheap half of the skip predicate — pure in-memory state, no I/O.
 * Checked FIRST (M1 review item F) so an app that's already decidable never
 * pays for the source-mtime walk or the secret-fingerprint computation.
 */
export interface CheapBootReconcileInput {
  /**
   * The app's persisted status as of boot, BEFORE syncStateWithConfigs /
   * syncStateWithProcesses reconcile it against the live runtime (which can
   * overwrite 'errored'/'needs-config'/'crash-looping' with 'running' for an
   * app whose broken process the runtime still reports as up) — see
   * DropPlatform.bootStatusSnapshot.
   */
  status: AppStatus | undefined;
  /** Whether the runtime (PM2/Docker) reports this app running RIGHT NOW — queried fresh, not trusted from status alone. */
  isRuntimeRunning: boolean;
  /** Whether the persisted config carries a port to reconcile routing against. */
  hasPort: boolean;
  /**
   * Whether the runtime's own reported port for this (running) app differs
   * from the persisted AppConfig.port. A skip trusts config.port to
   * reconcile routing — if the two disagree, routing the app's hostname to
   * config.port would point it at whatever else is actually bound there.
   */
  portDrifted: boolean;
  /**
   * Monorepo group tag (AppConfig.group), or undefined for a standalone app.
   * A grouped app is never skipped on this gate: the container's own
   * app:detected re-copies and rebuilds its children via expandMonorepo.
   * The one exception passes `undefined` on purpose; see
   * decideOneAppOnBoot's `ignoreGroup`.
   */
  group: string | undefined;
  /**
   * Count of admin-granted control-plane API scopes (AppConfig.grantedApiScopes).
   * DROP_API_KEY is minted fresh (and the previous key deleted) only inside
   * buildStartSpec, which a skip never calls — skipping an app with a
   * non-empty grant would leave a scoped key valid indefinitely and break
   * the revocation repair PUT /apps/:name/capabilities depends on.
   */
  grantedApiScopesCount: number;
  /**
   * Whether AppConfig.runtimeSpecFingerprint matches
   * containerPolicyFingerprint() computed right now (M1 review item 4,
   * round-2 diff pass — see container-config.ts). Checked for every app
   * regardless of isolation mode: several of the fingerprinted inputs
   * (apiPort, maxMemoryMbPerApp, maxCpusPerApp) affect a PM2 app's
   * env/max_memory_restart just as much as a container's spec, so gating
   * this to docker-only (the original design) meant an operator raising
   * DROP_MAX_MEMORY_MB_PER_APP or changing the API port never reached an
   * already-running PM2 app either. The docker-only constants in the
   * fingerprint (CAP_DROP, SECURITY_OPT, ...) are static under PM2 and never
   * cause a mismatch there on their own.
   */
  runtimeSpecCurrent: boolean;
  /**
   * Whether the serving tree's node_modules carries a toolchain marker for a
   * different Node runtime than the one that would run it now. Only `stale`
   * counts: an unmarked tree was stamped by the boot backfill or never had a
   * JS install, and is not evidence of a toolchain change.
   */
  dependenciesStale: boolean;
}

/**
 * The expensive half of the skip predicate — only reached when the cheap
 * gate above is undecided. Requires a filesystem walk (currentSignature) and
 * a secret-store read (secretFingerprintChanged), which reconcileAppsOnBoot
 * defers until it knows they're actually needed.
 */
export interface SignatureBootReconcileInput {
  /** Source signature hash recorded at the app's last deploy (AppConfig.sourceHash), or undefined if never recorded. */
  recordedHash: string | undefined;
  /** Signature computed right now, or undefined when the scan failed (missing app dir, read error, over a scan bound, ...). */
  currentSignature: SourceSignature | undefined;
  /**
   * Whether the app's CURRENT secret key/value set differs from the
   * fingerprint recorded at its last deploy (AppConfig.secretFingerprint —
   * see DropPlatform.hasSecretFingerprintChanged). `PUT`/`DELETE
   * /api/v1/secrets/:name` has no restart hook, so the next start is the
   * only apply point; skipping would leave a revoked secret live forever.
   */
  secretFingerprintChanged: boolean;
}

export type BootReconcileInput = CheapBootReconcileInput & SignatureBootReconcileInput;

/**
 * The cheap phase of the boot-reconciliation verdict — see
 * docs/plans/2026-07-25-restart-isolation-and-marketing-split.md M1. Pure and
 * side-effect-free. Returns `null` when undecided, meaning the caller must
 * proceed to the (expensive) signature phase; every non-null return is
 * final — the signature is never even computed.
 */
export function decideBootReconciliationCheap(
  input: CheapBootReconcileInput
): BootReconcileDecision | null {
  const {
    status,
    isRuntimeRunning,
    hasPort,
    portDrifted,
    group,
    grantedApiScopesCount,
    runtimeSpecCurrent,
    dependenciesStale,
  } = input;

  // A user-stopped app is deliberately not running — leave it alone exactly
  // like the normal app:detected path does today (handleAppDetected gates on
  // status !== 'stopped' before ever calling handleBuildApp). Redeploying (or
  // even route-reconciling) it here would resurrect an app the user stopped.
  if (status === 'stopped') {
    return { action: 'leave', reason: 'app is stopped' };
  }

  if (group) {
    return { action: 'redeploy', reason: `app belongs to monorepo group '${group}'` };
  }

  // Allowlist, not a denylist: only a CONFIRMED-running app may be skipped.
  // 'pending'/'starting'/'building'/undefined all fall through here too — a
  // platform killed inside awaitReadiness persists 'starting' with a live
  // process and a matching signature, and would otherwise be silently
  // adopted as skip-worthy despite never proving it was ready. This also
  // folds in the previous denylist (errored/needs-config/crash-looping):
  // none of those is 'running', so all redeploy via this one check.
  if (status !== 'running') {
    return { action: 'redeploy', reason: `status is ${status ?? 'unknown'}, not running` };
  }

  if (!isRuntimeRunning) {
    return { action: 'redeploy', reason: 'runtime does not report the app running' };
  }

  if (!hasPort) {
    return { action: 'redeploy', reason: 'no persisted port to reconcile routing against' };
  }

  if (portDrifted) {
    return {
      action: 'redeploy',
      reason: 'runtime-reported port differs from the persisted port',
    };
  }

  if (grantedApiScopesCount > 0) {
    return { action: 'redeploy', reason: 'app holds granted API scopes — DROP_API_KEY must rotate on start' };
  }

  if (!runtimeSpecCurrent) {
    return { action: 'redeploy', reason: 'runtime spec revision is stale' };
  }

  if (dependenciesStale) {
    return { action: 'redeploy', reason: 'node_modules were built for a different Node runtime' };
  }

  return null; // undecided — proceed to the signature phase
}

/**
 * The signature phase of the boot-reconciliation verdict — only reached when
 * decideBootReconciliationCheap returns null. Still pure/side-effect-free;
 * the I/O (the scan, the secret read) happens in the caller, before this is
 * invoked.
 */
export function decideBootReconciliationSignature(
  input: SignatureBootReconcileInput
): BootReconcileDecision {
  const { recordedHash, currentSignature, secretFingerprintChanged } = input;

  if (recordedHash === undefined) {
    return { action: 'redeploy', reason: 'no recorded source signature' };
  }

  if (!currentSignature) {
    return { action: 'redeploy', reason: 'source signature computation failed' };
  }

  if (currentSignature.hash !== recordedHash) {
    // Any difference redeploys. A hash has no notion of "before/after" the
    // way a raw mtime did — there's no "newer"/"older" direction to report
    // any more, only "changed or not" — but that's strictly stronger: the
    // old max-mtime-only signal missed a deletion/rename that didn't touch
    // the single newest file, and missed a replaced file whose (tar/upload-
    // archived) mtime happened to land below the tree's existing max. This
    // hashes every (relativePath, mtimeMs, size) tuple, so any addition,
    // deletion, rename, or in-place edit anywhere in the tree changes it.
    return {
      action: 'redeploy',
      reason:
        'source changed (hash mismatch, ' +
        // JSON.stringify, not raw interpolation: under isolation 'none' a
        // tenant controls their own filenames and could otherwise forge a
        // fake log line via a crafted path (control chars, embedded newlines).
        `newest: ${JSON.stringify(currentSignature.newestPath)})`,
    };
  }

  if (secretFingerprintChanged) {
    return { action: 'redeploy', reason: 'secret set changed since last deploy' };
  }

  return { action: 'skip', reason: 'signature unchanged' };
}

/**
 * Full boot-reconciliation verdict for one already-known (persisted-config)
 * app — runs both phases unconditionally. This is the entry point used by
 * unit tests that exercise the whole matrix in one call; reconcileAppsOnBoot
 * itself calls the two phases separately so it can skip the expensive one
 * (see decideBootReconciliationCheap's doc comment).
 *
 * The governing failure mode is silent staleness: a wrong 'skip' leaves an
 * app serving old code with no error and nothing to notice, which is worse
 * than today's rebuild-everything behaviour. Every ambiguous case therefore
 * redeploys; 'skip' is returned only for the single narrow case of a known,
 * unscoped app (not grouped, unless the caller bypasses the group gate —
 * see CheapBootReconcileInput.group) under a current runtime spec that the runtime
 * reports running right now, with a port to reconcile, an unchanged source
 * signature, and an unchanged secret set.
 */
export function decideBootReconciliation(input: BootReconcileInput): BootReconcileDecision {
  return decideBootReconciliationCheap(input) ?? decideBootReconciliationSignature(input);
}


/** What handleAppUpdate admitted, read by the stages after the claim (all of it from entry). */
interface AdmittedUpdate {
  appPath: string;
  /** The status at entry; an app already stopped then is an explicit stale-tree rebuild. */
  statusAtEntry: AppStatus;
  appState: NonNullable<ReturnType<AppStateManager['getApp']>>;
  wasRunning: boolean;
  originalPort: number | undefined;
  /** What started the deploy, when it is not the watcher's ordinary update (see BuildStartedPayload.trigger). */
  trigger?: DeployTriggerTag;
  /**
   * An explicit redeploy also refuses, after the slot wait, when the app's
   * monorepo group became busy. NOT checked for the anonymous path: a
   * container's expansion calls handleAppUpdate for its children while it
   * holds the container's own claim.
   */
  groupGuard?: boolean;
  /**
   * An explicit redeploy (not the watcher's or an upload's update). Its
   * refusals and pre-build failures after acceptance open an episode of their
   * own - see failDeployEpisode's `newEpisode`.
   */
  explicit?: boolean;
}

/**
 * A reservation of one app's in-progress slot, from `reserve`. `release` and
 * `consume` act only while the owner map still names THIS reservation, so a
 * stale one can never free a later owner's claim. `consume` is one-shot: it
 * hands the claim to the build and returns the callback that gives it back,
 * after which `release` is a no-op (null when it was already consumed,
 * released or replaced). `beginLand` marks the span in which a git deploy is
 * writing the folder (`gitReserved`; `release` clears it) and `endLand` ends
 * it while the hold goes on - a redeploy that lands then builds under the same
 * hold, and its own marker would refuse that build; a files redeploy never marks.
 */
interface PlatformHold {
  readonly app: string;
  /** Still held: not consumed, not released, not replaced. */
  held(): boolean;
  release(): void;
  consume(): (() => void) | null;
  beginLand(): void;
  endLand(): void;
}

/** What acquireSlotAndRecheck hands to buildAndSwap: the build slot, which the caller then owns. */
interface AcquiredSlot {
  releaseSlot: () => void;
}

/** Why acquireSlotAndRecheck declined to go on; the claim's holder gives the claim back. */
type UpdateRefusal =
  | 'quiesced'
  | 'stopping'
  | 'busy'
  | 'group-busy'
  | 'gone'
  | 'stopped'
  | 'suspended'
  | 'disk'
  | 'guardrail';

/**
 * A refusal from acquireSlotAndRecheck: the reason, how long to wait when it is
 * a tripped breaker, and (for `suspended`) the store's own reason, which decides
 * how much of it a tenant may be told.
 */
type UpdateRefused =
  | { refused: Exclude<UpdateRefusal, 'suspended'>; retryAfterSeconds?: number; suspension?: undefined }
  | { refused: 'suspended'; suspension: AppSuspendedReason; via?: string; retryAfterSeconds?: undefined };

/**
 * The API scopes an app's config grants. The file can be edited by hand: anything
 * but a list of strings grants nothing.
 */
function grantedScopesOf(config: AppConfig | undefined): string[] {
  const stored: unknown = config?.grantedApiScopes;
  return Array.isArray(stored) ? stored.filter((scope): scope is string => typeof scope === 'string') : [];
}

/**
 * The refusal a suspended app's update or redeploy meets, or null. FIRST at
 * every entry, ahead of the stale-tree and container exemptions (a stopped
 * app's stale marker is tenant-forgeable), and uncharged: no quota, no breaker.
 * Asked of the policy module, which also covers the app's monorepo group.
 */
function suspendedUpdateRefusal(appName: string): UpdateRefused | null {
  const verdict = refusalForApp(appName);
  return verdict
    ? { refused: 'suspended', suspension: verdict.reason, ...(verdict.via !== undefined ? { via: verdict.via } : {}) }
    : null;
}

/**
 * runClaimedUpdate's answer: refused (claim already given back), or started
 * with the id the deploy was minted under; `done` settles when the build and
 * swap have, with the claim and the keys given back by then.
 */
type ClaimedUpdate = UpdateRefused | { started: string; done: Promise<boolean> };

/** Whether a runtime reading shows a process that is up or coming up (anything but absent, stopped or errored). */
function isLiveRuntimeState(info: AppProcessInfo | null): boolean {
  return !!info && info.status !== 'stopped' && info.status !== 'errored';
}

/**
 * The text a cause leaves behind: `shown` is what a tenant reads (AppState.error,
 * the episode detail) and never names the suspension store's state; `logged` is
 * the specific one, for the server log.
 */
function startRefusalText(appName: string, cause: StartRefusalCause): { shown: string; logged: string } {
  if (cause.kind === 'stopped') {
    const text = cause.error ?? 'Stopped';
    return { shown: text, logged: text };
  }
  const err = new AppSuspendedError(appName, cause.reason, cause.via);
  return { shown: cause.reason === 'record' ? 'Suspended by admin' : err.tenantMessage, logged: err.message };
}

/** How long a redeploy waits for a builder slot before answering `accepted` (DROP_REDEPLOY_START_WAIT_MS). */
const DEFAULT_REDEPLOY_START_WAIT_MS = 10_000;

function redeployStartWaitMs(): number {
  const parsed = parseInt(process.env.DROP_REDEPLOY_START_WAIT_MS ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_REDEPLOY_START_WAIT_MS;
}
const TIMED_OUT = Symbol('timed-out');

function redeployRefusal(
  code: Exclude<RedeployRefusal['code'], 'APP_SUSPENDED'>,
  message: string,
  retryAfterSeconds?: number
): { refused: RedeployRefusal } {
  return { refused: { code, message, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) } };
}

/** What a refusal from the slot stage means to an explicit-redeploy caller. */
function redeployRefusalOf(appName: string, refused: UpdateRefused): { refused: RedeployRefusal } {
  switch (refused.refused) {
    case 'quiesced':
      return redeployRefusal('SERVICE_UNAVAILABLE', 'Deploys are paused for a backup; retry shortly');
    case 'stopping':
      return redeployRefusal('SERVICE_UNAVAILABLE', 'The platform is shutting down; retry once it is back');
    case 'busy':
      return redeployRefusal(
        'APP_BUSY',
        `Application '${appName}' is being updated by a git pull or an upload - retry once it settles`
      );
    case 'group-busy':
      return redeployRefusal(
        'APP_BUSY',
        `Application '${appName}' belongs to a monorepo group that became busy - retry once it settles`
      );
    case 'gone':
      return redeployRefusal('NOT_FOUND', `Application '${appName}' not found`);
    case 'stopped':
      return redeployRefusal('APP_STOPPED', `Application '${appName}' was stopped while it waited for a build slot`);
    case 'suspended': {
      // The message is the tenant-safe one (the store's own state is not for a
      // tenant); a surface that may say more renders `suspension` itself.
      return {
        refused: {
          code: 'APP_SUSPENDED',
          message: new AppSuspendedError(appName, refused.suspension, refused.via).tenantMessage,
          suspension: refused.suspension,
          ...(refused.via !== undefined ? { via: refused.via } : {}),
        },
      };
    }
    case 'disk':
      return redeployRefusal(
        'INSUFFICIENT_DISK',
        `Insufficient disk space to rebuild '${appName}' (${getMinFreeDiskMb()} MB must be free)`
      );
    case 'guardrail':
      return redeployRefusal(
        'RATE_LIMITED',
        'Too many failed deploys. Retry later.',
        refused.retryAfterSeconds
      );
  }
}

/** What buildAndSwap has done that runClaimedUpdate needs if its failure handler throws. */
interface UpdateProgress {
  builderEntered: boolean;
  /** failDeployEpisode has already closed this deploy's episode. */
  episodeClosed: boolean;
  /** The old version has been taken away (replaceLiveProcess returned): a refusal after this left nothing serving. */
  replaced?: boolean;
}

/** The path Caddy guards for this stored `mcp`, or undefined when it asks for no guard. */
function mcpGuardPath(mcp: AppConfig['mcp']): string | undefined {
  return asksForDropGuard(mcp) ? mcp.path : undefined;
}

/**
 * Whether a parsed drop.yaml makes its folder a monorepo CONTAINER: a group
 * descriptor with at least one `services:` entry, never itself a buildable app.
 * The one rule, so every caller that must tell a container from an app agrees.
 */
function isMonorepoContainer(
  parsed: DropYamlParseResult
): parsed is DropYamlParseResult & { config: DropYamlConfig } {
  return parsed.success && !!parsed.config?.services && Object.keys(parsed.config.services).length > 0;
}

/** A cutover that did not happen; `exited` = the new instance died, vs never proved ready. */
class CutoverError extends Error {
  constructor(message: string, readonly exited: boolean) {
    super(message);
    this.name = 'CutoverError';
  }
}

export class DropPlatform {
  private readonly config: PlatformConfig;
  private readonly eventBus: EventBus;
  private readonly logger: Logger;

  private watcher: WatcherService | null = null;
  private detector: DetectorService | null = null;
  private builder: BuilderService | null = null;
  private runtime: AppRuntime | null = null;
  private router: RouterService | null = null;
  private stateManager: AppStateManager | null = null;
  private settingsManager: SettingsManager | null = null;
  private appConfigService: AppConfigService | null = null;
  private postgresServer: PostgresServer | null = null;
  private dbProvisioner: DatabaseProvisioner | null = null;
  private redisServer: RedisServer | null = null;
  private redisProvisioner: RedisProvisioner | null = null;
  /** #301. Always constructed (it holds no connection); `availability()` says whether it can provision. */
  private objectStorage: ObjectStorageProvisioner | null = null;
  /** The object-storage sweep in flight (single-flight), so `stop()` can wait for it. */
  private storageSweep: Promise<void> | null = null;
  /** The suspension enforcement pass in flight, if any (single-flight, awaited by stop()). */
  private suspensionSweep: Promise<void> | null = null;
  /** A call arrived while the pass was running: it earns exactly one more. */
  private suspensionAgain = false;
  /** Boot only: the credentials are not loaded yet, so the pass leaves key revocation to `revokeSuspendedKeys`. */
  private keyRevokeDeferred = false;
  /** Apps whose revocation was asked for while it was deferred: made when the deferral ends. */
  private readonly deferredRevocations = new Set<string>();
  /** A sweep was requested while one was running: go round once more, it may have missed the new work. */
  private storageSweepAgain = false;
  /** Set when `stop()` begins: the object-storage sweep starts nothing new and winds down. */
  private stopping = false;
  private caddyServer: CaddyServer | null = null;
  private secretManager: SecretManager | null = null;
  private webhookManager: WebhookManager | null = null;
  private gitDeployService: GitDeployService | null = null;
  private uploadDeployService: UploadDeployService | null = null;
  private apiServer: ApiServer | null = null;
  /** What this node is (`DROP_ROLE`), and everything that follows from it. */
  private readonly node: WorkerNode;
  /** This node's id (see node-instance.ts). Null until `start()` has read it, and when its file cannot be used. */
  private nodeInstanceId: string | null = null;
  private buildLogService: BuildLogService | null = null;
  private logRetention: LogRetentionService | null = null;
  /** Periodic per-app disk accounting (Step 8c). */
  private diskSweepTimer: NodeJS.Timeout | null = null;
  /** Idle-reaper sweep (Step 9). */
  private idleSweepTimer: NodeJS.Timeout | null = null;
  private readonly idleState: IdleSweepState = createIdleSweepState();
  /**
   * app name -> sweeps in which it was a reap candidate and was only logged.
   *
   * Per app, not per sweep and not per process: this is what guarantees that
   * EVERY deletion is preceded by `DROP_IDLE_REAP_DRY_RUNS` logged warnings
   * naming that app, rather than the budget being spent by whichever app
   * happened to qualify first.
   */
  private readonly idleDryRuns = new Map<string, number>();

  private subscriptions: Unsubscribe[] = [];
  // Held separately from `subscriptions`: must stay subscribed through
  // drainInProgress() in stop() so late-completing deploys still close out
  // (see the drain-window fix in docs/plans/2026-07-06-p2-4-deploy-observability.md).
  private deployTrackerUnsub?: Unsubscribe;
  private deployDetailUnsub?: Unsubscribe;
  /**
   * appName -> the guardrail key this deploy was admitted under.
   *
   * Held so the OUTCOME is recorded against the same key the gate checked. The
   * principal is known only where the deploy was triggered, and the success or
   * failure surfaces much later in a different handler — recomputing the key
   * there would silently key automation-triggered outcomes differently from the
   * gate that let them through, so the window would never close.
   */
  private readonly breakerKeys: Map<string, GuardrailKey[]> = new Map();
  private isRunning = false;
  /**
   * True for the duration of `start()`, INCLUDING while its catch tears down.
   *
   * `isRunning` is only set at the very END of `start()`, so a start that
   * throws halfway leaves it false — and `stop()`'s own early return then made
   * the catch's `await this.stop()` a complete no-op. Every process-global the
   * boot had already configured (three quota singletons, the guest store, the
   * access log, the settings manager) stayed configured, and the NEXT platform
   * in the process died on a reconfiguration guard belonging to whichever one
   * it reached first. That is two layers between cause and symptom, and three
   * waves of DROP-155 inherited it before anyone traced it.
   */
  private isStarting = false;
  // Snapshot of each app's persisted status, taken in initializeServices
  // BEFORE syncStateWithConfigs/syncStateWithProcesses run — both reconcile
  // status against the live runtime and can overwrite 'errored'/'needs-config'/
  // 'crash-looping' with 'running' for an app whose (broken) process the
  // runtime still reports as up. reconcileAppsOnBoot (M1) reads status from
  // here, not post-sync, so its always-redeploy rule for those statuses is
  // reachable for the exact case it exists for. Cleared after boot
  // reconciliation runs so it can't leak into a later start() on this instance.
  private bootStatusSnapshot: Map<string, AppStatus> | null = null;
  // THE BOOT-SKIP RULE (monorepo children). A group child that boot reconcile
  // found running, current and routed may be left unbuilt by its container's
  // expansion, and only when ALL of these hold: reconcile ran in mode 'on' and
  // put the child here; the expansion is the watcher's ready scan of the
  // container (origin 'watcher' AND initialScan); the child's recorded
  // groupSourceHash matches what this source and generator would produce now;
  // and its on-disk drop.yaml is byte-identical to the rendered one. Anything
  // else takes the full copy-and-rebuild path. Reconcile never builds a child
  // itself. Filled by reconcileAppsOnBoot, cleared at the start of the next
  // reconcile and in stop(), and consumed by expandMonorepo the moment a child
  // passes its collision/ownership guards — a verdict is read at most once.
  private readonly bootCurrentChildren = new Set<string>();
  // Set once the one-shot toolchain backfill has run (now or on an earlier
  // boot). Until then a build has no toolchain id, so it neither parks nor
  // stamps: an unmarked tree must not be read as "built by another Node".
  private toolchainBackfilled = false;
  private toolchainBackfill: Promise<void> | null = null;
  private usedPorts: Map<number, string> = new Map(); // port -> appName ownership
  private appsInProgress: Set<string> = new Set(); // Track apps being built/started
  /** Apps whose folder a git deploy is writing (a subset of appsInProgress). */
  private gitReserved: Set<string> = new Set();
  /**
   * Monorepo children whose files `expandMonorepo` is copying right now. Held for
   * the copy only, never across the expansion's own build dispatch (that would make
   * handleAppUpdate drop the child's own build). Not in `appsInProgress`: that set
   * holds the CONTAINER for the whole expansion.
   */
  private materializing: Set<string> = new Set();
  /**
   * Who holds each reserved app's slot (tryReserveApp, reserveForUpdate): one
   * owner token per live reservation. A reservation's release acts only while
   * the map still names it, so a stale release can never free a later owner's
   * claim.
   */
  private readonly holdOwners: Map<string, object> = new Map();
  // Builds deferred because the concurrent-build cap was full (appName -> its
  // path + type hint). A first-boot or single-drop burst can briefly saturate
  // the cap — in docker mode especially, where a first-time base-image pull
  // holds a build slot for a while — and without a drain those deferred builds
  // wait for a file change that may never come, so a static/other app "never
  // starts automatically". `drainPendingBuilds` retries them as slots free.
  private pendingBuilds: Map<string, { appPath: string; appType: string; actor?: DeployActorInfo }> =
    new Map();
  private buildDrainTimer: ReturnType<typeof setTimeout> | null = null;
  private appDeployTimes: Map<string, number> = new Map(); // Track when apps were last deployed
  /** Release directories for apps on the zero-downtime strategy (#298). */
  private releaseStore: ReleaseStore | null = null;
  /**
   * Where the deploy IN FLIGHT for an app was built: a fresh release
   * directory (zero-downtime strategy) or the source folder (in-place). Set
   * before the build, read by the start that follows it, cleared when that
   * start commits or fails. The start MUST use this rather than the persisted
   * current release, or an app that just opted out of releases would restart
   * the stale one.
   */
  private deployTargets: Map<string, string> = new Map();
  /**
   * Apps mid-cutover (#298 step 5). While present, a runtime `app:started` for
   * the app must NOT rewrite its route: that event fires when the new
   * instance's process starts, before it has proved anything, and the cutover
   * switches the route itself once it has.
   */
  private cutovers: Set<string> = new Set();
  // Apps whose rebuild+restart is being managed as a single transaction by
  // handleAppUpdate. Their builder.build still emits build:completed, but
  // buildSub must NOT also start them (that would double-start). Held only for
  // the duration of the build() call — see handleAppUpdate / buildSub.
  private selfManagedUpdates: Set<string> = new Set();
  private appBuildDurations: Map<string, number> = new Map(); // Last build duration per app (ms)
  /** Minimum post-deploy quiet window. Adaptive: max(this, lastBuildDuration * 2). */
  private readonly DEPLOY_COOLDOWN_MS_MIN = 5_000;
  /** Hard cap on the adaptive cooldown so a flaky 10-minute build doesn't lock out hot-reload forever. */
  private readonly DEPLOY_COOLDOWN_MS_MAX = 120_000;
  private certExpiryTimer: ReturnType<typeof setInterval> | null = null;
  private readonly CERT_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
  /** Per-app health-probe intervals (PM2 mode only; Docker uses HEALTHCHECK). */
  private readonly healthProbers: Map<string, ReturnType<typeof setInterval>> = new Map();
  /** Per-app post-deploy crash-loop watches (both modes; keyed on restart count). */
  private readonly crashLoopWatchers: Map<string, ReturnType<typeof setInterval>> = new Map();
  /** Restart count (over one watch interval) at/above which a running app is flagged crash-looping. */
  private readonly CRASHLOOP_RESTART_THRESHOLD = 3;
  /**
   * Startup readiness window: how long handleStartApp waits for an app to
   * prove it is up. A process that dies or crash-loops fails immediately
   * regardless, so this bounds only the ambiguous "still booting?" case —
   * raising it delays no real failure. 20s was under the cold-start time of
   * ordinary apps (migrations, large dependency graphs, connection warm-up).
   * Keep below the MCP deploy wait (DEFAULT_DEPLOY_WAIT_MS, 120s) so
   * deploy_files still reports an outcome rather than timing out.
   */
  private readonly readinessTimeoutMs = Math.max(
    50,
    Number(process.env.DROP_READINESS_TIMEOUT_MS) || 60_000
  );

  constructor(config?: Partial<PlatformConfig>) {
    // Load DNS credentials from environment variables
    const dnsCredentials = config?.dnsCredentials ?? {
      apiToken: process.env.DROP_DNS_CF_API_TOKEN || process.env.CF_API_TOKEN,
      zoneId: process.env.DROP_DNS_CF_ZONE_ID || process.env.CF_ZONE_ID,
      accessKey: process.env.DROP_DNS_AWS_ACCESS_KEY || process.env.AWS_ACCESS_KEY_ID,
      secretKey: process.env.DROP_DNS_AWS_SECRET_KEY || process.env.AWS_SECRET_ACCESS_KEY,
    };

    this.config = {
      ...DEFAULT_CONFIG,
      dropRoot: config?.dropRoot ?? process.env.DROP_ROOT ?? DEFAULT_CONFIG.dropRoot,
      appsDirectory: config?.appsDirectory ?? process.env.DROP_APPS_DIR ?? DEFAULT_CONFIG.appsDirectory,
      logLevel: config?.logLevel ?? (process.env.DROP_LOG_LEVEL as PlatformConfig['logLevel']) ?? DEFAULT_CONFIG.logLevel,
      enableHttps: config?.enableHttps ?? (process.env.DROP_ENABLE_HTTPS !== undefined ? process.env.DROP_ENABLE_HTTPS === 'true' : DEFAULT_CONFIG.enableHttps),
      acmeEmail: config?.acmeEmail ?? process.env.DROP_ACME_EMAIL ?? DEFAULT_CONFIG.acmeEmail,
      acmeStaging: config?.acmeStaging ?? (process.env.DROP_ACME_STAGING !== undefined ? process.env.DROP_ACME_STAGING === 'true' : DEFAULT_CONFIG.acmeStaging),
      domainSuffix: config?.domainSuffix ?? process.env.DROP_DOMAIN_SUFFIX ?? DEFAULT_CONFIG.domainSuffix,
      dnsProvider: config?.dnsProvider ?? (process.env.DROP_DNS_PROVIDER as PlatformConfig['dnsProvider']) ?? DEFAULT_CONFIG.dnsProvider,
      dnsCredentials: Object.values(dnsCredentials).some(v => v) ? dnsCredentials : undefined,
      wildcardCert: config?.wildcardCert ?? (process.env.DROP_WILDCARD_CERT !== undefined ? process.env.DROP_WILDCARD_CERT === 'true' : DEFAULT_CONFIG.wildcardCert),
      enableApi: config?.enableApi ?? (process.env.DROP_ENABLE_API !== undefined ? process.env.DROP_ENABLE_API !== 'false' : DEFAULT_CONFIG.enableApi),
      apiPort: config?.apiPort ?? (process.env.DROP_API_PORT ? parseInt(process.env.DROP_API_PORT, 10) : DEFAULT_CONFIG.apiPort),
      enableApiAuth: config?.enableApiAuth ?? (process.env.DROP_ENABLE_API_AUTH !== undefined ? process.env.DROP_ENABLE_API_AUTH === 'true' : DEFAULT_CONFIG.enableApiAuth),
      ...config,
      // After the spread: an explicit `apiHosts: undefined` must not erase
      // the env-resolved list and silently fall back to every interface.
      apiHosts: config?.apiHosts ?? parseApiHosts(process.env.DROP_API_HOST),
    };
    this.node = new WorkerNode(this.config, config ?? {}, process.env, () => {
      const service = this.appConfigService;
      return service?.isInitialized()
        ? { configs: service.getAllConfigs(), unreadableFiles: service.getUnreadableFiles() }
        : null;
    });
    this.eventBus = eventBus;

    // Initialize logger (console only initially, file logging enabled after dirs created)
    this.logger = createLogger({
      level: this.config.logLevel,
      console: true,
      file: false,
      maxFileBytes: this.config.logMaxFileMb > 0 ? this.config.logMaxFileMb * 1024 * 1024 : 0,
    });
  }

  async start(): Promise<void> {
    if (this.isRunning) {
      throw new Error('DROP platform is already running');
    }

    this.isStarting = true;
    this.stopping = false;
    this.logger.platformEvent('starting');
    this.logger.info(`Drop root: ${this.config.dropRoot}`, 'CONFIG');
    this.logger.info(`Apps directory: ${this.config.appsDirectory}`, 'CONFIG');
    for (const { level, message } of this.node.bootNotices(this.config.enableApi)) {
      this.logger[level](message, 'CONFIG');
    }

    this.eventBus.publish('platform:starting', { config: this.config as unknown as Record<string, unknown> });

    try {
      // Fail-closed startup constraints: docker reachability, signup gate. A worker
      // never refuses to boot over a private address: only the loopback entries are
      // checked here, and the rest become violations that keep its private listener
      // closed (see `WorkerNode`).
      await assertStartupConstraints({
        isolation: this.config.isolation,
        allowSignup: this.config.allowSignup,
        enableApiAuth: this.config.enableApiAuth,
        apiHosts: this.config.enableApi ? this.node.hosts.fatal : undefined,
      });

      // Say plainly which Tier B controls the DAEMON is providing. Everything
      // DROP applies per container is enforced in this repo; userns-remap and
      // the seccomp profile are the operator's, and are invisible unless the
      // platform looks. Reports, never refuses — see reportDaemonHardening.
      if (this.config.isolation === 'docker') {
        await reportDaemonHardening((level, msg) =>
          level === 'warn' ? this.logger.warn(msg, 'SECURITY') : this.logger.info(msg, 'SECURITY')
        );
      }

      // Validate domain configuration if HTTPS is enabled
      if (this.config.enableHttps && this.config.domainSuffix) {
        await this.validateDomainConfig();
      }

      // Ensure required directories exist
      await this.ensureDirectories();

      // Enable file logging now that directories exist
      const logDir = path.join(this.config.dropRoot, 'data', 'logs', 'drop-svc');
      this.logger.enableFileLogging(logDir);
      await this.loadNodeInstance();

      // Prune old logs so a long-lived box can't fill its disk (per-app, Caddy,
      // build and platform logs all live under data/logs). Sweeps now + daily.
      // The gate's evidence trail. Under data/logs so the EXISTING retention
      // sweep prunes it — which is why its files end `.access.log`.
      getAccessLog(path.join(this.config.dropRoot, 'data', 'logs'));

      this.logRetention = getLogRetentionService(
        path.join(this.config.dropRoot, 'data', 'logs'),
        this.config.logRetentionDays
      );
      this.logRetention.start();
      this.startDiskCeilingSweep();
      this.startIdleReaper();

      // Anchor the deploy quota under DROP_ROOT. Its fallback path is relative
      // and would resolve against whatever CWD `drop serve` was launched from,
      // scattering the store — and silently handing every caller a fresh
      // allowance whenever the service is started from a different directory.
      const quotaStore = path.join(
        this.config.dropRoot,
        'data',
        'drop-svc',
        'principal-quotas.json'
      );
      await getPrincipalQuota(quotaStore).initialize();

      // The mail quota (DROP-154) needs the same treatment, and for the same
      // reason spelled out above: bound to `dropRoot`, not to the process CWD.
      // Left bare it would resolve relative to wherever the service happened to
      // be started, and — with no `initialize()` — never load the counts it
      // wrote last time, so a restart would hand out a fresh allowance. That is
      // the bypass `failClosedWhenFull` exists to close, arriving by the back
      // door.
      //
      // Initialized here, BEFORE `initializeServices()`, so it is ready before
      // any route that sends mail can reach it. Its limits are baked in by
      // `getMailQuota` itself (its own env vars, distinct from the deploy ones
      // above — see `mailPrincipalLimit`/`mailOwnerLimit` in
      // principal-quota.ts), not passed here.
      // Rollback snapshots (#296), anchored under THIS platform's dropRoot for
      // the same reason as the quotas: the upload and git deploy services
      // capture through the singleton and have no root of their own.
      initRollbackStore(this.config.dropRoot);
      this.releaseStore = new ReleaseStore(this.config.dropRoot);

      const mailQuotaStore = path.join(
        this.config.dropRoot,
        'data',
        'drop-svc',
        'mail-quotas.json'
      );
      await getMailQuota(mailQuotaStore).initialize();

      // The GUEST-INVITE quota (DROP-155), same treatment and same reasons as
      // the two above: anchored under `dropRoot` rather than the process CWD,
      // and `initialize()`d so a restart does not hand every principal a fresh
      // allowance. Its own store and its own env vars
      // (`DROP_MAX_INVITES_PER_HOUR(_PER_USER)`) — see `getInviteQuota` for why
      // it is a third instance rather than a third caller of the mail one.
      const inviteQuotaStore = path.join(
        this.config.dropRoot,
        'data',
        'drop-svc',
        'invite-quotas.json'
      );
      await getInviteQuota(inviteQuotaStore).initialize();

      // The guest stores (DROP-155), loaded HERE for the same reason the two
      // quotas above are: their default paths resolve against `DROP_ROOT` via
      // the environment rather than this platform's own `dropRoot`, and a box
      // configured with `--root` would otherwise read and write a different
      // directory than every other store. Bound explicitly.
      //
      // BEFORE `initializeServices()`, so the stores are populated before any
      // route or verifier can reach them. `verifyAppGuestSessionToken` re-reads
      // the guest record LIVE on every request and refuses when it finds none —
      // which is correct as a refusal but wrong as a startup state: an unloaded
      // store would lock every guest out of every app until something else
      // happened to load it.
      //
      // `load()` never throws: an unreadable file surfaces as `isCorrupt()`,
      // and every guest path is written to treat that as "refuse", never as
      // "the list is empty".
      //
      // RESET FIRST, and that is not defensive noise. `getAppGuestById` is a
      // bare synchronous free function, and `getAppGuestManager()` builds the
      // singleton against its DEFAULT (env-derived) paths for whoever calls it
      // first — so any read reaching it before this line binds the store to
      // `DROP_ROOT`'s default rather than to THIS platform's `dropRoot`. At
      // this point in `start()` no such binding can hold anything worth
      // keeping (nothing has been loaded yet), and the platform is the
      // authority on where its own state lives, so the pre-existing binding is
      // discarded rather than argued with. Without this, a second platform in
      // one process — which is every integration test — hits the
      // reconfiguration guard and dies at boot.
      resetAppGuests();
      await getAppGuestManager({
        guestsFilePath: path.join(this.config.dropRoot, 'data', 'drop-svc', 'app-guests.json'),
        invitesFilePath: path.join(
          this.config.dropRoot,
          'data',
          'drop-svc',
          'app-guest-invites.json'
        ),
      }).load();

      // App suspensions: loaded before anything can start an app, and bound to
      // THIS platform's root (reset first, as for the guest stores above). An
      // unreadable file does not throw here: the store reports every app as
      // suspended instead, so a start is refused rather than let through.
      resetSuspensionStore();
      await getSuspensionStore(
        path.join(this.config.dropRoot, 'data', 'drop-svc', 'suspensions.json')
      ).load();

      // Object storage (#301): bind its stores to THIS platform's root before
      // anything can reach them — same reasoning as the guest stores above.
      // Left to their defaults they resolve DROP_ROOT from the environment,
      // which a `--root` boot (or a test platform) does not set, and the
      // admin routes would then read a different store from the platform's.
      // The provisioner is told what this platform is, rather than reading
      // the environment itself: object storage holds the operator's AWS admin
      // key, so it is available only under container isolation and with API
      // auth on (read live, so a config reload cannot leave it stale).
      this.objectStorage = configureObjectStorage(this.config.dropRoot, () => ({
        isolation: this.config.isolation === 'docker' ? 'docker' : 'none',
        authEnabled: this.config.enableApiAuth,
      }));

      // Initialize services
      await this.initializeServices();

      this.warnPlatformHostConfig();

      // In docker mode, stop any PM2-managed apps before the watcher starts so
      // containers can bind to the same ports without conflict.
      if (this.config.isolation === 'docker') {
        await this.runFirstBootMigration();
      }

      // Wire up event handlers
      this.setupEventHandlers();

      // DROP-152: establish whether tenant containers are isolated from each
      // other BEFORE anything reads the answer. `ensureNetwork` otherwise runs
      // only on the first container start, and a docker box restarting into
      // steady state skips every app at boot reconciliation and starts none —
      // so the value stayed 'unknown' for the whole process lifetime and the
      // `tenant-network-shared` blocker could never fire on precisely the box
      // it exists to describe.
      if (this.config.isolation === 'docker') {
        await probeTenantNetworkIsolation().catch((error) => {
          this.logger.warn('Could not determine tenant network isolation', 'RUNTIME', error);
        });
      }

      // Report any persisted access-gate policy this box cannot enforce.
      // Placed HERE, after initializeServices() has loaded the app configs --
      // assertStartupConstraints above runs before that and can see no app's
      // policy at all -- and deliberately non-fatal.
      await this.sweepAccessGates();

      // Self-healing pass over guest grants (DROP-155). Same placement
      // reasoning as the sweep above: it needs the app configs, which only
      // exist after `initializeServices()`.
      await this.pruneStaleGuestGrants();
      await this.sweepGuestRetention();
      await this.warnOnMissingObjectStorage();
      // Not awaited: it talks to AWS, and boot must not wait on a network.
      void this.sweepRetiredObjectStorage();

      // M1 boot reconciliation (DROP_BOOT_RECONCILE): decide skip vs redeploy
      // per known app BEFORE the watcher starts, so a stable app's own
      // initial scan never fabricates an app:detected for it. No-op unless
      // the flag is set — see reconcileAppsOnBoot. 'observe' is deferred
      // below (M1 review item 9, round-2 diff pass): it never seeds the
      // watcher or gates anything (pure logging), so running it here would
      // needlessly delay the watcher/API server coming up for a mode whose
      // entire purpose is passive measurement.
      if (this.config.bootReconcileMode !== 'observe') {
        await this.reconcileAppsOnBoot();
      }

      // Warn-only look for group children owned by someone other than their
      // container, i.e. an install that was taken over before the provenance
      // check existed. Synchronous and in-memory: nothing here can delay boot.
      this.auditGroupOwnership();

      // Start watching for apps
      if (this.watcher) {
        await this.watcher.start();
      }

      // Start API server if enabled
      if (this.config.enableApi) {
        await this.startApiServer();
      }

      // Start certificate expiry monitoring if HTTPS is enabled
      if (this.config.enableHttps && !isLocalhostDomain(this.config.domainSuffix || 'localhost')) {
        this.startCertificateMonitoring();
      }

      // 'observe' mode's boot reconciliation pass, deferred (see above) —
      // fire-and-forget: it only logs, never seeds/gates, and must not delay
      // `platform:started` for the rest of the fleet.
      if (this.config.bootReconcileMode === 'observe') {
        void this.reconcileAppsOnBoot();
      }

      this.isRunning = true;
      this.eventBus.publish('platform:started', { timestamp: new Date() });
      this.logger.platformEvent('started');
    } catch (error) {
      this.logger.platformEvent('error', error instanceof Error ? error.message : String(error));
      // Reaches the real teardown now — see `isStarting`. Every `await` in
      // `stop()` sits behind an `if (this.x)` guard, so running it against a
      // half-initialized platform tears down what exists and skips what does
      // not.
      await this.stop();
      throw error;
    } finally {
      // AFTER the catch, which is where the teardown above runs.
      this.isStarting = false;
    }
  }

  async stop(): Promise<void> {
    // `isStarting` as well as `isRunning`: a start that THREW never set
    // `isRunning`, and returning here made its own catch's teardown a no-op —
    // stranding every process-global the boot had configured. A platform that
    // was never started at all still returns immediately, which is what every
    // existing caller and test expects.
    if (!this.isRunning && !this.isStarting) {
      return;
    }

    this.logger.platformEvent('stopping');
    this.eventBus.publish('platform:stopping', { timestamp: new Date() });
    // From here the object-storage sweep drains nothing new: it finishes the
    // record it is on and returns, instead of racing the teardown below.
    this.stopping = true;

    // Stop certificate monitoring
    if (this.certExpiryTimer) {
      clearInterval(this.certExpiryTimer);
      this.certExpiryTimer = null;
    }

    // Stop the pending-build drain
    if (this.buildDrainTimer) {
      clearTimeout(this.buildDrainTimer);
      this.buildDrainTimer = null;
    }
    this.pendingBuilds.clear();
    // A boot verdict belongs to the boot that made it.
    this.bootCurrentChildren.clear();

    if (this.diskSweepTimer) {
      clearInterval(this.diskSweepTimer);
      this.diskSweepTimer = null;
    }
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }

    // Stop the log-retention sweep
    if (this.logRetention) {
      this.logRetention.stop();
      resetLogRetentionService();
      this.logRetention = null;
    }

    // Unsubscribe from all events
    for (const unsub of this.subscriptions) {
      unsub();
    }
    this.subscriptions = [];

    // Stop services in reverse order
    if (this.watcher) {
      await this.watcher.stop();
    }

    // Let any in-flight build/start finish (best-effort, bounded) before we
    // tear down the builder/state so apps aren't left half-deployed.
    await this.drainInProgress(10_000);

    // A sweep still draining a bucket must be over before appsInProgress is
    // cleared (its shouldDrain reads that set, and a cleared set would read as
    // "nothing is holding any app") and before the provisioner, the stores and
    // the state it holds are reset below. Bounded: a huge bucket must not hold
    // shutdown hostage — the unfinished record is simply still there for the
    // next boot's sweep.
    if (this.storageSweep) {
      let timer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        this.storageSweep.then(() => 'done' as const),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), 30_000);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (outcome === 'timeout') {
        this.logger.warn('Shutdown proceeding with an object-storage sweep still draining', 'STORAGE');
      }
    }
    // Same for the suspension pass: it reserves names in appsInProgress.
    if (this.suspensionSweep) {
      let timer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        this.suspensionSweep.then(() => 'done' as const),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), 30_000);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (outcome === 'timeout') {
        this.logger.warn('Shutdown proceeding with a suspension pass still running', 'SUSPEND');
      }
    }
    this.appsInProgress.clear();
    // The reservations go with the claims they back: a stale owner entry would
    // refuse to free the next owner's.
    this.holdOwners.clear();
    this.gitReserved.clear();

    if (this.router) {
      this.router.stop();
      resetRouterService();
    }

    if (this.runtime) {
      resetAppRuntime();
      this.runtime = null;
    }

    // Close state manager
    if (this.stateManager) {
      await this.stateManager.close();
      resetStateManager();
    }

    // Reset app config service
    if (this.appConfigService) {
      resetAppConfigService();
    }

    // A stopped platform cannot leave a name held by a deploy that will never finish.
    resetDeployReservations();

    // Stop PostgreSQL server
    if (this.postgresServer) {
      this.logger.info('Stopping PostgreSQL...', 'DATABASE');
      await this.postgresServer.stop();
      resetPostgresServer();
    }

    // Reset database provisioner singleton (paired with postgresServer above
    // since the provisioner depends on it)
    if (this.dbProvisioner) {
      resetDatabaseProvisioner();
      this.dbProvisioner = null;
    }

    // Stop managed Redis + reset its singletons (provisioner depends on server).
    if (this.redisServer) {
      this.logger.info('Stopping managed Redis...', 'REDIS');
      await this.redisServer.stop();
      resetRedisServer();
      this.redisServer = null;
    }
    if (this.redisProvisioner) {
      resetRedisProvisioner();
      this.redisProvisioner = null;
    }
    resetObjectStorageProvisioner();
    resetStorageCredentialStore();
    this.objectStorage = null;

    // Stop Caddy server
    if (this.caddyServer) {
      this.logger.info('Stopping Caddy...', 'CADDY');
      await this.caddyServer.stop();
      resetCaddyServer();
    }

    // Stop all health probers and crash-loop watches
    for (const [, timer] of this.healthProbers) clearInterval(timer);
    this.healthProbers.clear();
    for (const [, timer] of this.crashLoopWatchers) clearInterval(timer);
    this.crashLoopWatchers.clear();

    // Reset secret manager, webhook manager, git deploy service, build logs,
    // and the platform-ops seam (routes must 503 once the platform is down).
    resetSecretManager();
    resetWebhookManager();
    resetGitDeployService();
    resetUploadDeployService();
    resetActivityLog();
    resetBuildLogService();
    // So the next platform's getBuilder applies ITS maxConcurrentBuilds.
    resetBuilder();
    resetToolchainProbeCache();
    resetPlatformOps();

    // Tear down the deploy tracker's subscription only now — after the drain
    // above completes — so a deploy that finishes during the drain window
    // still gets its closing row recorded, then flush the final state to
    // disk before reset.
    if (this.deployTrackerUnsub) {
      this.deployTrackerUnsub();
      this.deployTrackerUnsub = undefined;
    }
    if (this.deployDetailUnsub) {
      this.deployDetailUnsub();
      this.deployDetailUnsub = undefined;
    }
    // The access log aggregates in memory between flushes, and `deploy.yml`
    // stops this process on every push to `develop` — so without this the
    // current window is lost on every deploy.
    try {
      await getAccessLog().flush();
    } catch {
      // Never block shutdown on log hygiene.
    }
    resetAccessLog();

    try {
      await getDeployTracker().flush();
    } catch {
      // best-effort
    }
    resetDeployTracker();
    try {
      await getDeployDetailStore().flush();
    } catch {
      // best-effort
    }
    resetDeployDetailStore();
    this.breakerKeys.clear();
    resetDeployBreaker();
    resetPrincipalQuota();
    resetRollbackStore();

    // Flush BEFORE resetting: a quota whose counts only ever live in memory
    // means a restart hands every principal a fresh allowance, which for an
    // outbound mail channel is the whole cap.
    try {
      await getMailQuota().flush();
    } catch {
      // best-effort, matching the other flushes above — shutdown must not hang
      // on a store write.
    }
    resetMailQuota();

    // Flushed BEFORE resetting, same as the two quotas above — an invite
    // budget that lives only in memory means a restart hands every principal a
    // fresh allowance, which for an invite-anyone-on-the-internet primitive is
    // the whole cap.
    try {
      await getInviteQuota().flush();
    } catch {
      // best-effort; shutdown must not hang on a store write.
    }
    resetInviteQuota();

    // No flush: every guest-store write is already awaited by its caller
    // before that caller acknowledges anything (the one fire-and-forget path,
    // `touchLastSeen`, is explicitly best-effort). Nothing is held in memory
    // that a restart would lose, so this is a reset, not a flush-then-reset.
    resetAppGuests();

    // Stop API server
    if (this.apiServer) {
      await this.apiServer.stop();
      this.apiServer = null;
    }

    // Close settings manager — AFTER the API server, deliberately.
    //
    // This used to sit up with the state-manager resets, ~90 lines earlier,
    // which left a multi-second window (Postgres and Redis shutdown, then
    // Caddy) during which the API was still serving requests while the
    // singleton had been reset. `getSettingsManager()` self-defaults rather
    // than throwing, so a caller in that window got a FRESH manager with
    // empty settings and `corrupt = false` — meaning
    // `getUserConnectorsEnabled()` returned its `?? true` default and the
    // connector gate silently FAILED OPEN while Caddy was still routing to
    // us. Every push to `develop` restarts this service, so that window
    // opened on every deploy. Torn down last, after its last consumer.
    if (this.settingsManager) {
      await this.settingsManager.close();
      resetSettingsManager();
    }

    // After the API server too, for the same reason: the store answers "is this
    // app suspended" and an unloaded one fails CLOSED, so reset while a route
    // can still be served and a start would be refused for no reason, or a
    // default-path store would be built that knows nothing. Every write is
    // awaited by its caller before it acknowledges anything, so nothing is lost.
    resetSuspensionStore();

    this.isRunning = false;
    this.eventBus.publish('platform:stopped', { timestamp: new Date() });
    this.logger.platformEvent('stopped');
    this.logger.close();
  }

  /**
   * Deploy quiesce (P2-5b) — hold the pipeline still so a backup can take a
   * self-consistent snapshot.
   *
   * `drop backup` copies ~12 file stores and then dumps every database. Each
   * individual write is atomic (`writeJsonAtomic`) so nothing is ever captured
   * half-written, and each `pg_dump` is internally consistent — but the SET is
   * not. A deploy landing mid-backup can leave `apps.json` from before it and
   * `appconf/webapps/` from after, or a database dump that references an app
   * the state file has not heard of. Restoring that is not obviously broken,
   * which is the dangerous part: it is discovered later, from an app whose port
   * or database the platform disagrees about.
   *
   * **`quiescedUntil` is a DEADLINE, not a boolean, and that is the safety
   * property.** The caller is a separate process (`drop backup`, or a cron
   * running it) which can be killed, crash, or lose its network. A boolean
   * would leave the platform refusing every deploy until someone noticed and
   * cleared it by hand. An expiring lease cannot wedge the box: the worst case
   * is deploys deferring for the remainder of the requested window.
   */
  private quiescedUntil = 0;

  /** Upper bound on a quiesce lease. A backup that needs longer has a problem a longer lease will not fix. */
  private readonly MAX_QUIESCE_MS = 15 * 60_000;

  /** Whether the deploy pipeline is currently held. */
  isQuiesced(): boolean {
    return Date.now() < this.quiescedUntil;
  }

  /**
   * Hold the deploy pipeline for `durationMs`, then wait for whatever was
   * already in flight to finish.
   *
   * Returns whether the drain actually completed. `false` means a deploy was
   * still running when the drain deadline passed — the backup is free to
   * proceed, but the caller should say so rather than claim a clean snapshot.
   */
  async quiesce(durationMs: number): Promise<{ drained: boolean; until: number }> {
    const bounded = Math.max(0, Math.min(durationMs, this.MAX_QUIESCE_MS));
    this.quiescedUntil = Date.now() + bounded;
    this.logger.info(`Deploy pipeline quiesced for ${Math.round(bounded / 1000)}s`, 'BACKUP');

    // Reuse the shutdown drain: same question, same bounded wait. Capped at the
    // lease so a stuck deploy cannot hold the caller past its own window.
    await this.drainInProgress(Math.min(bounded, 60_000));
    return { drained: this.appsInProgress.size === 0, until: this.quiescedUntil };
  }

  /**
   * Whether the watcher should hold off on `name`.
   *
   * While quiesced EVERY app reads as locked, which is what holds the
   * folder-drop path still during a backup. The watcher's contract for a locked
   * app is to DEFER — `scheduleRebuild` re-arms once the lock clears — not to
   * drop, so a folder dropped mid-backup still deploys, just after the lease.
   * The other entry point is `handleAppUpdate`, where redeploys, webhooks, git
   * and upload deploys all converge.
   *
   * Deliberately NOT gated: `handleStartApp`. It runs on `build:completed` for
   * an app that is ALREADY in `appsInProgress` with its build paid for, so
   * refusing there would abandon a deploy mid-pipeline — worse than the
   * inconsistency quiescing exists to prevent. `quiesce()` drains those
   * instead. First-time app CREATION via `POST /apps` is likewise not gated: it
   * is rare, bounded by the drain, and gating it would mean threading this
   * through nine `appsInProgress.add` sites in the deploy pipeline, which is a
   * refactor that wants its own change.
   *
   * A named method rather than an inline closure in the watcher config so the
   * rule can be tested without standing up `initializeServices()`.
   */
  private isDeployLocked(name: string): boolean {
    return this.isQuiesced() || this.appsInProgress.has(name) || this.materializing.has(name);
  }

  /**
   * The ONE busy predicate. An app is busy while it is in the in-progress set OR
   * held by a git deploy land. Every claim of the slot re-checks it on the line
   * directly before the `add` (a Set add is idempotent, so a claim that finds
   * the app already held would otherwise "succeed", build beside the holder, and
   * delete the holder's entry when it finished).
   */
  private isBusy(name: string): boolean {
    return (
      this.appsInProgress.has(name) ||
      this.gitReserved.has(name) ||
      this.materializing.has(name) ||
      this.uploadDeployService?.isUploading(name) === true
    );
  }

  /**
   * The reservation factory for a claim that is HELD across awaits and handed
   * around: not while quiesced, not while busy, not while an upload is writing
   * the folder. The hold (see PlatformHold) is backed by a per-name owner map.
   * Its claim sites are `tryReserveApp` (git deploy, the DELETE route) and the
   * explicit redeploy, so those exclude each other. It is NOT the only way the
   * slot is claimed: handleAppUpdate, handleBuildApp, restartApp, attach/detach
   * and a monorepo expansion add to `appsInProgress` inline, each re-checking
   * `isBusy` on the line before the add; their claims have no owner entry.
   */
  private reserve(name: string): PlatformHold | null {
    if (this.isQuiesced() || this.isBusy(name)) return null;
    // An upload in flight is writing the same folder.
    if (this.uploadDeployService?.isUploading(name)) return null;
    this.appsInProgress.add(name);
    const owner = {};
    this.holdOwners.set(name, owner);
    let consumed = false;
    const owns = (): boolean => this.holdOwners.get(name) === owner;
    const giveBack = (): void => {
      if (!owns()) return;
      this.holdOwners.delete(name);
      this.gitReserved.delete(name);
      this.appsInProgress.delete(name);
    };
    return {
      app: name,
      held: () => !consumed && owns(),
      release: () => {
        if (!consumed) giveBack();
      },
      consume: () => {
        if (consumed || !owns()) return null;
        consumed = true;
        return giveBack;
      },
      beginLand: () => {
        if (!consumed && owns()) this.gitReserved.add(name);
      },
      endLand: () => {
        if (!consumed && owns()) this.gitReserved.delete(name);
      },
    };
  }

  /**
   * Claim an app's in-progress slot for a git deploy that is about to write its
   * folder. Null when the app is busy or the platform is quiesced. While held,
   * `handleBuildApp` defers the app's builds (see `gitReserved`). The external
   * contract (git-deploy, the DELETE route): a release function, idempotent,
   * with the land marked from the moment of the claim.
   */
  private tryReserveApp(name: string): (() => void) | null {
    const hold = this.reserve(name);
    if (!hold) return null;
    hold.beginLand();
    return () => hold.release();
  }

  /**
   * Whether the app's monorepo group is busy in a way that forbids touching
   * the app: for a container, any of its children; for a child, its container.
   * False outside any group. The one rule behind git's folder reservation and
   * the explicit redeploy's admission.
   */
  private isGroupBusy(name: string): boolean {
    const stateManager = this.stateManager;
    const app = stateManager?.getApp(name);
    if (!stateManager || !app?.group) return false;
    const apps = stateManager.getAllApps();
    if (app.isGroupContainer) {
      return apps.some((a) => a.group === app.group && !a.isGroupContainer && this.isBusy(a.name));
    }
    const container = apps.find((a) => a.isGroupContainer && a.group === app.group);
    return !!container && this.isBusy(container.name);
  }

  /** Whether a build container for the app exists (docker isolation only). */
  private async hasLiveBuildContainer(name: string): Promise<boolean> {
    if (this.config.isolation !== 'docker') return false;
    // FAIL CLOSED: under docker isolation an unavailable runtime means we
    // cannot rule a build container out.
    if (this.runtime?.type !== 'docker') return true;
    try {
      return await hasBuildContainer(
        (this.runtime as import('../managers/runtime').ContainerManager).docker,
        name
      );
    } catch {
      return true;
    }
  }

  /** Release the hold early. Safe to call when not quiesced. */
  resumeFromQuiesce(): void {
    if (this.quiescedUntil !== 0) {
      this.logger.info('Deploy pipeline resumed', 'BACKUP');
    }
    this.quiescedUntil = 0;
  }

  /** Wait (up to timeoutMs) for in-progress deploys to drain. */
  private async drainInProgress(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.appsInProgress.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 100);
        t.unref?.();
      });
    }
    if (this.appsInProgress.size > 0) {
      this.logger.warn(
        `Shutdown proceeding with ${this.appsInProgress.size} deploy(s) still in progress`,
        'PLATFORM'
      );
    }
  }

  private async ensureDirectories(): Promise<void> {
    const dataDir = path.join(this.config.dropRoot, 'data');

    // Directory structure per spec:
    // /var/drop/
    // ├── apps/drop-svc/          # Platform (replaced during upgrade)
    // └── data/                   # User data (preserved during upgrade)
    //     ├── webapps/            # Deployed web applications
    //     ├── drop-svc/           # Platform state (drop.db, encryption.key)
    //     │   └── pm2/            # PM2 config files
    //     ├── db/                 # App databases (SQLite/PostgreSQL)
    //     ├── appdata/            # Per-app persistent data
    //     ├── logs/               # All logs
    //     │   ├── drop-svc/       # Platform logs
    //     │   ├── webapps/        # App logs
    //     │   └── caddy/          # Caddy logs
    //     ├── appconf/            # Configuration files
    //     │   └── caddy/          # Caddy config
    //     │       ├── webapps/    # Per-app Caddy configs
    //     │       └── hosts/      # Per-host Caddy configs
    //     ├── backup/             # Automated backups
    //     └── temp/               # Temporary files

    // Ensure ancestors exist first (default mode, same as everywhere else).
    try {
      await fs.mkdir(dataDir, { recursive: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        this.log('warn', `Failed to create directory: ${dataDir}`, error);
      }
    }

    // Platform state (settings.json, secrets.json, encryption.key, ...) can
    // hold plaintext secrets (e.g. the GitHub webhook HMAC secret) — keep the
    // directory non-world-traversable, same rationale as `backup` below.
    // (POSIX-effective only; on Windows this relies on NTFS ACL inheritance.)
    //
    // Two-step, not a single `recursive: true, mode: 0o700` mkdir:
    //  1. Non-recursive create at 0700. Since `dataDir` already exists (or a
    //     transient failure above left it missing, in which case this simply
    //     ENOENTs and gets warn-logged rather than creating it), this call
    //     has at most one path segment (`drop-svc`) to create — it is
    //     structurally impossible for a non-recursive mkdir to stamp an
    //     ancestor directory (`data/`, the drop root) 0700 and block
    //     traversal into siblings like `data/webapps` for non-owner
    //     processes. EEXIST is swallowed; other errors are warn-logged.
    //  2. Unconditional chmod, in its own try/catch. `mkdir`'s `mode` only
    //     applies at creation time, so step 1 alone would leave an install
    //     upgraded from before this hardening was added at its old, looser
    //     mode forever. Chmod-ing every start closes that gap for existing
    //     installs too. Best-effort: warn on failure, and this is a no-op on
    //     Windows (no POSIX mode bits) — never fatal either way.
    try {
      await fs.mkdir(path.join(dataDir, 'drop-svc'), { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        this.log('warn', `Failed to create directory: ${path.join(dataDir, 'drop-svc')}`, error);
      }
    }
    try {
      await fs.chmod(path.join(dataDir, 'drop-svc'), 0o700);
    } catch (error) {
      this.log('warn', `Failed to set permissions on directory: ${path.join(dataDir, 'drop-svc')}`, error);
    }

    const directories = [
      // Root
      this.config.dropRoot,
      // Platform directory (for future use)
      path.join(this.config.dropRoot, 'apps', 'drop-svc'),
      // Data directories (preserved during upgrade)
      dataDir,
      this.config.appsDirectory, // data/webapps
      path.join(dataDir, 'drop-svc', 'pm2'), // PM2 config files
      path.join(dataDir, 'db'), // App databases
      path.join(dataDir, 'appdata'), // Per-app persistent data
      path.join(dataDir, 'logs'), // All logs
      path.join(dataDir, 'logs', 'drop-svc'), // Platform logs
      path.join(dataDir, 'logs', 'webapps'), // App logs
      path.join(dataDir, 'logs', 'caddy'), // Caddy logs
      path.join(dataDir, 'logs', 'builds'), // Per-deploy build logs
      path.join(dataDir, 'appconf'), // Configuration files
      path.join(dataDir, 'appconf', 'caddy'), // Caddy config root
      path.join(dataDir, 'appconf', 'caddy', 'webapps'), // Per-app Caddy configs
      path.join(dataDir, 'appconf', 'caddy', 'hosts'), // Per-host Caddy configs
      path.join(dataDir, 'temp'), // Temporary files
    ];

    for (const dir of directories) {
      try {
        await fs.mkdir(dir, { recursive: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          this.log('warn', `Failed to create directory: ${dir}`, error);
        }
      }
    }

    // Backups contain plaintext DB credentials (db-credentials.json,
    // .pg-superuser, restore-roles.sql) — keep the root non-world-traversable.
    // (POSIX-effective only; on Windows this relies on NTFS ACL inheritance.)
    try {
      await fs.mkdir(path.join(dataDir, 'backup'), { recursive: true, mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        this.log('warn', `Failed to create directory: ${path.join(dataDir, 'backup')}`, error);
      }
    }

    // Create .gitkeep files to preserve empty directories
    const keepDirs = [
      path.join(dataDir, 'db'),
      path.join(dataDir, 'appdata'),
      path.join(dataDir, 'logs', 'webapps'),
      path.join(dataDir, 'logs', 'caddy'),
      path.join(dataDir, 'appconf', 'caddy', 'webapps'),
      path.join(dataDir, 'appconf', 'caddy', 'hosts'),
      path.join(dataDir, 'backup'),
      path.join(dataDir, 'temp'),
    ];

    for (const dir of keepDirs) {
      const keepFile = path.join(dir, '.gitkeep');
      try {
        await fs.access(keepFile);
      } catch {
        try {
          await fs.writeFile(keepFile, '');
        } catch (error) {
          this.log('debug', `Failed to create .gitkeep in ${dir}`, error);
        }
      }
    }

    // Create required files
    await this.ensureFiles(dataDir);
  }

  /** Reads this node's id, minting it on the first boot. Never fails the boot: an unusable file is a warning. */
  private async loadNodeInstance(): Promise<void> {
    this.nodeInstanceId = await loadNodeInstanceId(this.config.dropRoot, (message) =>
      this.logger.warn(message, 'CONFIG')
    );
  }

  private async ensureFiles(dataDir: string): Promise<void> {
    // 1. Create encryption.key if it doesn't exist
    const encryptionKeyPath = path.join(dataDir, 'drop-svc', 'encryption.key');
    try {
      await fs.access(encryptionKeyPath);
    } catch {
      try {
        // Generate a random 32-byte key (256-bit) encoded as hex
        const crypto = await import('crypto');
        const key = crypto.randomBytes(32).toString('hex');
        await fs.writeFile(encryptionKeyPath, key, { mode: 0o600 });
        this.log('info', 'Generated encryption key');
      } catch (error) {
        this.log('warn', 'Failed to create encryption.key', error);
      }
    }

    // 2. Create platform config (drop.yaml) if it doesn't exist
    const configPath = path.join(dataDir, 'appconf', 'drop.yaml');
    try {
      await fs.access(configPath);
    } catch {
      try {
        const initialConfig = `# DROP Platform Configuration
# Generated on ${new Date().toISOString()}

# Platform settings
platform:
  logLevel: info
  portRangeStart: 3001
  portRangeEnd: 3999

# Build settings
build:
  autoBuild: true
  autoStart: true

# Backup settings (optional)
backup:
  enabled: false
  interval: 60  # minutes
  retention: 7  # number of backups to keep
  compression: true
`;
        await fs.writeFile(configPath, initialConfig);
        this.log('info', 'Created platform configuration');
      } catch (error) {
        this.log('warn', 'Failed to create drop.yaml', error);
      }
    }

    // 3. Create or upgrade the managed Caddyfile.
    // We version it with a header so we can detect and regenerate stale configs
    // on upgrade (e.g. when docker mode is first enabled on an existing install).
    await this.ensureCaddyfile(dataDir);

    // 4. Create initial platform log file
    const platformLogPath = path.join(dataDir, 'logs', 'drop-svc', 'drop-svc.log');
    try {
      await fs.access(platformLogPath);
    } catch {
      try {
        const logHeader = `# DROP Platform Log\n# Started: ${new Date().toISOString()}\n`;
        await fs.writeFile(platformLogPath, logHeader);
      } catch (error) {
        this.log('debug', 'Failed to create platform log file', error);
      }
    }

    // 5. Create error log file
    const errorLogPath = path.join(dataDir, 'logs', 'drop-svc', 'drop-svc-error.log');
    try {
      await fs.access(errorLogPath);
    } catch {
      try {
        const logHeader = `# DROP Platform Error Log\n# Started: ${new Date().toISOString()}\n`;
        await fs.writeFile(errorLogPath, logHeader);
      } catch (error) {
        this.log('debug', 'Failed to create error log file', error);
      }
    }
  }

  /**
   * Managed Caddyfile versioning.
   *
   * Version header `# DROP Caddyfile v2` lets us detect stale configs written
   * by older DROP releases and regenerate them.  Regeneration only touches the
   * global options block and import lines — per-app *.caddy files are managed
   * separately and are never rewritten here.
   *
   * The critical change from v1→v2: when `enableHttps` is true and domainSuffix
   * is not localhost, we omit `auto_https off` so Caddy uses HTTP-01 ACME by
   * default instead of requiring manual cert configuration.
   */
  private readonly CADDYFILE_VERSION = '# DROP Caddyfile v2';

  private buildCaddyfileContent(dataDir: string): string {
    const isHttps = this.config.enableHttps && !isLocalhostDomain(this.config.domainSuffix || 'localhost');
    const logFile = path.join(dataDir, 'logs', 'caddy', 'access.log').replace(/\\/g, '/');
    const webappsImport = path.join(dataDir, 'appconf', 'caddy', 'webapps', '*.caddy').replace(/\\/g, '/');
    const hostsImport = path.join(dataDir, 'appconf', 'caddy', 'hosts', '*.caddy').replace(/\\/g, '/');

    const globalBlock = [
      `{`,
      ...(this.config.acmeEmail ? [`    email ${this.config.acmeEmail}`] : []),
      ...(this.config.acmeStaging ? [`    acme_ca https://acme-staging-v02.api.letsencrypt.org/directory`] : []),
      `    admin localhost:2019`,
      ...(!isHttps ? [`    auto_https off`] : []),
      `}`,
    ].join('\n');

    return [
      `${this.CADDYFILE_VERSION}`,
      `# Managed by DROP — do not edit by hand.`,
      `# Delete this file to reset to defaults.`,
      ``,
      globalBlock,
      ``,
      `# Logging`,
      `(drop_logging) {`,
      `    log {`,
      `        output file ${logFile} {`,
      `            roll_size 100mb`,
      `            roll_keep 10`,
      `        }`,
      `        format json`,
      `    }`,
      `}`,
      ``,
      `# Import app and host configurations`,
      `import ${webappsImport}`,
      `import ${hostsImport}`,
      ``,
    ].join('\n');
  }

  private async ensureCaddyfile(dataDir: string): Promise<void> {
    // The managed Caddyfile is fully derived from config (global options + the
    // fixed logging snippet + import lines). Regenerate whenever the on-disk
    // content differs from what we'd produce now — this covers a missing file,
    // a stale (pre-v2) config, AND config changes like toggling HTTPS or the
    // ACME email. Per-app and host *.caddy files are separate imports and are
    // never touched here, so a rewrite is safe. Comparing full content also
    // avoids needless rewrites (and Caddy reloads) when nothing has changed.
    const desired = this.buildCaddyfileContent(dataDir);
    let existing: string | null = null;
    try {
      existing = await fs.readFile(this.config.caddyfilePath, 'utf-8');
    } catch {
      // File doesn't exist yet — will be written below.
    }

    if (existing === desired) {
      return;
    }

    if (existing !== null && !existing.startsWith(this.CADDYFILE_VERSION)) {
      this.logger.info(
        'Upgrading Caddyfile to v2 (stale config detected)',
        'CADDY'
      );
    }

    try {
      await fs.writeFile(this.config.caddyfilePath, desired, 'utf-8');
      this.logger.info(`Caddyfile written at ${this.config.caddyfilePath}`, 'CADDY');
    } catch (error) {
      this.logger.warn('Failed to write Caddyfile', 'CADDY', error);
    }
  }

  private async initializeServices(): Promise<void> {
    // Initialize PostgreSQL server
    this.logger.info('Initializing PostgreSQL...', 'DATABASE');
    this.postgresServer = getPostgresServer({
      dropRoot: this.config.dropRoot,
      onLog: (msg) => this.logger.debug(msg, 'POSTGRES'),
      // Running version + missing-security-fix warning (#410): must show at
      // the default log level, which onLog's debug would hide.
      onNotice: (level, msg) =>
        level === 'warn' ? this.logger.warn(msg, 'DATABASE') : this.logger.info(msg, 'DATABASE'),
      // In docker mode the socket is bind-mounted into containers; a trust
      // pg_hba would give containers unauthenticated superuser access.
      strictSecure: this.config.isolation === 'docker',
    });

    await this.postgresServer.ensureReady((msg) => {
      this.logger.info(msg, 'DATABASE');
    });

    await this.postgresServer.start();
    this.logger.info(`PostgreSQL running on port ${this.postgresServer.getPort()}`, 'DATABASE');

    // Initialize database provisioner (module singleton so the API layer,
    // which holds no platform reference, can reach the same instance)
    this.dbProvisioner = getDatabaseProvisioner(this.postgresServer, this.config.dropRoot);
    if (!this.dbProvisioner) {
      throw new Error('Failed to initialize DatabaseProvisioner');
    }
    await this.dbProvisioner.initialize();

    // Ensure internal database exists
    const internalDb = await this.dbProvisioner.ensureInternalDatabase();
    this.logger.info(`Internal database ready: ${internalDb.database}`, 'DATABASE');

    // Initialize the managed Redis instance + provisioner. FAIL-SOFT: Redis is
    // an optional convenience (apps can still use an external REDIS_URL secret),
    // so a start failure (no redis-server on a dev host, docker hiccup) logs and
    // continues rather than aborting platform start. Apps that need Redis then
    // simply get no REDIS_URL — the same posture as Postgres-unavailable.
    if (this.config.enableRedis) {
      try {
        this.logger.info('Initializing managed Redis...', 'REDIS');
        this.redisServer = getRedisServer({
          dropRoot: this.config.dropRoot,
          port: this.config.redisPort,
          useDocker: this.config.isolation === 'docker',
          onLog: (msg) => this.logger.debug(msg, 'REDIS'),
        });
        await this.redisServer.start();
        this.redisProvisioner = getRedisProvisioner(this.redisServer, this.config.dropRoot);
        await this.redisProvisioner?.initialize();
        this.logger.info(`Managed Redis running on port ${this.redisServer.getPort()}`, 'REDIS');
      } catch (err) {
        this.logger.warn(
          'Managed Redis failed to start — apps needing Redis must use an external REDIS_URL secret',
          'REDIS',
          err
        );
        this.redisServer = null;
        this.redisProvisioner = null;
        // The MODULE singleton must be cleared too, not just these fields.
        // `getRedisProvisioner(server, root)` above SETS it before
        // `initialize()` is awaited, so a failed initialize leaves a live
        // singleton that every route-side reader (GET /db/:name's redis flag
        // and quota state) still sees — reporting Redis as available on a box
        // where the platform has disowned it, and then 500ing when the user
        // clicks Attach because `this.redisProvisioner` is null. Display and
        // enforcement must not disagree at the point of a button press.
        resetRedisProvisioner();
      }
    }

    // Initialize state manager for app tracking
    const stateFilePath = path.join(this.config.dropRoot, 'data', 'drop-svc', 'apps.json');
    this.stateManager = getStateManager({ stateFilePath });
    await this.stateManager.initialize();
    this.logger.info('App state manager initialized', 'STATE');

    // Initialize platform settings manager (admin-settable overrides, e.g.
    // DROP_PUBLIC_URL — see PRD-041). Must be loaded before startApiServer()
    // constructs the ApiServer, which reads getStoredPublicUrl() synchronously.
    const settingsFilePath = path.join(this.config.dropRoot, 'data', 'drop-svc', 'settings.json');
    this.settingsManager = getSettingsManager({ settingsFilePath });
    await this.settingsManager.load();
    this.logger.info('Settings manager initialized', 'CONFIG');

    // Initialize app config service for per-app config files
    const appConfigService = await this.openAppConfigService();

    // Initialize secret manager for encrypted app secrets
    const secretStorePath = path.join(this.config.dropRoot, 'data', 'drop-svc', 'secrets.json');
    this.secretManager = getSecretManager({
      storePath: secretStorePath,
      masterKey: process.env.DROP_MASTER_KEY,
      // Fall back to the auto-generated encryption.key (0600, separate from
      // secrets.json) so secrets aren't encrypted with a key derived from
      // their own store file.
      masterKeyPath: path.join(this.config.dropRoot, 'data', 'drop-svc', 'encryption.key'),
    });
    await this.secretManager.initialize();
    this.logger.info('Secret manager initialized', 'SECURITY');

    // Initialize webhook manager
    const webhookStorePath = path.join(this.config.dropRoot, 'data', 'drop-svc', 'webhooks.json');
    this.webhookManager = getWebhookManager({ storePath: webhookStorePath });
    await this.webhookManager.initialize();
    this.logger.info('Webhook manager initialized', 'WEBHOOKS');

    // Initialize git deploy service
    this.gitDeployService = getGitDeployService({
      appsDirectory: this.config.appsDirectory,
      tempDirectory: path.join(this.config.dropRoot, 'data', 'temp'),
      manifestDirectory: gitManifestDir(path.join(this.config.dropRoot, 'data')),
      ...gitCheckoutCaps(this.config.maxUploadUnpackedMb),
      sweepCloneBase: true,
      resumeQueue: true,
      credentialsPath: this.credentialsStorePath(),
    });
    await this.gitDeployService.initialize();
    // Surface grandfathered (ownerless) git tokens still in use by non-admin apps.
    await this.gitDeployService
      .auditLegacyAttachments()
      .catch((err) => this.logger.warn(`Git token audit failed: ${err instanceof Error ? err.message : err}`, 'GIT-DEPLOY'));

    // Initialize upload deploy service (PRD-039). Staging lives under
    // data/temp — same root as getBuildWorkDir, well outside the watched
    // webapps directory.
    this.uploadDeployService = getUploadDeployService({
      appsDirectory: this.config.appsDirectory,
      tempDirectory: path.join(this.config.dropRoot, 'data', 'temp'),
      maxUncompressedBytes: this.config.maxUploadUnpackedMb * 1024 * 1024,
      maxEntries: 20_000,
      extractTimeoutMs: 60_000,
    });

    // Initialize activity log
    const activityLogPath = path.join(this.config.dropRoot, 'data', 'drop-svc', 'activity-log.json');
    const activityLog = getActivityLog(activityLogPath);
    await activityLog.initialize();

    // Initialize deploy tracker (durable per-deploy timeline). Its unsubscribe
    // is held separately from `this.subscriptions` — see stop() — so it stays
    // wired through the shutdown drain window.
    const deployStorePath = path.join(this.config.dropRoot, 'data', 'drop-svc', 'deploys.json');
    const deployTracker = getDeployTracker(deployStorePath);
    await deployTracker.initialize();
    this.deployTrackerUnsub = deployTracker.subscribe(this.eventBus);

    // Per-deploy diagnostics, alongside the tracker's milestone rows. Same
    // lifetime and the same held-separately unsubscribe, so a deploy failing
    // during the shutdown drain still records why.
    const detailStorePath = path.join(
      this.config.dropRoot,
      'data',
      'drop-svc',
      'deploy-details.json'
    );
    const deployDetails = getDeployDetailStore(detailStorePath);
    await deployDetails.initialize();
    this.deployDetailUnsub = deployDetails.subscribe(this.eventBus);

    // Snapshot pre-sync status for reconcileAppsOnBoot (M1) — see
    // bootStatusSnapshot's doc comment. Must be taken before the very first
    // reconciling call below. Gated on the mode so 'off' (default) stays a
    // true no-op — no scan, no seeding, no logs, not even this Map build.
    if (this.stateManager && this.config.bootReconcileMode !== 'off') {
      this.bootStatusSnapshot = new Map(
        this.stateManager.getAllApps().map((a) => [a.name, a.status])
      );
    }

    // Put back any node_modules a build parked and never settled, before the
    // first build, start or reconcile can run.
    await this.restoreParkedNodeModules();
    await this.backfillToolchainMarkers();

    // Sync state manager with app configs (configs are source of truth for ports)
    await this.syncStateWithConfigs();

    // Initialize detector
    this.detector = getDetector();

    // Initialize builder
    this.builder = getBuilder({ maxConcurrentBuilds: this.config.maxConcurrentBuilds });

    // Initialize build log service (persists per-deploy stdout/stderr to files)
    const buildLogsDir = path.join(this.config.dropRoot, 'data', 'logs', 'builds');
    this.buildLogService = getBuildLogService(buildLogsDir);

    // Initialize the app runtime — docker when isolation=docker, PM2 otherwise.
    this.runtime = getAppRuntime(this.config.isolation === 'docker' ? 'docker' : 'pm2');
    // Where DROP's own processes run from: how a runtime that lists the whole host (PM2)
    // marks which of them are ours. The release root comes from the store that owns it.
    this.runtime.setManagedRoots?.([this.config.appsDirectory, this.releaseStore!.releasesRoot()]);

    // The live runtime slot of each app (#298 step 4). Adapters default every
    // app to slot `a`; only an app whose current release records slot `b` —
    // after a zero-downtime cutover — needs telling, and must be told before
    // anything below asks the runtime about it by name.
    for (const cfg of appConfigService.getAllConfigs()) {
      const slot = cfg.runtimeSlot ?? cfg.currentRelease?.instance;
      if (slot === 'b') this.runtime.setLiveInstance(cfg.name, 'b');
    }
    await this.removeOrphanInstances();
    if (this.config.isolation === 'docker' && this.runtime.type === 'docker') {
      try {
        const reaped = await reapBuildContainers(
          (this.runtime as import('../managers/runtime').ContainerManager).docker
        );
        if (reaped > 0) this.logger.warn(`Removed ${reaped} orphan build container(s)`, 'BUILD');
      } catch (error) {
        this.logger.warn('Could not reap orphan build containers', 'BUILD', error);
      }
    }

    // Load used ports from existing PM2 processes
    await this.loadUsedPorts();

    // Sync state with actual running processes
    await this.syncStateWithProcesses();

    // Initialize router with HTTPS config. importGlobs re-imports the apex/host
    // site files (hosts/*.caddy, written by install.sh) into the router's
    // generated Caddyfile — RouterService.reload() fully replaces the managed
    // Caddyfile with app routes, so without this the apex/dashboard is knocked
    // offline on the first route change.
    const hostsImportGlob = path
      .join(this.config.dropRoot, 'data', 'appconf', 'caddy', 'hosts', '*.caddy')
      .replace(/\\/g, '/');
    this.router = getRouterService({
      caddy: {
        caddyfilePath: this.config.caddyfilePath,
        autoReload: true,
        acmeEmail: this.config.acmeEmail,
        acmeStaging: this.config.acmeStaging,
        enableAdminApi: true,
        adminApi: 'localhost:2019',
        dnsProvider: this.config.dnsProvider,
        wildcardCert: this.config.wildcardCert,
        importGlobs: [hostsImportGlob],
      },
    });

    // A suspension must hold across a restart: whatever the runtime still has up for
    // a suspended app goes BEFORE Caddy starts (it serves the on-disk Caddyfile from
    // its first moment). Needs the runtime, the reconciled state and the router; the
    // Caddyfile itself is not touched (see enforceSuspensionsAtBoot).
    await this.clearLiftedConfigHolds();
    await this.enforceSuspensionsAtBoot();

    // Initialize Caddy server (for hostname-based routing)
    this.caddyServer = getCaddyServer({
      dropRoot: this.config.dropRoot,
      caddyfilePath: this.config.caddyfilePath,
      onLog: (msg) => this.logger.debug(msg, 'CADDY'),
      onError: (msg) => {
        this.logger.warn(msg, 'CADDY');
        this.eventBus.publish('platform:error', {
          error: new Error(msg),
          context: 'caddy',
        });
      },
    });

    const caddyAvailable = await this.caddyServer.ensureReady((msg) => {
      this.logger.info(msg, 'CADDY');
    });

    if (caddyAvailable) {
      await this.caddyServer.start();
      this.logger.info(`Caddy server running on port ${this.caddyServer.getPort()}`, 'CADDY');
    } else {
      this.logger.warn('Caddy not available - apps accessible via direct ports only', 'CADDY');
    }

    // Initialize watcher (watches apps directory).
    // isAppLocked tells the watcher to silently drop rebuild events while a
    // deploy is in flight — important for Docker builds that can take minutes.
    // No ignorePatterns override here: createWatcherConfig MERGES overrides
    // with DEFAULT_IGNORE_PATTERNS rather than replacing it, and
    // node_modules/.git/dist/build are already in that default set — a
    // hardcoded duplicate here was a no-op that undermined
    // DEFAULT_IGNORE_PATTERNS as the single source of truth (see
    // BOOT_RECONCILE_IGNORE_DIRS above, which derives from it).
    this.watcher = new WatcherService({
      appsDir: this.config.appsDirectory,
      debounceMs: 1000,
      maxDepth: 2,
      isAppLocked: (name) => this.isDeployLocked(name),
    });
  }

  /** Where the API's credential store lives (read, never written, by the role lookups here). */
  private credentialsStorePath(): string {
    return path.join(this.config.dropRoot, 'data', 'drop-svc', 'api-credentials.json');
  }

  /**
   * Sets `appConfigService` before loading (`stop()` releases the singleton only when
   * it is set), and hands it back loaded.
   */
  private async openAppConfigService(): Promise<AppConfigService> {
    // An instance left by a load that threw, on a platform that was never stopped,
    // would otherwise be handed back here, with its own folder and its own hook.
    resetAppConfigService();
    this.appConfigService = getAppConfigService({
      configDir: path.join(this.config.dropRoot, 'data', 'appconf', 'webapps'),
      webappsDir: this.config.appsDirectory,
      // A worker's private door depends on what the apps use, so a write re-runs its
      // gate. Before the API server exists there is no door to move.
      onChange: this.node.isWorker ? () => this.apiServer?.reevaluate() : undefined,
      // And it takes no write that asks for more of what it does not support.
      refuseWrite: this.node.isWorker ? workerWriteRefusal : undefined,
    });
    await this.appConfigService.initialize();
    this.logger.info(`App config service initialized (${this.appConfigService.getAllConfigs().length} configs loaded)`, 'CONFIG');
    return this.appConfigService;
  }

  /**
   * Start the REST API server
   */
  private async startApiServer(): Promise<void> {
    const credentialsPath = this.credentialsStorePath();

    const logDir = path.join(this.config.dropRoot, 'data', 'logs');

    const masterKeyPath = path.join(this.config.dropRoot, 'data', 'drop-svc', 'encryption.key');

    this.apiServer = createApiServer({
      port: this.config.apiPort,
      listen: this.node.listenConfig((level, message) => this.logger[level](message, 'API')),
      credentialsPath,
      enableAuth: this.config.enableApiAuth,
      allowSignup: this.config.allowSignup,
      enableHttps: this.config.enableHttps,
      domainSuffix: this.config.domainSuffix,
      logDir,
      appsDirectory: this.config.appsDirectory,
      masterKeyPath,
      tempDirectory: path.join(this.config.dropRoot, 'data', 'temp'),
      maxUploadSizeMb: this.config.maxUploadSizeMb,
      // DROP-151 Phase 2: GET /db/:name reports quota state alongside
      // checkDbQuota/checkRedisQuota's enforcement — same limits, via
      // runtime-config so a route file never has to re-derive them.
      maxDbsPerUser: this.config.maxDbsPerUser,
      maxRedisPerUser: this.config.maxRedisPerUser,
      maxObjectStoragePerUser: this.config.maxObjectStoragePerUser,
      // DROP-152: the access-gate route refuses to enable a gate outside
      // docker isolation. Passed through rather than re-read from the env in
      // the route, so the route and the platform can never disagree about
      // which mode is actually running.
      isolation: this.config.isolation === 'docker' ? 'docker' : 'none',
      // DROP-153: the operator kill switch, forwarded so a route can answer
      // "is this box even trying to enforce a gate" without re-reading the
      // env var itself.
      accessGateEnabled: this.config.enableAccessGate,
    });

    await this.apiServer.initialize();
    // The credentials are loaded and nothing is listening yet: the one window in which a
    // suspended app's minted key can be revoked before any request can use it.
    await this.revokeSuspendedKeys();
    await this.revokeUngrantedKeys();
    await this.apiServer.start();

    // Expose restart/start orchestration to the API routes via the
    // platform-ops seam — a direct import would be circular (platform → api → routes).
    setPlatformOps({
      restartApp: (name) => this.restartApp(name),
      suspendApp: (name, by, reason) => this.suspendApp(name, by, reason),
      unsuspendApp: (name) => this.unsuspendApp(name),
      isAppInProgress: (name) => this.isBusy(name),
      tryReserveApp: (name) => this.tryReserveApp(name),
      redeployApp: (name, actor, options) => this.redeployApp(name, actor, options),
      isGroupBusy: (name) => this.isGroupBusy(name),
      hasLiveBuildContainer: (name) => this.hasLiveBuildContainer(name),
      objectStorageDeleteRisk: (name) => this.objectStorageDeleteRisk(name),
      retireObjectStorage: (name, opts) => this.retireObjectStorageOfDeletedApp(name, opts?.keepData),
      promoteApp: (name) => this.promoteApp(name),
      rollbackApp: (name) => this.rollbackApp(name),
      describeRollback: (name) => this.describeRollback(name),
      removeGroup: (name) => this.removeGroup(name),
      purgeAppArtifacts: (name, opts) => this.purgeAppArtifacts(name, opts),
      attachService: (name, serviceId) => this.attachService(name, serviceId),
      detachService: (name, serviceId) => this.detachService(name, serviceId),
      getServiceIntent: (name, serviceId) => this.getServiceIntent(name, serviceId),
      reconfigureRoute: (name) => this.reconfigureRoute(name),
      assessAccessGate: (name) => this.assessAccessGate(name),
      quiesce: (ms) => this.quiesce(ms),
      resumeFromQuiesce: () => this.resumeFromQuiesce(),
      isQuiesced: () => this.isQuiesced(),
      nodeStatus: () =>
        describeNode(
          this.node.status(this.apiServer?.getPrivateListenerStatus(), this.apiServer?.getRefusalCounts()),
          {
            isolation: this.config.isolation,
            domainSuffix: this.config.domainSuffix || 'localhost',
            instanceId: this.nodeInstanceId,
          }
        ),
    });

    // Loopback is up and the ops are wired: a worker may now try its private
    // door. Never rejects, and a refusal there is not a failed boot.
    await this.apiServer.reevaluate();

    // A worker's private addresses are not necessarily listening: the private listener logs its own state.
    this.logger.info(`API server running on ${this.node.hosts.fatal.join(', ')} port ${this.config.apiPort}`, 'API');
    if (this.config.enableApiAuth) {
      this.logger.info('API authentication: ENABLED', 'API');
      await this.writeLocalCliKey();
    }
    this.logger.info(`Dashboard available at http://localhost:${this.config.apiPort}/dashboard`, 'API');
  }

  /**
   * Sync app state with actual running PM2 processes
   * Updates state for apps that were started/stopped outside DROP
   */
  private async syncStateWithProcesses(): Promise<void> {
    if (!this.runtime || !this.stateManager) return;

    try {
      const processes = await this.runtime.getAllStatus();
      const runningNames = new Set(processes.filter((p) => p.status === 'running').map((p) => p.name));

      // Update state for each tracked app
      for (const app of this.stateManager.getAllApps()) {
        const proc = processes.find((p) => p.name === app.name);

        if (proc && proc.status === 'running') {
          // App is running - update state
          await this.stateManager.setAppStatus(app.name, 'running', {
            port: proc.port ?? undefined,
            pid: proc.pid ?? undefined,
          });
        } else if (app.status === 'running' && !runningNames.has(app.name)) {
          // App was 'running' but its process is gone (platform/host restarted
          // out from under it). Mark 'pending' — NOT 'stopped' — so the
          // startup detection scan rebuilds and restarts it. User-stopped apps
          // are persisted as 'stopped' and are intentionally left alone.
          await this.stateManager.setAppStatus(app.name, 'pending');
        } else if (
          (app.status === 'building' || app.status === 'starting') &&
          !runningNames.has(app.name)
        ) {
          // App was mid-deploy when the platform stopped: it's wedged in a
          // transient status with no live process, and nothing else demotes
          // these. Reset to 'pending' so the startup detection scan resumes the
          // deploy instead of it being stuck 'building'/'starting' forever.
          await this.stateManager.setAppStatus(app.name, 'pending');
        }
      }

      this.logger.info(`Synced state with ${processes.length} processes`, 'STATE');
    } catch (error) {
      this.logger.warn('Failed to sync state with processes', 'STATE', error);
    }
  }

  /**
   * On first boot in docker mode, stop any PM2-managed apps and mark their
   * appconf runtime as 'docker' so the watcher's startup scan rebuilds them as
   * containers instead of trying to start new processes against ports that PM2
   * still holds.
   */
  private async runFirstBootMigration(): Promise<void> {
    if (!this.appConfigService) return;

    const configs = this.appConfigService.getAllConfigs();
    const pm2Count = configs.filter((c) => (c.runtime ?? 'pm2') === 'pm2').length;
    if (pm2Count === 0) return;

    this.logger.info(
      `Docker mode: migrating ${pm2Count} PM2 app(s) to container runtime...`,
      'MIGRATE'
    );

    const results = await migrateAllToDocker(configs);
    for (const r of results) {
      if (r.error) {
        this.logger.warn(`Migration failed for ${r.appName}: ${r.error}`, 'MIGRATE');
      } else {
        this.logger.info(`Migrated ${r.appName}: pm2 → docker`, 'MIGRATE');
      }
    }
  }

  /**
   * Sync state manager with app config files
   * Config files are the source of truth for port assignments
   */
  private async syncStateWithConfigs(): Promise<void> {
    if (!this.appConfigService || !this.stateManager) return;

    const configs = this.appConfigService.getAllConfigs();
    for (const config of configs) {
      // Register app in state manager with preserved port
      await this.stateManager.registerApp(
        config.name,
        config.path || path.join(this.config.appsDirectory, config.name),
        config.type,
        config.framework
      );

      // Update with additional fields from config
      if (config.port || config.lastDeployedAt || config.buildDuration) {
        await this.stateManager.updateApp(config.name, {
          port: config.port,
          lastDeployedAt: config.lastDeployedAt,
          buildDuration: config.buildDuration,
        });
      }
    }

    if (configs.length > 0) {
      this.logger.info(`Synced ${configs.length} apps from config files`, 'CONFIG');
    }
  }

  /**
   * Source-tree signature across an app's source tree, skipping
   * BOOT_RECONCILE_IGNORE_DIRS — the signature phase of boot reconciliation
   * (M1) compares the returned hash against AppConfig.sourceHash. Throws
   * (ENOENT, permission error, over a scan bound, ...) when appPath is
   * missing/unreadable/too large; callers must treat that as "redeploy",
   * never swallow it into a false "unchanged".
   *
   * M1 review item 2 (round-2 diff pass): hashes the sorted
   * (relativePath, mtimeMs, size) tuple of every file/dir, not just the
   * single newest mtime — a max-mtime-only signal missed a deletion/rename
   * that didn't touch whichever file held the max, and missed a replaced
   * file whose (tar/upload-archived) mtime happened to land below it. Git
   * clone and the monorepo copy always write fresh mtimes, so they were
   * never at risk; the tar/upload path — the whole reason mtime-to-mtime was
   * chosen over lastDeployedAt in the first place — was.
   *
   * Bounded on depth, entry count, and wall-clock time (M1 review item F):
   * under isolation 'none' a tenant controls their own app directory and
   * this runs serially per app inside start(), before the API server comes
   * up — an unbounded walk would let one huge/deep tree hold platform
   * startup hostage. Each bound throws a DISTINCT message (not a generic
   * catch-all) so reconcileAppsOnBoot's logs can tell "app dir deleted"
   * apart from "tree too big to scan" — both still redeploy either way, but
   * only one of them is actionable by an operator reading the boot log.
   */
  private async computeSourceMtimeMs(
    appPath: string,
    // Which entries the walk leaves out, given the entry's name and its path
    // relative to appPath. Defaults to the boot-reconcile list; the monorepo
    // group hash passes the COPY's own exclusion instead, so it covers exactly
    // what the copy lands.
    ignore: (name: string, relative: string) => boolean = (name) =>
      BOOT_RECONCILE_IGNORE_DIRS.has(name)
  ): Promise<SourceSignature> {
    const deadline = Date.now() + BOOT_RECONCILE_SCAN_TIMEOUT_MS;
    let entriesVisited = 0;

    const rootStat = await fs.stat(appPath);
    let newestMtimeMs = rootStat.mtimeMs;
    let newestPath = '.';
    // (relativePath, mtimeMs, size) per entry — the actual signature. The
    // root itself is included so a bare touch of the app dir (no children
    // changed) still registers.
    const entries: Array<[string, number, number]> = [['.', rootStat.mtimeMs, rootStat.size]];

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > BOOT_RECONCILE_SCAN_MAX_DEPTH) {
        throw new Error(`boot-reconcile scan exceeded depth cap (${BOOT_RECONCILE_SCAN_MAX_DEPTH})`);
      }
      // Checked between awaits (readdir/lstat), not preemptively — a single
      // slow syscall can still overrun this, which is an accepted tradeoff:
      // the bound exists to stop an unbounded WALK, not to guarantee a hard
      // wall-clock ceiling.
      if (Date.now() > deadline) {
        throw new Error(`boot-reconcile scan exceeded timeout (${BOOT_RECONCILE_SCAN_TIMEOUT_MS}ms)`);
      }

      const dirEntries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of dirEntries) {
        const full = path.join(dir, entry.name);
        const relative = path.relative(appPath, full);
        if (ignore(entry.name, relative)) continue;

        entriesVisited++;
        if (entriesVisited > BOOT_RECONCILE_SCAN_MAX_ENTRIES) {
          throw new Error(`boot-reconcile scan exceeded entry cap (${BOOT_RECONCILE_SCAN_MAX_ENTRIES})`);
        }

        const stat = await fs.lstat(full);
        entries.push([relative, stat.mtimeMs, stat.size]);
        if (stat.mtimeMs > newestMtimeMs) {
          newestMtimeMs = stat.mtimeMs;
          newestPath = relative;
        }
        if (entry.isDirectory()) {
          await walk(full, depth + 1);
        }
      }
    };
    await walk(appPath, 0);

    // Sorted for determinism — readdir's order is not guaranteed to be
    // stable across calls/platforms, and an unsorted hash would flag a
    // no-op re-scan as "changed".
    entries.sort((a, b) => a[0].localeCompare(b[0]));
    const hash = crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');

    return { hash, newestPath };
  }

  /**
   * Whether the app's current secret set differs from the fingerprint
   * recorded at its last deploy (AppConfig.secretFingerprint). Delegates to
   * SecretManager.fingerprint (M1 review item 5, round-2 diff pass — hashes
   * each key with its STORED CIPHERTEXT, never a decrypted value, so no
   * plaintext ever crosses into AppConfig, a much weaker boundary — a 0644
   * YAML file — than the secrets store's own 0600 encrypted JSON). An
   * unavailable secretManager counts as changed — fail toward redeploying
   * rather than assume "unchanged" from a comparison we can't actually make,
   * the same doctrine as every other ambiguous signal in
   * decideBootReconciliation.
   */
  private hasSecretFingerprintChanged(config: AppConfig): boolean {
    if (!this.secretManager) return true;
    const current = this.secretManager.fingerprint(config.name);
    return current !== config.secretFingerprint;
  }

  /**
   * The container-policy fingerprint for THIS box, right now. The ONE place its
   * inputs are built: the deploy that records it and the boot check that
   * compares it must agree exactly, or every app redeploys on every boot.
   */
  private currentPolicyFingerprint(): string {
    return containerPolicyFingerprint({
      isolation: this.config.isolation === 'docker' ? 'docker' : 'none',
      apiPort: this.config.apiPort,
      maxMemoryMbPerApp: this.config.maxMemoryMbPerApp,
      maxCpusPerApp: this.config.maxCpusPerApp,
      // DROP-072: same gating as the actual mount/env-var call sites
      // (buildStartSpec) — undefined outside docker isolation.
      pgSocketDir:
        this.config.isolation === 'docker'
          ? (this.postgresServer?.getSocketDir() ?? undefined)
          : undefined,
    });
  }

  /**
   * Record the source-mtime signature, secret-set fingerprint, and current
   * runtime-spec revision observed at THIS successful deploy — read back by
   * reconcileAppsOnBoot (M1) on the NEXT boot to decide skip vs redeploy.
   * Called from every path that confirms a real process/container is up
   * (handleStartApp after readiness succeeds, handleAppUpdate and
   * restartApp after runtime.start() succeeds — neither of those two gates
   * on readiness today, so "runtime.start() succeeded" is their equivalent
   * success point). A git/upload redeploy that never recorded here would
   * look "unchanged" for a whole extra boot cycle before the fresh state was
   * ever compared against.
   *
   * Deliberately NEVER awaited by its callers (`void this.recordDeploySignature(...)`)
   * and never throws (every step, including the config write, is
   * try/caught): this is pure post-success bookkeeping, not part of the
   * deploy's own success/failure contract, and MUST NOT delay the
   * 'running' state-manager write or appsInProgress's release — either
   * would reopen a window between "runtime/state report the app up" and
   * "the deploy is actually finished" that a concurrent caller (another
   * restart, a readiness-polling test) can race into. Best-effort in the
   * fullest sense: on any failure the field is just left unrecorded, which
   * reconcileAppsOnBoot already treats as "redeploy" next time (fail toward
   * redeploying), same as any other ambiguous case. Still logically "after
   * the app is confirmed up" per its call sites — capturing it earlier would
   * race the app's own startup writes into its tree (migrations, generated
   * files, first-run bootstrapping) and make skip/redeploy nondeterministic.
   */
  private async recordDeploySignature(appName: string, appPath: string): Promise<void> {
    try {
      if (!this.appConfigService) return;

      let sourceHash: string | undefined;
      try {
        sourceHash = (await this.computeSourceMtimeMs(appPath)).hash;
      } catch {
        sourceHash = undefined;
      }

      const secretFingerprint = this.secretManager?.fingerprint(appName);

      await this.appConfigService.updateConfig(appName, {
        ...(sourceHash !== undefined ? { sourceHash } : {}),
        ...(secretFingerprint !== undefined ? { secretFingerprint } : {}),
        runtimeSpecFingerprint: this.currentPolicyFingerprint(),
      });
    } catch (error) {
      this.logger.warn(`Failed to record deploy signature for ${appName}`, 'BOOT', error);
    }
  }

  /**
   * Boot-time audit of group ownership: warns for every group child whose
   * owner differs from its container's. That is what an install taken over
   * before the `groupContainer` provenance check looks like (a tenant
   * container syncs into an operator's children and re-owns them). Warn only —
   * nothing is reassigned, because from here the two owners are
   * indistinguishable from a legitimate hand-over.
   *
   * The container is the child's stamped `groupContainer`; an UNSTAMPED child
   * is checked against EVERY app whose state carries `isGroupContainer` for
   * its group, because the first one found may be the innocent party. A
   * folder-dropped container has no state entry, so its owner is undefined.
   * An unstamped child older than a candidate container is flagged too: a
   * container that was registered after the child did not create it, and in a
   * hijack made before stamping existed the owners already match.
   */
  private auditGroupOwnership(): void {
    try {
      const stateManager = this.stateManager;
      if (!stateManager) return;
      const apps = stateManager.getAllApps();
      for (const child of apps) {
        if (!child.group || child.isGroupContainer) continue;
        const stamped = this.appConfigService?.getConfig(child.name)?.groupContainer;
        const candidates = stamped
          ? [stamped]
          : apps.filter((a) => a.isGroupContainer && a.group === child.group).map((a) => a.name);
        // No container in state is a folder-dropped one: its owner is none, so
        // an owned child of it is the mismatch.
        if (candidates.length === 0 && child.userId) {
          this.logger.warn(
            `Group child '${child.name}' (owner: ${child.userId}) has no registered container ` +
              `for group '${child.group}' (owner: none). ` +
              'If this is not intended, an admin should reassign or remove it.',
            'MONOREPO'
          );
        }
        for (const containerName of candidates) {
          if (containerName === child.name) continue;
          const container = stateManager.getApp(containerName);
          if (child.userId !== container?.userId) {
            this.logger.warn(
              `Group child '${child.name}' (owner: ${child.userId ?? 'none'}) does not belong to the same ` +
                `owner as its container '${containerName}' (owner: ${container?.userId ?? 'none'}). ` +
                'If this is not intended, an admin should reassign or remove it.',
              'MONOREPO'
            );
          } else if (!stamped && Date.parse(container?.createdAt ?? '') > Date.parse(child.createdAt)) {
            this.logger.warn(
              `Group child '${child.name}' is older than its container '${containerName}', which ` +
                'did not create it: possible takeover. If this is not intended, an admin should ' +
                'reassign or remove it.',
              'MONOREPO'
            );
          }
        }
      }
    } catch (error) {
      this.logger.warn('Group ownership audit failed', 'MONOREPO', error);
    }
  }

  /**
   * A container with no state entry is folder-dropped, i.e. the operator's.
   * When one is refused its own group, someone else holds it: say who, since
   * the operator otherwise sees only a refusal and has no way to tell a
   * takeover from a name clash.
   */
  private warnIfOperatorRefused(repoName: string, group: string, holder: string): void {
    if (this.stateManager?.hasApp(repoName)) return;
    // The refusing app may be a member rather than the rival container, and
    // it is the container the operator needs to be pointed at.
    const rival = this.stateManager
      ?.getAllApps()
      .find((a) => a.isGroupContainer && a.group === group && a.name !== repoName);
    if (rival) holder = rival.name;
    const owner = this.stateManager?.getApp(holder)?.userId;
    this.logger.warn(
      `Group '${group}' is held by '${holder}' (owner: ${owner ?? 'none'}); if you did not ` +
        `deploy that, it may have taken over this group and '${repoName}' cannot expand into it.`,
      'MONOREPO'
    );
  }

  /**
   * Record `container` as the one that materialized group child `childName`.
   * Best-effort, but the stamp is protective: without it the child stays open
   * to another container's claim, so a failure is logged as exactly that.
   */
  private async stampGroupChild(childName: string, container: string): Promise<void> {
    try {
      await this.appConfigService?.upsertSystemConfig(childName, { groupContainer: container });
    } catch (stampError) {
      this.logger.warn(
        `Could not record that '${childName}' belongs to container '${container}'; the child ` +
          'is NOT protected against another container claiming this group until a later ' +
          'expansion records it',
        'MONOREPO',
        stampError
      );
    }
  }

  /**
   * M1 boot reconciliation (DROP_BOOT_RECONCILE). Runs once at startup,
   * AFTER setupEventHandlers (the app:detected subscriber the redeploy path
   * publishes to must already exist) and AFTER runFirstBootMigration (docker
   * mode's runtime status must reflect the migration). Modes 'off' and 'on'
   * run BEFORE watcher.start() — the watcher's own initial scan would
   * otherwise fabricate app:detected for every existing app dir against its
   * empty in-memory knownApps set. Mode 'observe' is the one exception
   * (M1 review item 9, round-2 diff pass): it never seeds the watcher or
   * gates anything, so `start()` defers and fire-and-forgets it until AFTER
   * watcher.start()/startApiServer() — running it before either needlessly
   * delayed boot for a mode whose entire purpose is passive measurement. See
   * docs/plans/2026-07-25-restart-isolation-and-marketing-split.md M1.
   *
   * 'off' (default) is a pure no-op: no scan, no seeding, no logs — today's
   * behaviour, byte-for-byte. 'observe' computes and logs the decision it
   * would make per app without seeding the watcher or acting on it, so the
   * normal app:detected pipeline still runs unchanged. 'on' seeds the
   * watcher's knownApps from persisted config (suppressing its fabricated
   * detection) and acts: 'skip' reconciles routing only (handleConfigureRoute
   * — no detect/install/build/runtime.start) and re-arms the health prober +
   * crash-loop watch (armPostDeployWatches) so a left-running app is
   * supervised exactly like a freshly deployed one, 'redeploy' publishes
   * app:detected (the SAME event and subscriber a real watcher-driven
   * detection uses) so the monorepo services: interception and the
   * isCloning/isUploading/autoBuild guards all apply exactly once, in their
   * one normal place — fire-and-forget, the same way the watcher's own
   * dispatch is fire-and-forget (EventBus.publish never awaits its
   * subscribers), so a rebuilding app never blocks the rest of startup.
   *
   * The cheap half of the predicate (status/running/port/group/scopes/spec)
   * is checked before the expensive half (source-mtime walk, secret
   * fingerprint, item-1 readiness probe) so an app that's already decidable
   * costs no I/O. The whole DECIDE half (decideOneAppOnBoot) runs with
   * bounded concurrency across apps (M1 review item 9); the ACT half
   * (markAppKnown/routing/watches/publish) stays serial, in original config
   * order, so nothing here introduces new concurrent access to shared
   * platform state (see decideOneAppOnBoot's and reconcileAppsOnBoot's
   * internal comments). Every per-app decision AND act step is independently
   * try/caught: an unexpected failure anywhere redeploys just that one app
   * rather than aborting reconciliation for the rest of the fleet.
   */
  private async reconcileAppsOnBoot(): Promise<void> {
    const mode = this.config.bootReconcileMode;
    this.bootCurrentChildren.clear();
    if (mode === 'off') {
      this.bootStatusSnapshot = null;
      return;
    }
    if (!this.appConfigService || !this.stateManager || !this.runtime || !this.watcher) {
      this.bootStatusSnapshot = null;
      return;
    }

    // A group CONTAINER is never a reconcile candidate, even when it has an
    // AppConfig of its own (git and upload deploys of agent/ephemeral apps
    // write one before detection knows it is a container). It has no process
    // to skip, so it would only ever decide 'redeploy' and be published
    // without an origin — which makes its expansion a deliberate redeploy
    // rather than the watcher's ready scan. Left alone, the watcher detects it
    // exactly as it does a folder-dropped container.
    const stateManager = this.stateManager;
    const configs = this.appConfigService
      .getAllConfigs()
      .filter((c) => !stateManager.getApp(c.name)?.isGroupContainer);
    if (configs.length === 0) {
      this.bootStatusSnapshot = null;
      return;
    }

    let runningByName: Map<string, AppProcessInfo>;
    try {
      const processes = await this.runtime.getAllStatus();
      runningByName = new Map(
        processes.filter((p) => p.status === 'running').map((p) => [p.name, p])
      );
    } catch (error) {
      // Can't tell what's actually running — fail toward today's behaviour
      // (leave the watcher to fabricate app:detected as usual) rather than
      // guess and possibly skip a genuinely-dead app.
      this.logger.warn('Boot reconcile: failed to read runtime status, skipping', 'BOOT', error);
      this.bootStatusSnapshot = null;
      return;
    }

    // M1 review item 9 (round-2 diff pass): the DECIDE half of each app's
    // reconciliation (the source-tree walk, up to 5s, plus — for a skip
    // candidate — the readiness probe, up to ~4s) is the expensive part and
    // reads no shared platform state, so it runs with BOUNDED CONCURRENCY
    // (4 workers) rather than fully serially — on a large fleet that's the
    // difference between "boot takes minutes" and "boot takes seconds". The
    // ACT half (markAppKnown, handleConfigureRoute, armPostDeployWatches,
    // eventBus.publish) stays SERIAL, in original config order, run only
    // after every decision is in: RouterService.addRoute's regenerateConfig
    // reads the full routes map and writes the WHOLE Caddyfile per call.
    // Overlapping writes used to race on which one landed last, dropping the
    // loser's route from disk; RouterService now serializes its own writes
    // (`writeChain`), so the serial act phase here is no longer what prevents
    // that — it stays serial for its original ordering and batching reasons.
    //
    // Deliberately NO global deadline for the whole pass: an app "not yet
    // reached" under a deadline would get no markAppKnown and no
    // app:detected — and since item 6 replaced the watcher's boot-epoch with
    // chokidar's own `ignoreInitial: true`, nothing else would ever detect
    // it either. The per-app 5s scan bound (item F) already caps the
    // pathological single-app case; bounding the WHOLE pass has no
    // fail-safe fallback to bound toward.
    const decisions = await this.mapWithConcurrency(
      configs,
      BOOT_RECONCILE_CONCURRENCY,
      (config) =>
        this.decideOneAppOnBoot(config, this.bootStatusSnapshot, runningByName, mode === 'on')
    );

    // Batches the Caddy reload (M1 review item G): a skip's route is added
    // via router.addRoute (which writes/regenerates the Caddyfile on its
    // own), but the actual `caddy reload` is deferred to ONE call after every
    // app in this pass has been decided — N skipped apps cost one reload,
    // not N serialized ones on the boot path.
    let anySkipped = false;

    for (const result of decisions) {
      const { config, appPath } = result;

      // See ignoreGroup and bootCurrentChildren: only a child's `skip` verdict
      // is acted on; every other outcome for a child is routing-only.
      const isSkip = result.kind === 'decided' && result.decision.action === 'skip';
      const childRoutingOnly = result.kind === 'group' || (config.group && !isSkip);
      if (childRoutingOnly) {
        // A group child's BUILD belongs to its container. Its ROUTING does not.
        //
        // Deferring both left a running child with no Caddy route whenever the
        // container's expansion then failed — and because a group's children
        // share ONE hostname, that took the entire host out of Caddy: no site
        // block, so no certificate served and the TLS handshake refused
        // outright. Observed on dropkit.sh, where `ezsign.dropkit.sh` was
        // unreachable for hours while every other subdomain served fine and the
        // frontend process was alive the whole time. The trigger that day was
        // the group-ownership guard throwing (DROP-128), but any expansion
        // failure does it: a guardrail refusal, a full build queue, a parse
        // error. The blast radius is the worst part — one child's problem takes
        // down the healthy sibling too.
        //
        // So routing is reconciled here regardless, from the config that is
        // already the source of truth for ports.
        //
        // Only for a child the RUNTIME reports running: pointing Caddy at a
        // dead port would trade "host missing" for "502 on every path of a
        // shared host", and a deliberately-stopped child must not be published.
        const port = config.port;
        if (mode === 'on' && typeof port === 'number' && runningByName.has(config.name)) {
          await this.handleConfigureRoute(config.name, port, { skipCaddyReload: true });
          // Joins the same batched reload the skip branch below uses.
          anySkipped = true;
          this.logger.info(
            `Boot reconcile: group child '${config.name}' routing reconciled — ` +
              `build left to its container` +
              (result.kind === 'decided' ? ` (${result.decision.action}: ${result.decision.reason})` : ''),
            'BOOT'
          );
        } else {
          this.logger.info(
            `Boot reconcile: leaving group child '${config.name}' to its container's own detection`,
            'BOOT'
          );
        }
        continue;
      }

      if (result.kind === 'error') {
        if (mode === 'observe') {
          this.logger.info(`Boot reconcile (observe): would redeploy '${config.name}' — ${result.reason}`, 'BOOT');
          continue;
        }
        this.logger.warn(`Boot reconcile: '${config.name}' errored during decision, redeploying`, 'BOOT', result.error);
        this.watcher.markAppKnown(config.name);
        this.eventBus.publish('app:detected', { name: config.name, path: appPath, type: undefined });
        continue;
      }

      // result.kind === 'decided'
      const { decision, scanned, healthCheckPath } = result;

      if (mode === 'observe') {
        // "(no scan)" makes clear the source/secret comparison never ran —
        // without it the M0 measurement can't tell "didn't scan" (cheap
        // gate decided) from "scanned and matched" (signature phase ran).
        this.logger.info(
          `Boot reconcile (observe): would ${decision.action} '${config.name}' — ${decision.reason}` +
            (scanned ? '' : ' (no scan)'),
          'BOOT'
        );
        continue;
      }

      let published = false; // guards the catch block against a double-publish
      try {
        // mode === 'on': suppress the watcher's own fabricated detection for
        // this app regardless of the verdict below — we're handling it here.
        this.watcher.markAppKnown(config.name);

        if (decision.action === 'leave') {
          this.logger.info(`Boot reconcile: leaving '${config.name}' alone — ${decision.reason}`, 'BOOT');
        } else if (decision.action === 'skip') {
          this.logger.info(`Boot reconcile: '${config.name}' unchanged — reconciling routing only`, 'BOOT');
          const port = config.port as number;
          await this.handleConfigureRoute(config.name, port, { skipCaddyReload: true });
          anySkipped = true;
          // Re-arm the same supervision a fresh deploy gets (health prober +
          // crash-loop watch): this app is being left running, UNattended,
          // for the rest of the process's life, and the watches from its
          // ORIGINAL deploy (this platform process, if any) do not survive a
          // restart — without this, a skip would silently stop noticing a
          // dead or crash-looping app until the next full redeploy.
          // healthCheckPath was already parsed during the decide phase (as
          // part of the item 1 readiness probe) — reused here instead of
          // re-parsing drop.yaml.
          this.armPostDeployWatches(config.name, port, healthCheckPath);
          // Only now, once the child is routed and watched (see bootCurrentChildren).
          if (config.group) this.bootCurrentChildren.add(config.name);
        } else {
          this.logger.info(`Boot reconcile: redeploying '${config.name}' — ${decision.reason}`, 'BOOT');
          const keptServing =
            result.keepServing !== null &&
            (await this.keepServingWhileRedeploying(
              config.name,
              config.port as number,
              result.keepServing.healthCheckPath
            ));
          published = true;
          if (keptServing) {
            anySkipped = true; // its route joins the batched reload below
            // #420: rebuilt as a redeploy of a RUNNING app (handleAppUpdate),
            // which keeps the old instance serving until the new one has
            // built, and leaves it running if the build fails.
            this.eventBus.publish('app:update', {
              name: config.name,
              path: appPath,
              reason: `boot reconcile: ${decision.reason}`,
              bypassCooldown: true,
            });
          } else {
            // Publish, don't call handleBuildApp directly: this is the exact
            // same event/subscriber a real watcher-driven detection uses, so
            // the monorepo services: interception and the
            // isCloning/isUploading/autoBuild guards inside handleAppDetected
            // all apply automatically instead of being bypassed.
            this.eventBus.publish('app:detected', { name: config.name, path: appPath, type: undefined });
          }
        }
      } catch (error) {
        // Any unexpected failure anywhere above must not strand this app OR
        // abort reconciliation for the rest of the fleet — fail toward
        // redeploying it, the same doctrine as every other ambiguous case.
        this.watcher.markAppKnown(config.name);
        if (config.group) {
          // A child is never redeployed from here: its container builds it.
          this.logger.warn(
            `Boot reconcile: group child '${config.name}' errored acting on decision — left to its container`,
            'BOOT',
            error
          );
        } else {
          this.logger.warn(`Boot reconcile: '${config.name}' errored acting on decision, redeploying`, 'BOOT', error);
          if (!published) {
            this.eventBus.publish('app:detected', { name: config.name, path: appPath, type: undefined });
          }
        }
      }
    }

    if (anySkipped) {
      await this.reloadCaddyIfRunning();
    }

    // One-shot: never read on a later start() of this same instance.
    this.bootStatusSnapshot = null;
  }

  /**
   * Bounded-concurrency map — runs `mapper` over `items` with at most
   * `limit` in flight at once, preserving result order (M1 review item 9,
   * round-2 diff pass). A plain worker pool: each of `limit` workers pulls
   * the next unclaimed index until the queue is empty.
   */
  private async mapWithConcurrency<T, R>(
    items: T[],
    limit: number,
    mapper: (item: T, index: number) => Promise<R>
  ): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let nextIndex = 0;
    const workerCount = Math.max(1, Math.min(limit, items.length));
    const workers = Array.from({ length: workerCount }, async () => {
      for (;;) {
        const i = nextIndex++;
        if (i >= items.length) return;
        results[i] = await mapper(items[i], i);
      }
    });
    await Promise.all(workers);
    return results;
  }

  /**
   * The DECIDE half of one app's boot reconciliation — everything up to and
   * including the item-1 readiness probe, but none of the platform-state
   * mutation (markAppKnown, route configuration, watch arming, the
   * app:detected publish). Side-effect-free enough to run concurrently
   * across apps (M1 review item 9) — see reconcileAppsOnBoot's doc comment
   * for why the ACT half stays serial. Never throws: any failure is
   * captured into an `{ kind: 'error' }` result so one app's problem can't
   * abort the whole batch.
   */
  private async decideOneAppOnBoot(
    config: AppConfig,
    bootStatusSnapshot: Map<string, AppStatus> | null,
    runningByName: Map<string, AppProcessInfo>,
    // 'on' mode only. A grouped child's BUILD is entirely its container's, so
    // reconcile NEVER publishes a child in any mode. Without this flag
    // (modes 'off' and 'observe') a child is not decided at all: no
    // markAppKnown, no decision, no publish. With it the child IS decided like
    // any app, but the act phase only uses a `skip` verdict (to route and
    // watch it and let the container leave it unbuilt, see
    // bootCurrentChildren); every other verdict is routing-only.
    ignoreGroup = false
  ): Promise<
    | { kind: 'group'; config: AppConfig; appPath: string }
    | { kind: 'error'; config: AppConfig; appPath: string; reason: string; error: unknown }
    | {
        kind: 'decided';
        config: AppConfig;
        appPath: string;
        decision: BootReconcileDecision;
        scanned: boolean;
        healthCheckPath: string | undefined;
        /**
         * A redeploy of a healthy, unchanged, serving app (#420): keep it routed and
         * serving. Carries the serving version's healthCheck, read from the tree
         * whose signature was just verified. Null when not eligible.
         */
        keepServing: { healthCheckPath: string | undefined } | null;
      }
  > {
    const appPath = config.path || path.join(this.config.appsDirectory, config.name);

    try {
      // M1 review item 3 (round-2 diff pass): see `ignoreGroup`. Checked before
      // anything else (including the 'stopped' status below) so a user-stopped
      // grouped child gets the identical true no-op. Publishing the CHILD's own
      // app:detected would start a build before the container's detection, with
      // one already in flight when expandMonorepo's sync lands under it.
      if (config.group && !ignoreGroup) {
        return { kind: 'group', config, appPath };
      }

      if (!this.stateManager) {
        throw new Error('state manager unavailable');
      }

      // Prefer the PRE-sync snapshot: syncStateWithConfigs/syncStateWithProcesses
      // reconcile status against the live runtime and can overwrite
      // 'errored'/'needs-config'/'crash-looping' with 'running' for an app
      // whose broken process the runtime still reports as up (e.g. a failed
      // readiness check never stops the process) — reading post-sync status
      // here would make the always-redeploy rule for those statuses
      // unreachable for exactly the case it exists for.
      const status = bootStatusSnapshot?.get(config.name) ?? this.stateManager.getApp(config.name)?.status;
      const runtimeProc = runningByName.get(config.name);
      const isRuntimeRunning = runtimeProc !== undefined;
      // M1 review item 4 (round-2 diff pass): isolation-agnostic — see
      // CheapBootReconcileInput.runtimeSpecCurrent's doc comment.
      const runtimeSpecCurrent =
        config.runtimeSpecFingerprint ===
        this.currentPolicyFingerprint();
      // Port drift (M1 review item H): the skip path trusts config.port to
      // reconcile routing, but the runtime's own report is right there —
      // if they disagree, a routing-only skip would publish the app's
      // hostname to whatever else is actually bound at config.port.
      const portDrifted =
        isRuntimeRunning &&
        runtimeProc!.port !== null &&
        config.port !== undefined &&
        runtimeProc!.port !== config.port;

      let decision = decideBootReconciliationCheap({
        status,
        isRuntimeRunning,
        hasPort: Boolean(config.port),
        portDrifted,
        // Bypassed together with the early return above (see ignoreGroup).
        group: ignoreGroup ? undefined : config.group,
        grantedApiScopesCount: config.grantedApiScopes?.length ?? 0,
        runtimeSpecCurrent,
        // Only read for an app the cheap phase could still redeploy.
        dependenciesStale: status !== 'stopped' && (await this.servingTreeIsStale(config)),
      });
      let scanned = false;

      if (!decision) {
        scanned = true;
        let currentSignature: SourceSignature | undefined;
        try {
          currentSignature = await this.computeSourceMtimeMs(appPath);
        } catch (scanError) {
          // Distinct log line (item F): "deleted" vs "too big to scan" are
          // both a redeploy, but only one is actionable by an operator.
          this.logger.warn(
            `Boot reconcile: source scan failed for '${config.name}', redeploying`,
            'BOOT',
            scanError
          );
          currentSignature = undefined;
        }

        decision = decideBootReconciliationSignature({
          recordedHash: config.sourceHash,
          currentSignature,
          secretFingerprintChanged: this.hasSecretFingerprintChanged(config),
        });
      }

      // M1 review item 1 (round-2 diff pass, CRITICAL): the runtime
      // reporting "running" only proves the OS considers the process/
      // container alive — restartApp and handleAppUpdate write 'running'
      // immediately after runtime.start() with NO readiness gate of their
      // own, so a wedged app can carry status 'running' + a matching
      // signature straight through to here. Before committing to skip,
      // positively probe it — one bounded single-shot check (NOT the
      // polling awaitReadiness, whose per-deploy 60s retry window would
      // reintroduce the very boot-blocking item 9 exists to avoid).
      // Probed in BOTH modes, not just 'on': observe's numbers must
      // reflect exactly what 'on' would actually decide, not a rosier
      // subset of it that never checked.
      let healthCheckPath: string | undefined;
      if (decision.action === 'skip') {
        let childYamlProblem: string | undefined;
        if (config.group) {
          // A child's folder is tenant-writable, so parseDropYaml (follows
          // links, no size cap, blocks on a FIFO) is not used on it; any
          // problem reading it means the child is not a skip candidate.
          const read = await this.readChildDropYaml(appPath);
          if (!read.ok) {
            childYamlProblem = read.problem;
          } else {
            try {
              const parsed = parseDropYamlContent(read.text, appPath);
              if ('error' in parsed) childYamlProblem = 'invalid';
              else healthCheckPath = parsed.config.healthCheck;
            } catch {
              childYamlProblem = 'unparseable';
            }
          }
        } else {
          healthCheckPath = await this.sourceHealthCheckPath(appPath);
        }
        if (childYamlProblem !== undefined) {
          decision = {
            action: 'redeploy',
            reason: `group child drop.yaml unreadable (${childYamlProblem})`,
          };
        } else if (!(await this.probeSkipReadiness(config.port as number, healthCheckPath))) {
          decision = {
            action: 'redeploy',
            reason: 'skip candidate did not answer a readiness probe',
          };
        }
      }

      // #420: only for a CHEAP-phase redeploy (stale runtime spec, API key
      // rotation, stale dependencies): the serving instance is fine and only the
      // platform's spec for it moved. A signature-phase one (secret set changed,
      // failed readiness) may not start again once its process is replaced.
      // Only computed when this pass will act on it: `ignoreGroup` is passed as
      // `mode === 'on'`, and the act phase never acts in any other mode.
      const keepServing =
        ignoreGroup && decision.action === 'redeploy' && !scanned
          ? await this.servedUnchangedOnBoot(
              config,
              appPath,
              // The PRE-sync snapshot only, no fallback: sync can turn an errored app
              // whose process is still up into 'running'.
              bootStatusSnapshot?.get(config.name),
              runtimeProc
            )
          : null;

      return { kind: 'decided', config, appPath, decision, scanned, healthCheckPath, keepServing };
    } catch (error) {
      const reason = `error during decision: ${error instanceof Error ? error.message : String(error)}`;
      return { kind: 'error', config, appPath, reason, error };
    }
  }

  /**
   * #420: whether an app boot reconcile is about to REDEPLOY was serving, healthy
   * and unchanged, so it can stay routed and be rebuilt as a redeploy of a running
   * app, which keeps the old instance serving if the build fails. Without this, a
   * redeploying app has no route until its new instance starts (routes live only
   * in memory), and none at all if the build fails. Every condition is required:
   * - it was 'running' before this boot (never an errored or crash-looping app);
   * - the runtime reports it running on a KNOWN port equal to the persisted one;
   * - no suspension refusal of any kind (the build gate's view, not the route gate's);
   * - it lives at its default path, the tree handleConfigureRoute reads;
   * - its source signature equals the last successful deploy's. handleConfigureRoute
   *   reads domains/tls/route/access from the SOURCE drop.yaml, so the route it
   *   re-emits carries exactly the trust the skip branch's does (same signature).
   * Returns the serving version's healthCheck, read now, before any build runs in
   * that tree. Group children are not decided here: their routing has its own branch.
   */
  private async servedUnchangedOnBoot(
    config: AppConfig,
    appPath: string,
    snapshotStatus: AppStatus | undefined,
    runtimeProc: AppProcessInfo | undefined
  ): Promise<{ healthCheckPath: string | undefined } | null> {
    // Without autoBuild a boot redeploy never builds: leave that as it is.
    // A reserved name is refused by the ordinary detect path; keep it there.
    if (!this.config.autoBuild || config.group || isReservedName(config.name) || snapshotStatus !== 'running') {
      return null;
    }
    if (!runtimeProc || runtimeProc.port === null || runtimeProc.port !== config.port) return null;
    if (refusalForApp(config.name)) return null;
    if (path.resolve(appPath) !== path.resolve(this.config.appsDirectory, config.name)) return null;
    if (config.sourceHash === undefined) return null;
    // The cheap phase decided without scanning, so this is the only scan (up to
    // the scan budget per eligible app, in the decide phase).
    let hash: string;
    try {
      hash = (await this.computeSourceMtimeMs(appPath)).hash;
    } catch {
      return null;
    }
    if (hash !== config.sourceHash) return null;
    try {
      return { healthCheckPath: await this.sourceHealthCheckPath(appPath) };
    } catch {
      return null;
    }
  }

  /** The healthCheck an app's drop.yaml declares (undefined when it is invalid). Throws when unreadable. */
  private async sourceHealthCheckPath(appPath: string): Promise<string | undefined> {
    const dropYaml = await parseDropYaml(appPath);
    return dropYaml.success ? dropYaml.config?.healthCheck : undefined;
  }

  /**
   * #420: put an app boot reconcile is about to redeploy back in the state the skip
   * branch leaves a serving app: routed and watched. False when it could not be
   * routed; it is then redeployed the ordinary way. `routeOnly`: nothing is persisted.
   * `skipCaddyReload`: joins the one batched reload after the loop, like the skip
   * branch; until then Caddy serves the previous run's file, which already
   * routes this app. No reload is issued from the act loop itself (an app whose
   * redeploy finishes during the loop reloads on its own start, as any boot
   * redeploy does). Never throws: it must not abort reconciliation for the rest
   * of the fleet.
   */
  private async keepServingWhileRedeploying(
    appName: string,
    port: number,
    healthCheckPath: string | undefined
  ): Promise<boolean> {
    try {
      // Re-checked here: the decide phase ran concurrently, possibly seconds ago.
      if (refusalForApp(appName)) return false;
      await this.handleConfigureRoute(appName, port, { routeOnly: true, skipCaddyReload: true });
      // Route keys are per host, not the app name: ask by owner.
      if (!this.router?.getRoutes().some((r) => r.owner === appName)) return false;
      // Supervised as the skip branch leaves it; the redeploy's own process
      // replacement stops the prober first (replaceLiveProcess).
      this.armPostDeployWatches(appName, port, healthCheckPath);
      this.logger.info(`Boot reconcile: '${appName}' stays routed on port ${port} while it redeploys`, 'BOOT');
      return true;
    } catch (error) {
      this.logger.warn(`Boot reconcile: could not keep '${appName}' routed while it redeploys`, 'BOOT', error);
      return false;
    }
  }

  private setupEventHandlers(): void {
    // App onboarding is driven by the watcher publishing app:detected directly
    // (WatcherService.handleAppDetected); the detector resolves the type and
    // detectedSub below persists it. There is no watcher:change → new-app path:
    // the watcher never emits watcher:change with changeType 'addDir'.

    // When app is detected, create config and build it
    const detectedSub = this.eventBus.subscribe('app:detected', (payload) =>
      this.handleAppDetected(payload)
    );
    this.subscriptions.push(detectedSub);

    // When build completes, start the app (unless it failed or was stopped).
    // handleBuildApp keeps the app in appsInProgress through the build and
    // hands ownership to handleStartApp; every path here that does NOT start
    // the app must release the guard, or future hot-reloads dead-end forever.
    const buildSub = this.eventBus.subscribe('build:completed', async (payload) => {
      // A hot-reload (handleAppUpdate) owns its own stop+rebuild+start as one
      // transaction — its builder.build emits build:completed too, but buildSub
      // must abstain or the app double-starts. handleAppUpdate owns appsInProgress
      // cleanup in that case, so we return without touching it. MUST be the first
      // statement (before any await): it is correct only because EventBus
      // dispatch is synchronous, so this runs during build()'s publish, between
      // handleAppUpdate's marker add() and the finally delete() bracketing the
      // await this.builder.build(...). A move to async/deferred dispatch would
      // silently reintroduce the double-start.
      if (this.selfManagedUpdates.has(payload.appId)) {
        return;
      }

      if (payload.success === false) {
        // Failed build. Deliberately does NOT release appsInProgress: this runs
        // synchronously inside builder.build()'s publish, BEFORE handleBuildApp
        // has marked the app errored, discarded its target and recorded the
        // outcome. Releasing here let a watcher or explicit update be admitted
        // mid-cleanup and have its keys, marker, target and status clobbered by
        // that tail. handleBuildApp releases the guard itself on every failure
        // path (failed result, MAX_BUILDS re-queue, throw), and handleAppUpdate's
        // builds never get here (selfManagedUpdates above). Those are the only
        // two callers of builder.build().
        return;
      }

      const app = this.stateManager?.getApp(payload.appId);
      const shouldStart = this.config.autoStart && app?.status !== 'stopped';

      if (shouldStart) {
        // Manual promotion holds the build here, BEFORE anything starts. On a
        // first deploy nothing has ever served, so nothing goes live; on a
        // redeploy the running version is untouched.
        if (await this.holdForPromotion(payload.appId, payload.outputPath, payload.deployId)) {
          this.appsInProgress.delete(payload.appId);
          return;
        }
        // owns appsInProgress cleanup. outputPath rides the payload because
        // this dispatch happens synchronously inside build() — before
        // handleBuildApp can persist it to the app config.
        try {
          await this.handleStartApp(payload.appId, payload.outputPath, {
            closeEpisode: true,
            callerOwnsTarget: false,
          });
        } catch (error) {
          // Already settled by handleStartApp (the app is stopped, the episode closed).
          if (!(error instanceof AppSuspendedError)) throw error;
          this.logger.info(`Start of ${payload.appId} refused: ${error.message}`, 'SUSPENSION');
        }
      } else {
        if (app?.status === 'stopped') {
          this.logger.info(`Skipping auto-start for ${payload.appId} - app was stopped by user`, 'APP');
        }
        await this.discardDeployTarget(payload.appId);
        this.appsInProgress.delete(payload.appId);
      }
    });
    this.subscriptions.push(buildSub);

    // When app starts, configure routing
    const startedSub = this.eventBus.subscribe('app:started', async (payload) => {
      // PM2 publishes the PROCESS name, which for a slot-b instance is
      // `<app>.b` (#298) — routes are per APP.
      const appName = appNameOfInstance(payload.name);
      // A cutover switches the route itself, after the new instance proves it
      // serves; routing it here would send traffic to it before that.
      if (this.cutovers.has(appName)) return;
      await this.handleConfigureRoute(appName, payload.port);
    });
    this.subscriptions.push(startedSub);

    // When app files are updated, rebuild and restart
    const updateSub = this.eventBus.subscribe('app:update', async (payload) => {
      // Skip apps currently being cloned
      if (this.gitDeployService?.isCloning(payload.name)) return;
      // Skip apps currently being uploaded (PRD-039)
      if (this.uploadDeployService?.isUploading(payload.name)) return;
      await this.handleAppUpdate(
        payload.name,
        payload.path,
        payload.reason,
        payload.bypassCooldown,
        payload
      );
    });
    this.subscriptions.push(updateSub);

    // Stop health probers when an app is explicitly stopped or removed
    const statusSub = this.eventBus.subscribe('app:updated', (payload) => {
      const status = (payload.changes as { status?: string })?.status;
      if (status === 'stopped' || status === 'errored') {
        this.stopHealthProber(payload.appId);
        this.stopCrashLoopWatch(payload.appId);
      }
    });
    this.subscriptions.push(statusSub);

    // Release the deleted app's port(s) so allocatePort's range-scan can
    // reuse them. Keyed on app:deleted — published only by
    // stateManager.removeApp (real teardown) — NOT app:removed, which also
    // fires from the watcher's chokidar unlinkDir handler (a folder momentarily
    // vanishing, e.g. mid-redeploy) and would free a live/just-redeployed app's
    // port out from under it. See docs/plans/2026-07-07-p2-5-disk-and-port-guards.md.
    const deletedSub = this.eventBus.subscribe('app:deleted', async (payload) => {
      await this.handleAppDeleted(payload);
    });
    this.subscriptions.push(deletedSub);
  }

  /**
   * Release every port owned by a deleted app, and remove any Caddy routes
   * it still owns. Reverse-lookup over `usedPorts` (Map<port, appName>)
   * rather than a single stored port, because the map is the only place
   * ownership is tracked. Excludes the '__anonymous__' sentinel, which never
   * corresponds to a real app name.
   *
   * Route removal is the general fix for M4's route-leak: `app:deleted` is
   * published by every `stateManager.removeApp` call (the only production
   * call site is the DELETE /apps/:name route, including via
   * `teardownApp`/`removeGroup`'s own explicit — and here, redundant but
   * harmless — removal), so hooking it here covers deletion universally, not
   * just the paths that happen to also call `removeRoutesForApp` directly.
   */
  private async handleAppDeleted(payload: AppDeletedPayload): Promise<void> {
    for (const [port, owner] of this.usedPorts.entries()) {
      if (owner === payload.name && owner !== '__anonymous__') {
        this.usedPorts.delete(port);
        this.logger.debug(`Released port ${port} for deleted app ${payload.name}`, 'PORT');
      }
    }

    try {
      await this.router?.removeRoutesForApp(payload.appId);
    } catch (err) {
      this.logger.warn(
        `Failed to remove routes for deleted app ${payload.appId}`,
        'ROUTER',
        err
      );
    }
  }

  /**
   * DROP-151: the owner's persisted attach/detach intent for a backing
   * service, if any — the TOP of the precedence order every call site below
   * must honour:
   *
   *   AppConfig.services  >  manifest declaration (`database:` / `redis:`)  >  inference
   *
   * Intent sits ABOVE the manifest, not merely above inference. The
   * justification is temporal, and it is the same rule as the owner-wins
   * precedent elsewhere in this file (appDatabaseUrlSource): the button was
   * clicked AFTER the manifest was written, so it is the newer intent. And on
   * the `deploy_from_git` path the manifest author is a third party, not
   * necessarily the app's owner — so a stale upstream pinning
   * `database: postgres` must not permanently deny the owner the ability to
   * detach their own database while it keeps counting against their quota.
   * Once an app has been attached or detached through this mechanism, its
   * manifest key stops being authoritative for that service; re-attaching is
   * what hands authority back.
   */
  private appServiceIntent(
    appName: string,
    serviceId: AttachableServiceId
  ): 'attached' | 'detached' | undefined {
    return this.appConfigService?.getConfig(appName)?.services?.[serviceId];
  }

  /**
   * Whether an app needs a database.
   *
   * Four sources, in precedence order:
   *   0. `AppConfig.services.postgres` — the owner's own attach/detach
   *      intent. Wins over everything below, including an explicit
   *      drop.yaml `database:` — see appServiceIntent's own comment for why
   *      intent outranks the manifest.
   *   1. An explicit `database:` in drop.yaml — the owner said so, so it wins
   *      outright otherwise.
   *   2. An ORM config file on disk.
   *   3. A Postgres client or ORM in package.json dependencies.
   *
   * (3) is why this exists in its current shape. It used to check only (1) and
   * (2), so an app built the way an agent builds one — Express, the `pg`
   * client, hand-written SQL, no drop.yaml and no ORM config file — got no
   * database and started with no DATABASE_URL at all. Meanwhile appNeedsRedis
   * right below has always read package.json. The asymmetry was the bug.
   *
   * Only clients DROP's PostgreSQL can actually serve are listed. A MySQL or
   * Mongo driver is deliberately absent: handing that app a `postgres://`
   * DATABASE_URL would be a connection string it cannot use, which is worse
   * than none. Embedded SQLite needs no provisioning either.
   */
  private async appNeedsDatabase(
    appName: string,
    appPath: string,
    detectionDatabase?: boolean | string
  ): Promise<boolean> {
    // Intent wins outright, above even the sqlite warning below — a detached
    // app must not log a mismatch warning for a database it no longer has.
    const intent = this.appServiceIntent(appName, 'postgres');
    if (intent === 'detached') return false;
    if (intent === 'attached') {
      // An attached app that has SINCE acquired its own DATABASE_URL (via
      // drop.yaml `env:`) is a real conflict, and DROP wins it: `dbEnvVars` is
      // spread after the `env:` layer, so the app is repointed at DROP's
      // database. That is deliberate and matches how an explicit
      // `database: postgres` already behaves — both are the owner asking for a
      // DROP database in as many words, and attach refuses up-front when the
      // app already has its own URL. It is logged rather than silent because
      // the failure mode (an app quietly talking to an empty database) is
      // indistinguishable from a bug at runtime. Whether an owner-supplied URL
      // should outrank an explicit declaration is a real question, but it is
      // pre-existing and applies equally to `database:` — so it belongs in its
      // own change, not smuggled in behind a different precedence for intent.
      const conflicting = await this.appDatabaseUrlSource(appName, appPath);
      if (conflicting) {
        this.logger.warn(
          `${appName} is attached to a DROP database but also supplies its own DATABASE_URL ` +
            `(${conflicting}) — the DROP database wins and the app's own URL is ignored. ` +
            'Detach the DROP database if the app should use its own.',
          'DATABASE'
        );
      }
      return true;
    }

    // DROP has no SQLite provisioner — 'sqlite' still provisions PostgreSQL and
    // injects DATABASE_URL. Warn so the mismatch is visible instead of silent.
    if (detectionDatabase === 'sqlite') {
      this.logger.warn(
        "drop.yaml requested 'database: sqlite', but DROP only provisions PostgreSQL — " +
          "a PostgreSQL database will be provisioned and DATABASE_URL injected. " +
          "Set 'database: postgres' to silence this warning.",
        'DATABASE'
      );
    }

    // If detection already found database requirement, use that
    if (detectionDatabase === true || detectionDatabase === 'postgres' || detectionDatabase === 'sqlite') {
      return true;
    }

    // NOTE: `database: false` is NOT an opt-out — it falls through to the
    // inference below, exactly as it did before DROP-150. B2 makes the
    // validator accept the boolean (so `database: true` stops discarding the
    // whole manifest), which is a parsing fix and stands on its own; making
    // `false` actually decline a database is a separate, behaviour-changing
    // question that was deliberately left out of that change.
    //
    // It is not just a missing branch. `appNeedsDatabase` is consulted only on
    // the deploy path — `buildFreshStartSpec` (restart, hot-reload) re-reads
    // the provisioner unconditionally — so an opt-out here would make deploy
    // and restart disagree about whether the app has a DATABASE_URL. And for
    // an app that already has a provisioned database there is no way to hand
    // it back short of deleting the app, so `false` would strand a database
    // that still holds tenant data and still counts against the per-user
    // quota. Both need answering before this becomes an opt-out; see the
    // `database: sqlite` question (B4), which is the same shape.

    // Everything below this line is INFERRED, not declared — so an owner who
    // has already supplied a DATABASE_URL has answered the question, and
    // inference must not overrule them. This is not merely tidiness: in the
    // start env, `...dbEnvVars` is spread AFTER BOTH `...secretEnvVars` and the
    // drop.yaml `env:` base layer, so provisioning here would override either
    // one and silently repoint the app from its real database at a
    // freshly-created empty one. An explicit `database:` in drop.yaml is exempt
    // (handled above) because that is the owner asking for a DROP database in
    // as many words.
    const ownSource = await this.appDatabaseUrlSource(appName, appPath);
    if (ownSource) {
      this.logger.debug(
        `${appName} supplies its own DATABASE_URL (${ownSource}) — skipping inferred database provisioning`,
        'DATABASE'
      );
      return false;
    }

    // Otherwise, check for common ORM config files
    const dbIndicators = [
      'prisma/schema.prisma',
      'drizzle.config.ts',
      'drizzle.config.js',
      'knexfile.js',
      'knexfile.ts',
      'ormconfig.json',
      'typeorm.config.ts',
      'sequelize.config.js',
      '.sequelizerc',
    ];

    for (const indicator of dbIndicators) {
      try {
        const filePath = path.join(appPath, indicator);
        await fs.access(filePath);
        return true; // ORM config file found
      } catch {
        // File doesn't exist, continue checking
      }
    }

    // Finally, a Postgres client or ORM in package.json. Mirrors appNeedsRedis:
    // an app that installed a driver intends to talk to a database, whether or
    // not it also keeps an ORM config file. Non-Node apps declare `database:`
    // in drop.yaml instead — requirements.txt and go.mod are not read here.
    try {
      const pkgRaw = await fs.readFile(path.join(appPath, 'package.json'), 'utf-8');
      const pkg = JSON.parse(pkgRaw) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      const postgresClients = [
        'pg',
        'pg-promise',
        'postgres',
        'slonik',
        'porsager-postgres',
        '@prisma/client',
        'prisma',
        'drizzle-orm',
        'knex',
        'sequelize',
        'typeorm',
        'objection',
        '@mikro-orm/postgresql',
      ];
      if (postgresClients.some((c) => c in deps)) {
        return true;
      }
    } catch {
      // No/unreadable package.json — not a Node app, or nothing to detect.
    }

    return false;
  }

  /**
   * Where the app's own DATABASE_URL comes from, if it has one — `'secret'`,
   * `'drop.yaml env'`, or null. Both layers matter: `dbEnvVars` is spread after
   * each of them when the start env is assembled, so provisioning would
   * override either.
   *
   * Fail-soft in both directions: an unavailable secret store or an unparseable
   * drop.yaml reports "no DATABASE_URL", which preserves the pre-existing
   * provisioning behavior rather than silently withholding a database.
   */
  private async appDatabaseUrlSource(
    appName: string,
    appPath: string
  ): Promise<'secret' | 'drop.yaml env' | null> {
    try {
      if (this.secretManager?.get(appName, 'DATABASE_URL')) return 'secret';
    } catch {
      // Secret store unavailable — fall through to the drop.yaml check.
    }

    try {
      const dropYaml = await parseDropYaml(appPath);
      const declared = dropYaml.success ? dropYaml.config?.env?.DATABASE_URL : undefined;
      // `env:` values may be string | number | boolean; only a non-empty
      // string is a usable connection string.
      if (typeof declared === 'string' && declared.trim().length > 0) {
        return 'drop.yaml env';
      }
    } catch {
      // Unreadable/invalid drop.yaml — nothing declared.
    }

    return null;
  }

  /**
   * The Redis mirror of `appDatabaseUrlSource`.
   *
   * This exists because the owner-supplied-URL protection was originally built
   * for Postgres only, which left the identical hazard wide open on Redis:
   * `redisEnvVars` is spread AFTER `secretEnvVars` in the start env, so
   * provisioning managed Redis for an app whose owner set their own
   * `REDIS_URL` silently repoints it at an empty instance. For a session or
   * cache store that is not a degraded feature — it is silent destruction of
   * live auth state, with the real store orphaned and still holding the data.
   */
  private async appRedisUrlSource(
    appName: string,
    appPath: string
  ): Promise<'secret' | 'drop.yaml env' | null> {
    try {
      if (this.secretManager?.get(appName, 'REDIS_URL')) return 'secret';
    } catch {
      // Secret store unavailable — fall through to the drop.yaml check.
    }

    try {
      const dropYaml = await parseDropYaml(appPath);
      const declared = dropYaml.success ? dropYaml.config?.env?.REDIS_URL : undefined;
      if (typeof declared === 'string' && declared.trim().length > 0) {
        return 'drop.yaml env';
      }
    } catch {
      // Unreadable/invalid drop.yaml — nothing declared.
    }

    return null;
  }

  /**
   * Whether an app wants managed Redis.
   *
   * `AppConfig.services.redis` — the owner's own attach/detach intent — wins
   * over everything below, same precedence as appNeedsDatabase (see
   * appServiceIntent's own comment). Otherwise: an explicit `redis:` in
   * drop.yaml wins (true opts in, false opts out); failing that, auto-detect a
   * Redis client in the app's package.json dependencies — the same "detect
   * from project files" approach appNeedsDatabase uses for ORM config.
   * Non-Node apps opt in via `redis: true` in drop.yaml.
   */
  private async appNeedsRedis(appName: string, appPath: string): Promise<boolean> {
    const intent = this.appServiceIntent(appName, 'redis');
    if (intent === 'detached') return false;
    if (intent === 'attached') {
      // Mirrors appNeedsDatabase: attach refuses up front when the app already
      // supplies its own REDIS_URL, but an app can acquire one AFTERWARDS and
      // the intent is permanent. DROP's instance wins (redisEnvVars is spread
      // after secretEnvVars), so log it — an app silently talking to an empty
      // session store is indistinguishable from a bug at runtime.
      const conflicting = await this.appRedisUrlSource(appName, appPath);
      if (conflicting) {
        this.logger.warn(
          `${appName} is attached to managed Redis but also supplies its own REDIS_URL ` +
            `(${conflicting}) — the managed instance wins and the app's own URL is ignored. ` +
            'Detach managed Redis if the app should use its own.',
          'REDIS'
        );
      }
      return true;
    }

    const dropYaml = await parseDropYaml(appPath);
    if (dropYaml.success && typeof dropYaml.config?.redis === 'boolean') {
      return dropYaml.config.redis;
    }

    try {
      const pkgRaw = await fs.readFile(path.join(appPath, 'package.json'), 'utf-8');
      const pkg = JSON.parse(pkgRaw) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      const redisClients = [
        'ioredis',
        'redis',
        'bullmq',
        '@nestjs/bullmq',
        'bull',
        'rate-limit-redis',
        'connect-redis',
      ];
      if (redisClients.some((c) => c in deps)) {
        return true;
      }
    } catch {
      // No/unreadable package.json — not a Node app, or nothing to detect.
    }

    return false;
  }

  /**
   * Provision (or fetch the existing) managed-Redis env vars for an app.
   * Idempotent and fail-soft: returns {} when Redis is unavailable, the app
   * doesn't need it, or the user's quota is exceeded. The app-facing host is
   * the container-reachable `drop-host` alias under docker isolation, loopback
   * otherwise.
   *
   * **This ALLOCATES on the restart path, and that is the one asymmetry to
   * know about here.** It is shared by the first-deploy start path and the
   * hot-reload/restart path (`buildFreshStartSpec`), and it does not care
   * which one is calling: an app with no existing allocation runs the full
   * `appNeedsRedis` -> quota -> `provisionAppRedis` sequence either way. So an
   * app that becomes Redis-shaped gets Redis on a plain `restart`.
   *
   * Postgres does the opposite. `buildFreshStartSpec` only ever re-reads an
   * existing database allocation, so an app that newly needs a *database*
   * needs a redeploy, not a restart (see `handleStartApp`, the sole caller of
   * the provisioning branch). The two services genuinely differ; this comment
   * used to claim the restart path "just re-fetches the existing allocation",
   * which is true of Postgres and false of Redis.
   *
   * Whether allocate-on-restart is *desirable* has never been decided — it is
   * recorded as an open question in the backing-service plan. It is pinned by
   * a test asserting allocation actually occurs, so a future change to it is
   * deliberate rather than accidental.
   */
  private async provisionRedisEnvVars(
    appName: string,
    appPath: string
  ): Promise<Record<string, string>> {
    if (!this.redisProvisioner) {
      return {};
    }

    // A 'detached' intent must win here, ABOVE the "already provisioned" early
    // return just below — otherwise a still-allocated Redis DB (deprovision
    // failed, or simply hasn't run yet on this restart) would keep coming back
    // on every restart regardless of the owner's explicit Detach, silently
    // ignoring it on exactly the path (buildFreshStartSpec) detach most needs
    // to reach.
    if (this.appServiceIntent(appName, 'redis') === 'detached') {
      return {};
    }

    const redisHost = this.config.isolation === 'docker' ? HOST_ALIAS : '127.0.0.1';

    // Already provisioned (e.g. hot-reload/restart) — just return its URL.
    if (this.redisProvisioner.isProvisioned(appName)) {
      return this.redisProvisioner.getEnvVars(appName, { host: redisHost }) || {};
    }

    if (!(await this.appNeedsRedis(appName, appPath))) {
      return {};
    }

    // Per-user quota (mirrors the Postgres DB quota).
    const ownerUserId = this.stateManager?.getApp(appName)?.userId;
    const redisQuota = await this.checkRedisQuota(ownerUserId);
    if (!redisQuota.allowed) {
      this.logger.warn(
        `Redis quota reached for user ${ownerUserId} (${redisQuota.used}/${redisQuota.limit}), ` +
          `skipping Redis for ${appName}`,
        'REDIS'
      );
      return {};
    }

    try {
      const alloc = await this.redisProvisioner.provisionAppRedis(appName);
      this.logger.info(`Redis provisioned for ${appName}: logical db ${alloc.db}`, 'REDIS');
      return this.redisProvisioner.getEnvVars(appName, { host: redisHost }) || {};
    } catch (err) {
      this.logger.warn(`Redis provisioning failed for ${appName}`, 'REDIS', err);
      return {};
    }
  }

  /**
   * Whether an app's owner is an admin, whom no per-user service quota limits.
   * The path covers a boot-time start, before the API has loaded the store.
   */
  private isAdminOwner(ownerUserId: string): Promise<boolean> {
    return isAdminPrincipalId(ownerUserId, this.credentialsStorePath());
  }

  /**
   * Postgres per-user database quota. Extracted from what used to be an
   * inline branch in handleStartApp so a future attach route (DROP-151 Phase
   * 2) can refuse explicitly instead of the deploy path's own silent
   * warn-and-skip. Never throws; handleStartApp's behaviour on `allowed:
   * false` is unchanged — it still just skips provisioning and logs.
   *
   * The limit is on NEW databases: an app that already has one always passes,
   * or a redeploy by an owner at the limit would start it without the
   * `DATABASE_URL` of the database it is using.
   *
   * Deliberately a TRUTHY test on `ownerUserId`, not `!== undefined` — an
   * ownerless app (a `DROP_API_KEY`/`cli-local` deploy) skips this quota
   * entirely. This diverges from checkRedisQuota below ON PURPOSE: unifying
   * the two either caps every ownerless app on the box under one shared
   * Postgres-shaped bucket, or gives Redis an unlimited ownerless path.
   * Neither is a decision this change makes — see the extension-catalog
   * plan's open question 1. Preserve this divergence; do not normalise it.
   */
  private async checkDbQuota(
    ownerUserId: string | undefined,
    appName: string
  ): Promise<{ allowed: true } | { allowed: false; used: number; limit: number }> {
    if (!ownerUserId || this.config.maxDbsPerUser <= 0 || !this.dbProvisioner) {
      return { allowed: true };
    }
    if (this.dbProvisioner.isProvisioned(appName)) return { allowed: true };
    if (await this.isAdminOwner(ownerUserId)) return { allowed: true };
    const used = (this.stateManager?.getAllApps() ?? []).filter(
      (a) => a.userId === ownerUserId && this.dbProvisioner!.isProvisioned(a.name)
    ).length;
    if (used >= this.config.maxDbsPerUser) {
      return { allowed: false, used, limit: this.config.maxDbsPerUser };
    }
    return { allowed: true };
  }

  /**
   * Redis per-user quota. Extracted from what used to be an inline branch in
   * provisionRedisEnvVars, mirroring checkDbQuota above — with the one
   * deliberate divergence documented there: this uses `ownerUserId !==
   * undefined`, not a truthy test, so an ownerless app IS subject to this
   * quota (shared across every ownerless app on the box). Do not normalise
   * the two checks to agree.
   */
  private async checkRedisQuota(
    ownerUserId: string | undefined
  ): Promise<{ allowed: true } | { allowed: false; used: number; limit: number }> {
    if (ownerUserId === undefined || this.config.maxRedisPerUser <= 0 || !this.redisProvisioner) {
      return { allowed: true };
    }
    if (await this.isAdminOwner(ownerUserId)) return { allowed: true };
    const used = (this.stateManager?.getAllApps() ?? []).filter(
      (a) => a.userId === ownerUserId && this.redisProvisioner!.isProvisioned(a.name)
    ).length;
    if (used >= this.config.maxRedisPerUser) {
      return { allowed: false, used, limit: this.config.maxRedisPerUser };
    }
    return { allowed: true };
  }

  /**
   * Object-storage per-user quota (#301). Truthy-gated like checkDbQuota, NOT
   * `!== undefined` like Redis: an ownerless app was deployed by the operator
   * (a `DROP_API_KEY`/`cli-local` deploy), and the operator is who pays for
   * the bucket — capping them against their own account would protect no one.
   * Async because allocations live on disk, not in a provisioner's memory;
   * a corrupt store THROWS (fails closed) rather than reading as zero used.
   */
  private async checkObjectStorageQuota(
    ownerUserId: string | undefined
  ): Promise<{ allowed: true } | { allowed: false; used: number; limit: number }> {
    if (!ownerUserId || this.config.maxObjectStoragePerUser <= 0 || !this.objectStorage) {
      return { allowed: true };
    }
    if (await this.isAdminOwner(ownerUserId)) return { allowed: true };
    // The provisioner's own count, shared with the dashboard's display: it
    // includes buckets kept by a keepData delete, which no longer have an app
    // to be counted through but still bill the operator.
    const used = await this.objectStorage.countForOwner(ownerUserId);
    if (used >= this.config.maxObjectStoragePerUser) {
      return { allowed: false, used, limit: this.config.maxObjectStoragePerUser };
    }
    return { allowed: true };
  }

  /**
   * The object-storage mirror of `appDatabaseUrlSource`/`appRedisUrlSource`:
   * which of the injected names the app already sets for itself. Any one is
   * enough to refuse — an app with its own `AWS_ACCESS_KEY_ID` is talking to
   * SOME bucket already, and handing it ours would silently move it.
   */
  private async appAwsCredentialSource(
    appName: string,
    appPath: string
  ): Promise<{ name: string; source: 'secret' | 'drop.yaml env' } | null> {
    // Every name an AWS SDK reads credentials, a region or an endpoint from —
    // not just the four DROP injects. An app that sets AWS_PROFILE, a session
    // token or its own endpoint is already talking to some AWS of its own.
    const names = APP_OWNED_AWS_NAMES;
    try {
      for (const name of names) {
        if (this.secretManager?.get(appName, name)) return { name, source: 'secret' };
      }
    } catch {
      // Secret store unavailable — fall through to the drop.yaml check.
    }
    try {
      const dropYaml = await parseDropYaml(appPath);
      const env = dropYaml.success ? dropYaml.config?.env : undefined;
      for (const name of names) {
        const declared = env?.[name];
        if (typeof declared === 'string' && declared.trim().length > 0) {
          return { name, source: 'drop.yaml env' };
        }
      }
    } catch {
      // Unreadable/invalid drop.yaml — nothing declared.
    }
    return null;
  }

  /**
   * The app's object-storage env vars — only while the owner's intent is
   * `attached`. Allocation alone is not enough: a detach writes `detached`
   * BEFORE tearing anything down, and a failed teardown must not keep
   * handing the app a key to a bucket its owner asked to be rid of.
   *
   * Fail-soft, like Redis: an unreadable store or key logs loudly and starts
   * the app without the variables, rather than blocking the start.
   */
  private async objectStorageEnvVars(appName: string): Promise<Record<string, string>> {
    if (!this.objectStorage || this.appServiceIntent(appName, 'object-storage') !== 'attached') {
      return {};
    }
    try {
      return (await this.objectStorage.getEnvVars(appName)) ?? {};
    } catch (err) {
      this.logger.error(
        `Object storage is attached to ${appName} but its credentials could not be read — starting without them`,
        'STORAGE',
        err
      );
      return {};
    }
  }

  /**
   * Boot-time check that every app whose owner attached object storage still
   * has an allocation record. The usual cause of a gap is a restore from a
   * backup taken before the allocation store was part of it: the buckets still
   * exist (and bill) in AWS, but nothing points at them, and the app would
   * quietly start without its variables. Local file read only; fail-soft.
   */
  private async warnOnMissingObjectStorage(): Promise<void> {
    if (!this.objectStorage || !this.appConfigService) return;
    try {
      const allocated = new Set((await this.objectStorage.listAllocations()).map((a) => a.appName));
      for (const config of this.appConfigService.getAllConfigs()) {
        if (config.services?.['object-storage'] === 'attached' && !allocated.has(config.name)) {
          this.logger.warn(
            `'${config.name}' has object storage attached but no allocation on record - it will start without its bucket variables. ` +
              `If this followed a restore from an older backup, its bucket still exists in AWS (look for the DROP-generated 'drop-' IAM users); detach and re-attach to get a new one.`,
            'STORAGE'
          );
        }
      }
    } catch (error) {
      this.logger.warn('Could not check object-storage allocations at boot', 'STORAGE', error);
    }
  }

  /**
   * Whether deleting the app would destroy a bucket (#301). An allocation
   * store that cannot be read is 'unknown', not 'none': the delete route must
   * never treat "I could not look" as "there is nothing to lose".
   */
  private async objectStorageDeleteRisk(appName: string): Promise<'none' | 'bucket' | 'unknown'> {
    if (!this.objectStorage) return 'none';
    try {
      return (await this.objectStorage.getAllocation(appName)) ? 'bucket' : 'none';
    } catch {
      return 'unknown';
    }
  }

  /**
   * Which app an object-storage record must belong to for this app to act on
   * it: owner plus creation stamp, from the app's live state. Undefined when
   * the state is already gone (the delete safety net), in which case the
   * provisioner cannot verify and does not try.
   */
  private incarnationOf(appName: string): { ownerUserId?: string; appCreatedAt?: string } | undefined {
    const state = this.stateManager?.getApp(appName);
    return state ? { ownerUserId: state.userId, appCreatedAt: state.createdAt } : undefined;
  }

  /**
   * The deleted-app half of object storage (#301). Retires the allocation off
   * the app's name FIRST (a synchronous store write, no AWS), then revokes the
   * IAM key; the bucket is drained by the sweep, kicked here and not awaited,
   * so a large bucket never holds the DELETE response open. `keepData` keeps
   * the bucket (the owner's data) but never the name or a live key.
   *
   * Idempotent, and fail-soft: a corrupt allocation store is logged loudly and
   * touches nothing — the incarnation marker still stops the next registrant
   * of the name from inheriting the record.
   */
  private async retireObjectStorageOfDeletedApp(name: string, keepData?: boolean): Promise<void> {
    try {
      const torn = await this.objectStorage?.teardownForDeletedApp(name, { keepData }, this.incarnationOf(name));
      if (torn?.outcome !== 'retired') return;
      if (torn.reason === 'kept') {
        this.logger.warn(
          `Kept the bucket of deleted app '${name}' (keepData) — its key is revoked and it is no longer tied to the name`,
          'STORAGE'
        );
      } else {
        this.logger.info(`Draining the object storage of deleted app '${name}' in the background`, 'STORAGE');
        void this.sweepRetiredObjectStorage();
      }
    } catch (error) {
      this.logger.error(`Object storage of deleted app '${name}' was NOT cleaned up`, 'STORAGE', error);
    }
  }

  /**
   * Retry the teardown of buckets whose app was deleted while AWS refused
   * (#301). Best-effort and quiet unless it did something.
   */
  private sweepRetiredObjectStorage(): Promise<void> {
    // Single-flight: the timer, a delete and a detach can all ask at once, and
    // two sweeps would drain the same bucket twice. A request that arrives
    // mid-sweep earns exactly one more pass, so work added after the running
    // sweep listed its records is not left for fifteen minutes.
    if (this.storageSweep) {
      this.storageSweepAgain = true;
      return this.storageSweep;
    }
    const run = (async () => {
      do {
        this.storageSweepAgain = false;
        await this.runObjectStorageSweep();
      } while (this.storageSweepAgain && this.objectStorage && !this.stopping);
    })().finally(() => {
      this.storageSweep = null;
    });
    this.storageSweep = run;
    return run;
  }

  private async runObjectStorageSweep(): Promise<void> {
    if (!this.objectStorage) return;
    try {
      const { destroyed, failed } = await this.objectStorage.sweepRetired({
        // A live bucket is revoked and drained only for an app whose owner's
        // intent is (still) 'detached' — the sweep is the one actor that
        // deletes data with nobody watching — and only while no attach,
        // detach or delete is holding the app: a re-attach reuses the key
        // before it writes 'attached', and the sweep must not revoke it in
        // that window.
        // It answers with the app's incarnation, so a record that belongs to
        // an EARLIER app of the same name is skipped, never drained for this one.
        // No state at all answers with an empty incarnation, which matches no record.
        stopping: () => this.stopping,
        shouldDrain: (appName) =>
          !this.stopping &&
          !this.isBusy(appName) &&
          this.appServiceIntent(appName, 'object-storage') === 'detached'
            ? (this.incarnationOf(appName) ?? {})
            : false,
      });
      if (destroyed > 0) {
        this.logger.info(`Removed ${destroyed} object-storage bucket(s) left behind by deleted or detached apps`, 'STORAGE');
      }
      if (failed > 0) {
        this.logger.warn(`${failed} object-storage bucket(s) AWS refused to remove — will retry`, 'STORAGE');
      }
    } catch (error) {
      this.logger.warn('Object-storage retry sweep failed', 'STORAGE', error);
    }
  }

  /**
   * Parse drop.yaml and resolve depends_on to get dependency URLs.
   * Returns environment variables to inject based on dependent apps.
   *
   * Resolution is config-based (via appConfigService.getConfig), NOT the
   * running app's runtime port — a dependency need only be REGISTERED, not
   * running, for this to resolve, which removes build-ordering. It also
   * means the URL is browser-reachable (hostname-based) whenever the
   * dependency has a custom domain or the platform serves a real domain
   * suffix, instead of always being a server-local `localhost:<port>` that a
   * browser can never reach.
   */
  private async resolveDependencies(appPath: string, appName: string): Promise<Record<string, string>> {
    const envVars: Record<string, string> = {};

    const dropYaml = await parseDropYaml(appPath);
    if (!dropYaml.success || !dropYaml.config?.depends_on?.length) {
      return envVars;
    }

    for (const dep of dropYaml.config.depends_on) {
      // Shape check only. Whether this name COLLIDES with something DROP
      // already sets is decided in buildStartSpec, positionally, against the
      // env it actually assembled — not here against a list. (A list cannot
      // express it: the protected set includes every owner-set secret.)
      //
      // Deliberately here and not in the parser: rejecting a malformed name at
      // parse time discards the WHOLE manifest (B2's bug), which would break
      // already-deployed entries like `env: API-URL` and fail OPEN on the
      // required-secret gate. Skipping the one entry keeps the rest of the
      // config — and the preflight — intact.
      if (!isValidEnvVarName(dep.env)) {
        this.logger.warn(
          `${appName}: depends_on '${dep.name}' names '${dep.env.slice(0, 40)}', which is not a ` +
            `valid environment variable name (letters, digits, underscore; not starting with a ` +
            `digit; max 64 chars) — skipping this injection`,
          'DEPS'
        );
        continue;
      }

      const baseUrl = this.resolveDependencyUrl(dep.name);
      if (!baseUrl) {
        this.logger.warn(`Dependency ${dep.name} not found or not configured for ${appName}`, 'DEPS');
        continue;
      }

      const url = dep.path ? this.joinDependencyUrlPath(baseUrl, dep.path) : baseUrl;
      envVars[dep.env] = url;
      this.logger.info(`Resolved dependency ${dep.name} -> ${dep.env}=${url}`, 'DEPS');
    }

    return envVars;
  }

  /**
   * Resolve the browser-reachable base URL for a registered dependency app,
   * from its persisted config — never the runtime/state-manager port.
   *
   * Precedence:
   * 1. The dependency's own custom domain (drop.yaml `domains`), if set.
   * 2. The platform's default hostname for the app (`<dep>.<domainSuffix>`),
   *    whenever a real (non-localhost) domain suffix is configured — this is
   *    the same hostname handleConfigureRoute always registers a route for,
   *    regardless of `enableHttps` (which only toggles TLS on that route, so
   *    protocol - not existence - is what depends on it).
   * 3. `http://localhost:<port>` as the pure-local-dev fallback, using the
   *    dependency's *configured* port (source of truth across restarts).
   *
   * Returns undefined when the dependency has no config at all (unknown /
   * not yet registered) or no fallback is resolvable.
   */
  private resolveDependencyUrl(depName: string): string | undefined {
    const depConfig = this.appConfigService?.getConfig(depName);
    if (!depConfig) return undefined;

    const domainSuffix = this.config.domainSuffix || 'localhost';

    const customDomain =
      depConfig.domains && depConfig.domains.length > 0 ? depConfig.domains[0] : undefined;
    if (customDomain) {
      const protocol = this.config.enableHttps && !isLocalhostDomain(customDomain) ? 'https' : 'http';
      return `${protocol}://${customDomain}`;
    }

    if (!isLocalhostDomain(domainSuffix)) {
      const protocol = this.config.enableHttps ? 'https' : 'http';
      return `${protocol}://${depName}.${domainSuffix}`;
    }

    if (depConfig.port) {
      return `http://localhost:${depConfig.port}`;
    }

    return undefined;
  }

  /** Append a drop.yaml dependency `path` to a resolved base URL, normalizing slashes. */
  private joinDependencyUrlPath(baseUrl: string, depPath: string): string {
    const base = baseUrl.replace(/\/+$/, '');
    const suffix = depPath.startsWith('/') ? depPath : `/${depPath}`;
    return `${base}${suffix}`;
  }

  /**
   * Build the env map handed to the builder's child process for a fresh
   * build (handleBuildApp) or a hot-reload rebuild (handleAppUpdate). Shared
   * so the two call sites can't drift.
   *
   * Precedence (later wins): drop.yaml `env` (runtime env, also usable at
   * build time) -> drop.yaml `build_env` (build-only, e.g. Vite `VITE_*`
   * vars a static bundler inlines) -> resolved `depends_on` URLs (highest
   * precedence — a build must always see the current, browser-reachable
   * dependency URL, not a stale build-time default).
   *
   * All values are coerced to strings: drop.yaml allows number/boolean
   * scalars, but a child process env must be `Record<string, string>`.
   */
  private async resolveBuildEnv(appPath: string, appName: string): Promise<Record<string, string>> {
    const dropYaml = await parseDropYaml(appPath);
    const config = dropYaml.success ? dropYaml.config : null;

    const depEnvVars = await this.resolveDependencies(appPath, appName);

    // The commit the clone was made at: the app folder holds no .git any more,
    // so a build that stamps a version needs it from here.
    const gitCommit = this.servedGitCommit(appName);

    return {
      ...this.coerceEnvRecord(config?.env),
      ...this.coerceEnvRecord(config?.build_env),
      ...(gitCommit ? { DROP_GIT_COMMIT: gitCommit } : {}),
      ...depEnvVars,
    };
  }

  /** Coerce drop.yaml's string|number|boolean env scalars to plain strings. */
  private coerceEnvRecord(
    rec?: Record<string, string | number | boolean>
  ): Record<string, string> {
    if (!rec) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(rec)) {
      out[key] = String(value);
    }
    return out;
  }

  /**
   * Generate DROP config file for static apps with dependencies
   */
  private async generateStaticConfig(appPath: string, envVars: Record<string, string>): Promise<void> {
    if (Object.keys(envVars).length === 0) return;

    const configContent = `// DROP-generated configuration
// Auto-generated based on depends_on in drop.yaml
window.DROP_CONFIG = ${JSON.stringify(envVars, null, 2)};
`;

    const configPath = path.join(appPath, 'drop-config.js');
    await fs.writeFile(configPath, configContent);
    this.logger.info(`Generated drop-config.js for static app`, 'DEPS');
  }

  /**
   * Matches path segments 'node_modules', '.git', 'dist', or 'build' anywhere
   * in a path, bounded by path separators (or string start/end) so real
   * prefixes like 'distribution/' aren't accidentally excluded.
   */
  private static readonly MONOREPO_COPY_EXCLUDE_RE = /(^|[\\/])(node_modules|\.git|dist|build)([\\/]|$)/;

  /**
   * Verify a service's source subtree is safe to materialize, immediately
   * before the copy that consumes it.
   *
   * `services.<x>.path` is validated at parse time by the drop.yaml parser's
   * `validateContainedPath`, but that check is purely lexical — it rejects
   * absolute paths and `..` traversal without ever touching the disk, so it
   * cannot see a symlink. `fs.stat` then *follows* symlinks, so a link
   * pointing out of the repo satisfies the "is it a directory?" check too.
   *
   * That matters because `fs.cp` does not dereference — it RECREATES each
   * symlink at the destination. A symlinked `services.<x>.path` makes the
   * child app directory itself a symlink aliasing the target, and a symlink
   * nested inside the subtree is reproduced verbatim inside the child. Either
   * way a static child serves whatever sits on the other end, including
   * another tenant's tree. `git clone` materializes symlinks, so this is
   * tenant-controlled input.
   *
   * Posture matches the upload path, which aborts an entire archive rather
   * than silently dropping a symlink entry (`tar-extract.ts`): refuse the
   * service and name the offending path, rather than materializing a
   * partially-correct tree.
   *
   * Only entries the copy would actually take are inspected — the same
   * exclusions the `fs.cp` filter applies — so a pnpm workspace's
   * `node_modules` link farm is irrelevant, never having been copied.
   */
  private async assertServiceSourceSafe(
    repoPath: string,
    srcDir: string
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    // Realpaths both sides, so a symlinked/junctioned segment can't escape.
    //
    // `isPathWithin` degrades to a LEXICAL resolve if realpath throws, which
    // would silently reduce this to the parse-time check it exists to
    // strengthen. That fallback is unreachable here: the caller has already
    // `fs.stat`ed srcDir, so it exists and every component is traversable —
    // and a symlink cycle throws ELOOP from that stat, skipping the service
    // before this runs. Keep the stat gate ahead of this call.
    if (!(await isPathWithin(repoPath, srcDir))) {
      return {
        ok: false,
        reason: 'it resolves outside the repository (symlinked or otherwise redirected)',
      };
    }

    const findSymlink = async (dir: string): Promise<string | null> => {
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        // Relative to the service root, as the copy tests it: an absolute path
        // would match a `build`/`dist` segment in the repo's own location and
        // make this scan skip everything.
        if (DropPlatform.MONOREPO_COPY_EXCLUDE_RE.test(path.relative(srcDir, full))) continue;
        // readdir(withFileTypes) reports the entry's own type (lstat
        // semantics), so this sees the link itself, not its target — and
        // never follows it, so a link cycle can't spin this walk.
        if (entry.isSymbolicLink()) return full;
        if (entry.isDirectory()) {
          const found = await findSymlink(full);
          if (found) return found;
        }
      }
      return null;
    };

    const symlink = await findSymlink(srcDir);
    if (symlink) {
      return {
        ok: false,
        reason:
          `it contains a symlink ('${path.relative(repoPath, symlink)}'), which the copy would ` +
          `recreate inside the app directory`,
      };
    }

    return { ok: true };
  }

  /**
   * Whether anything at all occupies `p` — deliberately `lstat`, not the
   * `fs.access` of `pathExists`.
   *
   * `access` follows symlinks, so a DANGLING link reports "nothing here" and
   * the collision guard below would delete it. The guard's question is "does
   * this name already belong to something?", and a link occupies the name
   * whether or not its target resolves — the same follow-vs-don't distinction
   * that let a symlinked service path through `fs.stat` above.
   */
  private async entryExists(p: string): Promise<boolean> {
    try {
      await fs.lstat(p);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The drop.yaml expandMonorepo writes into a materialized child. One
   * renderer for both the write and the boot-time "is this copy current"
   * comparison, so the two can never describe different files.
   */
  private renderChildConfig(
    childName: string,
    childType: DropYamlConfig['type'],
    svc: NonNullable<DropYamlConfig['services']>[string],
    group: string,
    serviceNames: Set<string>
  ): DropYamlConfig {
    // Rewrite depends_on so a dependency naming a sibling service resolves
    // to that sibling's real, group-qualified child app name. Dependencies
    // on apps outside this group are left unchanged.
    const dependsOn = svc.depends_on?.map(dep =>
      serviceNames.has(dep.name) ? { ...dep, name: `${group}-${dep.name}` } : dep
    );

    // M3: `route` (services.<svc>.route) is now a top-level allowed key,
    // so it is written into the child drop.yaml and applied by
    // handleConfigureRoute as a same-origin Caddy path prefix (frontend at
    // `/`, backend at `/api`).
    return {
      name: childName,
      type: childType,
      // `!== undefined`, not a truthy check: `database: false` is now an
      // explicit opt-out (see appNeedsDatabase), and a truthy test drops
      // it here — the child would silently fall back to inference and get
      // a database its manifest declined. Same silent-drop class as the
      // historically missing `userId`. The `redis` line below has always
      // used `typeof … === 'boolean'` for exactly this reason.
      ...(svc.database !== undefined ? { database: svc.database } : {}),
      ...(typeof svc.redis === 'boolean' ? { redis: svc.redis } : {}),
      ...(svc.domains && svc.domains.length > 0 ? { domains: svc.domains } : {}),
      ...(svc.env ? { env: svc.env } : {}),
      ...(svc.build_env ? { build_env: svc.build_env } : {}),
      ...(svc.secrets ? { secrets: svc.secrets } : {}),
      ...(svc.healthCheck ? { healthCheck: svc.healthCheck } : {}),
      ...(svc.build ? { build: svc.build } : {}),
      ...(svc.start ? { start: svc.start } : {}),
      ...(svc.route ? { route: svc.route } : {}),
      ...(dependsOn && dependsOn.length > 0 ? { depends_on: dependsOn } : {}),
      // Explicit, so a service's `healthCheck` does not put the child on
      // the zero-downtime default (#298 step 7): children are
      // re-materialized from the group and keep stop/start for now.
      deploy: { strategy: 'in-place' },
    };
  }

  /** Whether `p` exists as a real directory — not a link, not a file. */
  private async isPlainDirectory(p: string): Promise<boolean> {
    return fs.lstat(p).then(
      (st) => st.isDirectory(),
      () => false
    );
  }

  /**
   * Read a materialized child's own drop.yaml, for the two places that
   * compare against it (boot decide, expansion). The folder is tenant-writable
   * under isolation 'none', so: the folder itself must be a plain directory,
   * and the file goes through the tenant-file reader (no links, no FIFOs, size
   * capped). `problem` names why it was refused.
   */
  private async readChildDropYaml(
    dir: string
  ): Promise<{ ok: true; text: string } | { ok: false; problem: string }> {
    if (!(await this.isPlainDirectory(dir))) {
      return { ok: false, problem: 'folder is not a plain directory' };
    }
    const read = await readTenantFile(dir, 'drop.yaml', MAX_CHILD_DROP_YAML_BYTES);
    if (read.kind === 'absent') return { ok: false, problem: 'absent' };
    if (read.kind !== 'ok') return { ok: false, problem: 'refused' };
    return { ok: true, text: read.content.toString('utf-8') };
  }

  /**
   * Expand a monorepo container (a repo whose root drop.yaml declares a
   * `services:` map) into N ordinary top-level DROP apps — one per service.
   *
   * Fork C (docs/plans/2026-07-12-monorepo-multi-service.md, M2): each
   * service's subtree is copied into its own top-level `webapps/<group>-<svc>`
   * folder and onboarded exactly like any other single-app deploy, so the
   * `appName == top-level-folder-name` invariant that the rest of the
   * platform relies on (reconciliation, DELETE, hot-reload) is preserved.
   * The container folder itself (`repoPath`) is never onboarded as an app.
   *
   * Idempotent: safe to re-run on every redeploy of the container (git pull /
   * re-upload re-emits `app:detected`) — each service's folder is fully
   * replaced (remove-then-copy) and its config/state are upserted, not
   * duplicated.
   */
  private async expandMonorepo(
    repoPath: string,
    repoName: string,
    config: DropYamlConfig,
    /** The caller whose redeploy triggered this, for guardrail keying. */
    actor?: DeployActorInfo,
    /** True only for the watcher's ready scan at boot; see bootCurrentChildren. */
    incidentalFirstSight = false
  ): Promise<void | { suspended: AppSuspendedReason; via?: string }> {
    // A suspended `repoName` is a plain app whose tree now looks like a
    // container, and a suspended MEMBER of its group freezes the group (see
    // suspension-policy): expanding either would create, build and start
    // children the suspension never named. Covers every caller (the watcher,
    // reExpandContainer, a redeploy's re-classification and boot). It is
    // REPORTED, not a silent return: a caller that holds an episode must not
    // record the expansion as a success. Checked again at each point below
    // where an await has passed, because a suspension can land mid-expansion.
    let heldGroup: { group: string; trusted: boolean } | null = null;
    const containerStopped = (): { suspended: AppSuspendedReason; via?: string } | null => {
      // Own record first, then (once the group is known) its members and a record
      // that is the group's very NAME. Asked by group because a folder-dropped
      // container is never in state, so the container-keyed rules cannot see it.
      const verdict =
        refusalForApp(repoName) ??
        (heldGroup ? refusalForExpansion(repoName, heldGroup.group, heldGroup.trusted).verdict : null);
      return verdict ? { suspended: verdict.reason, ...(verdict.via !== undefined ? { via: verdict.via } : {}) } : null;
    };
    // Why, for the log: a hold for a config that could not be loaded is not a suspension.
    const why = (stopped: { suspended: AppSuspendedReason; via?: string }, suspension: string): string =>
      stopped.suspended === 'config-unreadable'
        ? `the config of '${stopped.via ?? repoName}' could not be loaded`
        : suspension;
    const stoppedAtEntry = containerStopped();
    if (stoppedAtEntry) {
      this.logger.info(`Not expanding '${repoName}': ${why(stoppedAtEntry, 'app is suspended')}`, 'MONOREPO');
      return stoppedAtEntry;
    }
    const group = (config.group || config.name || repoName).trim();
    const services = config.services ?? {};
    const serviceNames = new Set(Object.keys(services));

    // Whether this container is trusted: the operator's (folder-dropped, so no
    // owner) or owned by an enabled admin. Decided ONCE per expansion, and used
    // by the adoption guard, the case-only checks and the new-child name rule
    // below. Everything else is held to the strict reading of each.
    const ownerId = this.stateManager?.getApp(repoName)?.userId;
    const containerTrusted =
      !ownerId || (await isAdminPrincipalId(ownerId, this.credentialsStorePath()));
    if (!containerTrusted) {
      this.logger.info(
        `Monorepo container '${repoName}' is owned by '${ownerId}', who is not an enabled admin: ` +
          'holding it to the strict name and adoption rules',
        'MONOREPO'
      );
    }

    // PROVENANCE GUARD, ahead of the group tag and every child: a child
    // records the container that materialized it (`groupContainer`), and a
    // group holding a child stamped by ANOTHER container is not this one's to
    // expand. The state-based claimant check below cannot see this case — a
    // folder-dropped container has no state entry and its children are
    // unowned, so a tenant container naming that group read as "free" and its
    // code was synced into the operator's running children. Read from the
    // configs, not the disk, so a deleted container's surviving children still
    // hold the group, and a refused tenant container left on disk cannot lock
    // the stamping container out (only OTHER containers' stamps refuse).
    const stampedByRival = this.appConfigService
      ?.getAllConfigs()
      .find(
        (c) =>
          sameNameIgnoringCase(c.group, group) &&
          c.groupContainer &&
          // The GROUP is compared ignoring case; the CONTAINER exactly: an app
          // `Ops-Mono` is not the `ops-mono` that stamped these children.
          c.groupContainer !== repoName
      );
    if (stampedByRival) {
      this.logger.error(
        `Refusing monorepo group '${group}' for '${repoName}': its child '${stampedByRival.name}' ` +
          `was materialized by container '${stampedByRival.groupContainer}'. Remove that ` +
          "group's children first, or deploy under a different group.",
        'MONOREPO'
      );
      this.warnIfOperatorRefused(
        repoName,
        group,
        stampedByRival.groupContainer as string
      );
      throw new Error(
        `Monorepo group '${group}' belongs to another container; remove that group's children first, or deploy under a different group.`
      );
    }

    // A group that is another container's recorded NAME is not an untrusted
    // container's to use, whatever case it is written in: the group is an
    // identity, and that name is the container's.
    const groupIsContainerName =
      !containerTrusted &&
      this.appConfigService
        ?.getAllConfigs()
        .find(
          (c) =>
            sameNameIgnoringCase(c.groupContainer, group) && !sameNameIgnoringCase(c.group, group)
        );
    if (groupIsContainerName) {
      this.logger.error(
        `Refusing monorepo group '${group}' for '${repoName}': it is the name of container ` +
          `'${groupIsContainerName.groupContainer}', which materialized '${groupIsContainerName.name}'.`,
        'MONOREPO'
      );
      throw new Error(
        `Monorepo group '${group}' is the name of another container; deploy under a different group.`
      );
    }

    // ADOPTION GUARD, for groups that predate the stamp. A container REGISTERED
    // after an unstamped member of its group is adopting something it did not
    // create (a folder-dropped container has no entry, so it is never refused
    // here). That is what a tenant container taking over an unstamped group
    // looks like, and the stamp cannot tell it from the real owner, so one
    // decision for the whole expansion — not per child: a refused child would
    // still be synced into, and a new service it declares would be stamped as
    // its own, locking the operator out. An admin-owned or unowned container is
    // trusted and adopts as before; an admin clears this by re-owning it.
    const adopterState = this.stateManager?.getApp(repoName);
    if (adopterState?.userId && !containerTrusted) {
      // A missing or unparseable timestamp is NaN, and NaN compares false: that
      // fails OPEN (no refusal), deliberately, so an entry without dates cannot
      // wedge a group.
      const adopted = this.appConfigService
        ?.getAllConfigs()
        .find(
          (c) =>
            sameNameIgnoringCase(c.group, group) &&
            !c.groupContainer &&
            c.name !== repoName &&
            !this.stateManager?.getApp(c.name)?.isGroupContainer &&
            Date.parse(this.stateManager?.getApp(c.name)?.createdAt ?? c.createdAt ?? '') <
              Date.parse(adopterState.createdAt)
        );
      if (adopted) {
        this.logger.error(
          `Refusing monorepo group '${group}' for '${repoName}': it was registered after ` +
            `'${adopted.name}', which it did not create, so this is a possible takeover. ` +
            'An admin can re-own the container to clear this.',
          'MONOREPO'
        );
        throw new Error(
          `Monorepo group '${group}' already has apps this container did not create; ` +
            'an admin must review it.'
        );
      }
    }

    // The deploy-from-git path registers the cloned repo itself as an app
    // before detection can know it's a container. That entry must survive —
    // its gitSource is what webhook auto-redeploys match on — but it is not
    // a runnable app: tag it so listings hide it and group teardown finds it
    // (the group can differ from the entry's own name via drop.yaml
    // name:/group:). Runs on every expansion, so a phantom left by an older
    // platform heals on the next redeploy. Folder-dropped containers were
    // never registered and no entry is created for them here.
    // OWNERSHIP GUARD on the group tag itself.
    //
    // `group` comes from the tenant's own drop.yaml and is validated only as a
    // non-empty string, yet it is treated downstream as an IDENTITY: it decides
    // which apps a group teardown destroys, and (Step 11) which OAuth resource
    // an app's MCP endpoint resolves to. A tenant naming another user's app as
    // their group therefore reaches into that user's world — the same root as
    // the deletion defect fixed in 026a712, closed here at the source rather
    // than patched at each consumer.
    //
    // Refuse rather than silently renaming: an operator who wrote `group: x`
    // and got `y` would have no idea why their services are not grouped.
    // A CLAIMANT is someone else's hold on the name — never this container's
    // own group members.
    //
    // The original `a.group === group` matched the children expandMonorepo
    // itself materializes, and since children were never given a userId they
    // read as belonging to a different owner than their own container. So the
    // FIRST expansion succeeded (no children yet) and every one after it threw:
    // a container refused because of its own offspring. On dropkit.sh that left
    // the `ezsign` group un-redeployable for three days, and the guard's own
    // regression test hid it by seeding a child with a userId that production
    // never writes.
    const containerOwner = ownerId;
    // A trusted container compares exactly, so legacy mixed-case setups keep
    // working; an untrusted one is refused on a case-only match as well.
    const sameName = containerTrusted
      ? (x: string | undefined, y: string | undefined): boolean => x !== undefined && x === y
      : sameNameIgnoringCase;
    const groupClaimant = this.stateManager?.getAllApps().find((a) => {
      if (a.name === repoName) return false;
      // An app literally NAMED the group — the attack this guard exists for.
      if (sameName(a.name, group)) return true;
      if (!sameName(a.group, group)) return false;
      // Another CONTAINER for the same group: two tenants racing one name.
      if (a.isGroupContainer) return true;
      // Otherwise a MEMBER — a child of this group. Only a claimant when it is
      // demonstrably someone's; an unowned member is adopted below instead.
      //
      // This clause is NOT purely transitional. A folder-dropped container has
      // no userId of its own, so `containerOwner` is undefined and its children
      // stay unowned permanently — for those groups this is the steady state,
      // not a migration window. Removing it once "everything has a userId"
      // would break every folder-dropped group.
      return a.userId !== undefined;
    });
    // For an untrusted container a member that is not its owner's, and whose config (which
    // would say who made it) could not be loaded, is a rival too. Asked apart: the find
    // above stops at the first claimant.
    const unloadedRival = containerTrusted
      ? undefined
      : this.stateManager
          ?.getAllApps()
          .find(
            (a) =>
              a.name !== repoName &&
              sameName(a.group, group) &&
              a.userId !== containerOwner &&
              hasUnreadableConfig(a.name)
          );
    const rivalClaim = groupClaimant && groupClaimant.userId !== containerOwner ? groupClaimant : unloadedRival;
    if (rivalClaim) {
      this.logger.error(
        `Refusing monorepo group '${group}' for '${repoName}': the name is already held by ` +
          `'${rivalClaim.name}', which belongs to a different owner.`,
        'MONOREPO'
      );
      this.warnIfOperatorRefused(repoName, group, rivalClaim.name);
      throw new Error(
        `Monorepo group '${group}' is already in use by another account. ` +
          'Choose a different `group:` in drop.yaml.'
      );
    }

    // A suspension holding this GROUP. AFTER the provenance, adoption and claimant
    // guards, so a foreign container naming someone else's group is refused by
    // those and never learns (in a tenant-readable episode) that a member of it
    // is suspended; whatever reaches here is this container's own group.
    //
    // A NEW group whose name is a suspension record is a naming conflict (its
    // children would be served on that app's host): refused like a claimed name,
    // with the real cause in the log only. An EXISTING group that later comes to
    // match a record is the owner's own: refused as a suspension, naming it.
    // FIRST HOLDER WINS on the group's host too: a NEW group whose `<group>.<suffix>` another
    // app already serves (through its `domains:`) is refused like a claimed name.
    const hostSuffix = this.config.domainSuffix || 'localhost';
    const expansion = refusalForExpansion(repoName, group, containerTrusted, undefined, {
      suffix: hostSuffix,
      owners: this.appConfigService?.getDomainOwners(hostSuffix),
    });
    const newGroupConflict = expansion.hasMembers
      ? undefined
      : expansion.verdict
        ? expansion.verdict.reason === 'config-unreadable'
          ? `the app of that name ('${expansion.verdict.via}') has a config that could not be loaded`
          : `the name is a suspension record (${expansion.verdict.via})`
        : expansion.hostOwner !== undefined
          ? `its host is already held by '${expansion.hostOwner}'`
          : undefined;
    if (newGroupConflict) {
      this.logger.error(`Refusing monorepo group '${group}' for '${repoName}': ${newGroupConflict}.`, 'MONOREPO');
      throw new Error(
        `Monorepo group '${group}' is already in use by another account. ` +
          'Choose a different `group:` in drop.yaml.'
      );
    }
    // A member's record freezes the group (a renamed service must not escape it).
    heldGroup = { group, trusted: containerTrusted };
    const stoppedByGroup = containerStopped();
    if (stoppedByGroup) {
      const held = why(stoppedByGroup, `the suspension of '${stoppedByGroup.via ?? repoName}'`);
      this.logger.info(`Not expanding '${repoName}': group '${group}' is held: ${held}`, 'MONOREPO');
      return stoppedByGroup;
    }

    // Synchronously before the write: the awaits above can outlive a suspension,
    // and this tags the plain app as a container.
    // The trust decision above can be stale by now (the owner may have been demoted
    // or disabled during the awaits): ask once more, right before it is persisted.
    const ownerNow = this.stateManager?.getApp(repoName)?.userId;
    const trustedNow = containerTrusted && (!ownerNow || (await isAdminPrincipalId(ownerNow, this.credentialsStorePath())));
    if (trustedNow !== containerTrusted) {
      this.logger.warn(
        `Not expanding '${repoName}': its owner's standing changed during the expansion, so the trust decision it ` +
          'was run under no longer holds; the next deploy decides afresh',
        'MONOREPO'
      );
      return;
    }
    const stoppedBeforeTag = containerStopped();
    if (stoppedBeforeTag) {
      const reason = why(stoppedBeforeTag, 'app was suspended during the expansion');
      this.logger.info(`Not expanding '${repoName}': ${reason}`, 'MONOREPO');
      return stoppedBeforeTag;
    }
    if (this.stateManager?.hasApp(repoName)) {
      await this.stateManager.updateApp(repoName, { group, isGroupContainer: true, groupTrusted: trustedNow });
    }

    if (serviceNames.size > this.config.maxConcurrentBuilds) {
      this.logger.warn(
        `Monorepo group '${group}' declares ${serviceNames.size} services, which exceeds ` +
          `maxConcurrentBuilds (${this.config.maxConcurrentBuilds}); services beyond the cap ` +
          `will be deferred by the build queue ("Build queue full") rather than built immediately`,
        'MONOREPO'
      );
    }

    for (const [svcName, svc] of Object.entries(services)) {
      try {
        const childName = `${group}-${svcName}`;
        if (!/^[a-zA-Z0-9_-]+$/.test(childName)) {
          this.logger.warn(
            `Skipping service '${svcName}' in monorepo group '${group}': derived app name ` +
              `'${childName}' contains characters outside [a-zA-Z0-9_-]`,
            'MONOREPO'
          );
          continue;
        }

        const childPath = path.join(this.config.appsDirectory, childName);

        // Collision guard: refuse to clobber a standalone app (or an app from
        // a different group) that already owns this name. Allow refresh when
        // the existing config already belongs to this same group (redeploy).
        //
        // Looked up ignoring case, so `EZS-web` meets `ezs-web`: the two are one
        // hostname. A match that differs from `childName` in case is somebody
        // else's app, never a refresh.
        // A trusted container skips the case-only reading (see `sameName` above).
        const existing =
          this.appConfigService?.getConfig(childName) ??
          (containerTrusted
            ? undefined
            : this.appConfigService?.getAllConfigs().find((c) => sameNameIgnoringCase(c.name, childName)));
        const caseVariantInState =
          !containerTrusted &&
          this.stateManager
            ?.getAllApps()
            .some((a) => a.name !== childName && sameNameIgnoringCase(a.name, childName));
        if (
          caseVariantInState ||
          (existing &&
            ((existing.name !== undefined && existing.name !== childName) || !sameName(existing.group, group)))
        ) {
          this.logger.warn(
            `Skipping service '${svcName}': app '${childName}' already exists and does not ` +
              `belong to monorepo group '${group}'`,
            'MONOREPO'
          );
          continue;
        }

        // ...and fail CLOSED when nothing vouches for the name but a directory
        // is already sitting there. Materialization below wipes childPath, so
        // "no config" must not read as "free to delete": a folder owns its name
        // from the moment it exists on disk, but only acquires an AppConfig once
        // the `app:detected` handler has run. `existing === undefined` therefore
        // also covers a real app mid-onboarding, one whose detection failed, and
        // an earlier expansion that crashed between the copy and the config
        // write — none of them ours to remove. A legitimate re-expansion is
        // unaffected: it matched the `existing` branch above.
        //
        // If `appConfigService` were unset, `existing` is always undefined and
        // this refuses every child whose folder exists. That is the safe
        // direction, and unreachable in practice: `initializeServices` assigns
        // it unconditionally, and both callers are event handlers that only
        // fire once the watcher is running.
        if (!existing && (await this.entryExists(childPath))) {
          this.logger.warn(
            refusalForApp(childName)?.reason === 'config-unreadable'
              ? `Skipping service '${svcName}': the config of '${childName}' could not be loaded ` +
                  `(data/appconf/webapps); ${unreadableRemedy(childName)}. Keep the folder.`
              : `Skipping service '${svcName}': '${childPath}' already exists on disk with no app ` +
                  `config to vouch for it; refusing to delete it. Remove it manually if it is stale.`,
            'MONOREPO'
          );
          continue;
        }
        // A NEW child is subject to the same name rules as any new app: it may
        // not take a name another app, another group, or a RECORDED CONTAINER
        // already holds. Otherwise a container could mint, as a child, the name
        // of a deleted container whose surviving children are still stamped, and
        // then expand as that container. Applies to EVERY container, trusted or
        // not: the trust relaxation above is only for refreshing an EXISTING
        // child by its exact name, and a name that matches another ignoring case
        // is the same hostname to Caddy, where duplicate site blocks can wedge
        // the reload box-wide (a case-sensitive filesystem would not stop it).
        // "Existing" means an exact config or state entry. With no config
        // service the recorded names cannot be read, and isNameTaken fails closed.
        if (
          !existing &&
          !this.stateManager?.getApp(childName) &&
          isNameTaken(childName, {
            stateManager: this.stateManager as AppStateManager,
            appConfigService: this.appConfigService ?? undefined,
            ownGroup: group,
          })
        ) {
          this.logger.warn(
            `Skipping service '${svcName}': the name '${childName}' is already held by another ` +
              'app, group or container',
            'MONOREPO'
          );
          continue;
        }
        // Record the claim on an EXISTING child now, past the guards but ahead
        // of every skip below (stopped, missing or unsafe source, fingerprint
        // clear): the stamp is the claim, not the build, and a child that is
        // skipped this round must not stay claimable. A child with another
        // container's stamp cannot reach here — it makes the group-level check
        // throw. A NEW child is stamped by its single config write further down.
        // Also runs for a boot-current child, so legacy children are stamped on
        // the first boot after upgrading without a rebuild.
        if (this.appConfigService && existing && existing.groupContainer !== repoName) {
          await this.stampGroupChild(childName, repoName);
        }
        // Past the collision/ownership guards: consume this child's boot
        // verdict now, so it is read at most once (see bootCurrentChildren).
        const bootCurrent = this.bootCurrentChildren.delete(childName);

        const srcDir = path.join(repoPath, svc.path);
        try {
          const st = await fs.stat(srcDir);
          if (!st.isDirectory()) {
            this.logger.warn(
              `Skipping service '${svcName}': '${svc.path}' in '${repoName}' is not a directory`,
              'MONOREPO'
            );
            continue;
          }
        } catch {
          this.logger.warn(
            `Skipping service '${svcName}': path '${svc.path}' does not exist in '${repoName}'`,
            'MONOREPO'
          );
          continue;
        }

        // Symlink containment — the parse-time check is lexical and the stat
        // above follows links, so neither can see one. Resolved here, against
        // the tree that is about to be copied.
        const safety = await this.assertServiceSourceSafe(repoPath, srcDir);
        if (!safety.ok) {
          this.logger.warn(
            `Skipping service '${svcName}': path '${svc.path}' in '${repoName}' rejected — ` +
              `${safety.reason}`,
            'MONOREPO'
          );
          continue;
        }

        // The child folder must be a real directory when it exists. The sync,
        // the drop.yaml write and every read below go THROUGH childPath, so a
        // link there (a tenant can create one under isolation 'none') would
        // redirect them to wherever it points. Nothing there yet is fine: a
        // first-ever child is created below.
        if ((await this.entryExists(childPath)) && !(await this.isPlainDirectory(childPath))) {
          this.logger.warn(
            `Skipping service '${svcName}': '${childPath}' is not a plain directory (a link or ` +
              `a file); refusing to write through it`,
            'MONOREPO'
          );
          continue;
        }

        // A user-stopped child is skipped BEFORE anything is written. Both
        // downstream paths refuse to build one (`handleAppUpdate:4439`,
        // `buildSub`), but they refuse AFTER the copy would have landed —
        // which would leave a stopped child holding new, unbuilt source for
        // the next `drop start` to serve.
        const childState = this.stateManager?.getApp(childName);
        if (childState?.status === 'stopped') {
          this.logger.info(
            `Skipping service '${svcName}': '${childName}' was stopped by the user`,
            'MONOREPO'
          );
          continue;
        }
        // Same, for a suspended child: nothing is copied over it, so a lifted
        // suspension does not leave new, unbuilt source behind.
        const stoppedBeforeCopy = containerStopped();
        if (stoppedBeforeCopy) {
          const reason = why(stoppedBeforeCopy, 'app was suspended during the expansion');
          this.logger.info(`Not expanding '${repoName}': ${reason}`, 'MONOREPO');
          return stoppedBeforeCopy;
        }
        const childRefused = suspendedUpdateRefusal(childName);
        if (childRefused) {
          this.logger.info(
            `Skipping service '${svcName}': '${childName}' is refused (${childRefused.suspension})`,
            'MONOREPO'
          );
          continue;
        }

        // Suppress the watcher's own onboarding of the folder we're about to
        // write — we onboard it ourselves below, same as the interception
        // above does for the container.
        this.watcher?.markAppKnown(childName);

        // Tree half of the child's fingerprint, taken BEFORE the sync (a
        // source edited mid-copy must read as changed next time, not as
        // recorded). Placed after every guard above, so a refused child is
        // never fingerprinted or skipped. The walk uses the copy's own
        // exclusion (not boot reconcile's ignore list): `vendor/`, `.next/`
        // and the like are copied, so they count. Any failure to compute it
        // means "differs" — never a false "current". Only taken when its
        // result can be used: to record after a rebuild (autoBuild), or to
        // compare for a boot skip.
        let treeHash: string | undefined;
        if (
          childState !== undefined &&
          (this.config.autoBuild ||
            (incidentalFirstSight && bootCurrent && existing?.groupSourceHash !== undefined))
        ) {
          try {
            treeHash = (
              await this.computeSourceMtimeMs(srcDir, (_name, relative) =>
                DropPlatform.MONOREPO_COPY_EXCLUDE_RE.test(relative)
              )
            ).hash;
          } catch (scanError) {
            this.logger.warn(
              `Cannot fingerprint '${childName}' (${
                scanError instanceof Error ? scanError.message : String(scanError)
              }); it will be re-copied and rebuilt every time until the service tree is smaller`,
              'MONOREPO'
            );
          }
        }

        // The boot skip itself (rule: see bootCurrentChildren). The fingerprint
        // covers the rendered child drop.yaml, so a generator change after an
        // upgrade or an edited root drop.yaml reads as changed.
        let childCurrent = false;
        if (
          incidentalFirstSight &&
          bootCurrent &&
          childState !== undefined &&
          treeHash !== undefined &&
          existing?.groupSourceHash !== undefined
        ) {
          const rendered = yaml.stringify(
            this.renderChildConfig(
              childName,
              (svc.type ?? existing.type ?? 'static') as DropYamlConfig['type'],
              svc,
              group,
              serviceNames
            )
          );
          const onDisk = await this.readChildDropYaml(childPath);
          childCurrent =
            onDisk.ok &&
            onDisk.text === rendered &&
            groupSourceFingerprint(repoName, svc.path, rendered, treeHash) ===
              existing.groupSourceHash;
        }
        if (childCurrent) {
          this.logger.info(`Boot: '${childName}' is current — not re-expanded`, 'MONOREPO');
        } else if (existing?.groupSourceHash !== undefined && this.appConfigService) {
          // About to rewrite the child: whatever was recorded describes a copy
          // that is no longer there, and must not survive a sync or build that
          // fails. Re-recorded below only once the rebuilt child is running.
          // If the clear itself fails the child is left entirely alone this
          // round: rewriting it while its old fingerprint stands would let a
          // failed rebuild be called current by the next boot.
          try {
            await this.appConfigService.upsertSystemConfig(childName, {
              groupSourceHash: undefined,
            });
          } catch (clearError) {
            this.logger.warn(
              `Could not clear the source fingerprint for '${childName}'; leaving it untouched` +
                (incidentalFirstSight
                  ? ''
                  : ` — this redeploy did NOT update or rebuild '${childName}'`),
              'MONOREPO',
              clearError
            );
            continue;
          }
        }

        // Materialize IN PLACE (idempotent). This used to be
        // `fs.rm(childPath)` + `fs.cp`, which deleted a RUNNING child's whole
        // tree — build output and installed dependencies included — and left
        // its document root empty for the entire install + build. A docker
        // static child's nginx returned 500 throughout, and any early return
        // in the build path made that permanent (DROP-122).
        //
        // syncTree lands the source over the child, prunes what the source no
        // longer has, and keeps `node_modules` — so nothing is reinstalled
        // from scratch and no window exists where the tree is simply gone.
        //
        // `exclude` and `preserve` do different jobs here, deliberately:
        // `dist`/`build` are excluded from the source AND not preserved, so
        // the prune deletes the child's stale output. That is what forces a
        // rebuild — `StaticBuildStrategy.preBuild` treats a surviving
        // `dist/index.html` as "already built" and skips the build entirely,
        // which is the trap that got v2 of this change rejected.
        //
        // The child is busy (`materializing`) while its files are written, so the
        // watcher cannot start a build on a half-copied tree (a pause of more than
        // the debounce, e.g. one large file, is enough). Released before this
        // expansion's own dispatch below, which would otherwise be refused. A build
        // container already running on the child (docker isolation) is writing it
        // too: skip the child rather than write beside it.
        if (!childCurrent) {
          // Nothing awaited between this check and the add, so no claim can slip in
          // between. Before the add: isBusy includes the marker itself.
          if (this.isBusy(childName)) {
            this.logger.warn(
              `Skipping service '${svcName}': '${childName}' is busy (a deploy, rollback or upload holds it)`,
              'MONOREPO'
            );
            continue;
          }
          this.materializing.add(childName);
          try {
            if (await this.hasLiveBuildContainer(childName)) {
              this.logger.warn(
                `Skipping service '${svcName}': '${childName}' still has a build running`,
                'MONOREPO'
              );
              continue;
            }
            await syncTree(srcDir, childPath, {
              exclude: DropPlatform.MONOREPO_COPY_EXCLUDE_RE,
              preserve: DEFAULT_PRESERVE,
            });
          } finally {
            // Released here, not at the end: isBusy refusals in handleBuildApp and the drain cover the rest.
            this.materializing.delete(childName);
          }
        }

        // Resolve type: honor an explicit override, else detect from the
        // freshly copied subtree (the real source — the generated child
        // drop.yaml written below doesn't exist yet at detection time). If
        // the source subtree itself carries its own drop.yaml, it was copied
        // above and gets overwritten by the generated one next.
        let childType = svc.type;
        // A current child was not copied, so there is no fresh subtree to
        // detect from; keep the type it was last deployed with.
        if (!childType && childCurrent) childType = existing?.type;
        if (!childType && this.detector) {
          const det = await this.detector.detect(childPath, { silent: true });
          childType = det.type;
        }
        childType = childType || 'static';

        const childYaml = yaml.stringify(
          this.renderChildConfig(
            childName,
            childType as DropYamlConfig['type'],
            svc,
            group,
            serviceNames
          )
        );
        // What a boot may later compare against: recorded only after this
        // child has been rebuilt and is running again (see below).
        const groupSourceHash =
          treeHash !== undefined
            ? groupSourceFingerprint(repoName, svc.path, childYaml, treeHash)
            : undefined;
        if (!childCurrent) {
          await fs.writeFile(path.join(childPath, 'drop.yaml'), childYaml);
        }

        // Same narrowing cast the normal onboarding path (detectedSub) and
        // handleBuildApp already use: the detector's AppType is wider than
        // the stored config/state runtime union.
        const narrowedType = childType as 'nodejs' | 'python' | 'go' | 'static' | 'docker' | 'unknown';

        if (this.appConfigService) {
          // Typed so a system- or restricted-tier field cannot be added here: this
          // object goes to upsertConfig for an existing child.
          const childConfig: Partial<Omit<AppConfig, SystemConfigField | RestrictedConfigField>> = {
            type: narrowedType,
            path: childPath,
            hostname: `${childName}.localhost`,
            group,
          };
          if (existing) {
            await this.appConfigService.upsertConfig(childName, childConfig);
          } else {
            // A NEW child: the claim and the config land in ONE write, so there
            // is no window in which the config exists unclaimed.
            await this.appConfigService.upsertSystemConfig(childName, {
              ...childConfig,
              groupContainer: repoName,
            });
          }
        }
        // An EXISTING child is UPDATED, never re-registered.
        //
        // `registerApp` forces `status` back to 'pending' for anything not
        // already 'stopped' (state-manager.ts:265). That is correct for a
        // fresh deploy and fatal for a running child: `handleAppUpdate` reads
        // `wasRunning` from this status, and with it false BOTH halves of its
        // transaction invert — on success the stop is skipped and
        // `ProcessManager.start` early-returns on an already-online process
        // (new build on disk, old code still serving, deploy reported green);
        // on failure the child is marked 'errored' while its old process is
        // still alive. This inversion is precisely what got v2 rejected.
        // Children inherit the CONTAINER'S OWNER. Without this they were
        // written with no userId at all, which (a) made the ownership guard
        // above refuse the container on its own children, and (b) left group
        // apps invisible to their own non-admin owner, since listings filter by
        // userId. Safe to set unconditionally: the guard has already refused
        // any member owned by someone other than `containerOwner`, so by here a
        // member is either unowned or already ours.
        if (this.stateManager) {
          if (childState) {
            await this.stateManager.updateApp(childName, {
              type: narrowedType,
              path: childPath,
              group,
              ...(containerOwner ? { userId: containerOwner } : {}),
            });
          } else {
            await this.stateManager.registerApp(childName, childPath, narrowedType);
            await this.stateManager.updateApp(childName, {
              group,
              ...(containerOwner ? { userId: containerOwner } : {}),
            });
          }
        }

        // Sequential await: gives declared-order onboarding for the common
        // small-N case and stays under maxConcurrentBuilds without needing a
        // further file change to retrigger queued services (a single drop
        // produces none). If a service is deferred by the "Build queue full"
        // guard in handleBuildApp, it is not silently lost — the warning above
        // flags oversized groups — but a NEW child deferred there is re-queued
        // by drainPendingBuilds. An EXISTING child goes through handleAppUpdate,
        // whose build waits for a builder slot instead of being refused.
        // A current child (boot skip above) is already running its build.
        if (this.config.autoBuild && !childCurrent) {
          // Children inherit the container's actor. Left undefined they would
          // each key as automation on their OWN name, so a loop that varies
          // service names would accumulate nowhere.
          //
          // An EXISTING child goes through the update transaction every other
          // app on this platform already gets: build in place while the old
          // process keeps serving, stop only after the build succeeds, restart
          // on the same port, and restore 'running' if it fails. A FIRST-EVER
          // child has nothing to keep serving, so it takes the ordinary fresh
          // deploy path.
          //
          // The child is deliberately NOT added to `appsInProgress`: that set
          // holds the CONTAINER for the duration of the expansion, and adding
          // the child would make handleAppUpdate's own in-progress guard
          // (:4320) drop it — silently skipping the build on 100% of
          // expansions. All three critics found that independently in v1.
          // Re-read rather than reuse `childState`: that was captured before
          // the copy, and the copy is real I/O. `appsInProgress` holds the
          // CONTAINER, which does not stop a `drop stop` on the child, so the
          // child can be stopped mid-expansion. Routing a now-stopped child to
          // handleAppUpdate would have it refuse at :4439 — after the source
          // had landed — reproducing the "new source, never built" state the
          // pre-copy check above exists to prevent.
          //
          // The two reads answer different questions and are not
          // interchangeable: `childState` (pre-copy) is "did this child exist
          // before this expansion?", which decides the routing — re-reading
          // for that would always say yes, because the registration above has
          // since run. `stateNow` is only "has it been stopped since?".
          const stateNow = this.stateManager?.getApp(childName);
          if (stateNow?.status === 'stopped') {
            this.logger.info(
              `Not building service '${svcName}': '${childName}' was stopped during expansion`,
              'MONOREPO'
            );
          } else if (containerStopped()) {
            // The container itself was suspended after this child was copied: no
            // build for it or any later child (the caller is told, below).
            this.logger.info(
              `Not building service '${svcName}': '${repoName}' was suspended during expansion`,
              'MONOREPO'
            );
            return containerStopped()!;
          } else if (suspendedUpdateRefusal(childName)) {
            this.logger.info(
              `Not building service '${svcName}': '${childName}' was suspended during expansion`,
              'MONOREPO'
            );
          } else if (childState) {
            const rebuilt = await this.handleAppUpdate(
              childName,
              childPath,
              'monorepo re-expansion',
              true,
              actor
            );
            // Record only for a child whose new build is serving (handleAppUpdate's
            // return; the status check is a second opinion). A first-ever child
            // is recorded by the next boot's rebuild. A failure to record just
            // costs one more rebuild.
            const after = this.stateManager?.getApp(childName);
            if (
              groupSourceHash !== undefined &&
              rebuilt &&
              after?.status === 'running' &&
              !after.error
            ) {
              try {
                await this.appConfigService?.upsertSystemConfig(childName, { groupSourceHash });
              } catch (recordError) {
                this.logger.warn(
                  `Could not record the source fingerprint for '${childName}'`,
                  'MONOREPO',
                  recordError
                );
              }
            }
          } else {
            await this.handleBuildApp(childPath, childName, childType, actor);
          }
        }
      } catch (error) {
        this.logger.error(
          `Failed to expand service '${svcName}' in monorepo group '${group}': ` +
            `${error instanceof Error ? error.message : String(error)}`,
          'MONOREPO'
        );
      }
    }
  }

  /**
   * Handles `app:detected`: onboards a newly-seen app (or a monorepo
   * container) — persists its config/state and kicks off the initial build.
   * Extracted from the `setupEventHandlers` subscription (a pure move, same
   * behavior) so it can be exercised directly in tests without racing the
   * real fs I/O inside `parseDropYaml` through the event bus's fire-and-forget
   * dispatch.
   */
  /**
   * Whether an app is a MATERIALIZED MONOREPO CHILD — a folder expandMonorepo
   * copied out of a container's `services:` map, as opposed to a standalone
   * app or the container itself.
   *
   * The discriminator is deliberate: expandMonorepo tags the container with
   * `isGroupContainer: true` and tags each child with only `group`, so
   * "grouped but not a container" is exactly the set whose lifecycle belongs
   * to someone else. Both stores are consulted because the config file is the
   * source of truth across restarts while state carries `isGroupContainer`.
   *
   * A standalone app is unaffected even if its own drop.yaml declares
   * `group:` — nothing copies that into its AppConfig; only expandMonorepo
   * writes the field.
   */
  private isGroupedChild(appName: string): boolean {
    const config = this.appConfigService?.getConfig(appName);
    const state = this.stateManager?.getApp(appName);
    if (state?.isGroupContainer) return false;
    return Boolean(config?.group || state?.group);
  }

  private async handleAppDetected(payload: AppDetectedPayload): Promise<void> {
    // Skip apps currently being cloned
    if (this.gitDeployService?.isCloning(payload.name)) return;
    // Skip apps currently being uploaded (PRD-039) — same rationale as the
    // isCloning guard above: don't let the watcher onboard mid-upload.
    if (this.uploadDeployService?.isUploading(payload.name)) return;
    // A folder-dropped app is admitted without any create-path check: a name that
    // maps onto a platform container (`redis`, `build-*`) or is DROP's own service name
    // is never registered.
    if (isReservedName(payload.name)) {
      this.logger.warn(
        `Not onboarding '${payload.name}': the name is reserved for the platform`,
        'DEPLOY'
      );
      return;
    }

    // An app whose config could not be loaded is not onboarded: that would give it
    // a fresh config and serve it without its rules. It is registered only if
    // nothing lists it yet, so that it can be seen and deleted. Ahead of the
    // drop.yaml read, so a container is not expanded either.
    if (hasUnreadableConfig(payload.name)) {
      this.watcher?.markAppKnown(payload.name);
      this.logger.warn(
        `Not deploying '${payload.name}': its config could not be loaded (data/appconf/webapps). ` +
          `To fix it, ${unreadableRemedy(payload.name)}.`,
        'CONFIG'
      );
      if (this.stateManager && !this.stateManager.getApp(payload.name)) {
        const type = (payload.type || 'unknown') as AppConfig['type'];
        await this.stateManager.registerApp(payload.name, payload.path, type);
      }
      await this.markConfigUnreadable(payload.name);
      return;
    }

    // Decided BEFORE the drop.yaml is read, so a container-shaped tree under a
    // suspended name is not intercepted and expanded into children either.
    const suspendedHere = suspendedUpdateRefusal(payload.name) !== null;

    // Monorepo interception (M2): a root drop.yaml with a `services:` map
    // describes a group container, never a single app. Materialize each
    // declared service as its own top-level sibling app and skip the
    // normal single-app onboarding below for the container folder itself.
    const rootYaml = await parseDropYaml(payload.path);
    if (!suspendedHere && isMonorepoContainer(rootYaml)) {
      this.watcher?.markAppKnown(payload.name);
      // Hold the container name in appsInProgress for the duration of the
      // expansion: the DELETE route's in-progress guard keys off it (a
      // teardown must not interleave with the fs.rm/fs.cp of child folders)
      // and a concurrent app:update for the container drops re-entrantly.
      // finally-guaranteed release — a stuck entry would wedge the app.
      if (this.isBusy(payload.name)) {
        this.logger.info(
          `Not expanding container '${payload.name}': a deploy is already in progress for it`,
          'MONOREPO'
        );
        return;
      }
      // Expansion fs.rm/fs.cp's every child's folder: not under one that is
      // being rebuilt or redeployed.
      if (this.isGroupBusy(payload.name)) {
        this.logger.info(
          `Not expanding container '${payload.name}': a service of its group is busy`,
          'MONOREPO'
        );
        return;
      }
      this.appsInProgress.add(payload.name);
      try {
        // Incidental first sight only: see bootCurrentChildren.
        await this.expandMonorepo(
          payload.path,
          payload.name,
          rootYaml.config,
          payload,
          payload.origin === 'watcher' && payload.initialScan === true
        );
      } finally {
        this.appsInProgress.delete(payload.name);
      }
      return;
    }

    // A materialized monorepo CHILD must never be onboarded independently —
    // its fate is entirely the container's, which re-copies and rebuilds every
    // child as one atomic fs.rm+fs.cp+build (expandMonorepo). Without this the
    // watcher's boot scan onboards `<group>-<service>` folders as ordinary
    // apps: each publishes its own app:detected and starts building, and the
    // container's expansion then lands fs.rm/fs.cp underneath — leaving a
    // static child pointed at a build output that no longer exists (nginx
    // 500s with a `try_files` redirect cycle, which is how this was found).
    //
    // boot-reconcile already refuses grouped apps for exactly this reason, but
    // DROP_BOOT_RECONCILE defaults to 'off', so that guard does not run on a
    // default box and this path was the one that actually executed.
    //
    // Safe against the container's own build path: expandMonorepo calls
    // handleBuildApp DIRECTLY and never publishes app:detected for a child, so
    // nothing here blocks a legitimate group build.
    // Gated on ORIGIN, not just identity. Only a watcher-fabricated detection
    // is refused: an API-originated one is someone deliberately asking for this
    // app. migrate-runtime is the sharp case — it STOPS the app and then
    // publishes app:detected to bring it back, so swallowing that event would
    // leave a migrated child down permanently with nothing but a log line.
    // The watcher already added the child to knownApps before publishing
    // (watcher.ts), so there is nothing to mark here.
    if (payload.origin === 'watcher' && this.isGroupedChild(payload.name)) {
      // info, not debug: if the container later fails to expand (a bad
      // drop.yaml, an ownership refusal), this line is the only trace that
      // something is deliberately declining to build the child.
      this.logger.info(
        `Skipping watcher onboarding of grouped child '${payload.name}' — its monorepo container owns rebuilds`,
        'MONOREPO'
      );
      return;
    }

    // Tell the watcher this app is known regardless of who published the
    // detection (git deploy publishes deterministically after a clone) —
    // otherwise the watcher's own debounced flush would emit a duplicate
    // app:detected for the same app a few seconds later. After the
    // isCloning guard on purpose: only mark what we actually onboard.
    this.watcher?.markAppKnown(payload.name);

    const appType = (payload.type || 'unknown') as 'nodejs' | 'python' | 'go' | 'static' | 'docker' | 'unknown';

    // Create or update app config file (source of truth)
    if (this.appConfigService) {
      await this.appConfigService.upsertConfig(payload.name, {
        type: appType,
        path: payload.path,
        hostname: `${payload.name}.localhost`,
      });
    }

    // Register in state manager
    if (this.stateManager) {
      await this.stateManager.registerApp(payload.name, payload.path, appType);
    }

    // Build the app if auto-build is enabled (skip if user stopped it)
    const currentApp = this.stateManager?.getApp(payload.name);
    // A suspended app is neither built nor marked errored (that would overwrite its 'stopped').
    if (suspendedHere) {
      this.logger.info(`Not building ${payload.name} - app is suspended`, 'BUILD');
    } else if (this.config.autoBuild && payload.type !== 'unknown' && currentApp?.status !== 'stopped') {
      await this.handleBuildApp(payload.path, payload.name, payload.type as string, payload);
    } else if (payload.type === 'unknown' && currentApp?.status !== 'stopped') {
      // Detection couldn't resolve a type: the build guard above never fires
      // for 'unknown', which used to leave the app registered at `pending`
      // forever with no logs explaining why. Fail loudly instead — a later
      // file change re-detects (handleAppUpdate only skips `stopped` apps),
      // so adding a drop.yaml/Procfile/manifest recovers the app automatically.
      const detectError = new Error(
        'Could not detect application type — add a drop.yaml, Procfile, or a recognized manifest ' +
          '(requirements.txt, package.json, go.mod, Dockerfile, index.html)'
      );
      await this.stateManager?.setAppStatus(payload.name, 'errored', {
        error: detectError.message,
      });
      // No build ever starts on this path, so without an episode an MCP deploy
      // of an undetectable folder waits out its full budget and reports "still
      // building" rather than this error.
      // It still gets its own deploy id: the episode is a real terminal
      // outcome for a real deploy attempt, and one the caller must be able to
      // name like any other.
      this.failDeployEpisode(payload.name, detectError, crypto.randomUUID());
    }
  }

  private async handleBuildApp(
    appPath: string,
    appName: string,
    _appType: string,
    actor?: DeployActorInfo
  ): Promise<void> {
    if (!this.builder || !this.detector) return;

    // THE build choke point for a suspended app: a build runs tenant code, so
    // it is refused before 'building' is written, before the deferral queue and
    // before any guardrail key is taken.
    if (suspendedUpdateRefusal(appName)) {
      this.logger.info(`Not building ${appName} - app is suspended`, 'BUILD');
      return;
    }

    // A git deploy is writing this folder. Building now would read a half-
    // written tree (and let a build container write beside the land), so the
    // build is deferred and retried, never dropped. An upload writing the folder
    // is the same: it clears its mark before publishing, and the drain retries.
    if (
      this.gitReserved.has(appName) ||
      this.materializing.has(appName) ||
      this.gitDeployService?.isCloning(appName) ||
      this.uploadDeployService?.isUploading(appName)
    ) {
      this.logger.debug(`Deferring ${appName} - a git deploy is landing its files`, 'BUILD');
      this.pendingBuilds.set(appName, { appPath, appType: _appType, actor });
      this.scheduleBuildDrain();
      return;
    }

    // Skip if already processing this app
    if (this.appsInProgress.has(appName)) {
      this.logger.debug(`Skipping ${appName} - already in progress`, 'BUILD');
      return;
    }

    // GUARDRAIL, gated HERE and not at the tool boundaries (SEC-15). This is
    // the single choke point every deploy path traverses — watcher, webhook,
    // git, upload, MCP. A tool-boundary gate would leave webhook- and
    // watcher-driven redeploy loops completely unthrottled, and a stolen
    // webhook secret buys an unmetered build loop, builds being the most
    // expensive thing on the box.
    //
    // Automation gets its own key rather than being treated as an anonymous
    // caller, so a looping watcher cannot consume the quota of the human who
    // happens to own the app.
    const existing = this.stateManager?.getApp(appName);
    const guardKeys = this.guardrailKeys(appName, !existing, actor ?? {});
    const verdict = this.checkGuardrails(guardKeys);
    if (!verdict.allowed) {
      const reason =
        `Too many failed deploys (${verdict.failures}). ` +
        `Retry in ${verdict.retryAfterSeconds}s.`;
      this.logger.warn(`Deploy of ${appName} refused by guardrail: ${reason}`, 'BUILD');
      // See the matching release in handleAppUpdate: a stale key would turn
      // this refusal into a counted failure against the window that refused it.
      this.releaseGuardrailKeys(appName);
      // Reported as a normal deploy failure so a caller polling for an outcome
      // gets an answer instead of waiting out its budget — the same reason
      // failDeployEpisode exists.
      this.failDeployEpisode(appName, new Error(reason), crypto.randomUUID(), 'GUARDRAIL_TRIPPED');
      return;
    }
    this.breakerKeys.set(appName, guardKeys);

    // Enforce global concurrent build limit. Deferred builds are queued and
    // retried by drainPendingBuilds as slots free, rather than waiting for a
    // file change that may never arrive (which left apps stuck "not started").
    if (this.config.maxConcurrentBuilds > 0 &&
        this.appsInProgress.size >= this.config.maxConcurrentBuilds) {
      this.logger.warn(
        `Build queue full (${this.appsInProgress.size}/${this.config.maxConcurrentBuilds}), ` +
        `deferring ${appName}`,
        'BUILD'
      );
      // The actor rides along. Without it the drain re-enters with no caller,
      // so anyone who keeps maxConcurrentBuilds slots busy has their next
      // deploys re-keyed as anonymous automation — no principal window, no
      // owner window. Four parallel deploys is enough to arrange.
      this.pendingBuilds.set(appName, { appPath, appType: _appType, actor });
      // Reserved above, but nothing will be recorded for this attempt: the
      // retry re-enters handleBuildApp and re-reserves.
      this.releaseGuardrailKeys(appName);
      this.scheduleBuildDrain();
      return;
    }

    // Proceeding — drop any queued entry for this app so the drain doesn't
    // start a duplicate build.
    this.pendingBuilds.delete(appName);
    this.appsInProgress.add(appName);

    this.logger.appEvent('building', appName);

    // Whether builder.build() was entered. Declared out here so the catch can
    // see it: the builder publishes its own build:started/build:failed, so a
    // failure AFTER this point must not be given a synthesized episode — that
    // would report a second, spurious failure for a deploy that already
    // reported one. A throw BEFORE it has no episode at all, which is what
    // failDeployEpisode exists to fix.
    let builderEntered = false;

    // One id for this deploy, minted HERE — at the call site that begins it —
    // and threaded into the build log filename, the build's events, and the
    // synthesized failure episode below, so the log, the tracker episode and
    // the caller all name the same deploy.
    //
    // Minted BEFORE the try, not next to startBuild: a throw in detection never
    // reaches the build, and those failures still have to report under a real
    // id rather than one the tracker invents.
    const deployId = crypto.randomUUID();

    try {
      // Update state to building. Kept inside the try: if this write throws it
      // must not escape and leave the app wedged in appsInProgress — the catch
      // below releases the guard. (The success path intentionally keeps the
      // guard and hands off to handleStartApp, which owns the final release.)
      // On a worker, before anything is written or built (#448).
      await this.assertMcpStorable(appName, appPath);
      if (this.stateManager) {
        await this.stateManager.setAppStatus(appName, 'building');
      }

      const detection = await this.detector.detect(appPath, { silent: true });

      // Persist the real detected type. The watcher's app:detected event can't
      // know it (it only flags a hostname-pattern directory), and since detect()
      // no longer republishes (P1-6), this is the only place the stored type is
      // corrected from 'unknown' to the real runtime. Idempotent. The detector's
      // AppType is broader than the stored runtime union — cast to match, the
      // same way detectedSub does for the onboarding write.
      const detectedType = detection.type as
        | 'nodejs'
        | 'python'
        | 'go'
        | 'static'
        | 'docker'
        | 'unknown';
      // `mcp` is not stored here but just before the start (applyMcp), so that a
      // failed build changes neither it nor the guard of a version still serving.
      if (this.appConfigService) {
        await this.appConfigService.updateConfig(appName, { type: detectedType });
      }
      if (this.stateManager) {
        await this.stateManager.updateApp(appName, { type: detectedType });
      }
      const workDir = await this.getBuildWorkDir(appName);

      const { execCommand, toolchainId, nodeModulesAsideDir } = await this.buildToolchainFor(
        detection.type,
        appName
      );

      const buildStartedAt = new Date();
      const logId = this.buildLogService
        ? await this.buildLogService.startBuild(appName, buildStartedAt, deployId)
        : null;

      await this.writeInjectedEnvHints(logId, appName);

      // Everything between startBuild and closeBuildLog must sit in this
      // try/finally: the disk check below throws on a low-disk box, and that
      // used to skip finishBuild entirely — leaking the log's write stream and
      // never running retention for the app.
      let result;
      // The build slot, reserved just before the build and freed in the finally
      // (the same pattern as buildAndSwap): the wait for a slot is an await a
      // suspension can land in, so the check below must come after it.
      let releaseSlot: () => void = () => undefined;
      try {
        // Fresh deploy — nothing is currently serving this app, so a low-disk
        // abort is a hard failure: throw into the catch below, which marks the
        // app 'errored' and releases appsInProgress.
        const disk = await hasEnoughDisk(appPath);
        if (!disk.ok) {
          throw new Error(
            `Insufficient disk space: ${Math.round(disk.freeMb)} MB free, need ${getMinFreeDiskMb()} MB`
          );
        }

        const buildEnv = await this.resolveBuildEnv(appPath, appName);
        const buildOverride = (await parseDropYaml(appPath)).config?.build;

        const buildPath = await this.prepareDeployTarget(appName, appPath, deployId);

        releaseSlot = await this.reserveBuildSlot(appName);
        // Re-checked synchronously, nothing awaited before the build starts: a
        // build runs tenant code, and the awaits above (the slot wait included)
        // can outlive a suspension.
        this.assertStartable(appName);
        builderEntered = true;
        result = await this.builder.build({
          appName,
          appPath: buildPath,
          deployId,
          appType: detection.type,
          framework: detection.framework || null,
          config: {
            buildCommand: buildOverride ?? detection.suggestedConfig?.buildCommand,
            installCommand: detection.suggestedConfig?.installCommand,
          },
          env: buildEnv,
          workDir,
          execCommand,
          toolchainId,
          nodeModulesAsideDir,
          slotReserved: true,
          onBuildLog: logId && this.buildLogService
            ? (line) => this.buildLogService!.writeLine(logId, line)
            : undefined,
        });
      } finally {
        // The slot is for building only; idempotent, so a throw before the build is safe too.
        releaseSlot();
        await this.closeBuildLog(logId, appName);
      }

      if (result.success) {
        this.appBuildDurations.set(appName, result.duration);
        this.logger.appEvent('built', appName, `completed in ${result.duration}ms`);
        // Update config and state with build duration. Also persist where the
        // build's output landed: the start handler for THIS deploy already got
        // it via the build:completed payload (dispatched synchronously inside
        // build(), before this line runs) — this write is for later plain
        // restarts, which have no build to ask.
        if (this.appConfigService) {
          await this.appConfigService.updateConfig(appName, {
            buildDuration: result.duration,
            ...(result.outputPath ? { outputDirectory: result.outputPath } : {}),
          });
        }
        if (this.stateManager) {
          await this.stateManager.updateApp(appName, { buildDuration: result.duration });
        }
      } else if (result.errors?.[0]?.code === 'MAX_BUILDS') {
        // Unreachable backstop: the builder now WAITS for a slot rather than
        // refusing. Kept so a refusal would still re-queue the app instead of
        // leaving it permanently failed after a transient burst.
        this.logger.warn(`Builder busy for ${appName}; re-queuing`, 'BUILD');
        // Deliberately NOT a guardrail failure: the deploy is being retried,
        // not rejected. Counting a queue wait as a failure would let a busy
        // platform trip the breaker on apps that never actually failed — and
        // the retry re-enters this method and re-gates itself.
        this.releaseGuardrailKeys(appName);
        this.appsInProgress.delete(appName);
        await this.discardDeployTarget(appName);
        this.pendingBuilds.set(appName, { appPath, appType: _appType, actor });
        this.scheduleBuildDrain();
      } else {
        this.logger.appEvent('error', appName, result.errors?.[0]?.message || 'Build failed');
        if (this.stateManager) {
          await this.stateManager.setAppStatus(appName, 'errored', {
            error: result.errors?.[0]?.message || 'Build failed',
          });
        }
        // The COMMONEST failure, and the one a loop is actually made of: the
        // build ran and returned unsuccessfully. failDeployEpisode does not
        // fire here (the builder published its own episode), so without this
        // the breaker counted only pre-build and readiness failures and would
        // never trip on a repeatedly-failing build.
        await this.discardDeployTarget(appName);
        this.recordDeployOutcome(appName, false);
        this.appsInProgress.delete(appName);
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error('Build failed');
      await this.discardDeployTarget(appName);
      // Checked first, as in buildAndSwap: a suspension is closed by the one
      // closer (uncharged, left stopped), not written 'errored' and charged.
      if (error instanceof AppSuspendedError) {
        const hadEpisode = this.deployEpisodeOpen(appName);
        const settledCode = await this.settleRefusedStart(
          appName,
          { kind: 'suspended', reason: error.reason, via: error.via },
          { closeEpisode: true }
        );
        // A first deploy has no episode before the builder opens one, so a caller
        // polling for an outcome would wait out its budget: report one under this
        // deploy's id. After settle, which released the keys, so nothing is charged.
        if (!builderEntered && !hadEpisode) {
          this.failDeployEpisode(
            appName,
            new Error(error.tenantMessage),
            deployId,
            settledCode
          );
        }
        this.appsInProgress.delete(appName);
        return;
      }
      this.logger.appEvent('error', appName, err.message);
      if (this.stateManager) {
        await this.stateManager.setAppStatus(appName, 'errored', { error: err.message });
      }
      // A throw BEFORE builder.build() (detection, the disk check,
      // resolveBuildEnv, a malformed drop.yaml) never opened a deploy episode,
      // so the MCP deploy tools would poll their full budget and report "still
      // building" instead of this error.
      if (!builderEntered) {
        this.failDeployEpisode(appName, err, deployId);
      }
      this.appsInProgress.delete(appName);
    }
  }

  /**
   * Make a deploy failure OBSERVABLE as a terminal deploy episode.
   *
   * Every MCP deploy tool polls `waitForDeployOutcome` for an episode that
   * reaches a terminal status. A failure that never opened one therefore reads
   * as "still in progress" until the caller's full wait budget (~120s) expires,
   * and then reports "still building" instead of the failure. Two such paths
   * exist, both reachable without anything unusual:
   *
   *  - `handleAppDetected`'s `unknown`-type branch, which errors the app
   *    WITHOUT ever calling `handleBuildApp` — i.e. deploying a folder with no
   *    recognizable manifest.
   *  - anything throwing inside `handleBuildApp` BEFORE `builder.build()`:
   *    detection, the disk-space check, `resolveBuildEnv`, or a malformed
   *    drop.yaml.
   *
   * Synthesizes the open only when nothing is open, so a build that already
   * reported its own failure isn't given a second, spurious episode. The
   * `buildId` is not used for correlation (the tracker keys on app name), so a
   * synthetic one is fine.
   */
  private failDeployEpisode(
    appName: string,
    error: Error,
    deployId?: string,
    /**
     * Names the refusal so it does not classify as PREBUILD_FAILED.
     *
     * Every other caller of this genuinely failed before the build — detection,
     * the disk check, a malformed drop.yaml — and 'pre-build' is the truthful
     * stage for those. A guardrail refusal shares the stage but not the cause:
     * nothing was attempted, so the PREBUILD_FAILED hint ("check detection, the
     * environment, or drop.yaml") sends the caller to look at something that is
     * not wrong.
     */
    code?: 'GUARDRAIL_TRIPPED' | 'QUOTA_EXCEEDED' | 'DEPLOY_REFUSED' | 'DEPLOY_STOPPED',
    /** What started the deploy, so a pre-build failure's episode carries it like a built one does. */
    trigger?: DeployTriggerTag,
    /**
     * `newEpisode`: ALWAYS open this deploy's own episode (build:started under
     * `deployId`) before failing it, even when the app already has one open.
     * The tracker then supersedes the stale one - a held or parked app's
     * episode is left open by design - instead of the failure closing THAT one
     * and the deploy being reported as nothing. For a refusal or a failure the
     * caller must be able to follow under its own id.
     */
    options?: { newEpisode?: boolean }
  ): void {
    this.recordDeployOutcome(appName, false);
    try {
      const tracker = getDeployTracker();
      const buildId = `deploy-${appName}-${Date.now()}`;
      if (options?.newEpisode || !tracker.hasOpenEpisode(appName)) {
        eventBus.publish('build:started', { appId: appName, buildId, deployId, trigger });
      }
      // 'pre-build' is the truthful stage for every caller of this: detection
      // failures, the disk check, resolveBuildEnv, a malformed drop.yaml — all
      // of them end the deploy before builder.build() is entered.
      eventBus.publish('build:failed', {
        appId: appName,
        buildId,
        error,
        deployId,
        stage: 'pre-build',
        code,
      });
    } catch {
      // Tracker not initialised (isolated tests) — observability only, never
      // allowed to interfere with the failure being reported.
    }
  }

  /**
   * Record a deploy outcome against the guardrail key this deploy was ADMITTED
   * under, then forget it.
   *
   * Keyed from the map rather than recomputed: the principal is known only
   * where the deploy was triggered, and the outcome surfaces later in a
   * different handler. Recomputing here would key automation outcomes
   * differently from the gate that admitted them, so their window would never
   * close and a looping watcher would stay blocked forever.
   *
   * A deploy with no recorded key was never gated (it predates this, or the
   * platform restarted mid-deploy) — nothing to record.
   */
  private guardrailKeys(
    appName: string,
    isNewApp: boolean,
    actor: DeployActorInfo
  ): GuardrailKey[] {
    return guardrailKeysFor(appName, isNewApp, actor);
  }

  private checkGuardrails(keys: GuardrailKey[]): {
    allowed: boolean;
    failures: number;
    retryAfterSeconds?: number;
  } {
    return checkGuardrailKeys(keys);
  }

  /**
   * Abandon an episode's guardrail keys without recording anything.
   *
   * Must be called on every path that reserved keys and then returned without
   * deploying. A key left behind is charged to the NEXT outcome recorded for
   * that app — including the failure that `failDeployEpisode` records when a
   * later attempt is refused, which would let a refusal extend its own
   * cooldown indefinitely, or charge principal A for principal B's episode.
   */
  private releaseGuardrailKeys(appName: string): void {
    this.breakerKeys.delete(appName);
  }

  private recordDeployOutcome(appName: string, ok: boolean): void {
    const keys = this.breakerKeys.get(appName);
    if (!keys) return;
    this.breakerKeys.delete(appName);
    try {
      const breaker = getDeployBreaker();
      for (const entry of keys) {
        if (!ok) {
          breaker.recordFailure(entry.key, Date.now(), entry.threshold);
        } else if (entry.clearOnSuccess) {
          breaker.recordSuccess(entry.key);
        }
        // A success does NOT clear a decay-only key. See
        // GuardrailKey.clearOnSuccess: the owner backstop must not be wipeable
        // by one cheap deploy, or it stops being a backstop.
      }
    } catch {
      // Guardrail state is best-effort; it must never fail a deploy.
    }
  }

  /**
   * Announce what DROP injected, at the TOP of a deploy log (issue #238).
   *
   * Persistent storage has always existed — `DROP_DATA_DIR` is injected into
   * every app's environment and bind-mounted read-write — but it was
   * discoverable only by reading that environment, and nothing about a failed
   * write points there. An author who tried `/app/storage` got an errno naming
   * the PATH rather than the mount, probed five more directories, and concluded
   * the platform had no durable storage at all. It does. That report cost hours
   * and still ended in the wrong conclusion, so this says it before anything
   * fails rather than explaining it afterwards.
   *
   * The deploy log is the target because it is the one surface an app author
   * reliably reads: `get_deploy_logs`, the CLI, and the dashboard's build output
   * all render it. Never throws — a hint that breaks a deploy would be a far
   * worse bug than the confusion it prevents.
   */
  private async writeInjectedEnvHints(logId: string | null, appName: string): Promise<void> {
    if (!logId || !this.buildLogService) return;
    try {
      const hostDataDir = await this.ensureAppDataDirectory(appName);
      // The path the APP sees, which since Tier B M-3 is not the host path
      // under docker isolation: the data dir bind-mounts at CONTAINER_DATA_DIR
      // so the host's directory layout stops being published to every tenant.
      // Printing the host path here would recreate the exact confusion this
      // hint exists to prevent — an author reading a directory out of the
      // deploy log, writing to it, and getting ENOENT.
      const dataDir =
        this.config.isolation === 'docker' ? CONTAINER_DATA_DIR : hostDataDir;
      this.buildLogService.writeLine(
        logId,
        `[drop] Writable data directory: ${dataDir} (also in the app env as DROP_DATA_DIR).`
      );
      this.buildLogService.writeLine(
        logId,
        '[drop] It survives redeploys, and already contains uploads/, logs/ and cache/.'
      );
      // ONLY under docker isolation. `container-manager.ts` bind-mounts the
      // source at /app with `ReadOnly: true`; under 'none' the app is a host
      // process in a writable directory, and claiming otherwise would send a
      // pm2-box author hunting a restriction that is not there.
      if (this.config.isolation === 'docker') {
        this.buildLogService.writeLine(
          logId,
          '[drop] The app source directory is mounted READ-ONLY — write here instead.'
        );
      }

      // The SECOND misdiagnosis in the same report, for the same reason: an app
      // that built its own connection from host/port defaults hit
      // `ECONNREFUSED 127.0.0.1:5432` and it was read as "DROP starts apps
      // before Postgres is ready". Postgres was ready. DROP has never listened
      // on 5432 — the bundled server defaults to 5433 to avoid colliding with a
      // host install, and under docker isolation apps reach it over a unix
      // socket, not TCP at all. So the refusal was correct and said nothing
      // useful. Naming the variables costs one line and forecloses the whole
      // investigation.
      this.buildLogService.writeLine(
        logId,
        '[drop] A provisioned database arrives as DATABASE_URL (plus PGHOST/PGPORT/' +
          'PGDATABASE/PGUSER). DROP does not listen on 127.0.0.1:5432 — use those, ' +
          'not defaults.'
      );
    } catch (error) {
      this.logger.debug(`Could not write the data-directory hint for ${appName}`, 'DATA');
      void error;
    }
  }

  /**
   * Close a build log stream. Never throws.
   *
   * Called from `finally` on both build paths, where a throw would replace the
   * error actually being propagated with an unrelated logging failure. A no-op
   * when the build log service is disabled or no log was opened.
   */
  private async closeBuildLog(logId: string | null, appName: string): Promise<void> {
    if (!logId || !this.buildLogService) return;
    try {
      await this.buildLogService.finishBuild(logId, appName);
    } catch (error) {
      this.logger.warn(`Failed to close build log for ${appName}`, 'BUILD', error);
    }
  }

  /** Schedule a single deferred drain of the pending-build queue (~2s later). */
  private scheduleBuildDrain(): void {
    if (this.buildDrainTimer) return;
    this.buildDrainTimer = setTimeout(() => {
      this.buildDrainTimer = null;
      void this.drainPendingBuilds();
    }, 2000);
    this.buildDrainTimer.unref?.();
  }

  /**
   * Start builds that were deferred by the concurrent-build cap, up to the
   * free slots, then re-arm while any remain queued. handleBuildApp adds to
   * appsInProgress synchronously (before its first await), so each dispatch in
   * this loop reserves its slot before the next iteration's size check, and
   * handleBuildApp re-queues itself if the cap refilled — so this converges
   * without over-subscribing.
   */
  private async drainPendingBuilds(): Promise<void> {
    for (const [appName, info] of [...this.pendingBuilds]) {
      if (this.config.maxConcurrentBuilds > 0 &&
          this.appsInProgress.size >= this.config.maxConcurrentBuilds) {
        break;
      }
      // A git deploy or an upload is still landing its files: keep it queued.
      if (
        this.gitReserved.has(appName) ||
        this.materializing.has(appName) ||
        // A service whose group is still being expanded: the expansion dispatches
        // it itself once its drop.yaml is written.
        (!this.stateManager?.getApp(appName)?.isGroupContainer && this.isGroupBusy(appName)) ||
        this.gitDeployService?.isCloning(appName) ||
        this.uploadDeployService?.isUploading(appName)
      ) {
        continue;
      }
      // Started some other way (or already running) since it was queued — drop it.
      if (this.appsInProgress.has(appName) ||
          this.stateManager?.getApp(appName)?.status === 'running') {
        this.pendingBuilds.delete(appName);
        continue;
      }
      this.pendingBuilds.delete(appName);
      void this.handleBuildApp(info.appPath, appName, info.appType, info.actor);
    }
    if (this.pendingBuilds.size > 0) this.scheduleBuildDrain();
  }

  /**
   * `intent` is the caller's, because it decides what a refused start (a
   * suspension) must leave behind: `closeEpisode` says whether the deploy episode
   * is this call's to close (the build:completed listener's is; a promotion's is
   * not, its episode is the held build's and stays open), and `callerOwnsTarget`
   * that the deploy target is a HELD release the caller gives back: it is
   * forgotten, never discarded, when the start is refused. Required, so a new
   * caller has to say what it is.
   */
  private async handleStartApp(
    appName: string,
    buildOutputDir: string | undefined,
    intent: { closeEpisode: boolean; callerOwnsTarget: boolean }
  ): Promise<void> {
    let callerOwnsTarget = false;
    if (!this.runtime || !this.detector) {
      // Only reachable during teardown; release the guard so a queued deploy
      // isn't left wedged in appsInProgress forever.
      this.appsInProgress.delete(appName);
      return;
    }

    // Resolve identically to reconcileAppsOnBoot (M1 review item K): prefer
    // the persisted AppConfig.path (set at detection time, and — for a
    // monorepo child — the copied per-service folder, not appsDirectory/name)
    // over the hardcoded join, falling back to the join only when no config
    // (or no path on it) exists yet.
    //
    // A deploy in flight starts from where it was BUILT (a release directory,
    // or the source folder). Otherwise — boot, promotion of an in-place build —
    // the app's current release when it has one.
    const cfgAtStart = this.appConfigService?.getConfig(appName);
    const appPath =
      this.deployTargets.get(appName) ??
      (this.releaseStore?.isReleasePathOf(appName, cfgAtStart?.currentRelease?.path)
        ? cfgAtStart!.currentRelease!.path
        : cfgAtStart?.path || path.join(this.config.appsDirectory, appName));

    try {
      // First: before the port, the data directory and any database or Redis
      // provisioning, none of which a suspended app may cause.
      this.assertStartable(appName);
      // Update state to starting. Kept inside the try: if this write throws it
      // must not escape to the EventBus handler wrapper (which only logs) and
      // leave the app wedged in appsInProgress with no cleanup.
      if (this.stateManager) {
        await this.stateManager.setAppStatus(appName, 'starting');
      }

      // Capacity guard: reject the deploy if the global running-app cap is reached.
      if (this.config.maxConcurrentApps > 0 && this.stateManager) {
        const runningCount = this.stateManager.getAllApps().filter(
          (a) => a.status === 'running' || a.status === 'starting'
        ).length;
        if (runningCount >= this.config.maxConcurrentApps) {
          throw new Error(
            `App capacity reached (${runningCount}/${this.config.maxConcurrentApps} running). ` +
            `Stop an existing app before deploying a new one, or increase DROP_MAX_CONCURRENT_APPS.`
          );
        }
      }

      const detection = await this.detector.detect(appPath, { silent: true });
      const declaredPort = (await parseDropYaml(appPath))?.config?.port;
      const port = this.allocatePort(appName, declaredPort);

      this.logger.appEvent('starting', appName, `port ${port}`);

      // Persistent data dir must be ready before script determination so that
      // the docker+static path can write nginx.conf into it.
      const dataDir = await this.ensureAppDataDirectory(appName);
      this.logger.info(`Data directory: ${dataDir}`, 'DATA');

      // Check if app needs a database and provision one.
      let dbEnvVars: Record<string, string> = {};
      const needsDb = await this.appNeedsDatabase(
        appName,
        appPath,
        detection.suggestedConfig?.database
      );
      if (this.dbProvisioner && needsDb) {
        const pgSocketDir =
          this.config.isolation === 'docker'
            ? (this.postgresServer?.getSocketDir() ?? undefined)
            : undefined;
        const dbOpts = pgSocketDir ? { pgSocketDir } : undefined;

        const appState = this.stateManager?.getApp(appName);
        const ownerUserId = appState?.userId;
        const dbQuota = await this.checkDbQuota(ownerUserId, appName);
        if (!dbQuota.allowed) {
          this.logger.warn(
            `DB quota reached for user ${ownerUserId} (${dbQuota.used}/${dbQuota.limit}), ` +
            `skipping database provisioning for ${appName}`,
            'DATABASE'
          );
        } else {
          this.logger.info(`Provisioning database for ${appName}...`, 'DATABASE');
          const dbCreds = await this.dbProvisioner.provisionAppDatabase(appName);
          dbEnvVars = this.dbProvisioner.getEnvVars(appName, dbOpts) || {};
          this.logger.info(`Database provisioned: ${dbCreds.database}`, 'DATABASE');
        }
      }

      // Check if app needs Redis and provision a logical DB (fail-soft — a Redis
      // failure must never block the app start; the app just gets no REDIS_URL).
      const redisEnvVars = await this.provisionRedisEnvVars(appName, appPath);

      const spec = await this.buildStartSpec(
        appName,
        appPath,
        detection,
        port,
        dataDir,
        dbEnvVars,
        redisEnvVars,
        buildOutputDir
      );
      await (await this.applyMcp(appName, appPath, port))();
      await this.noteRuntimeLogStart(appName);
      const status = await this.startInstance(spec);

      this.logger.appEvent('started', appName, `PID ${status.pid}, port ${port}`);

      // Readiness gate: PM2/Docker report 'online' the instant a process is
      // (re)forked, so a crash-looping app satisfies runtime.start's own
      // wait — don't declare 'running' until the app actually proves it's up.
      // A first-deploy failure resolves to 'errored' (never 'crash-looping'):
      // the deploy tracker closes an episode only on running|errored, so
      // 'errored' is what makes deploy_files report the failure honestly.
      // Persist the port BEFORE the readiness verdict. The app config is the
      // source of truth for port assignment across restarts, and this used to
      // sit after the failure return — so an app that failed readiness kept a
      // live process on a port nothing had recorded, and the next allocation
      // was free to hand that same port to another app.
      if (this.appConfigService) {
        await this.appConfigService.updateConfig(appName, {
          port,
          dataDir,
          lastDeployedAt: new Date().toISOString(),
        });
      }

      const readiness = await this.awaitReadiness(appName, port, spec);
      if (!readiness.ok) {
        this.logger.appEvent('error', appName, `readiness check failed: ${readiness.reason}`);
        // Close the runtime-log window FIRST. Without an end offset a retained
        // copy runs start-to-EOF, which sweeps in anything appended after this
        // deploy died — including by a re-registered app of the same name.
        this.recordDeployOutcome(appName, false);
        await this.noteRuntimeLogEnd(appName);
        // Published BEFORE the 'errored' status write below: that write is
        // what closes the deploy episode, and a subscriber correlating by app
        // name needs the episode still open to resolve this app's deployId.
        // Carries a closed-set reason, never readiness.reason — that string is
        // diagnostic text and must not reach a persisted record.
        eventBus.publish('deploy:failed', {
          appId: appName,
          phase: 'boot',
          // The category, not readiness.reason — that string is diagnostic
          // text and must not reach a persisted record. Defaults to
          // 'process-exited' only because every !ok path sets one today; the
          // fallback exists so a future branch cannot publish undefined.
          reason: readiness.failure ?? 'process-exited',
        });
        if (this.stateManager) {
          await this.stateManager.setAppStatus(appName, 'errored', {
            port,
            pid: status.pid ?? undefined,
            error: `App started but failed its readiness check: ${readiness.reason}`,
          });
        }
        // The finally block releases appsInProgress; no prober/crash-watch here.
        return;
      }

      if (readiness.warning) {
        this.logger.warn(
          `${appName} did not prove ready before the deploy completed: ${readiness.warning}`,
          'APP'
        );
      }

      // Record the signature (source mtime, secret fingerprint, runtime-spec
      // revision) observed at THIS deploy — read back by reconcileAppsOnBoot
      // (M1) on the NEXT boot to decide skip vs redeploy. AFTER readiness
      // succeeds, logically (capturing it earlier races the app's own
      // startup writes into its tree) — but fire-and-forget (`void`), not
      // awaited: it must never delay the 'running' status write or the
      // eventual appsInProgress release, which several callers/tests treat
      // as available the instant runtime.start()/readiness settles.
      void this.recordDeploySignature(appName, this.sourcePathOf(appName));

      // Update state to running with port and pid.
      //
      // readinessUnverified is passed EXPLICITLY as a boolean, never omitted:
      // this is the one path where the readiness gate actually ran, so it is
      // the only path entitled to assert a verdict either way. Passing `false`
      // on a clean pass is load-bearing — it clears a flag left by an earlier
      // unverified deploy. The ungated paths (handleAppUpdate, restartApp)
      // deliberately pass nothing at all.
      if (this.stateManager) {
        await this.stateManager.setAppStatus(appName, 'running', {
          port,
          pid: status.pid ?? undefined,
          readinessUnverified: Boolean(readiness.warning),
        });
      }

      // SUCCESS — clears the guardrail window.
      //
      // Including the readiness-WARNING case. Counting succeeded_unverified as
      // a failure would contradict D1, which exists to preserve DROP-063's
      // leniency: five legitimately-slow-but-healthy deploys would trip the
      // breaker on a perfectly good app. The agent still gets the unverified
      // status and a hint — that is the signal to act on, not a throttle.
      await this.commitServedPath(appName, appPath);
      this.recordDeployOutcome(appName, true);

      // App is fully deployed now - record deploy time for cooldown
      this.appDeployTimes.set(appName, Date.now());

      // Arm the health prober + crash-loop watch that keep this app supervised
      // for the rest of its running life. The deploy episode has already
      // closed on 'running', so a later crash-loop status change does not
      // affect deploy_files.
      this.armPostDeployWatches(appName, port, spec.healthCheckPath);
    } catch (error) {
      // A suspension is not a failure of the app or of this deploy's caller:
      // closed by the one closer, uncharged, and the app left stopped. Re-thrown
      // so a caller that asked for this start (a promotion) hears it was refused;
      // the build:completed listener, which did not ask, swallows it.
      if (error instanceof AppSuspendedError) {
        callerOwnsTarget = intent.callerOwnsTarget;
        await this.settleRefusedStart(
          appName,
          { kind: 'suspended', reason: error.reason, via: error.via },
          { closeEpisode: intent.closeEpisode }
        );
        throw error;
      }
      // Secret preflight park (PRD-051): not a failure — the app declared
      // required secrets that aren't set. Record them and stop, so the operator
      // gets an actionable `needs-config` instead of a crash-loop. The
      // `starting` transition above already cleared any stale error.
      if (error instanceof AppNeedsConfigError) {
        this.logger.warn(
          `${appName} parked in needs-config — ${needsConfigAction(error)}, then restart`,
          'SECURITY'
        );
        if (this.stateManager) {
          await this.stateManager.setAppStatus(appName, 'needs-config', {
            missingSecrets: error.missingSecrets,
            // Only the manifest park carries a reason the empty `missingSecrets`
            // list cannot express. `needs-config` is not in setAppStatus's
            // error-clearing set, so this survives until the app next starts.
            ...(error instanceof AppManifestInvalidError ? { error: error.message } : {}),
          });
        }
        // COUNTED. buildFreshStartSpec throws this AFTER the build completed,
        // so the install and build were already paid for, and the `secrets:`
        // block that triggers it is tenant-controlled — leaving it uncounted
        // made `deploy → full build → park → deploy` a free, unbounded loop.
        this.recordDeployOutcome(appName, false);
        return;
      }
      this.logger.appEvent('error', appName, error instanceof Error ? error.message : 'Failed to start');
      if (this.stateManager) {
        await this.stateManager.setAppStatus(appName, 'errored', {
          error: error instanceof Error ? error.message : 'Failed to start',
        });
      }
      // A whole class of expensive, caller-reproducible failures reaches here
      // rather than the readiness verdict — port allocation, secret/env
      // resolution, runtime spec assembly, runtime.start() itself. Uncounted,
      // they were invisible to the breaker AND left a stale key behind.
      this.recordDeployOutcome(appName, false);
    } finally {
      // Terminal handler: always release the in-progress guard on every settled
      // path (success, error, or a throw from the initial 'starting' write), so
      // a transient failure can never wedge the app out of future rebuilds.
      // A release this start did not commit is discarded (no-op after success),
      // unless it is a held build a refused promotion must give back intact.
      if (callerOwnsTarget) this.deployTargets.delete(appName);
      else await this.discardDeployTarget(appName);
      this.appsInProgress.delete(appName);
    }
  }

  /**
   * The add gate: whether a RECORD or an unloadable config holds the app, read as
   * the start gate reads it (a case variant counts; an unreadable store does not,
   * so it keeps adding).
   * Synchronous, so it can sit directly in front of the write.
   */
  private isRouteWithheld(appName: string): boolean {
    const reason = refusalForApp(appName)?.reason;
    if (!holdsApp(reason)) return false;
    this.logger.info(`Not routing ${appName}: it is held (${reason})`, 'ROUTER');
    return true;
  }

  /**
   * The guard Caddy is to put on the app's MCP endpoint, as this stored `mcp` asks
   * for it. `mcp.path` is rendered into the generated Caddyfile, so it must stay
   * MCP_PATH_REGEX-validated at the parser, and any future writer of the field (an
   * API setter, an MCP tool) inherits that requirement.
   */
  private mcpGuardFor(appName: string, mcpConfig: AppConfig['mcp']): McpAuthConfig | undefined {
    // DROP-guarded MCP endpoint (Step 11, PR 2b). `source: 'declared'` AND
    // `auth: 'drop'` — the same pair the verify endpoint requires, so the
    // Caddy guard and the gateway can never disagree about which apps are
    // protected. Inference is deliberately excluded: enrolling an app into a
    // login gate because it depends on the MCP SDK is a decision its owner
    // never made.
    const apiPortUsable = Number.isInteger(this.config.apiPort) && this.config.apiPort > 0;
    if (asksForDropGuard(mcpConfig) && !apiPortUsable) {
      // `apiPort` comes from parseInt(env), and `??` does not catch NaN. A
      // `forward_auth localhost:NaN` fails to parse the WHOLE Caddyfile, not
      // just this block — every site on the box loses its config. Refuse the
      // guard instead, and say so: an app that asked to be protected and is
      // not must never be silent.
      this.logger.error(
        `App '${appName}' declares mcp.auth: drop but the API port is not usable ` +
          `(${String(this.config.apiPort)}); refusing to emit the auth guard. ` +
          'Its MCP endpoint is NOT protected.',
        'ROUTER'
      );
    }
    const mcpGuard =
      asksForDropGuard(mcpConfig) && apiPortUsable
        ? {
            path: mcpConfig.path,
            appName,
            // 127.0.0.1, not `localhost`: on an IPv6-preferring resolver
            // `localhost` is ::1, which a Node listener bound to 0.0.0.0 does
            // not serve. Go's dialer usually falls back, but this removes the
            // dependency on that.
            verifyUpstream: `127.0.0.1:${this.config.apiPort}`,
          }
        : undefined;

    if (mcpGuard && this.config.isolation !== 'docker') {
      // The guard lives only in Caddy. Outside docker isolation an app binds
      // its own port on the host, so the endpoint stays reachable directly on
      // that port with no OAuth at all. Under docker, containers publish to
      // 127.0.0.1 only and inter-container traffic is disabled, which closes
      // it. Emit the guard either way — an edge control beats none — but do
      // not let an operator believe it is complete.
      this.logger.warn(
        `App '${appName}' has a DROP-guarded MCP endpoint, but this platform is not in ` +
          'docker isolation: the app port is reachable directly, bypassing the guard.',
        'ROUTER'
      );
    }

    return mcpGuard;
  }

  /**
   * @param opts.skipCaddyReload Defer the actual `caddy reload` to the
   * caller — router.addRoute below still writes/regenerates the Caddyfile
   * itself. Used by reconcileAppsOnBoot (M1 review item G) to batch N
   * skipped apps' routes into ONE reload instead of N serialized ones on
   * the boot path; every other caller reloads immediately as before.
   */
  private async handleConfigureRoute(
    appName: string,
    port: number,
    opts?: { skipCaddyReload?: boolean; routeOnly?: boolean }
  ): Promise<void> {
    if (!this.router || !port) return;

    // The one writer of routes (a test pins it), so this is where a route is withheld
    // for an app a suspension record holds: no block, no persisted hostname. The ADD
    // gate reads the record the way the start gate does (a case variant is refused
    // too: an extra missing route is the safe error), and only a RECORD counts, so an
    // unreadable store keeps adding. WITHDRAWING a route is `reconfigureRoute`'s and
    // the take-down's, which use the exact attribution.
    if (this.isRouteWithheld(appName)) return;

    try {
      const domainSuffix = this.config.domainSuffix || 'localhost';
      const defaultHostname = `${appName}.${domainSuffix}`;
      // ONE map of who may route which host: the persisted owners, a group's host
      // (first holder wins: a non-member already serving it keeps it) and a
      // suspension record's host. Consulted for `domains:`, the verified custom
      // domain and the group's own default route alike.
      // Built on first use only: most apps have neither `domains:`, a group nor a verified domain.
      let claimsMemo: ReturnType<typeof hostClaims> | undefined;
      const claims = (): ReturnType<typeof hostClaims> =>
        (claimsMemo ??= hostClaims(domainSuffix, undefined, this.appConfigService?.getDomainOwners(domainSuffix)));

      // Parse drop.yaml for custom domains
      const appPath = path.join(this.config.appsDirectory, appName);
      const dropYaml = await parseDropYaml(appPath);

      // Get domains from drop.yaml or use default
      let domains: string[] = [defaultHostname];
      let customTls: { certFile?: string; keyFile?: string } | undefined;

      let hasCustomDomains = false;
      if (dropYaml.success && dropYaml.config) {
        if (dropYaml.config.domains && dropYaml.config.domains.length > 0) {
          domains = dropYaml.config.domains;
          hasCustomDomains = true;
          this.logger.info(`Custom domains requested for ${appName}: ${domains.join(', ')}`, 'ROUTER');
        }

        // Check for custom TLS config
        if (dropYaml.config.tls) {
          if (dropYaml.config.tls.disabled) {
            this.logger.info(`TLS disabled for ${appName} via drop.yaml`, 'ROUTER');
          } else if (dropYaml.config.tls.certFile && dropYaml.config.tls.keyFile) {
            customTls = {
              certFile: dropYaml.config.tls.certFile,
              keyFile: dropYaml.config.tls.keyFile,
            };
            this.logger.info(`Custom TLS certificates configured for ${appName}`, 'ROUTER');
          }
        }
      }

      // Same-origin routing (M3): a monorepo child (a `group` in its config +
      // a `route` in its drop.yaml) is routed onto the SHARED group hostname
      // `<group>.<suffix>` at the route's path prefix — the frontend at `/`,
      // the backend at `/api*`. The group hostname is a COMPUTED default (not a
      // custom drop.yaml `domains` entry), so it bypasses the custom-domain
      // ownership guard below; two children coexist because the backend carries
      // a `/api*` prefix, making its Caddy site address differ from the
      // frontend's root address (identical addresses would wedge Caddy's
      // reload). A child that also declares custom `domains` opts out of this.
      let routePathPrefix: string | undefined;
      // The path portion of the child's public URL, set ONLY for a same-origin
      // group child: '' when it serves the group root (frontend), '/api' etc.
      // for a path-prefixed sibling (backend). `undefined` means "not a
      // same-origin child" — leave the name/domain-based URL alone.
      let sameOriginPublicPath: string | undefined;
      const appConfig = this.appConfigService?.getConfig(appName);
      const routeCfg = dropYaml.success ? dropYaml.config?.route : undefined;
      // The group's host may already be someone else's (first holder wins): then the
      // group's default route is not added and the child keeps its own hostname.
      const groupHostYielded =
        !!appConfig?.group && claimedAgainst(claims(), `${appConfig.group}.${domainSuffix}`, appName);
      if (groupHostYielded && routeCfg && !hasCustomDomains) {
        this.logger.warn(
          `Not routing ${appName} on group host '${appConfig!.group}.${domainSuffix}': another app already holds it`,
          'ROUTER'
        );
      }
      if (appConfig?.group && routeCfg && !hasCustomDomains && !groupHostYielded) {
        domains = [`${appConfig.group}.${domainSuffix}`];
        sameOriginPublicPath = '';
        const rp = routeCfg.path?.trim();
        if (rp && rp !== '/') {
          const prefix = (rp.startsWith('/') ? rp : `/${rp}`).replace(/\/+$/, '');
          // Caddy site-address path matcher: `<host>/api*` matches `/api` and
          // `/api/...`. No prefix stripping — the backend owns its `/api` path.
          routePathPrefix = prefix.endsWith('*') ? prefix : `${prefix}*`;
          // Display path never carries the Caddy wildcard: `/api*` → `/api`.
          sameOriginPublicPath = prefix.replace(/\*+$/, '');
          if (routeCfg.strip) {
            this.logger.warn(
              `route.strip requested for ${appName} but prefix-stripping (Caddy handle_path) ` +
                `is not yet supported; serving with the prefix preserved (the backend must own '${prefix}')`,
              'ROUTER'
            );
          }
        }
      }

      // Cross-tenant hostname guard: reject any custom domain already claimed by
      // a *different* app before it reaches Caddy. Without this, a tenant's
      // drop.yaml could claim another app's hostname/domain and hijack its
      // traffic, or introduce a duplicate site address that wedges Caddy's
      // config reload for the whole box. The app always keeps its own default
      // hostname (never filtered), so it stays reachable even if every custom
      // domain is refused.
      let acceptedCustomDomains: string[] = [];
      const refusedHostnames: string[] = [];
      if (hasCustomDomains && this.appConfigService) {
        // While ANY app config is unreadable a domain may be that app's, and its file can
        // no longer say so: an app gets only the ones its own config already holds.
        const frozen = this.appConfigService.getUnreadableFiles().length > 0;
        const held = new Set(
          [defaultHostname, ...(appConfig?.domains ?? []), appConfig?.customDomainVerified?.domain ?? ''].map((d) =>
            d.toLowerCase()
          )
        );
        const withheld: string[] = [];
        acceptedCustomDomains = domains.filter((d) => {
          // The platform's OWN host is not in `owners` — it is not an app — so
          // it read as unclaimed, and unclaimed means available. A tenant
          // claiming it gets a Caddy block for DROP's hostname pointing at
          // their app, which serves DROP's OAuth and MCP endpoints: a victim's
          // control-plane token delivered straight to a tenant.
          //
          // The same rule also covers a name UNDER the public host: it is
          // same-site with the platform, so a code or token minted for the
          // platform's host can be delivered to it.
          //
          // Known gap, left for the maintainer: a tenant may still declare a
          // name under the DOMAIN SUFFIX (another app's future default
          // hostname). That is a product decision, not refused here.
          const problem = platformHostProblem(d, { publicUrl: getPublicUrl(), domainSuffix });
          if (problem) {
            this.logger.warn(`Refusing domain '${d}' for ${appName}: ${problem}`, 'ROUTER');
            refusedHostnames.push(d);
            return false;
          }
          if (claimedAgainst(claims(), d, appName)) {
            this.logger.warn(
              `Refusing domain '${d}' for ${appName}: already claimed by another application, a monorepo group or a suspension`,
              'ROUTER'
            );
            refusedHostnames.push(d);
            return false;
          }
          if (frozen && !held.has(d.toLowerCase())) {
            withheld.push(d);
            return false;
          }
          return true;
        });
        if (withheld.length > 0) {
          this.logger.warn(
            `Not giving ${appName} the new domain(s) ${withheld.join(', ')}: an app config could not be loaded ` +
              "(data/appconf/webapps), so they may be another app's. Repair or remove that file, then redeploy.",
            'ROUTER'
          );
        }
        domains = acceptedCustomDomains.length > 0 ? acceptedCustomDomains : [defaultHostname];
        // A refused name that was routed before this rule must stop being served.
        for (const hostname of refusedHostnames) await this.pruneRoute(appName, hostname);

        // Persist only the accepted domains as the source of truth — never the
        // raw, possibly-hijacking request.
        //
        // Skipped under `routeOnly`. This method is now reachable from an
        // authorization write (`reconfigureRoute`), and persisting whatever
        // `domains:`/`tls:` the tenant's drop.yaml happens to contain RIGHT
        // NOW would make an admin's access-policy change an apply path for
        // tenant edits made since the last deploy, with no deploy and no
        // review. A route re-emission must not mutate persisted config.
        if (!opts?.routeOnly) {
          await this.appConfigService.updateConfig(appName, {
            domains: acceptedCustomDomains,
            tls: dropYaml.config?.tls,
          });
        }
      }

      // Dashboard/API custom domain (#302): routed only once DROP has seen its
      // DNS point here, and only while it is still the app's domain. A
      // verification left over from a domain the app no longer has is dropped
      // here with its route, so a changed or cleared domain stops being served
      // by the next route write rather than lingering in the Caddyfile.
      const verifiedCustom = appConfig?.customDomainVerified;
      if (verifiedCustom) {
        const verified = verifiedCustom.domain.toLowerCase();
        const current = this.stateManager?.getApp(appName)?.customDomain?.trim().toLowerCase();
        if (current !== verified) {
          await this.dropCustomDomainRoute(appName, verifiedCustom.domain);
        } else if (routePathPrefix === undefined && !domains.some((d) => d.toLowerCase() === verified)) {
          // Same ownership rule as drop.yaml domains. Verification already
          // refused a claimed domain; this catches a claim made since.
          const problem = platformHostProblem(verifiedCustom.domain, {
            publicUrl: getPublicUrl(),
            domainSuffix,
          });
          if (problem) {
            // Verified before this rule existed. Withdraw its route and
            // verification (AppState.customDomain itself is left as set).
            this.logger.warn(
              `Refusing custom domain '${verifiedCustom.domain}' for ${appName}: ${problem}`,
              'ROUTER'
            );
            await this.dropCustomDomainRoute(appName, verifiedCustom.domain);
          } else if (claimedAgainst(claims(), verifiedCustom.domain, appName)) {
            // Claimed since it was verified (by another app, a group or a suspension):
            // withdrawn the same way, route and verification.
            this.logger.warn(
              `Refusing custom domain '${verifiedCustom.domain}' for ${appName}: claimed by another application, group or suspension`,
              'ROUTER'
            );
            await this.dropCustomDomainRoute(appName, verifiedCustom.domain);
          } else {
            domains = [...domains, verifiedCustom.domain];
          }
        }
      }

      // In docker (multi-user) mode inject security headers on all tenant routes.
      // Shared-domain isolation honest note: subdomains of one registrable domain
      // are same-site — these headers mitigate clickjacking and MIME sniffing but
      // do NOT provide full origin isolation (that requires separate domains).
      const tenantSecurityHeaders: Record<string, string> | undefined =
        this.config.isolation === 'docker'
          ? {
              'X-Frame-Options': 'SAMEORIGIN',
              'X-Content-Type-Options': 'nosniff',
              'Referrer-Policy': 'strict-origin-when-cross-origin',
              'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
            }
          : undefined;

      const mcpGuard = this.mcpGuardFor(appName, this.appConfigService?.getConfig(appName)?.mcp);

      // Reserved-hostname guard on the FINAL domain list, whatever produced
      // it. The custom-domain branch above already runs requested `domains`
      // through isReservedHost, but its fallback on `domains.length === 0`
      // reuses `defaultHostname` unchecked — and an app with no custom
      // domains at all never reaches that branch, so `defaultHostname` is
      // used as-is. Both paths land here: an app named e.g. `dashboard`
      // would otherwise get a Caddy block for the platform's own host
      // unconditionally, with no drop.yaml `domains:` required to trigger it.
      const finalRefused: string[] = [];
      const routableDomains = domains.filter((hostname) => {
        const problem = platformHostProblem(hostname, { publicUrl: getPublicUrl(), domainSuffix });
        if (problem) {
          this.logger.warn(
            `Refusing route for ${appName}: hostname '${hostname}' is ${problem}`,
            'ROUTER'
          );
          finalRefused.push(hostname);
          return false;
        }
        return true;
      });
      for (const hostname of finalRefused) await this.pruneRoute(appName, hostname);
      if (routableDomains.length === 0) {
        this.logger.warn(
          `App '${appName}' has no routable hostname (every candidate is reserved by the ` +
            'platform); no route was configured',
          'ROUTER'
        );
      }
      domains = routableDomains;

      // DROP-152 browser access gate. Assessed HERE, at emission, and not only
      // at the route that sets the policy: the two are separated in time by
      // anything from a redeploy to a platform upgrade, and a box can stop
      // satisfying the premise in between (HTTPS turned off, a drop.yaml
      // `tls: {disabled: true}` landing on the next deploy, an in-place upgrade
      // leaving drop-net with ICC enabled). An app asked to be protected and
      // not protected must never be silent -- the dashboard would otherwise
      // report it as gated on the strength of the persisted policy alone.
      // The config service is the ONLY way to know an app is gated. If it is
      // unavailable we cannot tell, and "cannot tell" must not read as "not
      // gated" — that is the same permissive-read-of-an-absent-input defect
      // that `canOpen`'s optional policy parameter was. Leave the flag alone
      // and say so rather than clearing it.
      const accessPolicy = this.appConfigService
        ? this.appConfigService.getConfig(appName)?.access
        : undefined;
      const accessKnown = Boolean(this.appConfigService);
      // `domains` here is the post-filter list this method is about to route.
      const accessVerdict = accessPolicy
        ? await this.assessAccessGate(appName, dropYaml, domains)
        : undefined;
      if (accessVerdict && !accessVerdict.enforceable) {
        // `featureEnabled` is the field, not blocker-list shape: a flag-off
        // box carrying a SECOND blocker (e.g. every `none`-isolation dev box
        // also fails `isolation-not-docker`) is still an operator DECISION at
        // its root, not a defect, and must not log ERROR on every boot
        // forever — that would bury the real HTTPS/isolation breaks this log
        // level exists to surface (DROP-153).
        if (!accessVerdict.featureEnabled) {
          this.logger.info(
            `Access gate for '${appName}' is not enforced: an operator has switched off the ` +
              'DROP_FEATURE_ACCESS_GATE kill switch on this platform. No guard was emitted.',
            'ROUTER'
          );
        } else {
          this.logger.error(
            `${describeAccessGateRefusal(appName, accessVerdict)}. Refusing to emit the access ` +
              'guard: this app is NOT protected.',
            'ROUTER'
          );
        }
      }
      // Whether the gate is actually going to be enforced for this app — the
      // condition `accessGuard` keys on.
      const gateEnforced = computeGateEnforced(accessVerdict, Boolean(accessPolicy));
      // Narrower than the inverse of `gateEnforced`: true only when the kill
      // switch is the reason enforcement is off. Keying the hostname filter
      // and the `tls` override below on `gateEnforced` (i.e. relaxing them
      // for every blocker, not just this one) let a tenant trip a SECOND
      // blocker — an extra `domains:` entry (`multi-hostname`), a dropped
      // `publicUrl` — and have their still-gated app served over plaintext,
      // re-opening the same "tenant switches off their own gate" defect a
      // different door (bd86006) already closed once. Only the kill switch
      // may relax them: every other blocker is a defect this box must keep
      // refusing to route around. Keying the filter/override on bare
      // `accessPolicy` (policy presence, not enforceability) has the
      // opposite failure: with the kill switch off, an app whose only
      // hostname is plaintext ended up routed NOWHERE, which is worse than
      // ungated (DROP-153) — hence `!gateWithdrawn` rather than `accessPolicy`
      // alone.
      const gateWithdrawn = Boolean(accessPolicy && accessVerdict && !accessVerdict.featureEnabled);
      // Named once and reused below (hostname filter here, `tls` override in
      // the per-domain loop) rather than repeating `accessPolicy &&
      // !gateWithdrawn` at each site.
      const gateStillAsserted = Boolean(accessPolicy && !gateWithdrawn);
      if (gateStillAsserted) {
        // A gated app is not served on a plaintext or reserved hostname. The
        // inputs that would otherwise disable the gate — a `.localhost` entry
        // in `domains:`, `tls: {disabled: true}` — are TENANT-authored, so
        // honouring them would hand the governed party an off switch for the
        // control governing them. Dropping the hostname keeps the app's real
        // HTTPS address serving and gated.
        const gateSafe = this.gateRoutableHostnames(domains, domainSuffix);
        if (gateSafe.length !== domains.length) {
          this.logger.warn(
            `App '${appName}' carries an access policy; refusing to route it on ` +
              `${domains.length - gateSafe.length} plaintext/reserved hostname(s) that would ` +
              'disable the gate',
            'ROUTER'
          );
        }
        domains = gateSafe;
      }

      // The browser access gate (DROP-152). Computed as ONE value, beside
      // mcpGuard, rather than as a section inside the per-domain loop — that
      // loop already sits 60 lines deep in a 340-line method, and the next
      // guard should be able to follow this shape rather than deepen it.
      const accessGuard = gateEnforced
        ? {
            appName,
            verifyUpstream: `127.0.0.1:${this.config.apiPort}`,
            cookieName: appSessionCookieName(appName),
          }
        : undefined;

      // Configure route for each domain
      let resolvedPublicUrl: string | undefined;
      for (const hostname of domains) {
        const isLocalhost = isLocalhostDomain(hostname);
        // `tls.disabled` is tenant-authored; a gated app does not get to opt
        // out of the transport its session cookie requires. Keyed on
        // `gateStillAsserted`, not `gateEnforced` — see that condition's
        // comment above.
        const tlsDisabled = gateStillAsserted ? false : dropYaml.config?.tls?.disabled;
        const enableSsl = this.config.enableHttps && !isLocalhost && !tlsDisabled;

        // Route key: '/' can appear in neither a folder name nor a hostname, so
        // distinct (app, host) pairs can never share a key. Lowercased, so case
        // variants of one host are one route rather than two Caddy site blocks.
        // Synchronous, directly before the write (a test pins that nothing is awaited
        // between): a record that landed during the awaits above must not get a route.
        if (this.isRouteWithheld(appName)) return;
        const conflict = await this.router.addRoute({
          appName: `${appName}/${hostname.toLowerCase()}`,
          owner: appName, // Bare owning app name — lets removeRoutesForApp find every route this app owns
          hostname,
          pathPrefix: routePathPrefix,
          upstream: `localhost:${port}`,
          ssl: enableSsl,
          redirectHttps: enableSsl,
          tls: customTls
            ? { certFile: customTls.certFile, keyFile: customTls.keyFile }
            : (enableSsl ? { auto: true } : undefined),
          headers: tenantSecurityHeaders,
          // DROP-guarded MCP endpoint (Step 11). Only for an app that DECLARED
          // it — an inferred label must never put a login gate in front of
          // someone's app — and only when the API port is known, since the
          // guard is a proxy to DROP's own verify endpoint.
          //
          // Passed EXPLICITLY, never `...(guard ? {…} : {})`. `addRoute`
          // replaces rather than merges (see its own doc), and it can only
          // remove a guard the caller has actually said is gone — a missing key
          // is indistinguishable from "unchanged". Turning a guard off used to
          // leave it in the Caddyfile for the life of the process.
          mcpAuth: mcpGuard,
          accessAuth: accessGuard,
        }).then(
          () => undefined,
          (err: unknown) => {
            if (err instanceof RouteConflictError) return err;
            throw err;
          }
        );

        if (conflict) {
          this.logger.error(
            `Route for '${hostname}' NOT configured for ${appName}: already routed for app '${conflict.existingOwner ?? 'unknown'}' (${conflict.existingHostname})`,
            'ROUTER'
          );
          continue;
        }

        const protocol = enableSsl ? 'https' : 'http';
        const caddyAvailable = this.caddyServer?.getStatus() === 'running';

        // A same-origin group child is routed onto exactly this one group host;
        // capture the real, fully-resolved public URL (proto + host + route
        // path) so computeAppUrl can hand the dashboard a link that is actually
        // routed. Skip localhost — there is no external URL there, and the
        // dashboard's host:port fallback covers dev.
        if (sameOriginPublicPath !== undefined && !isLocalhost) {
          resolvedPublicUrl = `${protocol}://${hostname}${sameOriginPublicPath}`;
        }

        if (caddyAvailable) {
          this.logger.info(`Route configured: ${protocol}://${hostname} -> localhost:${port}`, 'ROUTER');
        } else {
          this.logger.info(`Route configured: localhost:${port} (Caddy unavailable for ${hostname})`, 'ROUTER');
        }
      }

      // Reconcile the persisted group URL (not set-only). resolvedPublicUrl is
      // the address actually routed this run, or undefined when the app is no
      // longer a same-origin child (route removed, or custom domains added —
      // including the `[]` left by a rejected custom domain). Writing it every
      // time it CHANGES both fills the dashboard link for a group child and
      // CLEARS a stale one, so computeAppUrl can never link to the group host
      // for an app no longer served there (which would load a sibling's app).
      // The change-guard avoids a config write per app on every start.
      if (!opts?.routeOnly && this.appConfigService && resolvedPublicUrl !== appConfig?.publicUrl) {
        await this.appConfigService.updateConfig(appName, { publicUrl: resolvedPublicUrl });
      }

      // Reload Caddy to apply new routes — unless the caller is batching
      // several of these into one trailing reload (opts.skipCaddyReload).
      const reloadOutcome = opts?.skipCaddyReload
        ? ('skipped' as const)
        : await this.reloadCaddyIfRunning();
      if (reloadOutcome === 'failed') {
        this.logger.error(
          `Caddy REJECTED the configuration emitted for '${appName}'. Routing is unchanged, ` +
            'so this app is serving whatever block it had before — and the rejected file is ' +
            'what Caddy will read at its next start.',
          'ROUTER'
        );
      }

      // Written HERE, after the routes are actually emitted and reloaded, not
      // beside the verdict above. Everything in this method runs inside a
      // catch that only logs, so a throw from addRoute or the Caddy reload
      // leaves the PREVIOUS block live — recording "gate applied" before that
      // point asserted a control that had not been installed. The catch arm
      // below records the opposite.
      //
      // The value is `true` for every gated app while ACCESS_GATE_ENFORCEMENT
      // is unavailable: this build emits no access guard at all, so a policy
      // that exists is by definition not applied. It is not a verdict about
      // the box; it is a fact about the binary.
      if (accessKnown) {
        // "Applied" requires THREE things, not one: the box can enforce a gate,
        // this build has an emitter at all, and Caddy actually accepted the
        // configuration carrying it. A rejected `/load` does not throw — it
        // returns false — so without the reload outcome this line recorded
        // "gate applied" for a config Caddy had refused, leaving the previous
        // ungated block live. `skipped` is not success either: the boot path
        // batches reloads, so nothing had reached Caddy yet at this point.
        //
        // `gateWithdrawn` is handled SEPARATELY from the general
        // `!isGateApplied` case: when the kill switch is the only reason
        // enforcement is off, there is no gate to apply at all, so "unapplied"
        // is the wrong axis to record `true` on. Doing so pinned the flag
        // `true` forever (nothing ever clears it while the switch stays off),
        // and `apps.share.ts` drives a full Caddyfile regenerate + reload off
        // that flag on every share/revoke write — an unbounded retry loop for
        // a state that isn't actually broken. Clear it instead.
        await this.stateManager?.setAccessGateUnapplied(
          appName,
          accessVerdict
            ? gateWithdrawn
              ? undefined
              : !isGateApplied({
                  enforceable: accessVerdict.enforceable,
                  enforcementAvailable: ACCESS_GATE_ENFORCEMENT_AVAILABLE,
                  reloadOutcome,
                })
            : undefined
        );
      }
    } catch (error) {
      // A gated app whose route configuration threw is NOT protected: Caddy
      // kept whatever block it had, which does not carry the guard.
      if (this.appConfigService?.getConfig(appName)?.access) {
        await this.stateManager
          ?.setAccessGateUnapplied(appName, true)
          .catch(() => undefined);
      }
      // Surface at error level: a failed reload means this (and every
      // subsequent) route change silently stops applying until an operator
      // intervenes — not a benign "route already exists".
      this.logger.error(`Failed to configure route for ${appName}`, 'ROUTER', error);
    }
  }

  /**
   * Reload Caddy iff it's actually running, and REPORT whether it took.
   *
   * `'skipped'` is not `'ok'`: Caddy not running (or a batching caller
   * deferring the reload) means the emitted config has not reached it, which is
   * a different thing from a config it accepted. The access gate's state flag
   * distinguishes all three, because recording "gate applied" after a reload
   * Caddy REJECTED asserts a control that was never installed — and a rejected
   * `/load` does not throw, so the surrounding catch never sees it.
   */
  private async reloadCaddyIfRunning(): Promise<'ok' | 'failed' | 'skipped'> {
    if (!this.caddyServer || this.caddyServer.getStatus() !== 'running') return 'skipped';
    return (await this.caddyServer.reload()) ? 'ok' : 'failed';
  }

  /**
   * Whether a browser access gate (DROP-152) can actually be enforced for this
   * app, resolved from the platform's own live view.
   *
   * THE only resolution. The route reaches it through `PlatformOps`, route
   * emission and the boot sweep call it directly — so there is one answer per
   * app, not a platform answer and a route answer that have to be argued into
   * agreement. An earlier shape had the route re-derive the same five inputs
   * from `runtime-config` + `AppConfig`; the claim that it could only ever be
   * optimistic was prose with nothing pinning it, and it was already
   * falsifiable on `authEnabled`.
   *
   * Two resolution rules are load-bearing:
   *
   *  - **Tenant `tls: {disabled: true}` is IGNORED.** It is authored in the
   *    app's own `drop.yaml`, so honouring it would let the tenant switch off
   *    a governance control an admin set, by editing one line in a file they
   *    own. `handleConfigureRoute` correspondingly refuses to honour it for a
   *    gated app, so this is not an optimistic read — it is the policy.
   *  - **Non-HTTPS hostnames are dropped, not tolerated.** A `.localhost`
   *    entry in a tenant's `domains:` would otherwise flip `httpsEffective`
   *    false for the app's real HTTPS hostname too. A gated app is not routed
   *    on a plaintext host at all (again enforced at emission); if that leaves
   *    no hostname, the verdict is `no-https`.
   *
   * `parsed` lets `handleConfigureRoute` hand over the `drop.yaml` it has
   * already read, so the common path parses once.
   */
  private async assessAccessGate(
    appName: string,
    parsed?: DropYamlParseResult,
    /**
     * The hostnames the caller is ACTUALLY about to route this app on.
     *
     * Load-bearing. Without it this method resolved its own list straight from
     * the tenant's `drop.yaml`, while `handleConfigureRoute` routed the
     * ownership-filtered `acceptedCustomDomains` (falling back to the default
     * host). A tenant could make the two disagree with one line of a file they
     * own — a second `domains:` entry trips `multi-hostname`, a reserved one
     * empties the list and trips `no-https` — at which point the verdict
     * refuses, no guard is emitted, and **the app is still served, ungated**.
     *
     * That is the same off-switch already closed for `tls: {disabled: true}`
     * and for `.localhost` entries, reached through a third door. The verdict
     * now describes the set that is really being emitted.
     */
    routedHostnames?: string[]
  ): Promise<AccessGateVerdict> {
    const dropYaml =
      parsed ?? (await parseDropYaml(path.join(this.config.appsDirectory, appName)));
    const config = this.appConfigService?.getConfig(appName);
    const state = this.stateManager?.getApp(appName);
    const suffix = this.config.domainSuffix || 'localhost';

    const declared = dropYaml.success ? dropYaml.config?.domains : undefined;
    const hasCustomDomains = Boolean(declared && declared.length > 0);
    let hostnames: string[] = hasCustomDomains
      ? (declared as string[])
      : [`${appName}.${suffix}`];
    // A same-origin monorepo child is routed onto the shared group host —
    // mirroring handleConfigureRoute's own branch, which is also why a gate on
    // a single child is refused outright below.
    if (config?.group && dropYaml.success && dropYaml.config?.route && !hasCustomDomains) {
      hostnames = [`${config.group}.${suffix}`];
    }
    // The caller's list wins when it has one — see `routedHostnames`.
    hostnames = this.gateRoutableHostnames(routedHostnames ?? hostnames, suffix);

    return assessAccessGate({
      featureEnabled: this.config.enableAccessGate,
      isolation: this.config.isolation === 'docker' ? 'docker' : 'none',
      authEnabled: this.config.enableApiAuth,
      httpsEffective: resolveHttpsEffective(hostnames, {
        enableHttps: this.config.enableHttps,
        isLocalhost: isLocalhostDomain,
      }),
      networkIsolation: getTenantNetworkIsolation(),
      // The login host the gate's first hop redirects to, and the value
      // `reservedHosts()` is derived from.
      publicUrl: getPublicUrl(),
      hostnameCount: hostnames.length,
      apiPortUsable: Number.isInteger(this.config.apiPort) && this.config.apiPort > 0,
      // The strict pattern, not the folder-drop one: this name is written into
      // Caddy directives as a literal, and an unparseable directive rejects
      // the whole file.
      appNameSafe: isValidAppName(appName),
      // `group` lives in AppConfig for a CHILD and in AppState for the
      // container (expandMonorepo writes `{ group, isGroupContainer }` to state
      // only). Reading config alone left the container gateable: an admin could
      // persist a policy on an app that serves nothing, while the children
      // holding the data stayed open on the group host.
      group: config?.group ?? state?.group,
      isGroupContainer: state?.isGroupContainer === true,
    });
  }

  /**
   * The hostnames a GATED app may be routed on: reserved hosts and plaintext
   * hosts removed. Shared by the verdict and by route emission so the set the
   * verdict is about is the set that is actually served.
   */
  private gateRoutableHostnames(hostnames: string[], suffix: string): string[] {
    return hostnames.filter(
      (hostname) =>
        !platformHostProblem(hostname, { publicUrl: getPublicUrl(), domainSuffix: suffix }) &&
        this.config.enableHttps &&
        !isLocalhostDomain(hostname)
    );
  }

  /**
   * Re-emit one app's Caddy route blocks from its CURRENT config and reload
   * Caddy, without stopping, rebuilding or restarting it. See
   * `PlatformOps.reconfigureRoute` for why this exists.
   */
  private async reconfigureRoute(appName: string): Promise<void> {
    // A suspended app's routes are withdrawn, not rewritten, and BEFORE the busy
    // check: a deploy in flight must not leave a route that was meant to go (the
    // add gate keeps that deploy from writing one). The exact attribution.
    if (isStillEnforced(appName)) {
      await this.router?.removeRoutesForApp(appName);
      this.logger.info(`Withdrew the routes of ${appName}: it is held (${refusalForApp(appName)?.reason})`, 'ROUTER');
      return;
    }
    // Not isBusy: an upload writes the folder, never a route, and refusing here
    // would leave a route that was meant to be withdrawn live.
    if (this.appsInProgress.has(appName) || this.gitReserved.has(appName)) {
      // A deploy in flight will write the route itself when it starts the app;
      // racing it here could emit a block for a port that is about to change.
      throw new AppInProgressError(appName);
    }
    // CHECK-then-ACT is not enough: a deploy starting immediately after the
    // check would race this, and because DROP reuses freed ports the losing
    // write can point a hostname at a port a different tenant's app now owns.
    // Hold the guard for the duration, like every other lifecycle path.
    this.appsInProgress.add(appName);
    try {
      // AppConfig is the source of truth for ports (see the two-phase
      // reconciliation in syncStateWithConfigs); AppState is the fallback for
      // an app whose config has not been written yet.
      const port =
        this.appConfigService?.getConfig(appName)?.port ?? this.stateManager?.getApp(appName)?.port;
      if (!port) {
        // Nothing is routed for an app with no port. Not an error: a stopped or
        // never-deployed app's gate takes effect the next time it is routed.
        this.logger.info(
          `No route to reconfigure for '${appName}' - it has no assigned port`,
          'ROUTER'
        );
        return;
      }

      await this.handleConfigureRoute(appName, port, { routeOnly: true });
    } finally {
      this.appsInProgress.delete(appName);
    }
  }

  /**
   * Drop guest ids that appear in an app's `access.guests` but have no backing
   * guest record (DROP-155).
   *
   * SELF-HEALING, not enforcement. Nothing is granted by a stale entry
   * regardless — `verifyAppGuestSessionToken` re-reads the guest record live on
   * every request and refuses when it is gone — so this is about keeping
   * `guests` readable as the authoritative list of who currently holds access.
   * An operator (and the dashboard's own share panel) must be able to answer
   * "who can open this app" from the policy without cross-checking a second
   * store, and a revoke interrupted between its two writes would otherwise
   * leave a name on that list forever.
   *
   * CORRUPT STORE => SKIP ENTIRELY. This is the single most important line in
   * the method, and it is the direction that is not obvious: with the store
   * unreadable, "this guest has no record" cannot be distinguished from "this
   * guest exists and we cannot see it" — so a pass that pruned what it could
   * see would convert ONE unreadable file into permanent deletion of every
   * guest grant on the estate, on a boot nobody was watching. `reapGuest`
   * refuses internally for the same reason; this returns before enumerating so
   * the log line says what actually happened.
   *
   * Reaping through `reapGuest` rather than calling `pruneGuestEntries`
   * directly: an id with no record may still have live INVITES bound to it,
   * and the reaper is what removes both. It is idempotent and safe on an id
   * the store has never heard of, which is exactly the case here.
   *
   * Best-effort and never fatal — a failure here costs list hygiene, not
   * access control, and must not stop the platform booting.
   */
  /**
   * Reap guest records whose retention window has elapsed (DROP-155).
   *
   * A DIFFERENT question from `pruneStaleGuestGrants`, which reconciles the
   * two stores against each other. This one is about how long DROP keeps an
   * email address belonging to someone who never opened an account — the
   * plan's own risk register promised a window and, until this existed,
   * there was none.
   *
   * Reaping removes the GRANT as well as the record, because they are the
   * same operation: `reapGuest` revokes the app-config entry first, then its
   * own bookkeeping. An expired guest therefore loses access, which is the
   * intent — a grant nobody has used inside the window has outlived its
   * reason — rather than a side effect to be worked around.
   *
   * `listExpiredGuests` returns nothing while the store is corrupt, so this
   * inherits the same refuse-to-destroy-what-we-cannot-read posture as every
   * other guest path without restating it.
   */
  private async sweepGuestRetention(): Promise<void> {
    try {
      const guests = getAppGuestManager();
      const expired = guests.listExpiredGuests();
      if (expired.length === 0) return;

      for (const guest of expired) {
        await guests.reapGuest(guest.id);
      }
      // The ID, never the address — see the note on the activity log in
      // `apps.share.ts`. A retention sweep that logged what it deleted would
      // put the personal data back into a store with a longer life than the
      // one it just removed it from.
      this.logger.info(
        `Reaped ${expired.length} guest record(s) past the retention window`,
        'ACCESS'
      );
    } catch (error) {
      this.logger.warn('Guest retention sweep failed', 'ACCESS', error);
    }
  }

  private async pruneStaleGuestGrants(): Promise<void> {
    try {
      const guestManager = getAppGuestManager();
      if (guestManager.isCorrupt()) {
        this.logger.warn(
          'Guest store is unreadable — skipping the stale-guest-grant sweep entirely. ' +
            'Guest sessions are being refused while this persists; no grant has been removed.',
          'ACCESS'
        );
        return;
      }

      const configs = this.appConfigService?.getAllConfigs() ?? [];
      const stale = new Set<string>();
      for (const config of configs) {
        for (const guestId of config.access?.guests ?? []) {
          if (!guestManager.guestExists(guestId)) stale.add(guestId);
        }
      }
      if (stale.size === 0) return;

      for (const guestId of stale) {
        await guestManager.reapGuest(guestId);
      }
      this.logger.info(
        `Pruned ${stale.size} guest grant(s) with no backing record`,
        'ACCESS'
      );
    } catch (error) {
      this.logger.warn('Stale-guest-grant sweep failed', 'ACCESS', error);
    }
  }

  /**
   * Report every persisted access-gate policy this box cannot enforce
   * (DROP-152), and record the resulting `accessGateUnapplied` state for
   * each app. A REPORTER — it never touches Caddy.
   *
   * A SWEEP, not a startup constraint. `assertStartupConstraints` runs before
   * the config layer loads -- so it cannot see any app's policy -- and it
   * throws to exit the process, which would let one tenant's gate declaration
   * refuse to boot the entire fleet. This logs and returns.
   *
   * DELIBERATELY does not re-emit any app's route to strip a stale guard out
   * of Caddy when the DROP_FEATURE_ACCESS_GATE kill switch is off, even
   * though a guard already loaded stays there until that app's next route
   * event. An earlier version of this method did exactly that (via
   * `reconfigureRoute`), which sounded like the safe move but was not:
   *
   *  - it ran in `start()` BEFORE boot reconciliation and the watcher have
   *    routed anything, when `RouterService.routes` is still nearly empty and
   *    never seeded from disk — so `addRoute`'s `regenerateConfig()` wrote a
   *    Caddyfile describing only the handful of apps this sweep had touched
   *    so far, truncating every OTHER app on the box. That is strictly worse
   *    than the stale guard it was meant to fix, and batching the reloads
   *    (tried in an earlier round) does not close the window: the file write
   *    happens inside `addRoute` regardless of `skipCaddyReload`, which only
   *    defers the `caddy reload` admin-API call;
   *  - it bought little even ignoring that risk. `/verify` admits (204,
   *    `gate-disabled`) whenever `isAccessGateEnabled()` is false, so a stale
   *    guard cannot lock anyone out any more — it costs an extra hop, not
   *    availability. And `handleConfigureRoute` already drops the guard
   *    through the ORDINARY emission path once its own `gateWithdrawn`
   *    condition is true, so the guard clears itself on this app's next
   *    deploy, restart, or boot-reconcile pass regardless of anything this
   *    method does.
   *
   * `setAccessGateUnapplied` is still cleared (never set) for a gated app
   * while the switch is off: there is no gate to apply, so "unapplied" is
   * the wrong axis to assert `true` on — see `handleConfigureRoute`'s own
   * `gateWithdrawn` handling, which this mirrors.
   *
   * The kill-switch-off case is reported as ONE aggregate line naming every
   * affected app, not a per-app message — mirroring the `unenforceable`
   * summary below. An earlier version distinguished running vs. stopped
   * (reading `runtime.getAllStatus()`) and monorepo group members (reading
   * `assessAccessGate()`, which opens with a `parseDropYaml` parse) per app,
   * but all three branches ended in the same "no action is required" text,
   * so the distinction cost real boot time — a `listContainers` + N
   * `inspect` + a per-container `stats` call under docker, plus a
   * `parseDropYaml` per gated app — to choose between wording nobody acted
   * on differently.
   */
  private async sweepAccessGates(): Promise<void> {
    const configs = this.appConfigService?.getAllConfigs() ?? [];
    const unenforceable: string[] = [];
    const withdrawn: string[] = [];

    for (const config of configs) {
      if (!config.access) {
        // Not `continue`: a gate removed while the platform was down must
        // clear the flag, or the estate view reports "gate not applied" for an
        // app that no longer has a gate. The write is change-guarded, so this
        // is a no-op for the overwhelming majority of apps that never had one.
        await this.stateManager?.setAccessGateUnapplied(config.name, undefined);
        continue;
      }
      if (!this.config.enableAccessGate) {
        // There is no gate to apply while the switch is off, so "unapplied"
        // is the wrong axis to record `true` on (mirrors the route-emission
        // fix). Collected for the aggregate line below rather than logged
        // per app — every app in this state ends at the same "no action is
        // required" fact regardless of whether it is running or part of a
        // monorepo group.
        await this.stateManager?.setAccessGateUnapplied(config.name, undefined);
        withdrawn.push(config.name);
        continue;
      }
      const verdict = await this.assessAccessGate(config.name);
      if (!verdict.enforceable) {
        unenforceable.push(config.name);
        this.logger.error(describeAccessGateRefusal(config.name, verdict), 'ROUTER');
      }
      // 'skipped': the sweep reads persisted state at boot and emits nothing,
      // so it can never assert that Caddy is carrying the guard.
      await this.stateManager?.setAccessGateUnapplied(
        config.name,
        !isGateApplied({
          enforceable: verdict.enforceable,
          enforcementAvailable: ACCESS_GATE_ENFORCEMENT_AVAILABLE,
          reloadOutcome: 'skipped',
        })
      );
    }

    if (withdrawn.length > 0) {
      this.logger.info(
        `${withdrawn.length} app(s) carry an access-gate policy that is not enforced ` +
          `(DROP_FEATURE_ACCESS_GATE is switched off): ${withdrawn.join(', ')}. Any guard ` +
          'already in Caddy for these apps stays there until their next route emission, but ' +
          '/verify is admitting every request in the meantime — no action is required.',
        'ROUTER'
      );
    }

    if (unenforceable.length > 0) {
      this.logger.error(
        `${unenforceable.length} app(s) have an access-gate policy this platform cannot enforce: ` +
          `${unenforceable.join(', ')}. They are NOT protected.`,
        'ROUTER'
      );
    }
  }

  /**
   * The shim tenant-authored build commands are executed through.
   *
   * Under docker isolation this returns a runner that executes `install`,
   * `build` and any drop.yaml hook INSIDE an ephemeral build container (own
   * user, `CapDrop: ALL`, no docker socket). Returning `undefined` makes the
   * builder fall back to `executeCommand`, i.e. a plain host `child_process`
   * running as the platform user — who is in the `docker` group on an
   * isolation=docker box and therefore root-equivalent. A tenant `postinstall`
   * on that path reaches every other tenant's data, `encryption.key` and
   * `api-credentials.json`.
   *
   * It exists as a helper because BOTH build entry points must use it and one
   * of them silently did not: `handleBuildApp` built this inline while
   * `handleAppUpdate` — the path every upload and git REDEPLOY of an existing
   * app takes — passed no `execCommand` at all. Keep both call sites on this
   * method; a third build path must call it too.
   *
   * It also returns the toolchain id the build installs dependencies with, so
   * the two can never come from different sources: `toolchainIdFor` is the one
   * producer (docker: the image the build container runs; host isolation: the
   * `node` tenants would get, probed in a platform-owned dir). `null` is
   * "unknown" (no move, no stamp).
   *
   * Third, the app's aside ROOT (`nodeModulesAsideDir`): the platform-owned
   * directory under which a build parks a stale node_modules in its own slot
   * (`<root>/<hash of the build's path>/parked`) while its replacement installs.
   * It is outside the app tree and the watcher, and not under `data/temp/<app>`
   * (upload and MCP staging use bare app names there; a leading dot can never be
   * an app name). Only the shared parent is created here, 0700; the slot is made
   * by the build. It is per APP, and a build sweeps every slot but its own, so
   * the one-build-per-app rule (appsInProgress, backed by BuilderService.build())
   * is what makes that safe. Restored at boot by restoreParkedNodeModules, and
   * swept by purgeAppArtifacts when the app is removed.
   */
  private async buildToolchainFor(
    appType: AppType,
    appName: string
  ): Promise<{
    execCommand: ReturnType<typeof createContainerExecCommand> | undefined;
    toolchainId: string | null;
    nodeModulesAsideDir: string;
  }> {
    const nodeModulesAsideDir = await this.nodeModulesAsideDirFor(appName);

    // Host isolation: there is no build container, and running the command on
    // the host is the intended behaviour, not a fallback.
    if (this.config.isolation !== 'docker') {
      return {
        execCommand: undefined,
        toolchainId: await this.buildToolchainIdFor(appType),
        nodeModulesAsideDir,
      };
    }

    // FAIL CLOSED. Configured for docker isolation but without a container
    // runtime is not "run it on the host anyway" — that silently converts a
    // misconfiguration (or a shutdown window, where stop() nulls the runtime
    // while a build is still going) into executing an untrusted command
    // unconfined as a user in the docker group. Refuse instead: the build
    // fails loudly, the previously-deployed version keeps serving, and the
    // operator sees a config error rather than an invisible sandbox bypass.
    if (this.runtime?.type !== 'docker') {
      throw new Error(
        'Refusing to build: DROP_ISOLATION=docker but no container runtime is available. ' +
          'Building would run this app’s install/build commands directly on the host.'
      );
    }

    return {
      execCommand: createContainerExecCommand(
        (this.runtime as import('../managers/runtime').ContainerManager).docker,
        appType,
        appName
      ),
      toolchainId: await this.buildToolchainIdFor(appType),
      nodeModulesAsideDir,
    };
  }

  /** `<dropRoot>/data/temp/.node-modules-aside/<app>`; creates only the parent, 0700. */
  private async nodeModulesAsideDirFor(appName: string): Promise<string> {
    const asideRoot = this.nodeModulesAsideRootOf(appName);
    await fs.mkdir(path.dirname(asideRoot), { recursive: true, mode: 0o700 });
    return asideRoot;
  }

  /** The aside root of one app, creating nothing. The ONE place the path is built. */
  private nodeModulesAsideRootOf(appName: string): string {
    return path.join(this.config.dropRoot, 'data', 'temp', NODE_MODULES_ASIDE_DIR, appName);
  }

  /**
   * Boot: put back any node_modules a build parked and never settled (a crash
   * between the park and the settle, or a restore that failed), BEFORE anything
   * is started or reconciled. Per known app (config or state), the slot of its
   * source path and, when the persisted `currentRelease` path passes
   * `isReleasePathOf` (never trusted raw: it becomes a rename target), of that
   * release too. The slot is a pure function of the path, so nothing is read
   * back off disk. Never throws and never blocks boot: a failure is a generic
   * warning and the parked tree stays for the next build or boot.
   *
   * PRECONDITION: nothing has started a build yet (called from
   * initializeServices, before the watcher). Under isolation=none, PM2
   * processes outlive a platform restart and may be running now; restoring only
   * puts the previous tree back where a build removed it.
   */
  private async restoreParkedNodeModules(): Promise<void> {
    const names = new Set<string>([
      ...(this.appConfigService?.getAllConfigs() ?? []).map((cfg) => cfg.name),
      ...(this.stateManager?.getAllApps() ?? []).map((app) => app.name),
    ]);
    for (const name of names) {
      try {
        const asideRoot = this.nodeModulesAsideRootOf(name);
        const paths = [this.sourcePathOf(name)];
        const release = this.appConfigService?.getConfig(name)?.currentRelease?.path;
        if (release && this.releaseStore?.isReleasePathOf(name, release)) paths.push(release);
        for (const appPath of paths) {
          const outcome = await restoreParkedTree(appPath, asideRoot);
          if (outcome === 'restored') {
            this.logger.info(`Restored an unsettled node_modules for ${name}`, 'BUILD');
          }
        }
      } catch {
        this.logger.warn(`Could not check for an unsettled node_modules of ${name}`, 'BUILD');
      }
    }
  }

  /**
   * One-shot, on the first boot of the release that introduced the toolchain
   * marker: stamp every existing node_modules that has no marker with the
   * toolchain that runs it now — each known app's source folder, its current and
   * previous release, and its rollback snapshot. Valid because nothing has
   * changed the toolchain since those trees were built. Without it, the first
   * build of every app would read its unmarked tree as foreign and reinstall it
   * from empty, and the start guard could never tell an old tree from a current
   * one.
   *
   * Under docker, every unmarked tree is stamped PRE_MARKER_DOCKER_TOOLCHAIN,
   * the tenant image every pre-marker tree was built in, whatever the image is
   * now. On a box that first boots this code on a later image (an upgrade that
   * skips the release that introduced the marker), those trees then read
   * `stale`: the boot reconcile redeploys the running ones and the start guard
   * refuses the rest, instead of an unmarked Node 20 tree starting on the new
   * image. Under none the probed host Node is trusted to be the one that built
   * them; a host Node upgrade in the same restart is the recorded residual.
   *
   * Done when data/drop-svc/toolchain-backfill.json exists. The flag is written
   * only after a pass in which every node app's id resolved and nothing threw.
   * Until then builds get no id, and the first build asks for the backfill
   * again (see buildToolchainIdFor), so a host probe that failed at boot never
   * leaves a gated build stripping markers for the rest of the process. Never
   * throws.
   *
   * PRECONDITION (the tenant-file writer's): no tenant can write these trees now.
   * Docker: runtime containers mount the app read-only, and the pass that matters
   * runs at boot, before any build (a build container orphaned by a crash is the
   * known residual); releases and snapshots are platform-owned. None: tenants run
   * as the platform uid, so there is no boundary to defend, also when the pass is
   * retried after boot.
   */
  private backfillToolchainMarkers(): Promise<void> {
    if (this.toolchainBackfilled) return Promise.resolve();
    this.toolchainBackfill ??= this.runToolchainBackfill()
      .catch(() => {
        this.logger.warn('Could not stamp the existing node_modules; trying again later', 'BUILD');
      })
      .finally(() => {
        this.toolchainBackfill = null;
      });
    return this.toolchainBackfill;
  }

  private async runToolchainBackfill(): Promise<void> {
    const flagPath = path.join(this.config.dropRoot, 'data', 'drop-svc', 'toolchain-backfill.json');
    try {
      await fs.access(flagPath);
      this.toolchainBackfilled = true;
      return;
    } catch {
      // Not done yet.
    }

    const names = new Set<string>([
      ...(this.appConfigService?.getAllConfigs() ?? []).map((cfg) => cfg.name),
      ...(this.stateManager?.getAllApps() ?? []).map((app) => app.name),
    ]);
    const ids = new Map<AppType, string | null>();
    let complete = true;
    let stamped = 0;
    const stampIds = new Set<string>();
    for (const name of names) {
      const config = this.appConfigService?.getConfig(name);
      const type = (this.stateManager?.getApp(name)?.type ?? config?.type ?? 'unknown') as AppType;
      if (!NODE_MODULES_BUILD_TYPES.includes(type)) continue;
      try {
        if (!ids.has(type)) ids.set(type, await this.toolchainIdForBuild(type));
        const id = ids.get(type);
        if (!id) {
          complete = false;
          break; // the probe failed: asking again per app only multiplies its timeout
        }
        const stampId =
          this.config.isolation === 'docker' && PRE_MARKER_DOCKER_TOOLCHAIN ? PRE_MARKER_DOCKER_TOOLCHAIN : id;
        stampIds.add(stampId);
        const trees = [this.sourcePathOf(name, config)];
        const releases = [
          config?.currentRelease?.path,
          config?.previousRelease?.path,
          config?.pendingPromotion?.releasePath,
        ];
        for (const release of releases) {
          if (release && this.releaseStore?.isReleasePathOf(name, release)) trees.push(release);
        }
        for (const tree of trees) {
          if (await backfillToolchainMarker(tree, stampId)) stamped++;
        }
        if (await getRollbackStore()?.backfillToolchain(name, stampId)) stamped++;
      } catch {
        complete = false;
        this.logger.warn(`Could not stamp the existing node_modules of ${name}`, 'BUILD');
      }
    }

    if (!complete) {
      this.logger.warn('Existing node_modules are not all stamped yet; trying again later', 'BUILD');
      return;
    }
    this.toolchainBackfilled = true;
    this.logger.info(`Stamped ${stamped} existing node_modules with the Node toolchain that built them`, 'BUILD');
    try {
      const record = { completedAt: new Date().toISOString(), toolchains: [...stampIds] };
      await writeJsonAtomic(flagPath, record, { mode: 0o600 });
    } catch {
      this.logger.warn('Could not record the node_modules backfill; it runs again next boot', 'BUILD');
    }
  }

  /**
   * Whether the tree this node-runtime app runs from was built for another Node runtime.
   * False when the toolchain is unknown (non-node type, failed host probe), and
   * before the backfill has run: the redeploy it asks for would build with no
   * id, which strips the marker and keeps the old tree. checkTree only reads,
   * through the no-follow reader, so a live tenant cannot redirect it.
   */
  private async servingTreeIsStale(config: AppConfig): Promise<boolean> {
    return this.treeIsStale(this.servingPathOf(config.name, config), this.appTypeOf(config.name, config));
  }

  /** servingTreeIsStale for any tree the app could run from. */
  private async treeIsStale(treePath: string, type: AppType): Promise<boolean> {
    const id = await this.staleCheckToolchainId(type);
    return id !== null && (await checkTree(treePath, id)) === 'stale';
  }

  /** The id a tree is checked against, or null when nothing can be stale (see servingTreeIsStale). */
  private async staleCheckToolchainId(type: AppType): Promise<string | null> {
    if (!this.toolchainBackfilled || !NODE_RUNTIME_TYPES.includes(type)) return null;
    return this.toolchainIdForBuild(type);
  }

  private appTypeOf(appName: string, config?: AppConfig | null): AppType {
    return (this.stateManager?.getApp(appName)?.type ?? config?.type ?? 'unknown') as AppType;
  }

  /**
   * The start guard: refuse to run a tree built for another Node runtime. The
   * pre-checks run before their path's first side effect, so their refusal
   * leaves the app as it was. buildStartSpec runs it too, as the backstop for
   * start paths with no pre-check; that one runs after its caller's side
   * effects. Only `stale` is refused: a tree a build never stamps (a custom
   * install) reads `unmarked` and starts.
   *
   * The type defaults to the one the start will detect in `treePath`, the
   * backstop's own input, so a tree whose type differs from the recorded one
   * (an older release or snapshot) is judged the same way by both.
   */
  private async assertDependenciesCurrent(appName: string, treePath: string, type?: AppType): Promise<void> {
    if (await this.dependenciesAreStale(appName, treePath, type)) throw new StaleDependenciesError(appName);
  }

  private async dependenciesAreStale(appName: string, treePath: string, type?: AppType): Promise<boolean> {
    if (!this.toolchainBackfilled) return false;
    return this.treeIsStale(treePath, type ?? (await this.startTypeOf(appName, treePath)));
  }

  /** The type a start of `treePath` will detect; the recorded type when detection fails. */
  private async startTypeOf(appName: string, treePath: string): Promise<AppType> {
    const detection = await this.detector?.detect(treePath, { silent: true }).catch(() => null);
    return (detection?.type ?? this.appTypeOf(appName)) as AppType;
  }

  /**
   * A build's toolchain id: none until the backfill has run, so a build never
   * parks or strips the marker of a tree the backfill has yet to vouch for.
   * Asks for the backfill first, so a pass that failed at boot is retried.
   */
  private async buildToolchainIdFor(appType: AppType): Promise<string | null> {
    await this.backfillToolchainMarkers();
    return this.toolchainBackfilled ? this.toolchainIdForBuild(appType) : null;
  }

  /**
   * The build's toolchain id from the one producer. The host probe runs in its
   * own empty directory, data/drop-svc/toolchain-probe (0700): platform-owned,
   * never a tenant path or the shared temp dir, and not data/drop-svc itself,
   * which holds the platform's state files.
   */
  private async toolchainIdForBuild(appType: AppType): Promise<string | null> {
    const isolation = this.config.isolation === 'docker' ? 'docker' : 'none';
    const probeCwd = path.join(this.config.dropRoot, 'data', 'drop-svc', 'toolchain-probe');
    if (isolation === 'none') await fs.mkdir(probeCwd, { recursive: true, mode: 0o700 });
    return toolchainIdFor(isolation, appType, probeCwd);
  }

  /**
   * Handle app update events (file changes in existing apps)
   * Stops the running process, rebuilds, and restarts on the same port
   *
   * @returns true only when the new build is serving (a hot-reload or a
   * successful cutover); false for every refusal, early return, held build and
   * failure — a failed rebuild also restores 'running' with an error, and the
   * early returns leave the app 'running' with none, so status alone cannot
   * tell them apart.
   */
  private async handleAppUpdate(
    appName: string,
    appPath: string,
    reason: string,
    bypassCooldown?: boolean,
    actor?: DeployActorInfo
  ): Promise<boolean> {
    if (!this.runtime || !this.stateManager || !this.detector || !this.builder) return false;

    // A suspended app is refused FIRST: before the stale-tree and container
    // exemptions below (a stopped app's stale marker is tenant-forgeable), and
    // before anything is claimed, charged or built.
    if (suspendedUpdateRefusal(appName)) {
      this.logger.info(`Dropped update for ${appName} - app is suspended`, 'UPDATE');
      return false;
    }

    // A backup is taking a snapshot (P2-5b). Deferring rather than dropping:
    // the watcher re-arms once the lock clears, and an API/webhook caller has
    // already been told the deploy was accepted — so this is logged at info,
    // not debug, for the same reason the appsInProgress skip below is.
    if (this.isQuiesced()) {
      this.logger.info(
        `Deferring update for ${appName} — deploys are quiesced for a backup`,
        'BACKUP'
      );
      return false;
    }

    // Skip apps currently being cloned by git deploy
    if (this.gitDeployService?.isCloning(appName)) return false;

    // Skip apps currently being uploaded (PRD-039)
    if (this.uploadDeployService?.isUploading(appName)) return false;

    // Skip if already processing this app (e.g., during initial deployment).
    // An explicit redeploy that's dropped here is logged at info - the API/
    // webhook caller has already reported success, so a silent debug-level
    // drop would hide the fact that nothing actually happened.
    if (this.inProgressSkip(appName, bypassCooldown)) return false;

    // A monorepo container (root drop.yaml has `services:`) is a group descriptor, never a buildable
    // app — the app:detected interception (see the detectedSub handler above) expands it into child
    // apps and never builds it. The git-deploy path registers the container in state, so without this
    // guard its app:update would fall through to detect-as-`unknown` → "No build strategy found". On an
    // EXPLICIT redeploy (bypassCooldown) re-expand — git pull refreshed the container and the children
    // are copies that must be re-materialized — via the same idempotent expandMonorepo path the
    // interception uses. On an incidental watcher file-settle (bypassCooldown false) skip: the
    // interception already expanded the children this deploy, and re-expanding would fs.rm/fs.cp their
    // folders out from under an in-flight build.
    const containerYaml = await parseDropYaml(appPath);
    if (isMonorepoContainer(containerYaml)) {
      if (bypassCooldown) {
        await this.reExpandContainer(appName, appPath, containerYaml.config, actor);
      } else {
        this.logger.debug(
          `Skipping update for monorepo container '${appName}' - not a buildable app`,
          'UPDATE'
        );
      }
      // A container is never itself built, so there is no build to report.
      return false;
    }

    // The mirror of the container guard above, and deliberately AFTER it so the
    // container is identified positively (by its own `services:` map) before
    // anything is refused for being grouped — otherwise a container that ever
    // gained a `group` in its AppConfig would stop re-expanding, silently.
    //
    // An INCIDENTAL file-settle on a materialized CHILD is almost always the
    // container's own fs.cp landing in that folder, so rebuilding here races
    // the expansion that is writing the files: the child rebuilds against a
    // half-copied tree, and a static child ends up serving a build output that
    // was replaced underneath it.
    //
    // Only the incidental path is refused. An explicit redeploy still runs —
    // refusing it would be worse — though note such a build lands in a tree the
    // container will fs.rm on its next expansion, so it survives only until the
    // next group redeploy. Redirecting that path to the container is follow-up
    // work, not something to guess at here.
    if (!bypassCooldown && this.isGroupedChild(appName)) {
      this.logger.debug(
        `Skipping incidental update for grouped child '${appName}' — its monorepo container owns rebuilds`,
        'MONOREPO'
      );
      return false;
    }

    // An explicit update (upload, git, API) to a service whose group's container
    // is busy - being re-expanded, or torn down - would build a tree that is
    // being rewritten. The expansion's own calls for its children say so in
    // their reason, and pass.
    if (bypassCooldown && reason !== 'monorepo re-expansion' && this.isGroupBusy(appName)) {
      this.logger.info(`Dropped redeploy for ${appName} - its monorepo group is busy`, 'MONOREPO');
      return false;
    }

    // Skip if app was just deployed (adaptive cooldown to prevent loops), UNLESS
    // this is an explicit redeploy (bypassCooldown): the cooldown exists to stop
    // a build's own file writes from re-triggering the watcher, which an
    // explicit redeploy is not - and the watcher never sets this flag, so the
    // bypass can't leak into that loop-prevention path.
    // The window is max(5s, lastBuildDuration * 2) so Docker builds that take
    // minutes don't immediately re-trigger from their own output files.
    if (!bypassCooldown) {
      const lastDeployTime = this.appDeployTimes.get(appName);
      if (lastDeployTime && Date.now() - lastDeployTime < this.getEffectiveCooldownMs(appName)) {
        this.logger.debug(`Skipping update for ${appName} - within cooldown period`, 'UPDATE');
        return false;
      }
    }

    const appState = this.stateManager.getApp(appName);
    if (!appState) {
      // App not yet registered - this can happen during initial deployment
      // when file changes are detected before app:detected is fully processed
      this.logger.debug(`Skipping update for ${appName} - not yet registered`, 'UPDATE');
      return false;
    }

    // A user-stopped app must not be resurrected by a file-change hot-reload
    // (or an explicit redeploy). Every other deploy path guards on this
    // (detectedSub, buildSub); without it, any edit or touch to a stopped
    // app's files (git pull, editor autosave) silently rebuilds and restarts
    // it against the user's explicit `drop stop`.
    //
    // Except an explicit redeploy of a tree built for another Node runtime:
    // the start guard refuses to start it and tells the user to redeploy, and
    // this is the only path that rebuilds it.
    const rebuildsStaleTree = await this.rebuildsStaleTree(appName, appState, bypassCooldown === true);
    if (rebuildsStaleTree) {
      this.logger.info(`Redeploying stopped ${appName} to rebuild dependencies for the current Node runtime`, 'UPDATE');
    }
    if (appState.status === 'stopped' && !rebuildsStaleTree) {
      if (bypassCooldown) {
        this.logger.info(`Dropped redeploy for ${appName} - app was stopped by user`, 'UPDATE');
      } else {
        this.logger.debug(`Skipping update for ${appName} - app was stopped by user`, 'UPDATE');
      }
      return false;
    }

    // Remember the current port and whether the app was running
    const originalPort = appState.port;
    const wasRunning = appState.status === 'running';
    const statusAtEntry = appState.status;

    // GUARDRAIL. A SECOND choke point, not a duplicate: handleAppUpdate does
    // not route through handleBuildApp — it has its own build — so the Step 7
    // gate covered only FIRST deploys. Redeploy is the path an agent loop
    // actually rides (deploy, fail, "fix", redeploy, fail), and it is where
    // upload-deploy and git-redeploy send every app that already exists.
    //
    // Deliberately here, below every skip guard above (in-progress, monorepo
    // container, cooldown, unregistered, user-stopped) and below the
    // `reason`/`wasRunning` reads: each of those returns without deploying, and
    // an update that never deploys must neither be refused nor leave a key in
    // breakerKeys for some later episode's outcome to be recorded against.
    //
    // The in-progress skip at the top of this method is stale by now: the
    // drop.yaml read and the stale-tree check awaited, leaving a gap in which
    // another deploy can take the slot (the chained redeploy: A's update arrives
    // after A released, B reserves, then A would claim a slot B holds, build
    // beside B's land, and release B's reservation when it finished). So it is
    // re-checked HERE, before the guardrail: a busy app's update is dropped, not
    // refused, and never touches a key. inProgressSkip covers BOTH sets
    // (in-progress and git-reserved). Nothing below awaits before the claim.
    if (this.inProgressSkip(appName, bypassCooldown)) return false;
    const guardKeys = this.guardrailKeys(appName, false, actor ?? {});
    const verdict = this.checkGuardrails(guardKeys);
    if (!verdict.allowed) {
      const refusal =
        `Too many failed deploys (${verdict.failures}). Retry in ${verdict.retryAfterSeconds}s.`;
      this.logger.warn(`Redeploy of ${appName} refused by guardrail: ${refusal}`, 'UPDATE');
      // Released BEFORE reporting. failDeployEpisode records a failure, and a
      // key left over from an earlier aborted episode would receive it — so
      // every refused retry would push a new failure into the window that
      // refused it and re-arm the cooldown, extending its own lockout forever.
      this.releaseGuardrailKeys(appName);
      // Suppress the watcher's follow-up. upload-deploy LANDS the files before
      // publishing app:update, so a refusal here does not undo the write — and
      // those writes are inside the watched tree. Without this the watcher's
      // debounced flush would republish app:update with NO actor moments later,
      // laundering the refused build into the `watcher::<app>` bucket and
      // running it anyway. An explicit redeploy still bypasses this and is
      // re-gated above, which is the intended behaviour.
      this.appDeployTimes.set(appName, Date.now());
      // Reported as a normal deploy failure so a caller polling for an outcome
      // gets an answer instead of waiting out its budget.
      this.failDeployEpisode(appName, new Error(refusal), crypto.randomUUID(), 'GUARDRAIL_TRIPPED');
      return false;
    }
    this.breakerKeys.set(appName, guardKeys);
    this.logger.info(`Hot-reload triggered for ${appName}: ${reason}`, 'UPDATE');
    this.appsInProgress.add(appName);

    const admitted: AdmittedUpdate = { appPath, statusAtEntry, appState, wasRunning, originalPort };
    const update = await this.runClaimedUpdate(appName, admitted, () => this.appsInProgress.delete(appName));
    return 'started' in update ? update.done : false;
  }

  /**
   * Whether an EXPLICIT rebuild of a stopped app is allowed: only to refresh a
   * tree built for another Node runtime (the start guard refuses to start it
   * and tells the user to redeploy, and this is the only path that rebuilds
   * it). The one expression behind handleAppUpdate's stopped rule and the
   * explicit-redeploy admission.
   */
  private async rebuildsStaleTree(
    appName: string,
    appState: NonNullable<ReturnType<AppStateManager['getApp']>>,
    explicit: boolean
  ): Promise<boolean> {
    return (
      appState.status === 'stopped' &&
      explicit &&
      (await this.dependenciesAreStale(appName, this.servingPathOf(appName, undefined, appState)))
    );
  }

  /**
   * Redeploy an app explicitly (POST /apps/:name/redeploy): ONE operation, and
   * the reservation never leaves it:
   *
   *  1. take the app's slot (a hold), synchronously;
   *  2. under it, check the app may be rebuilt (see checkRedeployable) and
   *     classify it: git-backed (its own gitSource), a monorepo container, or a
   *     plain app. Every refusal so far is returned directly, uncharged;
   *  3. ONE admitDeploy, charged to the caller's quota whatever becomes of the
   *     request (the quota counts volume, not outcome). For a plain app it is
   *     the last step, with nothing awaited between it and the hold being
   *     consumed - so a hold that was lost is found out BEFORE the charge. A
   *     git-backed app is charged BEFORE its clone, as git's own redeploy is:
   *     charged after, a caller over quota would get a free clone every time;
   *  4. a plain app: consume the hold, set the breaker keys (their lifetime is
   *     the hold's) and start, waiting up to DROP_REDEPLOY_START_WAIT_MS for a
   *     builder slot. In time: `started`; otherwise `accepted`, and the start
   *     carries on in the background - a refusal after the wait then closes a
   *     failed episode (DEPLOY_REFUSED), because nobody is left to be told;
   *  5. a git-backed app or a container does NOT run inside the request: the
   *     answer is `accepted` (`group` for a container) as soon as admission
   *     passes, and continueRedeploy carries on under the same hold - land,
   *     re-classify (the landed drop.yaml may now declare `services:`), then
   *     either re-expand the group or build. Whatever goes wrong there is
   *     recorded as a failed deploy the caller can follow.
   *
   * The hold is released in the finally until step 4 consumes it or step 5
   * takes it over, so every earlier exit gives the slot back exactly once and
   * leaves no key behind. Authorization is the caller's.
   */
  private async redeployApp(
    appName: string,
    actor: DeployActorInfo,
    options: { caller?: TokenCaller | null } = {}
  ): Promise<RedeployStart> {
    if (!this.runtime || !this.stateManager || !this.detector || !this.builder) {
      return redeployRefusal('SERVICE_UNAVAILABLE', 'The platform is not ready to deploy');
    }
    const hold = this.reserve(appName);
    if (!hold) {
      return this.isQuiesced()
        ? redeployRefusal('SERVICE_UNAVAILABLE', 'Deploys are paused for a backup; retry shortly')
        : redeployRefusal('APP_BUSY', `Application '${appName}' is building or deploying - retry once it settles`);
    }
    let handedOn = false;
    try {
      const checked = await this.checkRedeployable(appName, actor);
      if ('refused' in checked) return checked;
      const { appState, kind, isContainer } = checked;

      const lost = (): { refused: RedeployRefusal } =>
        redeployRefusal('APP_BUSY', `The reservation for '${appName}' is no longer held - retry the redeploy`);
      // The quota's store is loaded BEFORE the hold is checked, so admitDeploy's
      // own await has nothing left to wait for: the checked hold and the consume
      // are then separated by no real I/O.
      await getPrincipalQuota().initialize();
      if (!hold.held()) return lost();
      // ONE admission, with the one actor: the breaker and the quota, charged
      // here, followed at once by the consume (a plain app) or the hand-over.
      try {
        await admitDeploy(appName, false, actor);
      } catch (error) {
        if (error instanceof DeployRefusedError || error instanceof QuotaExceededError) {
          return redeployRefusal('RATE_LIMITED', error.message, error.retryAfterSeconds);
        }
        throw error;
      }

      if (kind !== 'files') {
        handedOn = true;
        void this.continueRedeploy(appName, appState, kind, actor, options.caller ?? null, hold).catch((error) =>
          this.logger.error(`Redeploy of ${appName} failed`, 'UPDATE', error)
        );
        this.logger.info(`Explicit redeploy of ${appName} accepted (${kind}), carrying on in the background`, 'UPDATE');
        return isContainer ? { group: { container: appName } } : { accepted: true };
      }

      const releaseClaim = hold.consume();
      if (!releaseClaim) return lost();
      return await this.startClaimedRedeploy(appName, actor, appState, releaseClaim, false);
    } finally {
      if (!handedOn) hold.release();
    }
  }

  /**
   * The start of an explicit redeploy, once its claim has been consumed: the
   * claim is the build's from here, and nothing below may throw without giving
   * it back. `background`: the caller has already been answered, so the start
   * is not raced against the wait and every refusal is recorded as a failed
   * deploy.
   */
  private async startClaimedRedeploy(
    appName: string,
    actor: DeployActorInfo,
    appState: NonNullable<ReturnType<AppStateManager['getApp']>>,
    releaseClaim: () => void,
    background: boolean
  ): Promise<RedeployStart> {
    try {
      this.breakerKeys.set(appName, this.guardrailKeys(appName, false, actor));
      const admitted: AdmittedUpdate = {
        appPath: this.sourcePathOf(appName),
        statusAtEntry: appState.status,
        appState,
        wasRunning: appState.status === 'running',
        originalPort: appState.port,
        trigger: 'deploy',
        groupGuard: true,
        explicit: true,
      };
      const detached = { value: background };
      const pending = this.runClaimedUpdate(appName, admitted, releaseClaim, (refused) => {
        // The caller was answered `accepted` and is following the app: give
        // it the refusal as a failed deploy (the guardrail refusal already
        // closed its own). Keys first, so the failure is not charged.
        if (!detached.value || refused.refused === 'guardrail') return;
        this.releaseGuardrailKeys(appName);
        this.failDeployEpisode(
          appName,
          new Error(redeployRefusalOf(appName, refused).refused.message),
          crypto.randomUUID(),
          refused.refused === 'suspended'
            ? preSwapEpisodeCode(refused.suspension)
            : 'DEPLOY_REFUSED',
          admitted.trigger,
          { newEpisode: true }
        );
      });
      const first = background ? await pending : await this.within(pending, redeployStartWaitMs());
      if (first === TIMED_OUT) {
        detached.value = true;
        pending.then(
          (late) => {
            if ('started' in late) this.logRedeployFailure(appName, late.done);
          },
          (error) => this.logger.error(`Redeploy of ${appName} failed before its build`, 'UPDATE', error)
        );
        this.logger.info(`Explicit redeploy of ${appName} accepted, waiting for a builder slot`, 'UPDATE');
        return { accepted: true };
      }
      if ('refused' in first) return redeployRefusalOf(appName, first);
      this.logger.info(`Explicit redeploy of ${appName} started (${first.started})`, 'UPDATE');
      this.logRedeployFailure(appName, first.done);
      return { started: first.started };
    } catch (error) {
      releaseClaim();
      this.releaseGuardrailKeys(appName);
      throw error;
    }
  }

  /**
   * The rest of a git-backed app's or a container's redeploy, run in the
   * background under the hold redeployApp handed over (this releases it, unless
   * a consume gave it to the build or the re-expansion). A git-backed app lands
   * first, then both are classified again; a failure anywhere is a failed
   * deploy under the app's name, and a throw is the terminal catch's to log.
   *
   * A hold that was lost (the platform stopped, say): after a land, the landed
   * commit still has to build, so the update git's own redeploy always
   * publishes is published; before one, the request is simply recorded as
   * refused.
   */
  private async continueRedeploy(
    appName: string,
    appState: NonNullable<ReturnType<AppStateManager['getApp']>>,
    kind: 'git' | 'container',
    actor: DeployActorInfo,
    caller: TokenCaller | null,
    hold: PlatformHold
  ): Promise<void> {
    const refuse = (message: string): void =>
      this.failDeployEpisode(appName, new Error(message), crypto.randomUUID(), 'DEPLOY_REFUSED', 'deploy', {
        newEpisode: true,
      });
    try {
      if (kind === 'git') await this.landForRedeploy(appName, appState, actor, caller, hold);
      const appPath = this.sourcePathOf(appName);
      const group = await this.groupClassOf(this.stateManager!.getApp(appName) ?? appState, appPath);
      const parsed = group === 'container' ? await parseDropYaml(appPath) : undefined;

      const releaseClaim = hold.consume();
      if (!releaseClaim) {
        if (kind === 'git') {
          this.logger.warn(
            `The reservation for '${appName}' was lost during its redeploy; publishing the update so the landed commit builds`,
            'UPDATE'
          );
          publishRedeployUpdate(appName, appPath, deployActorOfInfo(actor));
        } else {
          refuse(`The reservation for '${appName}' was lost - retry the redeploy`);
        }
        return;
      }
      if (parsed) {
        if (!isMonorepoContainer(parsed)) {
          releaseClaim();
          refuse(`'${appName}' is a monorepo container but its drop.yaml declares no services`);
          return;
        }
        await this.reExpandContainer(appName, appPath, parsed.config, actor, releaseClaim);
        return;
      }
      await this.startClaimedRedeploy(appName, actor, appState, releaseClaim, true);
    } finally {
      hold.release();
    }
  }

  /**
   * Re-expand a monorepo container's group (an EXPLICIT update to a container:
   * a git pull refreshed it, the children are copies that must be
   * re-materialized). Shared by handleAppUpdate's container branch, which takes
   * its own claim, and by the explicit redeploy, which passes the claim it
   * already holds as `held` (the callback that gives it back). Under `held`
   * every refusal and failure is recorded as a failed deploy under the
   * container's name, because the caller was answered and is following; the
   * claim is given back exactly once, whichever way this ends.
   */
  private async reExpandContainer(
    appName: string,
    appPath: string,
    config: DropYamlConfig,
    actor: DeployActorInfo | undefined,
    held?: () => void
  ): Promise<void> {
    let released = false;
    const giveBack = (): void => {
      if (held && !released) {
        released = true;
        held();
      }
    };
    const refusedWhileHeld = (message: string, code: 'DEPLOY_REFUSED' | 'GUARDRAIL_TRIPPED' = 'DEPLOY_REFUSED'): void => {
      if (!held) return;
      this.releaseGuardrailKeys(appName);
      this.failDeployEpisode(appName, new Error(message), crypto.randomUUID(), code, undefined, { newEpisode: true });
    };
    try {
      // GUARDRAIL. This branch RETURNS below, above the gate on the ordinary
      // rebuild path, and expandMonorepo is one of the most expensive things
      // on the box: a git pull plus an fs.rm/fs.cp of every child tree plus a
      // build per service. Whether an app takes this branch is decided by the
      // caller's own drop.yaml (`services:`), so leaving it ungated let any
      // caller opt into an unmetered build loop.
      //
      // Re-checked HERE, synchronously, because the caller's parseDropYaml
      // awaited: two explicit updates can both pass the early in-progress skip
      // and then both reach this add. Nothing may await between this check and
      // the add. The other two early skips are stale for the same reason: a
      // backup quiesce, a git pull or an upload can begin during that await, and
      // nothing has been reserved yet. (Under `held` the claim is ours.)
      if (!held && this.inProgressSkip(appName, true)) return;
      if (this.isQuiesced()) {
        this.logger.info(
          `Deferring update for ${appName}  deploys are quiesced for a backup`,
          'BACKUP'
        );
        refusedWhileHeld(`deploys are paused for a backup; retry the redeploy of '${appName}' shortly`);
        return;
      }
      if (this.gitDeployService?.isCloning(appName) || this.uploadDeployService?.isUploading(appName)) {
        this.logger.info(
          `Dropped redeploy for ${appName} - a git pull/upload began while reading its drop.yaml`,
          'UPDATE'
        );
        refusedWhileHeld(`a git pull or upload of '${appName}' began; retry once it settles`);
        return;
      }
      // Re-expansion fs.rm/fs.cp's every child's folder. A child that is
      // being rebuilt or redeployed (or a group being torn down) must not have
      // its tree rewritten under it; the update is dropped, and the next
      // explicit redeploy of the group re-expands.
      if (this.isGroupBusy(appName)) {
        this.logger.info(
          `Dropped redeploy for ${appName} - a service of its monorepo group is busy`,
          'MONOREPO'
        );
        // An explicit re-expansion that is dropped is a deploy the caller is
        // following: it gets a failed one, not silence.
        this.failDeployEpisode(
          appName,
          new Error(`a service of the monorepo group '${appName}' is busy; retry once it settles`),
          crypto.randomUUID(),
          'DEPLOY_REFUSED',
          undefined,
          { newEpisode: true }
        );
        return;
      }
      const containerKeys = this.guardrailKeys(appName, false, actor ?? {});
      const containerVerdict = this.checkGuardrails(containerKeys);
      if (!containerVerdict.allowed) {
        const refusal =
          `Too many failed deploys (${containerVerdict.failures}). ` +
          `Retry in ${containerVerdict.retryAfterSeconds}s.`;
        this.logger.warn(`Re-expansion of '${appName}' refused by guardrail: ${refusal}`, 'MONOREPO');
        this.releaseGuardrailKeys(appName);
        this.failDeployEpisode(
          appName,
          new Error(refusal),
          crypto.randomUUID(),
          'GUARDRAIL_TRIPPED',
          undefined,
          held ? { newEpisode: true } : undefined
        );
        return;
      }
      this.breakerKeys.set(appName, containerKeys);

      this.logger.info(`Re-expanding monorepo container '${appName}' (explicit redeploy)`, 'MONOREPO');
      // Same in-progress bracket as the app:detected interception: blocks a
      // concurrent DELETE (409) and re-entrant updates while child folders
      // are re-materialized out from under running apps.
      if (!held) {
        if (this.isBusy(appName)) {
          this.releaseGuardrailKeys(appName);
          return;
        }
        this.appsInProgress.add(appName);
      }
      try {
        const expanded = await this.expandMonorepo(appPath, appName, config, actor);
        if (expanded && 'suspended' in expanded) {
          // Not a success and not a failure of the caller: the keys are given
          // back first so nothing is charged, then a held episode is closed.
          this.releaseGuardrailKeys(appName);
          if (held) {
            this.failDeployEpisode(
              appName,
              new Error(new AppSuspendedError(appName, expanded.suspended, expanded.via).tenantMessage),
              crypto.randomUUID(),
              preSwapEpisodeCode(expanded.suspended),
              undefined,
              { newEpisode: true }
            );
          }
          return;
        }
        this.recordDeployOutcome(appName, true);
      } catch (err) {
        if (held) {
          // Records the failure with the breaker as well (it owns the keys).
          this.failDeployEpisode(
            appName,
            err instanceof Error ? err : new Error(String(err)),
            crypto.randomUUID(),
            undefined,
            undefined,
            { newEpisode: true }
          );
        } else {
          this.recordDeployOutcome(appName, false);
        }
        throw err;
      } finally {
        if (!held) this.appsInProgress.delete(appName);
      }
    } finally {
      giveBack();
    }
  }

  /** Nobody awaits a redeploy's `done`: its rejection (the failure handler itself throwing) is logged, never unhandled. */
  private logRedeployFailure(appName: string, done: Promise<boolean>): void {
    done.catch((error) =>
      this.logger.error(`Redeploy of ${appName} failed while reporting its outcome`, 'UPDATE', error)
    );
  }

  /** `promise`, or TIMED_OUT if it has not settled within `ms` (it keeps running either way). */
  private async within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<typeof TIMED_OUT>((resolve) => {
          timer = setTimeout(() => resolve(TIMED_OUT), ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Land a git-backed app's repository for an explicit redeploy, under the
   * caller's hold: the land is marked (so a watcher build is deferred, not
   * dropped) and unmarked again before the hold goes on to build. A failure is
   * a deploy the caller is following - a failed episode, counted by the breaker
   * like any other failed deploy - and is rethrown; the hold is the caller's to
   * release. The actor carries no token choice: the app's stored token is used.
   */
  private async landForRedeploy(
    appName: string,
    appState: NonNullable<ReturnType<AppStateManager['getApp']>>,
    actor: DeployActorInfo,
    caller: TokenCaller | null,
    hold: PlatformHold
  ): Promise<void> {
    // This run supersedes a queued (webhook) redeploy of the app, as git's own does.
    this.gitDeployService!.supersedeQueued(appName);
    hold.beginLand();
    try {
      await this.gitDeployService!.landUnderHold(appState, deployActorOfInfo(actor), caller);
    } catch (error) {
      if (error instanceof AppSuspendedError) {
        // The suspension landed after the entry check: nothing was pulled, so
        // nothing is charged (the keys are released, not set) and the caller
        // is told with the tenant text, as a stopped deploy.
        this.releaseGuardrailKeys(appName);
        this.failDeployEpisode(
          appName,
          new Error(error.tenantMessage),
          crypto.randomUUID(),
          preSwapEpisodeCode(error.reason),
          'deploy',
          { newEpisode: true }
        );
        throw error;
      }
      this.breakerKeys.set(appName, this.guardrailKeys(appName, false, actor));
      this.failDeployEpisode(
        appName,
        error instanceof Error ? error : new Error(String(error)),
        crypto.randomUUID(),
        undefined,
        'deploy',
        { newEpisode: true }
      );
      throw error;
    } finally {
      hold.endLand();
    }
  }

  /** Whether a folder is a monorepo container (by state, or by the drop.yaml it holds now) or plain files. */
  private async groupClassOf(
    appState: NonNullable<ReturnType<AppStateManager['getApp']>>,
    appPath: string
  ): Promise<'container' | 'files'> {
    if (appState.isGroupContainer || isMonorepoContainer(await parseDropYaml(appPath))) return 'container';
    return 'files';
  }

  /**
   * redeployApp's checks, run under the hold: the app exists and is not a
   * service of a git-deployed group (its container is what holds the
   * repository), a git-backed app has a git service and a valid recorded
   * repository URL (checked HERE, before any charge), nothing around it is busy,
   * the stopped rule (not for a monorepo container, which is never started), a
   * files app still has its folder (a git app lands it again), and disk. Answers
   * the class too. The deploy admission (breaker and quota) is NOT here: it is
   * the caller's next step, so a request refused for any of these is not
   * counted. An ADMITTED request counts against the quota whatever becomes of
   * it - the quota counts volume, not outcome (principal-quota).
   */
  private async checkRedeployable(
    appName: string,
    actor: DeployActorInfo
  ): Promise<
    | { refused: RedeployRefusal }
    | {
        appState: NonNullable<ReturnType<AppStateManager['getApp']>>;
        kind: 'git' | 'container' | 'files';
        isContainer: boolean;
      }
  > {
    // FIRST: before the stale-tree and container exemptions, and before any charge.
    const suspended = suspendedUpdateRefusal(appName);
    if (suspended) return redeployRefusalOf(appName, suspended);
    const appState = this.stateManager!.getApp(appName);
    if (!appState) return redeployRefusal('NOT_FOUND', `Application '${appName}' not found`);
    const appPath = this.sourcePathOf(appName);

    // A child of a git-deployed group holds no repository of its own, and its
    // copy is rewritten by the container's next expansion: the route resolves a
    // child to its container (and re-checks access on it). A direct caller is
    // told, without naming the container (the group tag is tenant-influenced).
    const owner = resolveGitBackedName(appState, this.stateManager!);
    if (owner && owner !== appName) {
      return redeployRefusal(
        'REDEPLOY_VIA_CONTAINER',
        `Application '${appName}' is a service of a git-deployed group; redeploy the group's container`
      );
    }

    const isContainer = (await this.groupClassOf(appState, appPath)) === 'container';
    // A hold on the container's GROUP stops its expansion, which would accept the
    // redeploy and then drop it.
    if (isContainer) {
      const held = refusalForExpansion(appName, appState.group ?? appName, appState.groupTrusted === true);
      if (held.verdict && held.hasMembers) {
        const { reason, via } = held.verdict;
        return redeployRefusalOf(appName, { refused: 'suspended', suspension: reason, via });
      }
    }
    const kind = appState.gitSource ? 'git' : isContainer ? 'container' : 'files';
    if (kind === 'git') {
      if (!this.gitDeployService?.isAvailable()) {
        return redeployRefusal('SERVICE_UNAVAILABLE', 'git is not available on this system');
      }
      try {
        this.gitDeployService.recordedCloneUrl(appState);
      } catch (error) {
        return redeployRefusal('INVALID_GIT_SOURCE', error instanceof Error ? error.message : String(error));
      }
    }
    // A group being rewritten (a container's expansion) or a child being rebuilt
    // under a container that is. Checked again after the slot wait.
    if (this.isGroupBusy(appName)) {
      return redeployRefusal('APP_BUSY', `Application '${appName}' belongs to a group that is busy - retry once it settles`);
    }
    // A build container left running (docker isolation) means a build is in
    // flight that the platform is not tracking.
    if (await this.hasLiveBuildContainer(appName)) {
      return redeployRefusal('APP_BUSY', `Application '${appName}' still has a build running - retry once it settles`);
    }

    // The stopped rule, decided once: a stopped app is rebuilt only to refresh a
    // tree built for another Node runtime, and an agent never rebuilds one.
    const rebuildsStale = !actor.agent && (await this.rebuildsStaleTree(appName, appState, true));
    if (appState.status === 'stopped' && !rebuildsStale && !isContainer) {
      return redeployRefusal('APP_STOPPED', `Application '${appName}' is stopped; start it before redeploying`);
    }

    // A files app whose folder is gone (deleted from under it, a wiped volume)
    // has nothing to rebuild; without this the disk probe of a missing path reads
    // as "no space" (507). A git app does not need its folder: the land creates
    // it again, and the disk is probed where it will be.
    const hasSource = await fs.stat(appPath).then(
      (stat) => stat.isDirectory(),
      () => false
    );
    if (!hasSource && kind !== 'git') {
      return redeployRefusal(
        'APP_SOURCE_MISSING',
        `Application '${appName}' has no source folder on disk to rebuild; upload it again`
      );
    }

    const disk = await hasEnoughDisk(hasSource ? appPath : path.dirname(appPath));
    if (!disk.ok) {
      return redeployRefusal(
        'INSUFFICIENT_DISK',
        `Insufficient disk space (${Math.round(disk.freeMb)} MB free, need ${getMinFreeDiskMb()} MB)`
      );
    }

    return { appState, kind, isContainer };
  }

  /**
   * The claim's one owner, from the moment it is taken. Two-phase: it resolves
   * `{refused}` (claim and keys already given back) or `{started}` right after
   * the mint, with `done` the build and swap running behind it. Whichever way
   * it ends the claim and the breaker keys are given back exactly once, in one
   * place (giveBack); neither stage touches `appsInProgress`. `releaseClaim` is
   * how the caller's claim is given back.
   *
   * `done` resolves true only when the new build is serving (see
   * handleAppUpdate). It rejects when the failure handler itself threw, after
   * the outcome has been closed. It is logged by no one here: the awaiting
   * caller gets the rejection, and a caller that does not await it must attach
   * its own terminal catch, or the rejection goes unhandled.
   */
  private async runClaimedUpdate(
    appName: string,
    admitted: AdmittedUpdate,
    releaseClaim: () => void,
    /** Called with a refusal while the claim is still held (before it is given back). */
    onRefused?: (refused: UpdateRefused) => void
  ): Promise<ClaimedUpdate> {
    const giveBack = (): void => {
      this.releaseGuardrailKeys(appName);
      releaseClaim();
    };
    let acquired: AcquiredSlot | UpdateRefused;
    try {
      acquired = await this.acquireSlotAndRecheck(appName, admitted);
    } catch (error) {
      this.reportPreBuildThrow(appName, error, crypto.randomUUID(), admitted.trigger, admitted.explicit);
      giveBack();
      throw error;
    }
    // A refusal: nothing was built, and neither a refusal nor the box being
    // full is evidence the caller is looping, so the keys are released, not
    // recorded.
    if ('refused' in acquired) {
      // Reported while the claim is still ours, so a close lands on THIS
      // deploy's episode and not on a successor's.
      onRefused?.(acquired);
      giveBack();
      return acquired;
    }

    const deployId = crypto.randomUUID();
    const done = this.swapAndClose(appName, admitted, deployId, acquired, giveBack);
    return { started: deployId, done };
  }

  /**
   * The slot wait threw: a refusal nobody reported. Reported the way the
   * guardrail refusal is, and the keys released BEFORE failDeployEpisode so the
   * failure is not charged (the build never ran).
   */
  private reportPreBuildThrow(
    appName: string,
    error: unknown,
    deployId: string,
    trigger?: DeployTriggerTag,
    newEpisode?: boolean
  ): void {
    const failure = error instanceof Error ? error : new Error(String(error));
    this.logger.warn(`Redeploy of ${appName} failed before its build: ${failure.message}`, 'UPDATE');
    this.releaseGuardrailKeys(appName);
    this.failDeployEpisode(appName, failure, deployId, undefined, trigger, { newEpisode });
  }

  /** runClaimedUpdate's second phase: buildAndSwap, then whatever it left open closed, then the claim given back. */
  private async swapAndClose(
    appName: string,
    admitted: AdmittedUpdate,
    deployId: string,
    acquired: AcquiredSlot,
    giveBack: () => void
  ): Promise<boolean> {
    const progress: UpdateProgress = { builderEntered: false, episodeClosed: false };
    try {
      return await this.buildAndSwap(appName, admitted, deployId, acquired, progress);
    } catch (error) {
      // buildAndSwap reports every failure itself and never rethrows, so this
      // is its failure handler throwing (a state write rejecting). Close what
      // it left open: the minted episode if nothing closed it, and a build
      // that was paid for is charged either way. failDeployEpisode is NOT
      // idempotent (on a closed episode it opens and fails a second one), so
      // closure is tracked, and read from the tracker once the builder has
      // been entered, since the builder opens its own episode.
      if (!progress.episodeClosed && (!progress.builderEntered || this.deployEpisodeOpen(appName))) {
        this.failDeployEpisode(
          appName,
          error instanceof Error ? error : new Error('Hot-reload failed'),
          deployId,
          undefined,
          admitted.trigger
        );
      } else if (progress.builderEntered) {
        this.recordDeployOutcome(appName, false);
      }
      throw error;
    } finally {
      giveBack();
    }
  }

  /** Whether the deploy tracker has an episode open for the app (false when it is not initialised). */
  private deployEpisodeOpen(appName: string): boolean {
    try {
      return getDeployTracker().hasOpenEpisode(appName);
    } catch {
      return false;
    }
  }

  /**
   * handleAppUpdate's second stage: wait for a builder slot, then re-check what
   * the wait could have changed. A refusal names its reason and has released
   * the slot it took, and nothing else. On success the caller owns the returned
   * slot release. Never touches `appsInProgress`.
   */
  private async acquireSlotAndRecheck(
    appName: string,
    admitted: AdmittedUpdate
  ): Promise<AcquiredSlot | UpdateRefused> {
    // Wait for a builder slot BEFORE any side effect, so a redeploy queued
    // behind a full cap (a boot-reconcile burst) leaves status, build log and
    // deploy target alone and the old version untouched. The checks below
    // re-run what can change while waiting, and the disk check then sees the
    // disk as it is now.
    const releaseSlot = await this.reserveBuildSlot(appName);
    // The platform began stopping while this waited: the slot is released and
    // nothing starts that stop() would then have to tear down.
    if (this.stopping) {
      releaseSlot();
      return { refused: 'stopping' };
    }
    // Suspended while it waited: the entry check is stale after a long wait.
    // Before the stopped exemption below (an app stopped at entry proceeds).
    const suspended = suspendedUpdateRefusal(appName);
    if (suspended) {
      this.logger.info(`Dropped redeploy for ${appName} - app was suspended while waiting for a build slot`, 'UPDATE');
      releaseSlot();
      return suspended;
    }
    if (this.isQuiesced()) {
      this.logger.info(
        `Deferring update for ${appName} — deploys are quiesced for a backup`,
        'BACKUP'
      );
      releaseSlot();
      return { refused: 'quiesced' };
    }
    // A git pull or upload that began while waiting publishes its own
    // app:update when it lands, and with appsInProgress cleared that runs.
    if (
      this.gitDeployService?.isCloning(appName) ||
      this.gitReserved.has(appName) ||
      this.uploadDeployService?.isUploading(appName)
    ) {
      this.logger.info(
        `Dropped redeploy for ${appName} - a git pull/upload began while waiting for a build slot`,
        'UPDATE'
      );
      releaseSlot();
      return { refused: 'busy' };
    }
    if (admitted.groupGuard && this.isGroupBusy(appName)) {
      this.logger.info(
        `Dropped redeploy for ${appName} - its monorepo group became busy while waiting for a build slot`,
        'UPDATE'
      );
      releaseSlot();
      return { refused: 'group-busy' };
    }
    // Removed, or stopped by the user since entry, while waiting. An explicit
    // redeploy of an app that was ALREADY stopped at entry (rebuildsStaleTree)
    // deliberately proceeds.
    const current = this.stateManager!.getApp(appName);
    if (!current || (current.status === 'stopped' && admitted.statusAtEntry !== 'stopped')) {
      this.logger.info(
        `Dropped redeploy for ${appName} - app was ${current ? 'stopped by user' : 'removed'} while waiting for a build slot`,
        'UPDATE'
      );
      releaseSlot();
      return { refused: current ? 'stopped' : 'gone' };
    }

    // Hot-reload - the app is currently RUNNING and serving traffic. Abort
    // with a `return`, never a `throw`: buildAndSwap's catch unconditionally
    // marks the app 'errored' and tears down its health prober, which is wrong
    // for a healthy running app that simply can't be rebuilt right now. Must run
    // after the claim is taken (before it would open a TOCTOU double-build
    // window) and before setAppStatus('building') (so status stays 'running').
    const disk = await hasEnoughDisk(admitted.appPath);
    if (!disk.ok) {
      this.logger.warn(
        `Skipping hot-reload of ${appName}: insufficient disk (${Math.round(disk.freeMb)} MB free, need ${getMinFreeDiskMb()} MB)`,
        'UPDATE'
      );
      releaseSlot();
      return { refused: 'disk' };
    }

    // The entry gate's verdict is stale after a long wait: the breaker may have
    // tripped meanwhile (a looping caller queued behind a full cap). Re-checked
    // against the keys this deploy was admitted under; spends no quota.
    const keys = this.breakerKeys.get(appName);
    const verdict = keys ? this.checkGuardrails(keys) : undefined;
    if (verdict && !verdict.allowed) {
      const refusal =
        `Too many failed deploys (${verdict.failures}). Retry in ${verdict.retryAfterSeconds}s.`;
      this.logger.warn(`Redeploy of ${appName} refused by guardrail: ${refusal}`, 'UPDATE');
      releaseSlot();
      // Released BEFORE reporting, as at the entry gate: failDeployEpisode
      // records a failure, which must not land in the window that refused it.
      this.releaseGuardrailKeys(appName);
      this.appDeployTimes.set(appName, Date.now());
      this.failDeployEpisode(
        appName,
        new Error(refusal),
        crypto.randomUUID(),
        'GUARDRAIL_TRIPPED',
        admitted.trigger,
        { newEpisode: admitted.explicit }
      );
      return { refused: 'guardrail', retryAfterSeconds: verdict.retryAfterSeconds };
    }
    return { releaseSlot };
  }

  /**
   * handleAppUpdate's third stage: build, then swap the new release in. Reports
   * every failure itself (the catch below) and does not touch the claim -
   * runClaimedUpdate releases it.
   *
   * @returns true only when the new build is serving (see handleAppUpdate).
   */
  private async buildAndSwap(
    appName: string,
    admitted: AdmittedUpdate,
    deployId: string,
    acquired: AcquiredSlot,
    progress: UpdateProgress
  ): Promise<boolean> {
    // The id is minted by the caller, ahead of the try, so the catch can close
    // an episode under it. This path must NOT skip the mint: upload-deploy
    // routes every EXISTING app here, so threading only the fresh-deploy path
    // would leave exactly those builds unaddressable.
    const { appPath, appState, wasRunning, originalPort } = admitted;
    const { releaseSlot } = acquired;
    try {
      // M5.1 deploy transaction: keep old version serving while the new build
      // runs. Only stop the old process after a successful build — on failure,
      // restore the `running` status so the old version stays live.
      // On a worker, before anything is written or built (#448): the catch below
      // leaves a running app serving.
      await this.assertMcpStorable(appName, appPath);
      await this.stateManager!.setAppStatus(appName, 'building');

      // Re-detect and rebuild the app
      const detection = await this.detector!.detect(appPath, { silent: true });

      // Persist the (possibly changed) type on hot-reload too — detect() is
      // silent, so this is the only place a static→node type change is recorded.
      const detectedType = detection.type as
        | 'nodejs'
        | 'python'
        | 'go'
        | 'static'
        | 'docker'
        | 'unknown';
      if (this.appConfigService) {
        await this.appConfigService.updateConfig(appName, { type: detectedType });
      }
      await this.stateManager!.updateApp(appName, { type: detectedType });

      const workDir = await this.getBuildWorkDir(appName);
      const updateLogId = this.buildLogService
        ? await this.buildLogService.startBuild(appName, new Date(), deployId)
        : null;
      // Mark this app self-managed only around build(): the build:completed it
      // emits is dispatched synchronously inside build(), so buildSub sees the
      // marker and abstains from starting the app (handleAppUpdate starts it
      // below). finally guarantees the marker is cleared even on build failure —
      // a stuck marker would silently suppress the app's NEXT legit deploy.
      const buildPath = await this.prepareDeployTarget(appName, appPath, deployId);
      this.selfManagedUpdates.add(appName);
      let buildResult;
      try {
        const buildEnv = await this.resolveBuildEnv(appPath, appName);
        const buildOverride = (await parseDropYaml(appPath)).config?.build;
        // Parity with handleBuildApp — see buildToolchainFor. Without this
        // every redeploy of an EXISTING app ran its tenant-authored install
        // and build commands on the host instead of inside the build
        // container, and this is the path upload-deploy and git redeploy both
        // take, i.e. the common one.
        const { execCommand, toolchainId, nodeModulesAsideDir } = await this.buildToolchainFor(
          detection.type,
          appName
        );
        // Re-checked synchronously, nothing awaited before the build starts.
        this.assertStartable(appName);
        progress.builderEntered = true;
        buildResult = await this.builder!.build({
          appName,
          appPath: buildPath,
          deployId,
          appType: detection.type,
          framework: detection.framework || null,
          config: {
            buildCommand: buildOverride ?? detection.suggestedConfig?.buildCommand,
            installCommand: detection.suggestedConfig?.installCommand,
          },
          env: buildEnv,
          workDir,
          execCommand,
          toolchainId,
          nodeModulesAsideDir,
          slotReserved: true,
          trigger: admitted.trigger,
          onBuildLog: updateLogId && this.buildLogService
            ? (line) => this.buildLogService!.writeLine(updateLogId, line)
            : undefined,
        });
      } finally {
        // The slot is for building only; free it as soon as build() returns
        // (idempotent, so the catch below may repeat it).
        releaseSlot();
        this.selfManagedUpdates.delete(appName);
        // Also in the finally: resolveBuildEnv/parseDropYaml above can throw,
        // and the close used to sit after this block — so a throw leaked the
        // log's write stream and skipped retention, exactly as on the fresh
        // deploy path.
        await this.closeBuildLog(updateLogId, appName);
      }

      if (!buildResult.success) {
        const buildError = buildResult.errors?.[0]?.message || 'Rebuild failed';
        this.logger.appEvent('error', appName, buildError);
        // Old process is still running — restore status and surface the error
        // so the dashboard shows it without taking down the live service.
        if (wasRunning) {
          await this.stateManager!.setAppStatus(appName, 'running', {
            port: originalPort,
            error: `Build failed: ${buildError}`,
          });
        } else {
          await this.stateManager!.setAppStatus(appName, 'errored', { error: buildError });
        }
        await this.discardDeployTarget(appName);
        this.recordDeployOutcome(appName, false);
        return false;
      }

      // Manual promotion holds HERE, before the stop. This is the branch SEC-9
      // found broken in the withhold-the-route design: on a redeploy the route
      // already exists, so gating it did nothing and unapproved code went live
      // the instant the new process started. Holding before the stop leaves the
      // approved version running and serving, untouched.
      if (await this.holdForPromotion(appName, buildResult.outputPath ?? undefined, deployId)) {
        // A held build is not a failed one — the guardrail window must not be
        // charged for a deploy the operator asked to be held. Released here, not
        // left to the finally: the status write below can throw, and a throw is
        // charged to whatever keys are still set.
        this.releaseGuardrailKeys(appName);
        await this.stateManager!.setAppStatus(appName, appState.status);
        return false;
      }

      // Zero-downtime cutover (#298) for an eligible app: the old instance
      // keeps serving until the new one has proved itself and traffic moved.
      // Returns false, having touched nothing, for anything it cannot cut over.
      const cutover = await this.tryCutover(
        appName,
        buildPath,
        detection,
        buildResult.outputPath ?? undefined,
        wasRunning
      );
      if (cutover) {
        return cutover === 'ok';
      }

      // Build succeeded — now stop the old version and swap in the new one.
      // The port reservation is held throughout — no release here — because
      // buildFreshStartSpec's allocatePort() call below re-claims the same
      // config-sourced port; releasing it in between would open a window for
      // a concurrent deploy to steal it.
      // Unconditional, as in doRestart: the STORED status says nothing
      // reliable about the process (an 'errored' or crash-looping app can
      // still hold a live one). See replaceLiveProcess.
      // Fetch what the new start needs (Docker: its runtime image) while the old
      // version still serves: a failed pull must fail the deploy BEFORE the
      // replace, not leave the app with no instance at all (#420).
      await this.runtime!.prepareStart?.(detection.type);
      // The MCP guard goes on while the old version still serves (see applyMcp).
      const finishMcp = await this.applyMcp(appName, buildPath);
      this.logger.info(`Replacing ${appName}'s process (if any) with the new build...`, 'UPDATE');
      // The last refusal that leaves the old version SERVING: a suspension that
      // landed during the build is caught here, with nothing awaited between
      // the check and the replace. (startInstance re-checks, but by then the
      // old version is gone.)
      this.gateBeforeSwap(appName);
      await this.replaceLiveProcess(appName);
      progress.replaced = true;

      this.appBuildDurations.set(appName, buildResult.duration);
      this.logger.appEvent('built', appName, `rebuilt in ${buildResult.duration}ms`);

      // Persist the rebuild's output dir for later plain restarts (mirrors
      // handleBuildApp); the start below gets the fresh value directly.
      if (this.appConfigService && buildResult.outputPath) {
        await this.appConfigService.updateConfig(appName, {
          outputDirectory: buildResult.outputPath,
        });
      }

      await this.stateManager!.setAppStatus(appName, 'starting');

      const { spec, port } = await this.buildFreshStartSpec(
        appName,
        buildPath,
        detection,
        buildResult.outputPath ?? undefined
      );
      await finishMcp();
      await this.noteRuntimeLogStart(appName);
      const status = await this.startInstance(spec);

      this.logger.appEvent('started', appName, `PID ${status.pid}, port ${port} (hot-reloaded)`);

      // Record the signature this hot-reload landed at (M1) — a git/upload
      // redeploy that never recorded here would look "unchanged" for a whole
      // extra boot cycle. runtime.start() (above) always recreates the
      // container in docker mode, so the runtime-spec revision recorded here
      // is accurate too. Fire-and-forget (`void`), not awaited: must never
      // delay the 'running' status write or appsInProgress's release.
      void this.recordDeploySignature(appName, this.sourcePathOf(appName));

      await this.stateManager!.setAppStatus(appName, 'running', {
        port,
        pid: status.pid ?? undefined,
      });

      // Record deploy time for cooldown
      this.appDeployTimes.set(appName, Date.now());

      // Re-arm the health prober AND the crash-loop watch — stopHealthProber
      // above tore the prober down, and armPostDeployWatches re-baselines the
      // crash-loop watch's restart count against the NEW (hot-reloaded)
      // process rather than continuing to watch the old one's count.
      this.armPostDeployWatches(appName, port, spec.healthCheckPath);

      await this.commitServedPath(appName, buildPath);
      this.recordDeployOutcome(appName, true);
      return true;
    } catch (error) {
      releaseSlot();
      await this.discardDeployTarget(appName);
      // Checked first: a suspension must not fall through to the 'errored'
      // write and the breaker charge below, which would undo the stop.
      if (await this.settleSwapRefusal(appName, error, { closeEpisode: true, progress })) return false;
      // Secret preflight park (PRD-051) on a hot-reload — e.g. the edited
      // drop.yaml added a required `secrets:` entry. Park in `needs-config`
      // (not `errored`) so the operator gets the actionable missing list. The
      // `starting` transition above already cleared any stale error.
      if (error instanceof AppNeedsConfigError) {
        this.logger.warn(
          `${appName} parked in needs-config on hot-reload — ${needsConfigAction(error)}, then restart`,
          'SECURITY'
        );
        await this.stateManager!.setAppStatus(appName, 'needs-config', {
          missingSecrets: error.missingSecrets,
          ...(error instanceof AppManifestInvalidError ? { error: error.message } : {}),
        });
        // COUNTED, unlike the pre-build deferrals. AppNeedsConfigError is
        // thrown from buildFreshStartSpec, which runs AFTER builder.build() has
        // completed — so the install and build were already paid for. The
        // `secrets:` block that triggers it is tenant-controlled and both
        // upload-deploy and git-redeploy publish with bypassCooldown, so
        // leaving it uncounted made `deploy → full build → park → deploy` a
        // free, unbounded loop. (An earlier revision likened this to MAX_BUILDS;
        // that was wrong — MAX_BUILDS aborts BEFORE the build.)
        this.recordDeployOutcome(appName, false);
        return false;
      }
      const message = error instanceof Error ? error.message : 'Hot-reload failed';
      this.logger.appEvent('error', appName, message);
      await this.stateManager!.setAppStatus(appName, 'errored', { error: message });
      if (admitted.wasRunning && !progress.replaced && admitted.originalPort) {
        // Failed before the old version was replaced: it is still serving, as on
        // a failed build. errored -> running, as failCutover does, so the tracker
        // closes the episode as failed; the errored write stopped its watches.
        await this.restoreStillServing(appName, admitted.originalPort, `Redeploy failed: ${message}`);
      }
      // A throw BEFORE builder.build() (detect, prepareDeployTarget,
      // resolveBuildEnv, buildToolchainFor, a malformed drop.yaml) never opened
      // a deploy episode, so the setAppStatus above had nothing to close.
      // Mirrors handleBuildApp. Also records the breaker failure.
      if (!progress.builderEntered) {
        this.failDeployEpisode(
          appName,
          error instanceof Error ? error : new Error('Hot-reload failed'),
          deployId,
          undefined,
          admitted.trigger
        );
        progress.episodeClosed = true;
      }
      this.recordDeployOutcome(appName, false);
      return false;
    }
  }

  /**
   * The ONE in-progress admission predicate for handleAppUpdate: true when the
   * app already has an update or deploy in flight, having logged the skip.
   * Synchronous on purpose — callers rely on nothing being awaited between this
   * check and their own appsInProgress.add.
   */
  private inProgressSkip(appName: string, bypassCooldown?: boolean): boolean {
    if (!this.isBusy(appName)) return false;
    if (bypassCooldown) {
      this.logger.info(`Dropped redeploy for ${appName} - already in progress`, 'UPDATE');
    } else {
      this.logger.debug(`Skipping update for ${appName} - already in progress`, 'UPDATE');
    }
    return true;
  }

  /**
   * Rebuild the start spec for an app the platform already knows about: port
   * resolution, the persistent data dir, and service env vars. Shared by
   * handleAppUpdate (hot-reload) and restartApp so the two paths can't drift
   * apart.
   *
   * Provisioning here is NOT uniform across services, despite what this
   * comment used to say ("no new provisioning here — that only happens on a
   * fresh deploy"). That holds for the **database**: this path only re-reads
   * an already-provisioned one, so an app that newly needs a database needs a
   * redeploy rather than a restart. It is **false for Redis**:
   * `provisionRedisEnvVars` below allocates when there is no existing
   * allocation, on this path as much as on the deploy path.
   *
   * State writes, health-prober (re)arming, and appDeployTimes bookkeeping
   * are NOT done here — they stay with the caller, which knows whether this
   * is a hot-reload or a restart and what else needs to happen around it.
   *
   * Port: allocatePort() is config-first (reuses the app's persisted port)
   * and does its own usedPorts bookkeeping; callers must NOT release the
   * port before calling this, or a concurrent deploy could steal it while
   * the spec is being rebuilt.
   */
  private async buildFreshStartSpec(
    appName: string,
    appPath: string,
    detection: DetectionResult,
    buildOutputDir?: string,
    /** A cutover's second port (#298), already claimed in usedPorts. */
    portOverride?: number
  ): Promise<{ spec: AppStartSpec; port: number }> {
    // Restart path: honour a declared `port:` here too, or a restart would
    // quietly hand back the previously auto-allocated port and undo it.
    const declaredPort = (await parseDropYaml(appPath))?.config?.port;
    const port = portOverride ?? this.allocatePort(appName, declaredPort);

    // Ensure data directory exists (preserved across upgrades)
    const dataDir = await this.ensureAppDataDirectory(appName);

    // Get env vars for an already-provisioned DB (no new provisioning here).
    // Skip entirely when the owner's intent is 'detached'. This is LOAD-
    // BEARING, not defensive: detachService persists 'detached' BEFORE
    // deprovisioning (the persist-first invariant — see its own method doc),
    // so a 'detached' intent with a still-live registry entry is the
    // EXPECTED shape of a partial detach (a crash or a failed `DROP DATABASE`
    // /`DROP USER` between the persist and the drop), not a rare edge case.
    // This guard is the only thing stopping this restart path from
    // re-injecting a DSN for a database the owner explicitly asked to
    // remove. Its two siblings, `appNeedsDatabase` and `provisionRedisEnvVars`
    // (which guards the same way for Redis, and `appNeedsRedis` beneath it),
    // check the same intent for the same reason on the deploy/attach path.
    let dbEnvVars: Record<string, string> = {};
    if (this.dbProvisioner && this.appServiceIntent(appName, 'postgres') !== 'detached') {
      const pgSocketDir =
        this.config.isolation === 'docker'
          ? (this.postgresServer?.getSocketDir() ?? undefined)
          : undefined;
      dbEnvVars = this.dbProvisioner.getEnvVars(
        appName,
        pgSocketDir ? { pgSocketDir } : undefined
      ) || {};
    }

    // Redis: re-fetches an existing allocation, and ALLOCATES a new one if
    // there isn't one — unlike the database lines above, which only re-read.
    // See provisionRedisEnvVars' own comment for why the two differ.
    const redisEnvVars = await this.provisionRedisEnvVars(appName, appPath);

    const spec = await this.buildStartSpec(
      appName,
      appPath,
      detection,
      port,
      dataDir,
      dbEnvVars,
      redisEnvVars,
      buildOutputDir
    );
    return { spec, port };
  }

  /**
   * Stop-if-running, rebuild the start spec from current state (secrets,
   * DATABASE_URL, DROP_DATA_DIR, dependency env), and start the app on its
   * existing port. Resolves once the app is running again.
   *
   * Serves both the start and restart routes via the platform-ops seam (see
   * api/platform-ops.ts): on a stopped app it degenerates to a fresh start.
   */
  async restartApp(appName: string): Promise<AppProcessInfo> {
    // Before the busy check, so a suspension is never reported as a busy app.
    this.assertStartable(appName);
    // Synchronous check-and-insert, no await between the check and the add,
    // so two concurrent restarts of the same app can't both pass the guard.
    // (handleAppUpdate awaits before its claim, so it re-checks again on the
    // line before ITS add; see isBusy.)
    if (this.isBusy(appName)) {
      throw new AppInProgressError(appName);
    }
    this.appsInProgress.add(appName);
    try {
      return await this.doRestart(appName);
    } finally {
      this.appsInProgress.delete(appName);
    }
  }

  /**
   * Zero-downtime cutover (#298 step 5) for a redeploy that has just built a
   * new release. Returns FALSE, having touched nothing, when the deploy is not
   * eligible (see `cutoverEligibility`) — the caller then stops and starts as
   * before. Otherwise it handled the deploy — 'ok' when traffic moved to the
   * new release, 'failed' when it did not; it then owns the app's status and the
   * guardrail outcome. The claim on `appsInProgress` stays with the caller,
   * which releases it once (giveBack, in swapAndClose's finally).
   */
  private async tryCutover(
    appName: string,
    buildPath: string,
    detection: DetectionResult,
    outputPath: string | undefined,
    wasRunning: boolean
  ): Promise<false | 'ok' | 'failed'> {
    if (!wasRunning) return false;
    const oldPort = await this.cutoverEligibility(appName, buildPath);
    if (oldPort === null) return false;

    const result = await this.cutoverTo(appName, buildPath, detection, outputPath, oldPort);
    if (!result.ok) {
      await this.discardDeployTarget(appName);
      await this.failCutover(appName, oldPort, result.error, result.healthCheckPath);
      return 'failed';
    }
    this.recordDeployOutcome(appName, true);
    return 'ok';
  }

  /**
   * The app's current port when `targetPath` can be cut over to without a
   * gap, or null when it must be stopped and started instead.
   *
   * Not eligible, by design: a target that is not one of the app's releases
   * (an in-place app), an app that is not running, one with a declared `port:`
   * (two instances cannot share it), one that does not listen on its port (a
   * worker — nothing to cut traffic over), and, on a localhost-suffix box, one
   * that other apps depend on (they are handed its port directly, not its
   * hostname).
   */
  private async cutoverEligibility(appName: string, targetPath: string): Promise<number | null> {
    const runtime = this.runtime;
    const state = this.stateManager;
    if (!runtime || !state || !this.releaseStore) return null;
    if (!this.releaseStore.isReleasePathOf(appName, targetPath)) return null;
    const oldPort = state.getApp(appName)?.port;
    if (!oldPort) return null;
    if ((await parseDropYaml(targetPath))?.config?.port) return null;
    if ((await runtime.getStatus(appName))?.status !== 'running') return null;
    if (!(await probePort('127.0.0.1', oldPort, 1000))) return null;
    if (
      isLocalhostDomain(this.config.domainSuffix || 'localhost') &&
      (await this.hasDependents(appName))
    ) {
      return null;
    }
    return oldPort;
  }

  /**
   * Put the release at `targetPath` in front of traffic without a gap — the
   * one implementation behind a zero-downtime redeploy, a rollback to the
   * previous release, and a promotion of a held one (#298 step 6):
   *
   *   1. start the release in the IDLE slot, on a second port — the route is
   *      not touched (see `cutovers`);
   *   2. strict readiness: it must answer HTTP below 500, and stay alive;
   *   3. persist the new slot and port, then point the app's routes at it and
   *      WAIT for Caddy to accept;
   *   4. drain, then delete the old instance and release its port;
   *   5. record the release as current, mark the app running on the new port
   *      and re-arm its supervision.
   *
   * A failure before step 3 deletes the new instance and nothing else: the old
   * one never stopped serving, and the result says why. Persisting before the
   * route moves is what makes a crash recoverable: at boot the live slot comes
   * from config, the other slot is removed as an orphan, and routes are
   * rebuilt from the config port.
   *
   * The caller holds `appsInProgress` and has checked `cutoverEligibility`;
   * what a failure MEANS (a failed deploy, a refused rollback) is the caller's.
   *
   * Caveat: every start re-mints an app's scoped DROP_API_KEY, so for an app
   * with granted capabilities the OLD instance's key stops working for the
   * length of the drain.
   */
  private async cutoverTo(
    appName: string,
    targetPath: string,
    detection: DetectionResult,
    outputPath: string | undefined,
    oldPort: number,
    ctx?: { stop?: boolean }
  ): Promise<
    | { ok: true; port: number }
    | { ok: false; error: unknown; healthCheckPath: string | undefined }
  > {
    const runtime = this.runtime!;
    const oldSlot = runtime.getLiveInstance(appName);
    const newSlot: InstanceSlot = oldSlot === 'a' ? 'b' : 'a';
    // Runtime names, for the spec and the log; explicit REFS for every call
    // that must hit exactly one slot — a bare slot-a name would resolve to
    // whichever slot is live (see instance.ts, "Addressing one slot").
    const oldInstance = instanceName(appName, oldSlot);
    const newInstance = instanceName(appName, newSlot);
    const oldRef = instanceRef(appName, oldSlot);
    const newRef = instanceRef(appName, newSlot);
    const newPort = this.allocateAdditionalPort(appName);
    this.cutovers.add(appName);
    this.logger.info(
      `Zero-downtime cutover of ${appName}: starting ${newInstance} on port ${newPort} beside ${oldInstance}`,
      'CUTOVER'
    );

    let spec: AppStartSpec | undefined;
    let started = false;
    let persisted = false;
    const previousOutput = this.appConfigService?.getConfig(appName)?.outputDirectory;
    // The MCP guard moves with the traffic, in the same Caddy load. The stored
    // value is never weaker than what may be serving: a guard is stored before
    // the switch, its removal only after it.
    const previousMcp = this.appConfigService?.getConfig(appName)?.mcp;
    let nextMcp: { mcp: AppConfig['mcp'] } | undefined; // set only when it changes
    let storesFirst = false;
    let guardMoves = false;
    // A guard the new version asks for goes with every switch, changed or not.
    const guardPatch = (mcp: AppConfig['mcp']): [] | [{ mcpAuth: McpAuthConfig | null }] => {
      const guard = this.mcpGuardFor(appName, mcp);
      if (guard) return [{ mcpAuth: guard }];
      return guardMoves ? [{ mcpAuth: null }] : [];
    };
    try {
      const read = await this.readMcp(targetPath);
      const asked = read ? read.mcp : previousMcp;
      if (mcpGuardPath(asked) !== undefined && !this.mcpGuardFor(appName, asked)) {
        throw new CutoverError('The MCP endpoint cannot be guarded: the API port is not usable', false);
      }
      if (read && this.appConfigService?.getConfig(appName) && !isDeepStrictEqual(previousMcp, read.mcp)) {
        this.appConfigService.assertWritable(appName, { mcp: read.mcp });
        nextMcp = read;
        storesFirst = mcpGuardPath(read.mcp) !== undefined;
        guardMoves = mcpGuardPath(previousMcp) !== mcpGuardPath(read.mcp);
      }
      spec = (await this.buildFreshStartSpec(appName, targetPath, detection, outputPath, newPort)).spec;
      spec.instance = newInstance;
      // A leftover of the idle slot (an earlier cutover that died) must go.
      if (await runtime.getStatus(newRef).catch(() => null)) {
        await runtime.delete(newRef).catch(() => undefined);
      }
      await this.noteRuntimeLogStart(appName);
      await this.startInstance(spec);
      started = true;

      const ready = await this.awaitStrictReadiness(newRef, newPort, spec.healthCheckPath);
      if (!ready.ok) throw new CutoverError(ready.reason, ready.exited);

      // A suspension that landed during the build or the readiness wait: before
      // anything is persisted or traffic moves, nothing awaited in between.
      this.gateBeforeSwap(appName, ctx);

      // Point of no return for bookkeeping: see the method doc on ordering.
      await this.appConfigService?.updateSystemConfig(appName, { runtimeSlot: newSlot });
      await this.appConfigService?.updateConfig(appName, {
        port: newPort,
        ...(outputPath ? { outputDirectory: outputPath } : {}),
        ...(storesFirst ? { mcp: nextMcp!.mcp } : {}),
      });
      persisted = true;

      // Again: the writes above are awaits. Throwing here rolls the config back
      // below; traffic has not moved.
      this.gateBeforeSwap(appName, ctx);
      const switched = await this.router?.setUpstream(appName, `localhost:${newPort}`, ...guardPatch(nextMcp ? nextMcp.mcp : previousMcp));
      if (switched?.outcome === 'rejected') {
        throw new CutoverError('Caddy rejected the config that switched traffic to the new version', false);
      }
      // 'unavailable' / 'disabled' / no routes: nothing routes through Caddy
      // here (a dev box), so there is no traffic switch to wait for.
    } catch (error) {
      this.cutovers.delete(appName);
      if (persisted) {
        await this.appConfigService?.updateSystemConfig(appName, { runtimeSlot: oldSlot }).catch(() => undefined);
        await this.appConfigService
          ?.updateConfig(appName, { port: oldPort, outputDirectory: previousOutput })
          .catch(() => undefined);
        // Its own write: a worker refuses to restore a guard, and that must not lose the port.
        if (storesFirst) {
          await this.appConfigService?.updateConfig(appName, { mcp: previousMcp }).catch(() => undefined);
        }
      }
      if (started) await runtime.delete(newRef).catch(() => undefined);
      if (this.usedPorts.get(newPort) === appName) this.usedPorts.delete(newPort);
      // A suspension is not a failed cutover: the caller settles it, rather than
      // failCutover writing 'errored' and putting 'running' and the prober back.
      // A worker's refusal reaches the caller as itself.
      if (refusalCauseOf(error) || error instanceof NotSupportedOnWorkerError) throw error;
      return { ok: false, error, healthCheckPath: spec?.healthCheckPath };
    }

    // Traffic is on the new instance. Let in-flight requests to the old one
    // finish, then remove it.
    this.cutovers.delete(appName);
    if (nextMcp) this.logGuardChange(appName, mcpGuardPath(previousMcp), mcpGuardPath(nextMcp.mcp));
    if (nextMcp && !storesFirst) {
      await this.appConfigService
        ?.updateConfig(appName, { mcp: nextMcp.mcp })
        .catch((err) => this.logger.warn(`Could not store the mcp setting of ${appName}`, 'CUTOVER', err));
    }
    await new Promise((resolve) => setTimeout(resolve, this.cutoverDrainMs()));
    // Not replaceLiveProcess: that is app-addressed and fails on survival; this
    // is slot-addressed and best-effort, traffic having already switched.
    this.stopHealthProber(appName);
    await runtime.delete(oldRef).catch((err) =>
      this.logger.warn(`Could not remove ${oldInstance} after cutover`, 'CUTOVER', err)
    );
    if (this.usedPorts.get(oldPort) === appName) this.usedPorts.delete(oldPort);
    // Only now does a bare app name mean the new instance. Until the old one
    // was gone, anything asking the runtime about the app by name got the
    // instance that was still serving.
    runtime.setLiveInstance(appName, newSlot);

    await this.commitServedPath(appName, targetPath, newSlot);
    void this.recordDeploySignature(appName, this.sourcePathOf(appName));
    const info = await runtime.getStatus(appName);
    // A refusal that landed during the drain. Traffic has already moved and the
    // old slot is gone, so nothing is rolled back (this is outside the try): throw
    // what the gate would, marked `replaced` (the swap happened), and the caller's
    // existing catch settles once and closes the episode. Never report the app
    // running or arm watches that would restart what the suspension took away.
    // A record (or a stop) only: an unreadable store must not fail a deploy whose
    // new version is already serving.
    const late = refusalForApp(appName);
    if (ctx?.stop) throw new StartRefused(appName, { kind: 'stopped' }, true);
    if (late?.reason === 'record') {
      throw new StartRefused(appName, { kind: 'suspended', reason: 'record', via: late.via }, true);
    }
    await this.stateManager?.setAppStatus(appName, 'running', { port: newPort, pid: info?.pid ?? undefined });
    this.appDeployTimes.set(appName, Date.now());
    this.armPostDeployWatches(appName, newPort, spec.healthCheckPath);
    this.logger.info(`Zero-downtime cutover of ${appName} complete: now serving from ${newInstance}`, 'CUTOVER');
    return { ok: true, port: newPort };
  }

  /**
   * A redeploy failed before it replaced the app's running instance (#420) and
   * the runtime still reports it on its port: back to 'running' with the error,
   * watched again. Its healthCheck is read from the source drop.yaml.
   */
  private async restoreStillServing(appName: string, port: number, error: string): Promise<void> {
    const info = await this.runtime?.getStatus(appName).catch(() => null);
    if (info?.status !== 'running' || info.port !== port) return;
    await this.stateManager?.setAppStatus(appName, 'running', { port, error });
    const healthCheckPath = await this.sourceHealthCheckPath(this.sourcePathOf(appName)).catch(() => undefined);
    this.armPostDeployWatches(appName, port, healthCheckPath);
  }

  /**
   * Report a cutover that did not happen. The old instance is still serving,
   * so the app ends `running` — but the deploy FAILED, and the tracker closes
   * an episode as failed only on `errored`. So: publish the boot failure, mark
   * `errored` (closing the episode and its detail), then put the true status
   * back and re-arm the old instance's supervision, which the `errored`
   * transition tore down.
   */
  private async failCutover(
    appName: string,
    oldPort: number,
    error: unknown,
    healthCheckPath: string | undefined
  ): Promise<void> {
    // Backstop: cutoverTo re-throws a suspension, so it should never arrive here.
    if (refusalCauseOf(error)) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    const exited = error instanceof CutoverError && error.exited;
    this.logger.warn(`Zero-downtime deploy of ${appName} failed; previous version still serving: ${reason}`, 'CUTOVER');
    this.recordDeployOutcome(appName, false);
    await this.noteRuntimeLogEnd(appName);
    eventBus.publish('deploy:failed', {
      appId: appName,
      phase: 'boot',
      reason: exited ? 'process-exited' : 'readiness-failed',
    });
    // Zero-downtime runs the new version BESIDE the old one, which an app that
    // allows a single running copy (an exclusive database lock, a single-writer
    // store) can never pass. Say so: the readiness reason alone reads like a
    // bug in the new version.
    const message =
      `New version was not deployed (${reason}); the previous version is still serving. ` +
      `A zero-downtime deploy starts the new version beside the old one; if this app allows ` +
      `only one running copy, set \`deploy: strategy: in-place\` in drop.yaml.`;
    await this.stateManager?.setAppStatus(appName, 'errored', { port: oldPort, error: message });
    await this.stateManager?.setAppStatus(appName, 'running', { port: oldPort, error: message });
    this.armPostDeployWatches(appName, oldPort, healthCheckPath);
  }

  /**
   * Readiness for CUTTING TRAFFIC OVER, which is stricter than the deploy-path
   * gate on purpose: that one accepts a bare port bind (PM2) or a slow start
   * with a warning, because a first deploy has nothing to protect. Here the old
   * version is serving, so the new one must answer HTTP below 500 — on its
   * `healthCheck` path when it declares one — and still be alive.
   */
  private async awaitStrictReadiness(
    instance: string,
    port: number,
    healthCheckPath: string | undefined
  ): Promise<{ ok: true } | { ok: false; reason: string; exited: boolean }> {
    const deadline = Date.now() + this.readinessTimeoutMs;
    let lastStatus: number | undefined;
    while (Date.now() < deadline) {
      const info = await this.runtime?.getStatus(instance).catch(() => null);
      if (!info || info.status === 'stopped' || info.status === 'errored') {
        return { ok: false, reason: 'the new instance exited before it was ready', exited: true };
      }
      const probe = await probeHttp('127.0.0.1', port, healthCheckPath || '/', 2000);
      if (probe.responded && typeof probe.statusCode === 'number') {
        if (probe.statusCode < 500) return { ok: true };
        lastStatus = probe.statusCode;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return {
      ok: false,
      reason: lastStatus
        ? `the new instance answered HTTP ${lastStatus} until the readiness window closed`
        : 'the new instance never answered HTTP within the readiness window',
      exited: false,
    };
  }

  /** Drain window between switching traffic and removing the old instance. */
  private cutoverDrainMs(): number {
    const parsed = parseInt(process.env.DROP_CUTOVER_DRAIN_MS ?? '', 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 10_000;
  }

  /**
   * A port for a cutover's new instance: never the app's current one. Claimed
   * synchronously, like allocatePort's range scan, so nothing can race onto it.
   */
  private allocateAdditionalPort(appName: string): number {
    for (let p = this.config.portRangeStart; p <= this.config.portRangeEnd; p++) {
      if (!this.usedPorts.has(p)) {
        this.usedPorts.set(p, appName);
        return p;
      }
    }
    throw new Error('No available ports in configured range');
  }

  /** Whether any other app's drop.yaml lists `appName` under depends_on. */
  private async hasDependents(appName: string): Promise<boolean> {
    for (const other of this.stateManager?.getAllApps() ?? []) {
      if (other.name === appName || other.isGroupContainer) continue;
      try {
        const parsed = await parseDropYaml(this.sourcePathOf(other.name));
        if (parsed.config?.depends_on?.some((d) => d.name === appName)) return true;
      } catch {
        // An unreadable manifest declares nothing.
      }
    }
    return false;
  }

  /** One boot-time warning when the public host cannot be protected from tenant names. */
  private warnPlatformHostConfig(): void {
    const warning = platformHostWarning(getPublicUrl(), this.config.domainSuffix);
    if (warning) this.logger.warn(warning, 'SECURITY');
  }

  /**
   * Remove the live route for a hostname the app is no longer allowed to serve.
   *
   * The route key is `${app}/${host lowercased}`; '/' appears in neither a
   * folder name nor a hostname, so keys of different apps cannot collide. The
   * owner and hostname are still checked as defence in depth: only a route this
   * app owns, on exactly this hostname, is removed.
   */
  private async pruneRoute(appName: string, hostname: string): Promise<void> {
    const routeKey = `${appName}/${hostname.toLowerCase()}`;
    const route = this.router?.getRoute(routeKey);
    if (!route || route.owner !== appName) return;
    if (route.hostname?.toLowerCase() !== hostname.toLowerCase()) return;
    await this.router?.removeRoute(routeKey).catch((err) =>
      this.logger.warn(`Could not remove the route for '${hostname}'`, 'ROUTER', err)
    );
  }

  /**
   * Forget a verified custom domain (#302) and remove the route it had, if
   * any. Used when the app's domain no longer matches what was verified.
   * Best-effort: a route that is already gone is not an error.
   */
  private async dropCustomDomainRoute(appName: string, domain: string): Promise<void> {
    await this.pruneRoute(appName, domain);
    await this.appConfigService
      ?.updateSystemConfig(appName, { customDomainVerified: undefined })
      .catch(() => undefined);
  }

  /**
   * Remove runtime instances that are not their app's live one (#298): the
   * leftover of a cutover the platform died in the middle of. Which slot is
   * live comes from config, written only once a new instance proved ready, so
   * the survivor is always one that served. Best-effort.
   */
  private async removeOrphanInstances(): Promise<void> {
    if (!this.runtime) return;
    let all: AppProcessInfo[];
    try {
      all = await this.runtime.getAllStatus();
    } catch {
      return;
    }
    for (const proc of all) {
      if (!proc.instance) continue;
      const live = instanceName(proc.name, this.runtime.getLiveInstance(proc.name));
      if (proc.instance === live) continue;
      this.logger.warn(`Removing orphaned instance ${proc.instance} (live: ${live})`, 'CUTOVER');
      const orphanSlot: InstanceSlot = isInstanceName(proc.instance) ? 'b' : 'a';
      await this.runtime.delete(instanceRef(proc.name, orphanSlot)).catch(() => undefined);
    }
  }

  /**
   * Where an app's SOURCE lives: what uploads land in, what `git pull` updates,
   * where `drop.yaml` and the secrets preflight are read. Persisted config path
   * first (a monorepo child's copied folder), then state (an admin-deployed
   * out-of-tree app has state but no appconf), then the webapps default.
   *
   * Callers that already hold the config/state records pass them, so this
   * never re-reads what the caller just read.
   */
  private sourcePathOf(
    appName: string,
    config?: { path?: string } | null,
    state?: { path?: string } | null
  ): string {
    const cfg = config === undefined ? this.appConfigService?.getConfig(appName) : config;
    const st = state === undefined ? this.stateManager?.getApp(appName) : state;
    return cfg?.path || st?.path || path.join(this.config.appsDirectory, appName);
  }

  /**
   * Where an app RUNS FROM: the start spec's `cwd`, the tree a rollback
   * restores, the tree the disk ceiling measures as code.
   *
   * Identical to `sourcePathOf` today — every app builds in place and runs from
   * its source folder. It exists as its own name because zero-downtime
   * redeploys (#298, docs/plans/2026-09-26-zero-downtime-releases.md) move it
   * to a per-release directory; every caller that means "the running tree"
   * must already be saying so when that lands.
   */
  private servingPathOf(
    appName: string,
    config?: { path?: string; currentRelease?: { path: string } } | null,
    state?: { path?: string } | null
  ): string {
    const cfg = config === undefined ? this.appConfigService?.getConfig(appName) : config;
    const release = cfg?.currentRelease?.path;
    // Contained, or ignored: this becomes the runtime's working directory.
    if (this.releaseStore?.isReleasePathOf(appName, release)) return release;
    return this.sourcePathOf(appName, cfg, state);
  }

  /**
   * Decide where THIS deploy builds, and remember it for the start that
   * follows. A zero-downtime app gets a fresh copy of its source under
   * `data/releases/<app>/<deployId>/`; any other app builds in its source
   * folder, exactly as before. Throws only if staging the copy fails, which
   * the caller treats as a failed deploy.
   */
  private async prepareDeployTarget(
    appName: string,
    sourcePath: string,
    deployId: string
  ): Promise<string> {
    await this.discardDeployTarget(appName);
    // A node_modules parked by an earlier failed build of the SOURCE folder goes
    // back first, so a release is staged from it and a release build (another
    // slot) never leaves it parked. A failure keeps it parked for the boot
    // restore or the next in-place build; never fatal here.
    await restoreParkedTree(sourcePath, this.nodeModulesAsideRootOf(appName));
    let target = sourcePath;
    if (this.releaseStore && (await wantsReleases(sourcePath))) {
      target = await this.releaseStore.stage(appName, sourcePath, deployId);
      this.logger.info(`Building ${appName} into release ${path.basename(target)}`, 'RELEASE');
    }
    this.deployTargets.set(appName, target);
    return target;
  }

  /** Wait for a builder slot; the returned release is idempotent. */
  private async reserveBuildSlot(appName: string): Promise<() => void> {
    // Builders mocked as `{ build }` in tests have no reserveSlot.
    return (await this.builder?.reserveSlot?.(appName)) ?? (() => undefined);
  }

  /** Forget the in-flight deploy target, deleting it if it is a release. Never throws. */
  private async discardDeployTarget(appName: string): Promise<void> {
    const target = this.deployTargets.get(appName);
    this.deployTargets.delete(appName);
    if (target && this.releaseStore?.isReleasePathOf(appName, target)) {
      await this.releaseStore.discard(appName, target).catch(() => undefined);
    }
  }

  /**
   * The git commit the app's current files came from: its own `gitSource`, or
   * for a monorepo child (which carries none) its group container's, the
   * container stamped on it as `groupContainer`.
   */
  private servedGitCommit(appName: string): string | undefined {
    const container = this.appConfigService?.getConfig?.(appName)?.groupContainer;
    return (
      this.stateManager?.getApp(appName)?.gitSource?.lastCommitSha ??
      (container ? this.stateManager?.getApp(container)?.gitSource?.lastCommitSha : undefined)
    );
  }

  /**
   * Put the commit an app displays back to the one its restored files came
   * from. Only an app with its own `gitSource`: a monorepo child's commit is its
   * container's, which a child rollback does not touch.
   */
  private async restoreGitCommit(appName: string, commit: string | undefined): Promise<void> {
    if (commit === undefined || !this.stateManager) return;
    const gitSource = this.stateManager.getApp(appName)?.gitSource;
    if (!gitSource) return;
    await this.stateManager.updateApp(appName, {
      gitSource: { ...gitSource, lastCommitSha: commit },
    } as Record<string, unknown>);
  }

  /**
   * The app is now RUNNING from `servedPath`: record it. A release becomes
   * `currentRelease` (the one it replaces becomes `previousRelease`) and any
   * older release is pruned — so a rollback to `previousRelease` swaps the
   * two, keeping the original record. An in-place start after the app opted
   * out keeps its last release as `previousRelease`, so that deploy can still
   * be rolled back, and deletes the rest. Best-effort: the app is already
   * serving, so a bookkeeping failure is logged, not thrown.
   */
  private async commitServedPath(appName: string, servedPath: string, slot?: InstanceSlot): Promise<void> {
    if (this.deployTargets.get(appName) === servedPath) this.deployTargets.delete(appName);
    const store = this.releaseStore;
    const configs = this.appConfigService;
    if (!store || !configs) return;
    try {
      const cfg = configs.getConfig(appName);
      if (store.isReleasePathOf(appName, servedPath)) {
        if (cfg?.currentRelease?.path === servedPath) return;
        // A rollback serves the previous release again: keep its record (when
        // it was deployed, what it served), not a fresh one.
        const reused = cfg?.previousRelease?.path === servedPath ? cfg.previousRelease : undefined;
        const current = {
          ...(reused
            ? { ...reused, instance: undefined }
            : { id: path.basename(servedPath), path: servedPath, createdAt: new Date().toISOString() }),
          // What a later rollback to this release must serve from.
          ...(reused ? {} : cfg?.outputDirectory !== undefined ? { outputDirectory: cfg.outputDirectory } : {}),
          // The commit it was built from, for a rollback to put back.
          ...(reused || this.servedGitCommit(appName) === undefined
            ? {}
            : { gitCommit: this.servedGitCommit(appName) }),
          ...(slot ? { instance: slot } : {}),
        };
        const previous = cfg?.currentRelease ?? cfg?.previousRelease;
        await configs.updateSystemConfig(appName, { currentRelease: current, previousRelease: previous });
        await store.prune(appName, [current.path, previous?.path, cfg?.pendingPromotion?.releasePath]);
      } else if (cfg?.currentRelease) {
        await configs.updateSystemConfig(appName, {
          currentRelease: undefined,
          previousRelease: cfg.currentRelease,
        });
        await store.prune(appName, [cfg.currentRelease.path, cfg.pendingPromotion?.releasePath]);
      }
    } catch (error) {
      this.logger.warn(`Failed to record the release ${appName} is serving from`, 'RELEASE', error);
    }
  }

  /**
   * Go back to what served before the last deploy. No rebuild either way.
   *
   * An app with a `previousRelease` (#298 step 6 — the zero-downtime
   * strategy, or an app that has just opted out of it) is CUT OVER to that
   * release when it is running and listening, exactly as a redeploy is: the
   * current version serves until the previous one has proved ready, and if it
   * never does, nothing changes and the rollback is refused. Otherwise the
   * release is recorded as current and the app restarts from it. The source
   * folder is not touched: the next deploy builds from it again.
   *
   * Any other app gets its last-good tree back from the snapshot store and
   * restarts on its existing port (#296): the snapshot holds build output and
   * dependencies as they were when that tree was serving.
   *
   * Holds the `appsInProgress` guard across the restore AND the restart, so a
   * deploy cannot land files between the two, and watcher events raised by
   * the restore itself are dropped rather than read back as a user edit (the
   * in-progress skip in handleAppUpdate), then covered by the cooldown
   * doRestart records.
   *
   * The recorded `outputDirectory` is restored with the tree: a static app
   * serves from it, and the deploy being undone may have changed it.
   *
   * Code only. Database, Redis, appdata, secrets and environment are not
   * touched — see NOT_RESTORED.
   */
  async rollbackApp(appName: string): Promise<{ meta: RollbackSnapshotMeta; info: AppProcessInfo }> {
    // First: a rollback restores a tree or cuts over before it starts anything.
    this.assertStartable(appName);
    if (this.isBusy(appName) || this.isGroupBusy(appName)) {
      throw new AppInProgressError(appName);
    }
    this.appsInProgress.add(appName);
    try {
      const store = getRollbackStore();
      if (!store || !this.appConfigService || !this.stateManager) {
        throw new NoRollbackSnapshotError(appName);
      }
      const config = this.appConfigService.getConfig(appName);
      const state = this.stateManager.getApp(appName);
      if (!config && !state) {
        throw new Error(`Application not found: ${appName}`);
      }

      const release = await this.rollbackRelease(appName);
      if (release) return await this.rollbackToRelease(appName, release);

      // Before restoreInto, which empties the app directory.
      const toolchainId = await this.staleCheckToolchainId(this.appTypeOf(appName, config));
      if (toolchainId && (await store.snapshotIsStale(appName, toolchainId))) {
        throw new StaleDependenciesError(appName);
      }
      // And so would an `mcp` this node refuses (see assertMcpStorable).
      await store.inSnapshot(appName, (tree) => this.assertMcpStorable(appName, tree));

      // Before restoreInto too: a failed pull refuses the rollback rather than
      // leaving the restored tree under the old, still-running instance (#423).
      // By recorded type: the tree on disk is not the one that will start.
      await this.runtime?.prepareStart?.(this.appTypeOf(appName, config));

      const appPath = this.servingPathOf(appName, config, state);
      // Re-checked right before the irreversible step: the awaits above could
      // have outlived a suspension, and restoreInto empties the app directory.
      this.assertStartable(appName);
      const meta = await store.restoreInto(appName, appPath);
      // The folder is the older tree again, so the commit the app claims is too.
      await this.restoreGitCommit(appName, meta.gitCommit);
      this.appDeployTimes.set(appName, Date.now());
      if (meta.outputDirectory !== undefined) {
        await this.appConfigService.upsertConfig(appName, { outputDirectory: meta.outputDirectory });
      }
      this.logger.info(`Rolled back ${appName} to the tree captured ${meta.takenAt}`, 'ROLLBACK');

      const info = await this.doRestart(appName);
      return { meta, info };
    } finally {
      this.appsInProgress.delete(appName);
    }
  }

  /**
   * What a rollback would go back to, without doing it: the previous release
   * when there is one, the snapshot otherwise, or null. Backs
   * `GET /apps/:name/rollback`.
   */
  async describeRollback(appName: string): Promise<RollbackSnapshotMeta | null> {
    const release = await this.rollbackRelease(appName);
    if (release) return this.releaseRollbackMeta(appName, release);
    const snapshot = await getRollbackStore()?.get(appName);
    return snapshot ? { ...snapshot, kind: 'snapshot' } : null;
  }

  /** The app's previous release, when it is contained and still on disk. */
  private async rollbackRelease(appName: string): Promise<AppRelease | null> {
    const release = this.appConfigService?.getConfig(appName)?.previousRelease;
    // Contained, or ignored: a rollback makes this the runtime's cwd.
    if (!release || !this.releaseStore?.isReleasePathOf(appName, release.path)) return null;
    try {
      await fs.access(release.path);
      return release;
    } catch {
      return null;
    }
  }

  private async releaseRollbackMeta(appName: string, release: AppRelease): Promise<RollbackSnapshotMeta> {
    const measured = await measureTree(release.path).catch(() => ({ bytes: 0 }));
    return {
      appName,
      takenAt: release.createdAt,
      bytes: measured.bytes,
      ...(release.outputDirectory !== undefined ? { outputDirectory: release.outputDirectory } : {}),
      ...(release.gitCommit !== undefined ? { gitCommit: release.gitCommit } : {}),
      kind: 'release',
    };
  }

  /** rollbackApp for an app with a previous release. The caller holds the guard. */
  private async rollbackToRelease(
    appName: string,
    release: AppRelease
  ): Promise<{ meta: RollbackSnapshotMeta; info: AppProcessInfo }> {
    if (!this.runtime || !this.detector || !this.appConfigService) {
      throw new Error('Platform is not fully initialized');
    }
    // Before either branch: the one that cannot cut over rotates the releases first.
    await this.assertDependenciesCurrent(appName, release.path);
    await this.assertMcpStorable(appName, release.path);
    const meta = await this.releaseRollbackMeta(appName, release);

    const oldPort = await this.cutoverEligibility(appName, release.path);
    if (oldPort !== null) {
      const detection = await this.detector.detect(release.path, { silent: true });
      let result;
      try {
        result = await this.cutoverTo(appName, release.path, detection, release.outputDirectory, oldPort);
      } catch (error) {
        // cutoverTo re-threw a suspension: revoke the key the start re-minted and
        // leave the status true. The release is the previous one, not a deploy target.
        const settled = await this.settleSwapRefusal(appName, error, {
          closeEpisode: false,
          label: { what: 'Rollback', serving: 'the previous release', tag: 'ROLLBACK' },
        });
        if (settled) {
          // Refused AFTER traffic moved: the rollback is applied (the releases are
          // rotated), so the state is not un-rotated and its commit is put right.
          if (settled.replaced) await this.restoreGitCommit(appName, release.gitCommit).catch(() => undefined);
          throw settled.toThrow;
        }
        throw error;
      }
      if (!result.ok) {
        const reason = result.error instanceof Error ? result.error.message : String(result.error);
        throw new Error(
          `Rollback of '${appName}' was not applied: ${reason}. The current version is still serving.`
        );
      }
      this.logger.info(`Rolled back ${appName} to the release deployed ${release.createdAt}`, 'ROLLBACK');
      await this.restoreGitCommit(appName, release.gitCommit);
      const info = await this.runtime.getStatus(appName);
      if (!info) throw new Error(`Rolled back ${appName}, but the runtime does not report it`);
      return { meta, info };
    }

    // Not running, or not something traffic can be cut over for: serve the
    // previous release from the next start, as a snapshot rollback would.
    // Fetched before the release is committed: a failed pull must not leave
    // currentRelease naming a release that never started (#423).
    await this.prepareStartAt(release.path);
    // Re-checked before the first write; a second check after it would leave
    // the outputDirectory written and the release not committed (a torn rollback).
    this.assertStartable(appName);
    if (release.outputDirectory !== undefined) {
      await this.appConfigService.upsertConfig(appName, { outputDirectory: release.outputDirectory });
    }
    await this.commitServedPath(appName, release.path);
    this.appDeployTimes.set(appName, Date.now());
    this.logger.info(`Rolled back ${appName} to the release deployed ${release.createdAt}`, 'ROLLBACK');
    await this.restoreGitCommit(appName, release.gitCommit);
    const info = await this.doRestart(appName);
    return { meta, info };
  }

  /**
   * Fetch what a start from `appPath` needs (Docker: its runtime image) while the
   * live version still serves. Callers run it before their first step that cannot
   * be undone, so a failed pull (a registry 429) refuses the operation instead of
   * leaving it half-done (#423). The image then sits in the local cache, so the
   * start's own pull is cheap. A no-op for a runtime with nothing to fetch.
   */
  private async prepareStartAt(appPath: string): Promise<void> {
    if (!this.detector || !this.runtime?.prepareStart) return;
    const detection = await this.detector.detect(appPath, { silent: true });
    await this.runtime.prepareStart(detection.type);
  }

  /**
   * What the tree at `treePath` says about the app's MCP endpoint, as
   * `AppConfig.mcp` holds it: from drop.yaml, else inferred from its manifests
   * (Step 11). `mcp` is undefined for a tree with neither, which is how removing
   * the block clears it. Null when drop.yaml cannot be parsed: a typo must not
   * lift a guard.
   */
  private async readMcp(treePath: string): Promise<{ mcp: AppConfig['mcp'] } | null> {
    const dropYaml = await parseDropYaml(treePath);
    if (!dropYaml.success) return null;
    const found = detectMcp(await readMcpInputs(treePath, dropYaml.config?.mcp));
    return { mcp: found && { path: found.path, auth: found.auth, source: found.source } };
  }

  /**
   * Throws, before anything is built, taken down or recorded, when the store would
   * refuse the tree's `mcp`: a worker takes no more than is stored.
   */
  private async assertMcpStorable(appName: string, treePath: string): Promise<void> {
    const read = await this.readMcp(treePath);
    if (read) this.appConfigService?.assertWritable(appName, { mcp: read.mcp });
  }

  /**
   * The `mcp` step of every in-place start, after the build. Call it while the old
   * version is still up, and run what it returns once that is down.
   *
   * A tree that asks for a DROP guard does not start until every route of the app
   * carries it and Caddy has them, whatever is stored. A new or unchanged guard goes
   * on at once, so a refusal costs no downtime; a changed path or a removal waits for
   * the old version to be gone. A removal never fails a start. A cutover does its own
   * (see cutoverTo).
   */
  private async applyMcp(appName: string, treePath: string, port?: number): Promise<() => Promise<void>> {
    const read = await this.readMcp(treePath);
    const config = this.appConfigService?.getConfig(appName);
    const previous = config?.mcp;
    const next = read ? read.mcp : previous; // an unparseable drop.yaml keeps the stored one
    const was = mcpGuardPath(previous);
    const asks = mcpGuardPath(next);
    if (asks !== undefined && (was === undefined || was === asks)) {
      await this.guardRoutes(appName, treePath, next, port);
      this.logGuardChange(appName, was, asks);
      return async () => undefined;
    }
    return async () => {
      // Already down on a restart or a redeploy; not on every other start.
      if (was !== undefined) await this.replaceLiveProcess(appName);
      if (asks !== undefined) {
        await this.guardRoutes(appName, treePath, next, port);
      } else if (config && !isDeepStrictEqual(previous, next)) {
        await this.appConfigService!.updateConfig(appName, { mcp: next });
        if (was !== undefined) {
          await this.setRouteGuard(appName, null).catch((err) =>
            this.logger.warn(`Could not take the MCP guard of ${appName} off its routes`, 'ROUTER', err)
          );
        }
      }
      this.logGuardChange(appName, was, asks);
    };
  }

  /**
   * Store `mcp`, put the guard it asks for on every route of the app, and wait for
   * Caddy to take it. Throws, with the stored value and the routes as they were,
   * when it cannot.
   */
  private async guardRoutes(appName: string, treePath: string, mcp: AppConfig['mcp'], port?: number): Promise<void> {
    const config = this.appConfigService?.getConfig(appName);
    const guard = this.mcpGuardFor(appName, mcp);
    // Without a config, `app:started` would emit the routes without the guard.
    if (!config || !guard) {
      throw new Error(`The MCP endpoint of ${appName} cannot be guarded, so it is not started`);
    }
    const previous = config.mcp;
    // No route here may still mean one in Caddy (a boot, a stop): emit them first.
    const emit = !!this.router && !this.router.getRoutes().some((r) => r.owner === appName);
    if (emit) {
      const declared = (await parseDropYaml(treePath))?.config?.port;
      await this.handleConfigureRoute(appName, port ?? this.allocatePort(appName, declared), {
        routeOnly: true,
        skipCaddyReload: true,
      });
    }
    try {
      if (!isDeepStrictEqual(previous, mcp)) await this.appConfigService!.updateConfig(appName, { mcp });
      if (!this.router) return;
      const put = await this.setRouteGuard(appName, guard);
      let outcome = put.outcome;
      // Nothing to route: Caddy must still drop whatever it holds for the app.
      if (put.routes === 0) {
        await this.router.reload();
        outcome = await this.router.reloadNow();
      }
      // A Caddy that is not running has nothing to wait for.
      if (outcome === 'rejected' || (outcome === 'unavailable' && this.caddyServer?.getStatus() === 'running')) {
        throw new Error(`Caddy did not take the config that guards the MCP endpoint of ${appName}`);
      }
    } catch (error) {
      if (!isDeepStrictEqual(previous, mcp)) {
        await this.appConfigService!.updateConfig(appName, { mcp: previous }).catch(() => undefined);
      }
      if (emit) await this.router!.removeRoutesForApp(appName).catch(() => undefined);
      throw error;
    }
  }

  /** Put the guard on (null: take it off) the app's routes; their upstreams stay. */
  private async setRouteGuard(
    appName: string,
    mcpAuth: McpAuthConfig | null
  ): Promise<{ routes: number; outcome: CaddyReloadOutcome }> {
    if (!this.router) return { routes: 0, outcome: 'disabled' };
    const mustLoad = this.caddyServer?.getStatus() === 'running';
    this.assertStartable(appName);
    return this.router.setUpstream(appName, undefined, { mcpAuth }, mustLoad);
  }

  private logGuardChange(appName: string, was: string | undefined, asks: string | undefined): void {
    if (was === asks) return;
    const change =
      was === undefined ? `added on ${asks}` : asks === undefined ? `removed from ${was}` : `moved from ${was} to ${asks}`;
    this.logger.info(`MCP guard of ${appName}: ${change}`, 'ROUTER');
  }

  /**
   * Removes whatever process the runtime holds for `appName` so the start that
   * follows registers fresh. ProcessManager.delete swallows its errors, and a
   * start over a surviving process hits the online early-return - a silent
   * no-op that records success - so the removal is verified through the seam
   * rather than trusted. Deleting an absent process is a no-op.
   * Best-effort under PM2: ProcessManager.getStatus swallows RPC errors, so a
   * PM2 that cannot be reached reads as absent.
   */
  private async replaceLiveProcess(appName: string): Promise<void> {
    this.stopHealthProber(appName);
    await this.runtime!.delete(appName);
    if (await this.runtime!.getStatus(appName)) {
      throw new Error(`The previous instance of ${appName} is still present after delete`);
    }
  }

  /**
   * Throws AppSuspendedError when the app is refused: suspended by an
   * administrator, or by its monorepo group (see suspension-policy).
   * Synchronous (the store answers from memory), so it can sit directly in
   * front of a runtime call with nothing awaited between the two.
   */
  private assertStartable(appName: string): void {
    // A start with no usable name cannot be checked against a name-keyed record:
    // refuse it rather than let it through as "not suspended".
    if (typeof appName !== 'string' || appName === '') {
      throw new Error('Cannot start an app without a name');
    }
    // The refusal says WHY (a record, an unreadable store, a store not yet
    // loaded), rather than attributing it to an administrator who never acted.
    const refusal = refusalForApp(appName);
    if (refusal) throw new AppSuspendedError(appName, refusal.reason, refusal.via);
  }

  /**
   * Settle a refusal that reached the catch of a swap (buildAndSwap, a rollback, a
   * promotion), or return null when `error` is not one. `replaced` is true when the
   * refusal came after the swap happened (here or earlier, per `progress`): the new
   * version is then serving, and `label` makes that visible in the log.
   * `closeEpisode: 'if-replaced'` closes the episode only in that case (a promotion's
   * held episode stays open for a refusal that undid nothing). `toThrow` is the
   * API-shaped error: a suspension is an AppSuspendedError (409), anything else as is.
   */
  private async settleSwapRefusal(
    appName: string,
    error: unknown,
    opts: {
      closeEpisode: boolean | 'if-replaced';
      progress?: UpdateProgress;
      label?: { what: string; serving: string; tag: string };
    }
  ): Promise<{ replaced: boolean; toThrow: unknown } | null> {
    const refusal = refusalCauseOf(error);
    if (!refusal) return null;
    const replaced = opts.progress?.replaced === true || refusal.replaced;
    await this.settleRefusedStart(appName, refusal.cause, {
      progress: opts.progress,
      closeEpisode: opts.closeEpisode === 'if-replaced' ? replaced : opts.closeEpisode,
      replaced,
    });
    if (replaced && opts.label) {
      this.logger.warn(
        `${opts.label.what} of ${appName} completed before the suspension landed; ${opts.label.serving} is serving`,
        opts.label.tag
      );
    }
    const toThrow =
      refusal.cause.kind === 'suspended'
        ? new AppSuspendedError(appName, refusal.cause.reason, refusal.cause.via)
        : error;
    return { replaced, toThrow };
  }

  /**
   * The refusal that sits right before an irreversible swap (replacing the live
   * process, persisting a cutover, moving traffic): synchronous, nothing awaited
   * between it and the step. Throws a `StartRefused` carrying the CAUSE the
   * closer settles by: a stop recorded on `ctx` (follow-up F's seam; nothing
   * sets it yet) or the app's refusal. `AppSuspendedError` stays the error of
   * `startInstance`/`restartInstance`, which have no ctx.
   */
  private gateBeforeSwap(appName: string, ctx?: { stop?: boolean }): void {
    if (ctx?.stop) throw new StartRefused(appName, { kind: 'stopped' });
    const refusal = refusalForApp(appName);
    if (refusal) throw new StartRefused(appName, { kind: 'suspended', reason: refusal.reason, via: refusal.via });
  }

  /**
   * THE choke point for starting an app on the runtime: every start goes
   * through here, so none can skip the suspension check. A test pins
   * `runtime.start(` / `runtime.restart(` to this method and `restartInstance`.
   * The instance a cutover starts in the idle slot is checked by its APP name.
   */
  private async startInstance(spec: AppStartSpec): Promise<AppProcessInfo> {
    this.assertStartable(spec.name);
    return this.runtime!.start(spec);
  }

  /**
   * The restart twin of `startInstance`: `pm2.restart` and `container.restart`
   * both start a STOPPED process, so a restart is a start.
   */
  private async restartInstance(appName: string): Promise<AppProcessInfo> {
    this.assertStartable(appName);
    return this.runtime!.restart(appName);
  }

  /**
   * Close a start that was cut short, by its CAUSE (`suspended`, or `stopped`
   * for a user stop). ONE closer for every catch that can see a refusal, because
   * each of those catches otherwise writes 'errored' and charges the breaker,
   * which would undo the stop and punish the caller for someone else's act:
   *
   *   1. the guardrail keys are released, UNCHARGED;
   *   2. when `closeEpisode` (the deploy paths: buildAndSwap and a first
   *      deploy), the episode is closed once, with the code
   *      `refusalEpisodeCode` gives for the cause, `opts.replaced` and the
   *      liveness read below, and only when one is open. failDeployEpisode is not idempotent, so
   *      `progress.episodeClosed` is set first and closure is read from the
   *      tracker. A restart or a promotion passes false: a restart has no
   *      episode, and a held build's is left open by design;
   *   3. the runtime-log window is closed. The deploy TARGET is not touched:
   *      each caller disposes of its own (buildAndSwap's catch discards it,
   *      handleStartApp's finally forgets or discards it, promoteApp forgets a
   *      held one), and rollback and restart have none;
   *   4. the app's minted provisioning key is revoked, best-effort: every start
   *      path re-mints it in buildStartSpec BEFORE the guard throws;
   *   5. the status is left TRUE, by cause and by what the runtime shows (and
   *      not at all while the platform is stopping):
   *        - nothing live: 'stopped' (the cause's text), or 'errored' when the
   *          refusal was the store and not an administrator's act;
   *        - live, an administrator's suspension or a stop: left alone (the
   *          caller is taking it down and writes 'stopped' when it is done);
   *        - live, the store refusing: 'running' with the error, because
   *          something IS serving and the app is not suspended;
   *        - liveness unknown (the runtime could not be listed): 'errored' when
   *          the store refused, 'stopped' for a suspension or a stop;
   *   6. except that a caller which does not close the episode never closes it
   *      by accident: while one is open, the deploy tracker closes it on
   *      'running' and 'errored', so neither is written then. Nothing live
   *      falls back to 'stopped' (which the tracker ignores); the other two
   *      write nothing and log.
   *
   * What a tenant can read (AppState.error, the episode detail) never names the
   * suspension store's state; the specific reason goes to the log. It never arms
   * the prober or the crash-loop watch.
   */
  private async settleRefusedStart(
    appName: string,
    cause: StartRefusalCause,
    opts: { progress?: UpdateProgress; closeEpisode: boolean; replaced?: boolean }
  ): Promise<'DEPLOY_STOPPED' | 'DEPLOY_REFUSED'> {
    // Whether the caller is taking the app down itself, or the store is what refused.
    const unreadable = cause.kind === 'suspended' && cause.reason !== 'record';
    const { shown, logged } = startRefusalText(appName, cause);
    this.logger.warn(`Deploy of ${appName} stopped: ${logged}`, 'SUSPENSION');
    // Never throws: every step is attempted and logged, so a caller that must re-throw
    // the refusal (a restart, a promotion) always gets to.
    const attempt = async (what: string, step: () => unknown): Promise<void> => {
      try {
        await step();
      } catch (err) {
        this.logger.error(`Could not ${what} for ${appName} after a refused start`, 'SUSPENSION', err);
      }
    };
    await attempt('release the guardrail keys', () => this.releaseGuardrailKeys(appName));
    const readLive = async (): Promise<boolean | null> => {
      try {
        return (await this.runtimeInstancesOf(appName)).some(isLiveRuntimeState);
      } catch (err) {
        this.logger.warn(`Could not read the runtime for ${appName}`, 'SUSPENSION', err);
        return null;
      }
    };
    // Read BEFORE the episode closes: its code says whether anything is still serving.
    // Not at all for a stopping platform that closes nothing: no code and no status are wanted.
    const earlyLive = this.stopping && !opts.closeEpisode ? null : await readLive();
    const code = refusalEpisodeCode(cause, { replaced: opts.replaced === true, live: earlyLive });
    if (opts.closeEpisode && !opts.progress?.episodeClosed && this.deployEpisodeOpen(appName)) {
      if (opts.progress) opts.progress.episodeClosed = true;
      await attempt('close the deploy episode', () => this.failDeployEpisode(appName, new Error(shown), undefined, code));
    }
    await attempt('close the runtime-log window', () => this.noteRuntimeLogEnd(appName));
    await attempt('revoke the provisioning key', () => this.revokeProvisionKey(appName));
    // A platform that is stopping owns its own shutdown of the state: no write.
    if (this.stopping) return code;
    // Read again for the STATUS: the closing steps above awaited, and a suspension's own
    // take-down may have finished since the early read that fed the code.
    const live = await readLive();
    // An episode this call does not own stays open: the tracker would close it on 'running' or 'errored'.
    const foreignEpisodeOpen = !opts.closeEpisode && this.deployEpisodeOpen(appName);
    const withheld = (status: string): void =>
      this.logger.warn(
        `Not writing '${status}' for ${appName} after a refused start: it would close the open deploy episode`,
        'SUSPENSION'
      );
    const write = (status: AppStatus, error: string): Promise<void> =>
      attempt(`write '${status}'`, () => this.stateManager?.setAppStatus(appName, status, { error }));
    if (live === null) {
      // Liveness unknown: only the store refusing is an error; an administrator's
      // suspension or a stop was taken on purpose, and nothing can be told to be up.
      if (!unreadable) await write('stopped', shown);
      else if (foreignEpisodeOpen) withheld('errored');
      else await write('errored', 'runtime unreadable after a refused start');
    } else if (!live) {
      await write(unreadable && !foreignEpisodeOpen ? 'errored' : 'stopped', shown);
    } else if (unreadable) {
      if (foreignEpisodeOpen) withheld('running');
      else await write('running', shown);
    } else {
      this.logger.warn(
        `${appName} is still live after a refused start; its status is left for the caller to write`,
        'SUSPENSION'
      );
    }
    return code;
  }

  /**
   * Every runtime instance of the app (both slots), from the runtime's own list.
   * Not `getStatus`: PM2's swallows RPC errors, which would read as "absent". A
   * runtime that cannot be listed throws, and the caller decides what that means.
   */
  private async runtimeInstancesOf(appName: string): Promise<AppProcessInfo[]> {
    const all = await this.runtime!.getAllStatus();
    return all.filter((p) => appNameOfInstance(p.instance ?? p.name) === appName);
  }

  /**
   * Delete BOTH slots of an app by explicit reference (the bare name only ever means
   * the live slot), then verify through the runtime's own list. Returns what did not
   * work; never throws. The one deletion, shared by the take-down and the orphan step.
   */
  private async deleteInstances(appName: string): Promise<string[]> {
    const runtime = this.runtime;
    if (!runtime) throw new Error('Platform is not fully initialized');
    const errors: string[] = [];
    for (const slot of ['a', 'b'] as const) {
      const ref = instanceRef(appName, slot);
      try {
        await runtime.delete(ref);
      } catch (err) {
        errors.push(`${ref}: ${err instanceof Error ? err.message : 'delete failed'}`);
      }
    }
    try {
      for (const left of await this.runtimeInstancesOf(appName)) {
        const instance = left.instance ?? left.name;
        const slot = instance !== appName && instance.endsWith('.b') ? 'b' : 'a';
        errors.push(`${instanceRef(appName, slot)}: still present after delete`);
      }
    } catch (err) {
      errors.push(`runtime: could not verify the removal (${err instanceof Error ? err.message : 'unreadable'})`);
    }
    return errors;
  }

  /**
   * Take an app's running instances away: disarm the prober and crash-loop
   * watch (or one could restart what is removed next), delete BOTH slots by
   * explicit reference (the bare name only ever means the live slot), verify
   * through the runtime's own list, remove its routes and, when asked, its
   * minted DROP_API_KEY. Returns what did not work; never throws on a failed
   * step, because the caller reports all of them rather than stopping at one.
   * Shared by suspension and by a stop that must hold (follow-up F).
   */
  private async takeAppDown(appName: string, opts: { revokeKey: boolean }): Promise<string[]> {
    if (!this.runtime) throw new Error('Platform is not fully initialized');

    this.stopHealthProber(appName);
    this.stopCrashLoopWatch(appName);

    const errors = await this.deleteInstances(appName);

    try {
      await this.router?.removeRoutesForApp(appName);
    } catch (err) {
      errors.push(`routes: ${err instanceof Error ? err.message : 'removal failed'}`);
    }
    if (opts.revokeKey) {
      try {
        await this.revokeProvisionKey(appName);
      } catch (err) {
        errors.push(`api key: ${err instanceof Error ? err.message : 'revoke failed'}`);
      }
    }
    return errors;
  }

  /**
   * Suspend an app (admin). Order matters:
   *
   *   1. the record is written FIRST, so every start path refuses from here on;
   *      a failed write throws and nothing else has been touched;
   *   2. the prober and crash-loop watch stop, or one could restart what the
   *      next step removes;
   *   3. BOTH runtime slots are deleted by explicit reference (the bare name
   *      only ever means the live slot), then verified through the seam;
   *   4. routes and the app's minted DROP_API_KEY are removed;
   *   5. 'stopped' is written.
   *
   * A monorepo container runs nothing itself, so steps 2-5 repeat for each of
   * its children (`childrenOf`, the exact attribution, never a case-insensitive
   * guess). Suspending a CHILD takes down only that child.
   *
   * Anything still live afterwards comes back as `stopErrors`: the suspension
   * holds regardless, but the caller is never told a bare success. The app's
   * own errors are reported as they are; a child's are prefixed `<child>: `.
   */
  async suspendApp(appName: string, by: string, reason?: string): Promise<SuspendAppResult> {
    const runtime = this.runtime;
    const state = this.stateManager;
    if (!runtime || !state) throw new Error('Platform is not fully initialized');

    // Names are matched ignoring case by the store; another existing app that
    // differs only in case would be suspended with this one.
    const collisions = this.caseCollisionsOf(appName);
    if (collisions.length > 0) return { refused: 'case-collision', names: collisions };

    const record = await getSuspensionStore().suspend(appName, by, reason);

    // Only the record write above may throw: each app is isolated, so one that
    // fails is reported and the rest still go down. This acts directly, without
    // reserving the names: it runs under the record it has just written, which
    // every start path already refuses (the enforcement pass reserves instead).
    const stopErrors: string[] = [];
    for (const target of [appName, ...childrenOf(appName)]) {
      try {
        const errors = await this.takeSuspendedDown(target);
        // The app's own errors are reported as they are. A child's carry its name,
        // unless the line already names one of its slots ('child.a: ...').
        stopErrors.push(
          ...errors.map((e) =>
            target === appName || e.startsWith(`${target}.a:`) || e.startsWith(`${target}.b:`) ? e : `${target}: ${e}`
          )
        );
      } catch (err) {
        stopErrors.push(`${target}: ${err instanceof Error ? err.message : 'take-down failed'}`);
      }
    }

    return { suspended: true, at: record.at, ...(stopErrors.length > 0 ? { stopErrors } : {}) };
  }

  /**
   * Lift a suspension. The app is left 'stopped' explicitly (never a leftover
   * 'errored' or 'crash-looping'), so its owner starts it deliberately. A name
   * with a record but no app state (the app was deleted) just loses the record.
   * A container's children are left 'stopped' the same way, except any that
   * another record still refuses; none is started. The restart path is a
   * redeploy of the container, or a start per child.
   */
  async unsuspendApp(appName: string): Promise<UnsuspendAppResult> {
    // The store matches ignoring case: lifting this name would lift another app's.
    const collisions = this.caseCollisionsOf(appName);
    if (collisions.length > 0) return { refused: 'case-collision', names: collisions };

    const lifted = await getSuspensionStore().unsuspend(appName);
    if (lifted) {
      for (const name of settleSetFor(appName)) {
        // One still refused for its config is settled too: the suspension's own text must go.
        const reason = refusalForApp(name)?.reason;
        if (reason === undefined || reason === 'config-unreadable') await this.settleUnsuspended(name);
      }
    }
    return { unsuspended: lifted };
  }

  /**
   * What an app whose suspension was just lifted is left as: 'stopped' with the
   * error cleared. One that still has a live instance (or whose runtime cannot be
   * read) keeps its real status, with only the suspension text cleared: writing
   * 'stopped' over it would hide something running. Writes only what differs.
   */
  private async settleUnsuspended(name: string): Promise<void> {
    const state = this.stateManager;
    const snapshot = state?.getApp(name);
    if (!state || !snapshot) return;
    const { status, error } = snapshot;
    let up = true;
    try {
      up = (await this.runtimeInstancesOf(name)).length > 0;
    } catch {
      // Unreadable: treated as up, the safe reading.
    }
    // The await above can outlive someone else's write: act only on what was read.
    const app = state.getApp(name);
    if (!app || app.status !== status || app.error !== error || this.isBusy(name)) return;
    if (up) {
      this.logger.warn(`Unsuspended '${name}' has a live instance (or the runtime is unreadable): status left alone`, 'SUSPEND');
      if (app.error !== undefined) await state.updateApp(name, { error: undefined });
    } else if (app.status !== 'stopped' || app.error !== undefined) {
      await state.setAppStatus(name, 'stopped', { error: undefined });
    }
  }

  /** Other existing apps whose name equals `appName` ignoring case (never `appName` itself). */
  private caseCollisionsOf(appName: string): string[] {
    if (!this.stateManager) return [];
    return caseVariantsOf(appName, {
      stateManager: this.stateManager,
      appConfigService: this.appConfigService ?? undefined,
    });
  }

  /**
   * The body of restartApp, extracted so `attachService` (DROP-151 Phase 2)
   * can hold the `appsInProgress` guard across provisioning AND the restart
   * that follows it, instead of releasing and re-acquiring the guard between
   * the two — which would let a deploy sneak in and race the provisioning
   * step. Callers MUST already hold the guard for `appName`; this method
   * neither checks nor releases it. restartApp above is the only other
   * caller, and its own contract (guard check, AppInProgressError, the
   * appsInProgress release) is unchanged — this is a pure extraction.
   */
  private async doRestart(appName: string): Promise<AppProcessInfo> {
    if (!this.runtime || !this.detector || !this.stateManager || !this.appConfigService) {
      throw new Error('Platform is not fully initialized');
    }
    // Before anything is deleted or read. (attachService and rollbackApp refuse
    // at their own entry, before they change anything, and reach here after.)
    this.assertStartable(appName);

    // Resolve the app. Out-of-tree (admin-deployed) apps have state but no
    // appconf, so fall back through both before the webapps-dir default.
    const config = this.appConfigService.getConfig(appName);
    const state = this.stateManager.getApp(appName);
    if (!config && !state) {
      throw new Error(`Application not found: ${appName}`);
    }
    const appPath = this.servingPathOf(appName, config, state);

    const runtimeStatus = await this.runtime.getStatus(appName);
    const isRunning = runtimeStatus?.status === 'running';

    // Capacity guard: only relevant when this restart is actually starting
    // a currently-stopped app (same check as handleStartApp).
    if (!isRunning && this.config.maxConcurrentApps > 0) {
      const runningCount = this.stateManager.getAllApps().filter(
        (a) => a.status === 'running' || a.status === 'starting'
      ).length;
      if (runningCount >= this.config.maxConcurrentApps) {
        throw new Error(
          `App capacity reached (${runningCount}/${this.config.maxConcurrentApps} running). ` +
          `Stop an existing app before starting a new one, or increase DROP_MAX_CONCURRENT_APPS.`
        );
      }
    }

    // Before the delete below: a refused restart leaves a running app running.
    await this.assertDependenciesCurrent(appName, appPath);
    await this.assertMcpStorable(appName, appPath);

    // Fetch what the new start needs (Docker: its runtime image) while the old
    // version still serves, as buildAndSwap does: the delete below is what
    // takes it away, and a failed pull after that left nothing serving (#423).
    let detection: DetectionResult;
    let finishMcp: () => Promise<void>;
    try {
      detection = await this.detector.detect(appPath, { silent: true });
      await this.runtime.prepareStart?.(detection.type);
      finishMcp = await this.applyMcp(appName, appPath);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to restart';
      this.logger.appEvent('error', appName, message);
      // Nothing was replaced: a running app keeps serving, and keeps its status.
      if (!isRunning) await this.stateManager.setAppStatus(appName, 'errored', { error: message });
      throw error;
    }
    // The pull can take minutes: re-checked before the delete, as buildAndSwap does.
    this.assertStartable(appName);

    try {
      // Delete, not stop: PM2's env update on a bare restart/start is a
      // merge, so a removed secret would keep being injected; delete forces
      // a fresh registration (and, on docker, a fresh container) so the
      // spec built below is what actually ends up running.
      await this.replaceLiveProcess(appName);

      const { spec, port } = await this.buildFreshStartSpec(appName, appPath, detection);
      await finishMcp();
      // Also here, even though a plain restart opens no deploy episode and
      // the store will discard it — so that a start site is never the one
      // that was forgotten if restarts later become addressable.
      await this.noteRuntimeLogStart(appName);
      const status = await this.startInstance(spec);

      this.logger.appEvent('started', appName, `PID ${status.pid}, port ${port} (restarted)`);

      // Record the signature this restart landed at (M1) — a restart is
      // the only apply point for a rotated secret (no other restart hook
      // exists), and runtime.delete()+start() above always recreates the
      // container in docker mode, so the runtime-spec revision recorded
      // here is accurate too. Fire-and-forget (`void`), not awaited: must
      // never delay the 'running' status write or appsInProgress's release.
      void this.recordDeploySignature(appName, this.sourcePathOf(appName));

      await this.stateManager.setAppStatus(appName, 'running', {
        port,
        pid: status.pid ?? undefined,
      });

      // buildFreshStartSpec's drop-config.js write (static apps with
      // depends_on) lands inside the watched directory; record the deploy
      // time so the watcher's own debounced event doesn't read it back as a
      // user change and trigger a spurious hot-reload.
      this.appDeployTimes.set(appName, Date.now());

      // Re-arm the health prober AND the crash-loop watch. Note: this
      // resets crash-loop detection's restart-count baseline rather than
      // continuing whatever watch (if any) was already running — correct,
      // since delete()+start() above is a genuinely new process/container.
      this.armPostDeployWatches(appName, port, spec.healthCheckPath);

      return status;
    } catch (error) {
      // A suspension that landed after the entry check: settled, then re-thrown
      // so the caller/route reports it. Not an 'errored' app.
      if (error instanceof AppSuspendedError) {
        await this.settleRefusedStart(appName, { kind: 'suspended', reason: error.reason, via: error.via }, { closeEpisode: false });
        throw error;
      }
      // Secret preflight park (PRD-051): re-park in `needs-config` rather than
      // `errored` (e.g. a "retry" that still has some required secrets unset),
      // then re-throw so the caller/route reports which are missing.
      if (error instanceof AppNeedsConfigError) {
        await this.stateManager.setAppStatus(appName, 'needs-config', {
          missingSecrets: error.missingSecrets,
        });
        throw error;
      }
      this.logger.appEvent('error', appName, error instanceof Error ? error.message : 'Failed to restart');
      await this.stateManager.setAppStatus(appName, 'errored', {
        error: error instanceof Error ? error.message : 'Failed to restart',
      });
      throw error;
    }
  }

  /**
   * Attach/detach refusals go to the platform logger, never the ActivityLog
   * ring. The ring holds only 500 entries, and a caller hammering a cheap,
   * repeatable refusal (the route's rate limit permits ~20/min) could evict
   * every security-relevant entry in it within about 25 minutes. Both
   * operations log through this one place so that stays true by construction
   * rather than by two call sites happening to agree.
   */
  private logServiceRefusal(
    op: 'attach' | 'detach',
    appName: string,
    serviceId: AttachableServiceId,
    reason: string
  ): void {
    this.logger.warn(`${op} refused for '${appName}' (${serviceId}): ${reason}`, 'SERVICES');
  }

  /**
   * Log a refusal and hand it straight back, so attachService/detachService's
   * ~15 refusal sites are each a single `return this.refuse(...)` instead of
   * a `logServiceRefusal(...)` call hand-paired with a `return { ... }` a few
   * lines below it — the "every refusal is logged" invariant used to hold
   * only because 15 call sites happened to remember both halves; now it holds
   * because there is only one half to remember. Generic over the refusal
   * shape so it serves both attachService's and detachService's differently-
   * shaped refusal arms (both always carry a string `reason`) — `const T` so
   * a call site's object literal (e.g. `reason: 'no-app-config'`,
   * `attached: false`) keeps its literal type through the call instead of
   * widening to `string`/`boolean`, which would make every refusal fail to
   * satisfy AttachServiceResult/DetachServiceResult's discriminated unions.
   * `label` overrides the string actually logged, for the two detach-limit
   * refusals whose wire `reason` ('detach-limit') is too coarse on its own to
   * tell the cooldown and dump-budget limiters apart in the platform log.
   */
  private refuse<const T extends { reason: string }>(
    op: 'attach' | 'detach',
    appName: string,
    serviceId: AttachableServiceId,
    refusal: T,
    label?: string
  ): T {
    this.logServiceRefusal(op, appName, serviceId, label ?? refusal.reason);
    return refusal;
  }

  /**
   * DROP-151 Phase 2: attach a backing service (postgres|redis) to an app —
   * quota check, provision, persist the owner's explicit intent
   * (`AppConfig.services`), then restart so the env var is actually injected.
   * See platform-ops.ts's AttachServiceResult for the discriminated return
   * shape; a refusal is a RETURN VALUE (never thrown) except for "busy",
   * which throws AppInProgressError, matching restartApp's own contract.
   *
   * Guard ordering matters and is deliberate:
   *   1. Busy — the WHOLE attach is guarded, not just the restart at the end.
   *      Held for the entire method (provisioning included), same primitive
   *      `handleStartApp`/`restartApp` hold it for — so this also IS the
   *      per-app provisioning serialization the plan calls for: nothing else
   *      that touches `provisionAppDatabase`/`provisionAppRedis` for this
   *      app can run while this guard is held, so a second concurrent
   *      attach (or a racing deploy) is refused before it can reach
   *      provisioning, rather than needing its own separate lock.
   *   2. Ephemeral apps are refused outright — the TTL sweep tears down with
   *      `skipDatabaseBackup: true`, so data attached here would die on a
   *      timer with no dump anywhere.
   *   3. Postgres only: refuse when the app already supplies its own
   *      DATABASE_URL (secret or drop.yaml env:). `appDatabaseUrlSource`
   *      exists precisely so inference never silently repoints an app from
   *      its real database at a freshly-created empty one; an explicit
   *      attach must not bypass that by construction.
   *   4. Quota, via the extracted checkDbQuota/checkRedisQuota — a structured
   *      refusal, not the deploy path's warn-and-skip: a caller that clicked
   *      Attach must never get a success response with real downtime and no
   *      database.
   *   5. Provision (see point 1 for why no extra lock is needed here).
   *   6. Persist `services[serviceId] = 'attached'` — the precedence
   *      `appServiceIntent` reads back everywhere. `setServiceIntent`
   *      re-reads the config INSIDE its own write chain (at execution time,
   *      not at this method's call time), so it can still resolve null here
   *      — a second, later no-app-config refusal, guarded the same way
   *      detachService's own two call sites are.
   *   7. Restart, so the freshly-provisioned var is actually injected.
   *      Resolves only once that restart resolves.
   */
  async attachService(
    appName: string,
    serviceId: AttachableServiceId
  ): Promise<AttachServiceResult> {
    // First: an attach provisions (and bills) before the restart that would refuse.
    this.assertStartable(appName);
    if (this.isBusy(appName)) {
      throw new AppInProgressError(appName);
    }
    this.appsInProgress.add(appName);
    // `appsInProgress` is keyed per APP; the quota it protects is per USER.
    // Two attaches on two apps owned by the same person therefore both pass
    // the per-app guard, both read `used = N` before either provisioner call
    // registers, and both provision — so an owner with a limit of 3 and six
    // apps can exceed it in one burst. The rate-limit bucket bounds the rate,
    // not the race. Serialise the whole check-then-provision span per owner so
    // the second caller reads the first's result.
    const releaseOwnerLock = await this.acquireOwnerAttachLock(appName);
    try {
      if (!this.appConfigService || !this.stateManager) {
        throw new Error('Platform is not fully initialized');
      }

      const config = this.appConfigService.getConfig(appName);
      const state = this.stateManager.getApp(appName);
      if (!config && !state) {
        throw new Error(`Application not found: ${appName}`);
      }

      // Shared verbatim by both no-app-config refusals below (the up-front
      // guard and the post-provisioning setServiceIntent race) — hoisted so
      // the two can't drift apart.
      const noAppConfigDetail =
        `'${appName}' has no platform config yet, so its service attachment cannot be ` +
        'persisted safely. Deploy the app once through DROP before attaching a service.';

      // An app with runtime state but NO AppConfig must not be attached to.
      // Persisting intent means `upsertConfig`, which would mint a config
      // carrying `type: 'unknown'` and no `path`/`hostname` — and
      // `syncStateWithConfigs` iterates CONFIGS on the next boot, calling
      // `registerApp(name, config.path || <appsDirectory>/name, config.type,
      // ...)`, which overwrites those fields on the state unconditionally. So
      // attaching a database to an out-of-tree or admin-registered app would
      // silently relocate its path and reset its type at the next boot, and
      // the failure would only surface later as a broken build. Refuse
      // instead; every app deployed through the normal pipeline has a config
      // by the time it is running.
      if (!config) {
        return this.refuse('attach', appName, serviceId, {
          attached: false,
          reason: 'no-app-config',
          detail: noAppConfigDetail,
        });
      }
      // Same resolution restartApp/doRestart use — a hardcoded appsDirectory
      // join would read the wrong (or no) drop.yaml for an out-of-tree or
      // monorepo-child app and let the own-DATABASE_URL guard below pass
      // when it should refuse.
      const appPath = this.sourcePathOf(appName, config, state);

      if (config?.ephemeral) {
        return this.refuse('attach', appName, serviceId, {
          attached: false,
          reason: 'ephemeral',
          detail:
            'This app is ephemeral and will be torn down on its TTL without a database backup — attach is refused to avoid unrecoverable data loss.',
        });
      }

      // Before provisioning: the attach ends in a restart, which would refuse
      // only after a database was created against the owner's quota.
      if (await this.dependenciesAreStale(appName, this.servingPathOf(appName, config, state))) {
        return this.refuse('attach', appName, serviceId, {
          attached: false,
          reason: 'stale-dependencies',
          detail: new StaleDependenciesError(appName).message,
        });
      }

      // Before provisioning too: a worker refuses the restart a tree asking more would get.
      await this.assertMcpStorable(appName, this.servingPathOf(appName, config, state));

      // Object storage only. detachService refuses every group app (guard
      // 3), so a bucket attached to one could only ever be removed by
      // deleting the app — and unlike a database, it bills the operator for
      // every day it sits there. Postgres/Redis keep their existing
      // asymmetry; this is not the place to change it.
      if (serviceId === 'object-storage' && (state?.isGroupContainer || state?.group)) {
        return this.refuse('attach', appName, serviceId, {
          attached: false,
          reason: 'group-app',
          detail: `'${appName}' is part of a monorepo group, and a group app's services cannot be detached — attach object storage to a standalone app instead.`,
        });
      }

      // Both services need this guard, not just Postgres. dbEnvVars AND
      // redisEnvVars are each spread after secretEnvVars in the start env, so
      // either one provisioned over an owner-supplied URL silently repoints
      // the app at an empty store. Building it for Postgres alone left the
      // same hazard open on Redis, where the blast radius is arguably worse:
      // an emptied session store destroys live auth state rather than just
      // losing a query.
      if (serviceId === 'postgres') {
        const ownSource = await this.appDatabaseUrlSource(appName, appPath);
        if (ownSource) {
          return this.refuse('attach', appName, serviceId, {
            attached: false,
            reason: 'has-own-database-url',
            detail: `This app already supplies its own DATABASE_URL (via ${ownSource}) — attaching would silently repoint it at a freshly-created, empty database.`,
          });
        }
      } else if (serviceId === 'redis') {
        const ownSource = await this.appRedisUrlSource(appName, appPath);
        if (ownSource) {
          return this.refuse('attach', appName, serviceId, {
            attached: false,
            reason: 'has-own-redis-url',
            detail: `This app already supplies its own REDIS_URL (via ${ownSource}) — attaching would silently repoint it at a freshly-created, empty Redis instance.`,
          });
        }
      } else if (serviceId === 'object-storage') {
        const own = await this.appAwsCredentialSource(appName, appPath);
        if (own) {
          return this.refuse('attach', appName, serviceId, {
            attached: false,
            reason: 'has-own-aws-credentials',
            detail: `This app already sets ${own.name} (via ${own.source}) — attaching would silently repoint its AWS SDK at a freshly-created, empty bucket.`,
          });
        }
      } else {
        return assertNever(serviceId, 'attachable service');
      }

      const ownerUserId = state?.userId;
      let quota: { allowed: true } | { allowed: false; used: number; limit: number };
      if (serviceId === 'postgres') {
        quota = await this.checkDbQuota(ownerUserId, appName);
      } else if (serviceId === 'redis') {
        quota = await this.checkRedisQuota(ownerUserId);
      } else if (serviceId === 'object-storage') {
        quota = await this.checkObjectStorageQuota(ownerUserId);
      } else {
        return assertNever(serviceId, 'attachable service');
      }
      if (!quota.allowed) {
        const QUOTA_LABEL: Record<AttachableServiceId, string> = {
          postgres: 'Database',
          redis: 'Redis',
          'object-storage': 'Object storage',
        };
        const quotaLabel = QUOTA_LABEL[serviceId];
        return this.refuse('attach', appName, serviceId, {
          attached: false,
          reason: 'quota-exceeded',
          detail: `${quotaLabel} quota reached (${quota.used}/${quota.limit}).`,
          quota: { used: quota.used, limit: quota.limit },
        });
      }

      // Ordering note: intent is persisted AFTER provisioning succeeds, not
      // before. If provisionAppDatabase/provisionAppRedis throws here, the
      // service is simply not attached (no database, no persisted intent) —
      // consistent. The alternative (persist-then-provision) would leave a
      // dangling 'attached' intent pointing at a database that was never
      // created if the provision step then failed. The one gap this ordering
      // does NOT close: if provisioning succeeds but the process crashes (or
      // upsertConfig below throws) before intent is persisted, the app is
      // left with a real, unlabeled database appServiceIntent doesn't know
      // about — the mirror image of DROP-151's core bug, on the provisioning
      // step rather than the deploy path. provisionAppDatabase/
      // provisionAppRedis are both idempotent (re-provisioning an app that
      // already has a database/allocation returns the existing one), so a
      // retried attach recovers cleanly; nothing currently detects the gap
      // proactively.
      let envVarNames: string[];
      // Object storage only: whether THIS attach created the bucket, so a
      // refusal further down knows it owns the undo.
      let createdStorage = false;
      if (serviceId === 'postgres') {
        if (!this.dbProvisioner) {
          // A refusal, not a throw: an instance with no database layer is a
          // permanent, correct configuration — mapping it to a 500 would read
          // as a crash and alert as one on every Postgres-less install.
          return this.refuse('attach', appName, serviceId, {
            attached: false,
            reason: 'service-unavailable',
            detail: 'The database service is not available on this instance.',
          });
        }
        // Re-checked right before the provisioner call, nothing awaited between.
        this.assertStartable(appName);
        await this.dbProvisioner.provisionAppDatabase(appName);
        const pgSocketDir =
          this.config.isolation === 'docker'
            ? (this.postgresServer?.getSocketDir() ?? undefined)
            : undefined;
        const envVars =
          this.dbProvisioner.getEnvVars(appName, pgSocketDir ? { pgSocketDir } : undefined) || {};
        envVarNames = Object.keys(envVars);
      } else if (serviceId === 'redis') {
        if (!this.redisProvisioner) {
          // See the Postgres branch above — a refusal, not a throw. This is
          // the ordinary state of any box with managed Redis disabled or
          // absent.
          return this.refuse('attach', appName, serviceId, {
            attached: false,
            reason: 'service-unavailable',
            detail:
              'Managed Redis is not available on this instance — it may be disabled in the ' +
              'platform configuration, or it may have failed to start.',
          });
        }
        this.assertStartable(appName);
        await this.redisProvisioner.provisionAppRedis(appName);
        const redisHost = this.config.isolation === 'docker' ? HOST_ALIAS : '127.0.0.1';
        const envVars = this.redisProvisioner.getEnvVars(appName, { host: redisHost }) || {};
        envVarNames = Object.keys(envVars);
      } else if (serviceId === 'object-storage') {
        // Unavailable here is the ORDINARY state of a box whose operator has
        // not set object storage up — a refusal naming what is missing, never
        // a throw that would read as a crash.
        const availability = this.objectStorage ? await this.objectStorage.availability() : null;
        if (!this.objectStorage || !availability?.available) {
          return this.refuse('attach', appName, serviceId, {
            attached: false,
            reason: 'service-unavailable',
            detail:
              availability && !availability.available
                ? availability.detail
                : 'Object storage is not available on this instance.',
          });
        }
        try {
          // Idempotent: a retried attach gets the same bucket back — but only
          // the same APP gets it (owner + creation stamp), never a later
          // registrant of the name.
          createdStorage = !(await this.objectStorage.getAllocation(appName));
          this.assertStartable(appName);
          await this.objectStorage.provisionAppStorage(appName, {
            ownerUserId,
            appCreatedAt: state?.createdAt,
          });
        } catch (err) {
          if (err instanceof ObjectStorageIncarnationError || err instanceof ObjectStorageDetachIncompleteError) {
            return this.refuse('attach', appName, serviceId, {
              attached: false,
              reason: 'service-unavailable',
              detail: err.message,
            });
          }
          // The settings or credential changed between the check above and
          // here — still the "not configured" refusal, not a failure.
          if (err instanceof ObjectStorageUnavailableError) {
            return this.refuse('attach', appName, serviceId, {
              attached: false,
              reason: 'service-unavailable',
              detail: err.message,
            });
          }
          throw err;
        }
        envVarNames = Object.keys((await this.objectStorage.getEnvVars(appName)) ?? {});
      } else {
        return assertNever(serviceId, 'attachable service');
      }

      // setServiceIntent, not upsertSystemConfig's snapshot-spread — it
      // reads the CURRENT config inside the write chain and merges one
      // key, so a concurrent write for this app is never lost to a stale
      // `config` closed over above. The `!config` guard above only proves
      // config was non-null when THIS call started; setServiceIntent reads
      // the config again INSIDE the write chain, at execution time, after
      // every provisioning await above — a `deleteConfig` landing in that
      // gap makes it resolve null here, same as detachService's own two call
      // sites. Guard it the same way, rather than leaving a provisioned,
      // quota-consuming service whose owner intent silently never got
      // recorded.
      const persisted = await this.appConfigService.setServiceIntent(appName, serviceId, 'attached');
      if (!persisted) {
        // A bucket this attach just created, with no intent to ever use it,
        // would bill the operator forever: take it back (a failed undo is
        // logged and retired for the sweep inside undoProvision).
        if (createdStorage) await this.objectStorage?.undoProvision(appName);
        return this.refuse('attach', appName, serviceId, {
          attached: false,
          reason: 'no-app-config',
          detail: noAppConfigDetail,
        });
      }

      // A brand-new IAM key is eventually consistent: restarting the app the
      // instant it exists can boot it into InvalidAccessKeyId. Wait (bounded)
      // until the app's own key reaches its bucket. Not a refusal on timeout —
      // the key normally lands while the app boots.
      if (serviceId === 'object-storage' && createdStorage && this.objectStorage) {
        const ready = await this.objectStorage.awaitKeyPropagation(appName).catch(() => false);
        if (!ready) {
          this.logger.warn(
            `The new object-storage key for '${appName}' was not yet honoured after the wait - restarting the app anyway`,
            'STORAGE'
          );
        }
      }

      // Only report success once the restart (and its env re-injection)
      // actually resolves — a provisioned-but-not-yet-running database is
      // not what "Attach" promised.
      await this.doRestart(appName);

      return { attached: true, envVarNames };
    } finally {
      releaseOwnerLock();
      this.appsInProgress.delete(appName);
    }
  }

  /**
   * Serialise attaches by OWNER, so the per-user quota's check-then-act span
   * cannot interleave across two of that owner's apps.
   *
   * Returns the release function rather than taking a callback so the caller's
   * existing try/finally owns the lifetime — the lock must be held across the
   * quota read, the provisioner call AND the intent write, which is most of
   * `attachService`'s body.
   *
   * Ownerless apps (`userId === undefined` — a DROP_API_KEY or cli-local
   * deploy) share one bucket keyed by a sentinel. They are exempt from the
   * Postgres quota anyway (`checkDbQuota` is truthy-gated), so this only
   * serialises them against each other and never changes what they are
   * allowed to do.
   */
  private ownerAttachChains = new Map<string, Promise<void>>();

  private async acquireOwnerAttachLock(appName: string): Promise<() => void> {
    const ownerKey = this.stateManager?.getApp(appName)?.userId ?? ' ownerless';
    const previous = this.ownerAttachChains.get(ownerKey) ?? Promise.resolve();

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    // Chain onto the previous holder in BOTH settle directions, so one
    // caller's failure never poisons the queue behind it.
    this.ownerAttachChains.set(
      ownerKey,
      previous.then(
        () => held,
        () => held
      )
    );
    await previous.catch(() => {});

    // The map retains one entry per distinct owner, holding an already-settled
    // promise after release. That is deliberately not cleaned up: a "delete if
    // we are the tail" check races a newly-arrived waiter that has already
    // chained onto this entry, and dropping it there would let two callers run
    // concurrently — a lock that silently stops locking. One small entry per
    // user is the cheaper trade.
    return release;
  }

  /** `AppConfig.services[serviceId]` — the owner's persisted attach/detach intent, or undefined. */
  getServiceIntent(appName: string, serviceId: AttachableServiceId): 'attached' | 'detached' | undefined {
    return this.appServiceIntent(appName, serviceId);
  }

  /**
   * DROP-151 Phase 3: detach a backing service (postgres|redis) — record the
   * owner's intent durably, deprovision (postgres: verified dump then drop;
   * redis: flush then free the logical DB number), then restart the app so
   * the injected env var actually drops. See platform-ops.ts's
   * DetachServiceResult for the discriminated return shape; a refusal is a
   * RETURN VALUE (never thrown) except for "busy", which throws
   * AppInProgressError — matching attachService's own contract.
   *
   * **No owner lock**, unlike attachService. Detach only ever FREES quota, so
   * every interleaving with a concurrent attach errs toward over-refusal,
   * never over-admission — `appsInProgress` (per-app) is all the
   * serialisation this needs. See docs/plans/2026-08-16-extension-catalog.md
   * ("Phase 3 — detach: final plan") for the full guard-by-guard rationale;
   * this comment only summarises the ordering, which is deliberate and
   * pinned by platform.detach-service.test.ts:
   *   1. busy (AppInProgressError, spans the WHOLE operation)
   *   2. not-found (both config and state absent)
   *   3. group-app (monorepo container OR child — refused outright; children
   *      never consult the container's config, so a container-level detach
   *      would report destruction that never happened)
   *   4. service-unavailable (the NAMED service's provisioner, per-service —
   *      never a generic "any provisioner missing" check)
   *   5. not provisioned: postgres + an orphaned (unregistered) live database
   *      -> 'credentials-missing'; otherwise NOT a refusal — persist
   *      'detached' and return early with `restart: 'not-needed'` (distinct
   *      from `'not-restarted'`: nothing was ever stopped here, so reporting
   *      liveness would be beside the point, and the old literal read as a
   *      false "was running, but chose not to restart"). Nothing to
   *      stop/drop, so guards 6-7 and the destructive steps below never run
   *      for this branch.
   *   6. detach-limit: per-SERVICE cooldown (keyed on
   *      `AppConfig.lastDetachAt[serviceId]`, not one shared per-app value —
   *      see that field's own doc, app-config.ts — so detaching postgres can
   *      no longer 429 an unrelated redis detach for the same app; skipped
   *      when intent is already 'detached' and still provisioned — a retry
   *      is not abuse), then (postgres only, and skipped entirely for an
   *      ephemeral app — its dump is about to be skipped too, so nothing is
   *      charged against a budget it will never write to) the owner's
   *      pre-delete dump-byte budget.
   *   7. manifest conflict — NOT a refusal; carried into the result so the UI
   *      can show owner-intent-wins without a second round trip.
   *   8. Persist 'detached' + lastDetachAt via setServiceIntent — BEFORE any
   *      destruction (the plan's core invariant: persist-first, so a crash or
   *      a partial deprovision still leaves a retriable, honest state).
   *      Returning null here (no AppConfig) is the 'no-app-config' refusal,
   *      enforced at the write site rather than as an up-front guard.
   *   9. Stop, properly: liveness from the RUNTIME (not state status) — an
   *      'errored'/'crash-looping' app can still hold a live process whose
   *      stale env and open connections must die before a Redis number frees
   *      or a `DROP ... FORCE` fires. Both `wasRunning` (STATE, before the
   *      stop) and `wasLive` (RUNTIME, the same read that decides whether to
   *      stop) feed step 11 — see the inline comment just above the try
   *      block (step 9-10's code) for why both are needed and why this
   *      liveness read and the stop itself are inside the SAME try/catch as
   *      step 10.
   *  10. Deprovision (dump-then-drop / flush-then-free), wrapped — together
   *      with step 9 above — so EVERY exit (a reported failure, a THROWN
   *      error from either step, or success) resolves to a result shape
   *      first and restarts exactly once after, at a single call site. A
   *      previously-live app must never be left stopped with no restart
   *      attempt just because the stop or the deprovision step threw instead
   *      of returning a failure. The 'detached' intent stays persisted
   *      either way (already written in step 8 — that IS the design). A
   *      redis flush that FAILS but still freed+tombstoned the allocation is
   *      a SUCCESS (`deprovisioned: true, flushed: false`), not a refusal —
   *      see `RedisProvisioner.deprovisionAppRedis`'s own doc for why.
   *      `reason: 'deprovision-failed'` is what's left for a THROWN error
   *      (either step, either service); the old `flush-failed` refusal that
   *      used to cover the REPORTED-failure arm is gone, not renamed — that
   *      arm is a success now.
   *  11. Restart iff `wasLive || wasRunning`, via doRestart — never a
   *      hand-rolled runtime.start (PM2 merges env on a bare start, so a
   *      removed DATABASE_URL would keep being injected under
   *      isolation:none).
   *  12. Refusals are logged via the platform logger, never ActivityLog (see
   *      logServiceRefusal) — the route slice adds ActivityLog for outcomes.
   */
  async detachService(
    appName: string,
    serviceId: AttachableServiceId
  ): Promise<DetachServiceResult> {
    if (this.isBusy(appName)) {
      throw new AppInProgressError(appName);
    }
    this.appsInProgress.add(appName);
    try {
      if (!this.appConfigService || !this.stateManager || !this.runtime) {
        throw new Error('Platform is not fully initialized');
      }

      const config = this.appConfigService.getConfig(appName);
      const state = this.stateManager.getApp(appName);

      // Shared verbatim by both no-app-config refusals below (the
      // not-provisioned branch and the main persist-before-destruction step)
      // — hoisted so the two can't drift apart.
      const noAppConfigDetail = `'${appName}' has no platform config yet, so its detach intent cannot be persisted safely.`;

      // 2. not-found
      if (!config && !state) {
        return this.refuse('detach', appName, serviceId, {
          detached: false,
          reason: 'not-found',
          detail: `Application '${appName}' not found.`,
        });
      }

      // 3. group-app. Containers carry isGroupContainer:true; children carry
      // only `group` — refuse both (see the method doc; attach has the same
      // gap).
      if (state?.isGroupContainer || state?.group) {
        return this.refuse('detach', appName, serviceId, {
          detached: false,
          reason: 'group-app',
          detail: `'${appName}' is part of a monorepo group. Group children never consult the container's own config, so a group-level detach could report a service removed that was never actually attached to this app — detach the individual app's own database/Redis outside the group tooling, or contact an operator.`,
        });
      }

      // Before anything is stopped or destroyed: a worker would refuse the restart.
      // Refused for a stopped app too.
      await this.assertMcpStorable(appName, this.servingPathOf(appName, config, state));

      // Object storage has no manifest key, no dump and no in-memory
      // registry — its own method, same guard order from here on.
      if (serviceId === 'object-storage') {
        return await this.detachObjectStorage(appName, config, noAppConfigDetail);
      }

      // 4. service-unavailable — per-service, never a generic null check.
      const provisioner: DatabaseProvisioner | RedisProvisioner | null =
        serviceId === 'postgres' ? this.dbProvisioner : this.redisProvisioner;
      if (!provisioner) {
        return this.refuse('detach', appName, serviceId, {
          detached: false,
          reason: 'service-unavailable',
          detail:
            serviceId === 'postgres'
              ? 'The database service is not available on this instance.'
              : 'Managed Redis is not available on this instance.',
        });
      }

      // Same resolution attachService/doRestart use.
      const appPath = this.sourcePathOf(appName, config, state);
      // Not a refusal (guard 7) — its position can't be observed since it
      // never blocks anything. Lazy and memoised: a parse+validate of
      // drop.yaml on every call would be paid even by refusals below that
      // never carry it (guard 5's credentials-missing, guard 6/7's
      // detach-limit) — the cooldown refusal in particular is the
      // cheap-to-hammer path (~20/min). `getManifestConflict()` awaits the
      // parse at most once, on first read from whichever success arm reaches it.
      let manifestConflictPromise: Promise<boolean> | undefined;
      const getManifestConflict = (): Promise<boolean> => {
        if (!manifestConflictPromise) {
          manifestConflictPromise = this.detachManifestConflict(appPath, serviceId);
        }
        return manifestConflictPromise;
      };

      // 5. not provisioned
      if (!provisioner.isProvisioned(appName)) {
        if (serviceId === 'postgres' && (await this.dbProvisioner!.orphanDatabaseExists(appName))) {
          return this.refuse('detach', appName, serviceId, {
            detached: false,
            reason: 'credentials-missing',
            detail: `'${appName}' has a live database on the server with no tracked credentials for it — "nothing to detach" would be dishonest. Contact an operator to recover or clear the orphaned database.`,
          });
        }

        // Not a refusal: record the owner's intent even against a manifest
        // they don't control, and make a double-click idempotent.
        const persisted = await this.appConfigService.setServiceIntent(appName, serviceId, 'detached');
        if (!persisted) {
          return this.refuse('detach', appName, serviceId, {
            detached: false,
            reason: 'no-app-config',
            detail: noAppConfigDetail,
          });
        }
        // 'not-needed', not 'not-restarted': nothing was ever stopped on
        // this branch, so a liveness-based restart value would either be a
        // needless bounce (running) or, worse, the old dishonest "was not
        // running, so it was not restarted" for an app that WAS running the
        // whole time — its service was just never provisioned in the first
        // place.
        return {
          detached: true,
          deprovisioned: false,
          manifestConflict: await getManifestConflict(),
          restart: 'not-needed',
        };
      }

      // Hoisted above guard 6: an ephemeral app's dump is always skipped at
      // step 10, so charging its owner's byte budget for a dump that will
      // never be written would refuse a detach over nothing — mirrors the
      // delete route's own ephemeral skip (apps.ts).
      const skipBackup = config?.ephemeral === true;

      // 6. detach-limit. Retry exemption: intent already 'detached' while
      // still provisioned (established above) is a repair, not abuse — skip
      // the COOLDOWN only, never the byte budget.
      const isRetry = this.appServiceIntent(appName, serviceId) === 'detached';
      if (!isRetry) {
        // Per-SERVICE, not one shared per-app epoch — see AppConfig.
        // lastDetachAt's own doc (app-config.ts) for why. Keyed here the
        // same way `services` is (by AttachableServiceId) — see
        // `setServiceIntent`'s own per-service merge.
        const cooldown = checkDetachCooldown({ lastDetachAt: config?.lastDetachAt?.[serviceId] });
        if (!cooldown.allowed) {
          return this.refuse(
            'detach',
            appName,
            serviceId,
            {
              detached: false,
              reason: 'detach-limit',
              limit: 'cooldown',
              retryAfterSeconds: cooldown.retryAfterSeconds,
              detail: `'${appName}' had its ${serviceId} service detached too recently — retry in ${cooldown.retryAfterSeconds}s.`,
            },
            'detach-limit (cooldown)'
          );
        }
      }
      if (serviceId === 'postgres' && !skipBackup) {
        // Per-OWNER, not global (a global ceiling is a cross-tenant DoS).
        // Dump attribution is now keyed on a per-owner DIRECTORY, fixed at
        // write time (`DatabaseProvisioner.ownerDumpDir`) — not re-derived
        // from the live app list, which is what let a deleted app's dumps
        // evade metering. Ownerless apps share the fixed `_ownerless`
        // bucket, same as before.
        const ownerDir = this.dbProvisioner!.ownerDumpDir(state?.userId);
        const budget = await checkDumpByteBudget(ownerDir);
        if (!budget.allowed) {
          return this.refuse(
            'detach',
            appName,
            serviceId,
            {
              detached: false,
              reason: 'detach-limit',
              limit: 'dump-budget',
              detail: `This owner's pre-delete dump budget is exhausted (${Math.round(budget.usedBytes / (1024 * 1024))}MB used of ${Math.round(budget.limitBytes / (1024 * 1024))}MB) — an operator must prune old dumps before another Postgres detach can proceed.`,
            },
            'detach-limit (dump budget)'
          );
        }
      }

      // 8. Persist 'detached' + lastDetachAt — the converging-retry pivot —
      // BEFORE any destruction below.
      const persisted = await this.appConfigService.setServiceIntent(appName, serviceId, 'detached', {
        lastDetachAt: Date.now(),
      });
      if (!persisted) {
        return this.refuse('detach', appName, serviceId, {
          detached: false,
          reason: 'no-app-config',
          detail: noAppConfigDetail,
        });
      }

      // 9-10. Stop, then deprovision — ONE try/catch wrapping BOTH: the try
      // used to open only at step 10, so a `runtime.stop` that RETHROWS
      // (ContainerManager does, for anything that isn't not-found/not-
      // running) escaped detachService entirely on a docker-isolation box —
      // intent already 'detached', database still provisioned and counting
      // quota, watches disarmed, state said 'stopped', no restart attempted,
      // no audit, an opaque 500. Both steps now funnel into the same
      // `outcome` and the single `restartAfterDetach` call at step 11.
      // `deprovisionStarted` lets the one catch below tell a stop failure
      // (nothing destructive was even attempted) from a deprovision failure
      // (which needs a service-specific reason) without a second try block.
      //
      // `wasRunning` is read from STATE, before either step; `wasLive` is
      // the RUNTIME read, inside the try, that decides whether to stop — an
      // 'errored'/'crash-looping' app can still hold a live process. Both
      // feed step 11: restarting on `wasRunning` alone would leave a
      // live-but-errored app dead after detach while reporting the
      // dishonest "was not running, so it was not restarted".
      const freshState = this.stateManager.getApp(appName);
      const wasRunning = freshState?.status === 'running';
      // DetachServiceOutcome (platform-ops.ts / services-wire.types.ts) is
      // this same shape — imported rather than hand-mirrored here, so the two
      // can no longer drift apart.
      let outcome: DetachServiceOutcome;
      let wasLive = false;
      let deprovisionStarted = false;
      try {
        const runtimeStatus = await this.runtime.getStatus(appName);
        wasLive = isLiveRuntimeState(runtimeStatus);
        if (wasLive) {
          this.stopHealthProber(appName);
          this.stopCrashLoopWatch(appName);
          await this.stateManager.setAppStatus(appName, 'stopped');
          await this.runtime.stop(appName);
        }

        deprovisionStarted = true;
        if (serviceId === 'postgres') {
          // Attributed to the SAME owner directory the byte-budget gate
          // above measured (`this.dbProvisioner!.ownerDumpDir(state?.userId)`)
          // — without this the budget bounded nothing: every dump landed in
          // the shared `_ownerless` bucket while the gate kept reading the
          // owner's own, perpetually-empty directory, so a create->attach->
          // fill->detach loop was unbounded. Matches the delete route's own
          // `ownerUserId: app.userId` (apps.ts).
          const result = await this.dbProvisioner!.backupAndDeleteAppDatabase(appName, {
            skipBackup,
            ownerUserId: state?.userId ?? null,
          });
          if (!result.databaseDropped) {
            // Full reason/dumpPath (may embed pg_dump stderr) — server log only.
            this.logger.warn(`detach: postgres backup/drop failed for '${appName}': ${result.reason ?? 'unknown'}`, 'SERVICES');
            outcome = {
              detached: false,
              reason: 'backup-failed',
              detail:
                'The database backup could not be completed, so nothing was dropped. The detach intent has been recorded — retry once the underlying issue is resolved.',
            };
          } else {
            outcome = {
              detached: true,
              deprovisioned: true,
              databaseDropped: result.databaseDropped,
              roleDropped: result.roleDropped,
              backup: {
                written: Boolean(result.dumpPath),
                file: result.dumpPath ? path.basename(result.dumpPath) : undefined,
              },
              manifestConflict: await getManifestConflict(),
            };
          }
        } else {
          const result = await this.redisProvisioner!.deprovisionAppRedis(appName);
          if (!result.removed && !result.hadAllocation) {
            // The allocation vanished between guard 5's isProvisioned check
            // and this call — a race, not a failure. The owner's intent is
            // already persisted and there is genuinely nothing left to
            // flush, so this is a SUCCESSFUL no-op detach, not a "retry once
            // Redis is healthy" refusal about a healthy Redis.
            outcome = { detached: true, deprovisioned: false, manifestConflict: await getManifestConflict() };
          } else if (!result.removed) {
            // A failed FLUSHDB is still a successful detach, not a refusal —
            // see `RedisProvisioner.deprovisionAppRedis`'s own doc for why
            // (the allocation is freed and the number tombstoned either
            // way). `flushed: false` is the honest signal the result
            // already carries; the tenant's keys sit in the tombstoned DB
            // until it is next flushed (provisionAppRedis's fail-hard
            // reflush).
            this.logger.warn(`detach: redis flush failed for '${appName}' — number tombstoned pending flush, allocation freed (detach succeeded)`, 'SERVICES');
            outcome = {
              detached: true,
              deprovisioned: true,
              flushed: false,
              manifestConflict: await getManifestConflict(),
            };
          } else {
            outcome = {
              detached: true,
              deprovisioned: true,
              flushed: result.flushed,
              manifestConflict: await getManifestConflict(),
            };
          }
        }
      } catch (err) {
        if (!deprovisionStarted) {
          this.logger.error(`detach: failed to stop '${appName}' before deprovisioning could run (${serviceId})`, 'SERVICES', err);
          outcome = {
            detached: false,
            reason: 'deprovision-failed',
            detail: `'${appName}' could not be safely stopped, so its ${serviceId === 'postgres' ? 'database' : 'Redis data'} was left untouched. The detach intent has been recorded — retry once the app can be stopped.`,
          };
        } else {
          this.logger.error(`detach: deprovision threw for '${appName}' (${serviceId})`, 'SERVICES', err);
          outcome = {
            detached: false,
            reason: serviceId === 'postgres' ? 'backup-failed' : 'deprovision-failed',
            detail:
              serviceId === 'postgres'
                ? 'The database backup could not be completed, so nothing was dropped. The detach intent has been recorded — retry once the underlying issue is resolved.'
                : 'The Redis data could not be flushed. The detach intent has been recorded — retry once Redis is healthy.',
          };
        }
      }
      const shouldRestart = wasLive || wasRunning;

      // 11. Restart iff `shouldRestart` — the one call site every branch
      // above (a stop failure, a deprovision failure/throw, or success)
      // funnels through.
      const restartOutcome = await this.restartAfterDetach(appName, shouldRestart);
      return { ...outcome, ...restartOutcome };
    } finally {
      this.appsInProgress.delete(appName);
    }
  }

  /**
   * detachService for object storage (#301), steps 4-11 — same ordering and
   * the same persist-first invariant, minus what does not apply: there is no
   * manifest key (so no manifest conflict), no orphan probe, and NO BACKUP.
   * Detaching destroys every object in the bucket; the dashboard's confirm
   * dialog says so, and this is the only place that does it.
   *
   * Runs inside detachService's busy guard; refusals go through `refuse`.
   */
  private async detachObjectStorage(
    appName: string,
    config: ReturnType<AppConfigService['getConfig']>,
    noAppConfigDetail: string
  ): Promise<DetachServiceResult> {
    const serviceId = 'object-storage' as const;
    const storage = this.objectStorage;

    // 4. Teardown needs only the admin credential — an operator who has
    // since DISABLED object storage can still have DROP remove a bucket.
    if (!storage || !(await storage.canDeprovision())) {
      return this.refuse('detach', appName, serviceId, {
        detached: false,
        reason: 'service-unavailable',
        detail: 'Object storage has no AWS credential configured on this instance, so nothing can be removed.',
      });
    }

    // 5. Not provisioned: record the intent, nothing to stop or destroy.
    if (!(await storage.getAllocation(appName))) {
      const persisted = await this.appConfigService!.setServiceIntent(appName, serviceId, 'detached');
      if (!persisted) {
        return this.refuse('detach', appName, serviceId, {
          detached: false,
          reason: 'no-app-config',
          detail: noAppConfigDetail,
        });
      }
      return { detached: true, deprovisioned: false, restart: 'not-needed' };
    }

    // 6. Cooldown, skipped for a retry of a detach that did not finish.
    if (this.appServiceIntent(appName, serviceId) !== 'detached') {
      const cooldown = checkDetachCooldown({ lastDetachAt: config?.lastDetachAt?.[serviceId] });
      if (!cooldown.allowed) {
        return this.refuse(
          'detach',
          appName,
          serviceId,
          {
            detached: false,
            reason: 'detach-limit',
            limit: 'cooldown',
            retryAfterSeconds: cooldown.retryAfterSeconds,
            detail: `'${appName}' had its ${serviceId} service detached too recently — retry in ${cooldown.retryAfterSeconds}s.`,
          },
          'detach-limit (cooldown)'
        );
      }
    }

    // 8. Persist BEFORE destroying anything. From here on the app no longer
    // gets the variables on any start (objectStorageEnvVars reads intent).
    const persisted = await this.appConfigService!.setServiceIntent(appName, serviceId, 'detached', {
      lastDetachAt: Date.now(),
    });
    if (!persisted) {
      return this.refuse('detach', appName, serviceId, {
        detached: false,
        reason: 'no-app-config',
        detail: noAppConfigDetail,
      });
    }

    // 9. Revoke the app's key and delete its IAM user — the half of the
    // teardown that is fast, and the half that matters: from here the app
    // cannot touch the bucket whatever it still holds in memory. Progress is
    // RECORDED on the allocation (accessRevoked), so a retry resumes and an
    // attach in between is refused rather than handed a bucket the sweep is
    // about to empty. The bucket itself is NOT drained here: a large one would
    // hold this request open for minutes, and the app should restart without
    // waiting for it.
    const wasRunning = this.stateManager!.getApp(appName)?.status === 'running';
    let wasLive = false;
    let outcome: DetachServiceOutcome;
    try {
      wasLive = isLiveRuntimeState(await this.runtime!.getStatus(appName));
      const revoked = await storage.revokeAppAccess(appName, this.incarnationOf(appName));
      outcome = revoked
        ? { detached: true, deprovisioned: true, drainPending: true }
        : // The allocation vanished since step 5 — nothing left to remove.
          { detached: true, deprovisioned: false };
    } catch (err) {
      this.logger.error(`detach: revoking the object storage key threw for '${appName}'`, 'SERVICES', err);
      outcome = {
        detached: false,
        reason: 'deprovision-failed',
        detail:
          'The bucket key could not be revoked. The detach intent has been recorded and the app no longer receives its credentials — retry once AWS is reachable.',
      };
    }

    // 10. Restart, so the app comes back without the variables.
    const restartOutcome = await this.restartAfterDetach(appName, wasLive || wasRunning);

    // 11. Drain through the sweep, after the app is off the bucket. Not
    // awaited, and not started inline: this detach still holds the app until
    // detachService's finally releases it a few microtasks from now, and the
    // sweep deliberately keeps its hands off a held app. A revoke that failed
    // above is finished by that same sweep, not left for a manual retry.
    if (outcome.detached) setImmediate(() => void this.sweepRetiredObjectStorage());
    return { ...outcome, ...restartOutcome };
  }

  /**
   * True when drop.yaml still declares this service (`database:` for
   * postgres, `redis:` for redis) — informational only (guard 7): owner
   * intent always wins, this just lets the UI say so without a second round
   * trip. Fails soft to false on any parse error, matching
   * appDatabaseUrlSource/appRedisUrlSource's own posture.
   */
  private async detachManifestConflict(
    appPath: string,
    serviceId: AttachableServiceId
  ): Promise<boolean> {
    try {
      const dropYaml = await parseDropYaml(appPath);
      if (!dropYaml.success) return false;
      return serviceId === 'postgres' ? Boolean(dropYaml.config?.database) : Boolean(dropYaml.config?.redis);
    } catch {
      return false;
    }
  }

  /**
   * Step 11 of detachService: restart iff `shouldRestart` (`wasLive ||
   * wasRunning` at the call site — see step 9's doc comment), always via
   * `doRestart` — never a hand-rolled `runtime.start(spec)` (PM2 merges env
   * on a bare start over an existing process entry, so a removed
   * DATABASE_URL/REDIS_URL would keep being injected under isolation:none).
   * `doRestart` itself already parks the app in 'needs-config' or 'errored'
   * on failure — this only translates that outcome into the detach result
   * shape, it does not duplicate the state write. The one exception is the
   * start guard (StaleDependenciesError), which refuses before doRestart
   * touches anything: the app stays 'stopped', as step 9 left it, and an
   * explicit redeploy rebuilds and starts it.
   */
  private async restartAfterDetach(
    appName: string,
    shouldRestart: boolean
  ): Promise<DetachServiceRestartOutcome> {
    if (!shouldRestart) {
      return { restart: 'not-restarted' };
    }
    try {
      await this.doRestart(appName);
      return { restart: 'restarted' };
    } catch (error) {
      if (error instanceof AppNeedsConfigError) {
        return { restart: 'needs-config', missingSecrets: error.missingSecrets };
      }
      this.logger.error(`detach: restart failed for '${appName}' after a successful detach`, 'SERVICES', error);
      return { restart: 'failed' };
    }
  }

  /**
   * Full app teardown — mirrors the steps DELETE /apps/:name performs
   * (stop+delete the runtime process, remove Caddy routes, dump-then-drop
   * the provisioned database unless `keepData`, remove state/secrets/deploy
   * history/config, delete the generated folder). Used directly by
   * `removeGroup` for each group child; the DELETE route itself keeps its
   * own inline copy of these steps (not refactored to call this, to avoid
   * risk to the working single-app delete path — see M4 plan).
   *
   * Every step is independently best-effort (try/catch) so one failing step
   * (e.g. no provisioned database, PM2 already gone) never aborts the rest
   * of the teardown.
   */
  private async teardownApp(
    name: string,
    opts: { keepData?: boolean; skipDatabaseBackup?: boolean } = {}
  ): Promise<void> {
    // Resolve the on-disk path BEFORE removing config/state — both are the
    // only places it's recorded, and both get deleted below.
    const appPath =
      this.appConfigService?.getConfig(name)?.path ??
      this.stateManager?.getApp(name)?.path ??
      path.join(this.config.appsDirectory, name);
    // Same source detachService's byte-budget gate and dump call both key
    // on: omitting it here attributed every group-child dump to the shared
    // `_ownerless` bucket regardless of the app's real owner — matches the
    // delete route's own `ownerUserId: app.userId` (apps.ts).
    const ownerUserId = this.stateManager?.getApp(name)?.userId;

    try {
      await this.runtime?.stop(name);
      await this.runtime?.delete(name);
    } catch {
      // Process might not exist in the runtime
    }

    // Object storage is retired off the name before the state and config that
    // describe the app are removed, and before anything else can fail.
    await this.retireObjectStorageOfDeletedApp(name, opts.keepData);

    // Explicit + deterministic: `stateManager.removeApp` below also triggers
    // this via `app:deleted` -> `handleAppDeleted`, but that's fire-and-forget
    // from this method's perspective. Calling it here directly means a caller
    // awaiting `teardownApp` (e.g. `removeGroup`, before it removes the group
    // container folder) knows routes are actually gone. The event-driven call
    // that follows is a harmless no-op (removeRoutesForApp no-ops when there's
    // nothing left to remove).
    try {
      await this.router?.removeRoutesForApp(name);
    } catch (err) {
      this.logger.warn(`Failed to remove routes for ${name}`, 'ROUTER', err);
    }

    if (!opts.keepData) {
      try {
        await this.dbProvisioner?.backupAndDeleteAppDatabase(name, {
          skipBackup: opts.skipDatabaseBackup === true,
          ownerUserId: ownerUserId ?? null,
        });
      } catch (err) {
        this.logger.warn(`Database teardown failed for ${name}`, 'DATABASE', err);
      }
      try {
        // Free the app's logical Redis DB (FLUSHDB + release the number).
        // Idempotent + fail-soft; a no-op if the app had no Redis.
        await this.redisProvisioner?.deprovisionAppRedis(name);
      } catch (err) {
        this.logger.warn(`Redis teardown failed for ${name}`, 'REDIS', err);
      }
    }

    try {
      await this.stateManager?.removeApp(name);
    } catch (err) {
      this.logger.warn(`Failed to remove state for ${name}`, 'STATE', err);
    }

    try {
      await this.secretManager?.deleteAll(name);
    } catch {
      // Secret manager may not be initialised
    }

    try {
      getDeployTracker().purgeApp(name);
    } catch {
      // Deploy tracker may not be initialised
    }

    // Deploy DETAILS are deliberately NOT purged here. They are retained for a
    // window instead (purgeAppArtifacts -> retainForApp), which is the whole
    // point of D4: a deploy that failed and was then torn down is exactly the
    // one a caller still wants to ask about. Hard-purging here would also run
    // BEFORE purgeAppArtifacts, so retention would find nothing left to copy.

    // The app's key first: a worker's private door may open once the config is gone, and
    // the key must not work by then. Not gated on `keepData`: a credential is not the
    // owner's data.
    try {
      await this.revokeProvisionKey(name);
    } catch (error) {
      this.logger.warn(`Failed to revoke the API key of deleted app '${name}'`, 'CLEANUP', error);
    }

    try {
      await this.appConfigService?.deleteConfig(name);
    } catch {
      // Config may not exist
    }

    try {
      await fs.rm(appPath, { recursive: true, force: true });
    } catch {
      // Folder may already be gone
    }

    await this.purgeAppArtifacts(name, opts);
  }

  /**
   * Remove the name-keyed artifacts that live OUTSIDE the app folder.
   *
   * Deleting an app frees its name, and all three of these are addressed by
   * name, so leaving them behind hands the next registrant the previous
   * tenant's data:
   *  - `data/logs/webapps/<name>/` and `data/logs/builds/<name>/` —
   *    `/logs/:name` and `/logs/:name/build[s]` authorize against the LIVE app
   *    and then read by name (npm/pip output, `build_env` values, source
   *    fragments, app stdout/stderr).
   *  - `data/appdata/<name>/` — the app's `DROP_DATA_DIR`: SQLite files,
   *    uploads, cached credentials, read-write to whoever gets the name next.
   *
   * Logs go unconditionally: `keepData` protects the user's DATA (database,
   * Redis, and appdata), whereas logs are DROP-generated diagnostics about an
   * app that no longer exists.
   *
   * Shared with `DELETE /apps/:name` through the platform-ops seam — that
   * route runs its own inline teardown rather than calling `teardownApp`
   * (which only `removeGroup` uses), so a fix applied here alone would miss
   * essentially every real deletion. Best-effort; never throws.
   */
  async purgeAppArtifacts(name: string, opts: { keepData?: boolean } = {}): Promise<void> {
    // The OTHER runtime slot (#298). Both delete paths remove the app's LIVE
    // instance by name before reaching here; the idle slot can exist too (a
    // crash mid-cutover), and must not outlive the app whose name it carries.
    // Best-effort, like everything else in this method.
    try {
      if (this.runtime) {
        const live = this.runtime.getLiveInstance(name);
        await this.runtime
          .delete(instanceRef(name, live === 'a' ? 'b' : 'a'))
          .catch(() => undefined);
        this.runtime.setLiveInstance(name, 'a');
      }
    } catch (error) {
      this.logger.warn(`Failed to remove the idle runtime slot of ${name}`, 'CLEANUP', error);
    }

    // BEFORE the deletes below, not after. Deploy details hold byte offsets
    // into the very log files this is about to remove, and those paths are
    // keyed on the app NAME — which this teardown frees for anyone to
    // re-register. Copying each retained deploy's slice out first is what
    // stops a retained record later resolving to the NEXT tenant's output
    // (SEC-3). Hooked here rather than at the two delete call sites because
    // this method is the single funnel both of them go through.
    try {
      await getDeployDetailStore().retainForApp(name, opts);
    } catch (error) {
      // Never block a delete that is already happening.
      this.logger.warn(`Failed to retain deploy details for ${name}`, 'CLEANUP', error);
    }

    // Guest records and their live invites (DROP-155). Deleting an app frees
    // its NAME, and a guest record is keyed on `(email, appName)` — so a guest
    // left behind is a credential for whatever the next registrant puts at
    // that name. `verifyAppGuestSessionToken` would happily verify it: every
    // check it makes (app claim, record `appName`, `disabled`, the
    // invalidation stamp) still passes, because none of them knows the app
    // was ever deleted. That is the same next-tenant-inherits-the-previous
    // one's-artifacts problem the log and appdata deletes below exist for,
    // except the artifact is an admission credential.
    //
    // NOT gated on `keepData`: that flag protects the user's DATA (database,
    // Redis, appdata) so a delete-and-redeploy keeps working. A grant to a
    // third party is not the owner's data, and re-creating the app must not
    // silently re-admit people the owner invited to the app that used to be
    // there.
    //
    // `reapGuest` also removes every invite bound to each guest, which is how
    // the app's live invites go with it — an invite always names a guest that
    // already exists (`mintInviteToken` requires a resolved guest id), so
    // reaping every guest of this app reaps every invite for it.
    try {
      const guestManager = getAppGuestManager();
      // Corrupt store => touch nothing. "Refuse every guest" plus "clean up
      // what we can see" is the combination that turns one unreadable file
      // into permanent deletion of grants across the estate; the reaper itself
      // makes the same refusal internally, and this avoids even enumerating.
      if (!guestManager.isCorrupt()) {
        const appGuests = guestManager.listGuests().filter((g) => g.appName === name);
        for (const guest of appGuests) {
          await guestManager.reapGuest(guest.id);
        }
        if (appGuests.length > 0) {
          this.logger.info(
            `Revoked ${appGuests.length} guest grant(s) for deleted app '${name}'`,
            'CLEANUP'
          );
        }
      } else {
        this.logger.warn(
          `Guest store is unreadable — guest grants for deleted app '${name}' were NOT revoked`,
          'CLEANUP'
        );
      }
    } catch (error) {
      this.logger.warn(`Failed to revoke guest grants for ${name}`, 'CLEANUP', error);
    }

    // Object storage (#301): normally already retired by the delete path
    // before anything else ran (see retireObjectStorageOfDeletedApp), so this
    // is the safety net for a path that reaches here without having done so.
    // A no-op when the name holds no allocation.
    await this.retireObjectStorageOfDeletedApp(name, opts.keepData);

    const targets = [
      path.join(this.config.dropRoot, 'data', 'logs', 'webapps', name),
      path.join(this.config.dropRoot, 'data', 'logs', 'builds', name),
      ...(opts.keepData ? [] : [path.join(this.config.dropRoot, 'data', 'appdata', name)]),
      // The rollback snapshot is CODE, not the owner's data, so keepData does
      // not keep it: a snapshot left behind would restore the deleted app's
      // tree into whatever the next registrant of this name deploys.
      path.join(this.config.dropRoot, 'data', 'rollback', name),
      // Release directories (#298) are code too, and keyed on the freed name.
      path.join(this.config.dropRoot, 'data', 'releases', name),
      // The saved list of files a git redeploy last landed: platform state
      // keyed on the freed name, and it decides what the next one deletes.
      gitManifestPath(gitManifestDir(path.join(this.config.dropRoot, 'data')), name),
    ];
    for (const dir of targets) {
      try {
        await fs.rm(dir, { recursive: true, force: true });
      } catch (error) {
        this.logger.warn(`Failed to remove ${dir}`, 'CLEANUP', error);
      }
    }

    // Its config files that could not be loaded go with it, or they would hold
    // whoever takes the name next.
    try {
      await this.appConfigService?.deleteUnreadableFiles(name);
    } catch (error) {
      this.logger.warn(`Failed to remove the unreadable config files of ${name}`, 'CLEANUP', error);
    }

    // A node_modules a crashed build left in the aside dir is the previous
    // tenant's code too, and may hold tenant-made read-only directories, so it
    // goes through the chmod walk rather than a bare rm. It logs its own
    // failure; the name is still freed either way.
    await removeAsideDir(this.nodeModulesAsideRootOf(name));
  }

  /**
   * Tear down every app belonging to a monorepo group (M4): each child gets
   * the full `teardownApp` treatment, then the group's CONTAINER folder
   * (`webapps/<group>/`, which holds the root drop.yaml with `services:`) is
   * removed too — otherwise it would regenerate the deleted children on the
   * watcher's next scan. Per-child failures are isolated so one bad child
   * doesn't abort teardown of the rest. Exposed to the API via the
   * platform-ops seam (`removeGroup`).
   */
  async removeGroup(groupName: string): Promise<{ removed: string[] }> {
    // The container's own state entry carries the group tag too (expandMonorepo
    // marks it) — it is torn down separately below, not as a child.
    const groupApps = this.stateManager?.getAllApps().filter((a) => a.group === groupName) ?? [];
    const children = groupApps.filter((a) => !a.isGroupContainer);
    const removed: string[] = [];

    for (const child of children) {
      try {
        await this.teardownApp(child.name);
        removed.push(child.name);
      } catch (err) {
        this.logger.error(
          `Failed to tear down '${child.name}' in group '${groupName}'`,
          'MONOREPO',
          err
        );
      }
    }

    // Tear down the container's own state entry (registered by the
    // deploy-from-git path, tagged by expandMonorepo). teardownApp also
    // removes the cloned repo folder via the entry's real path — which covers
    // the case where the folder name (repo name) differs from the group name
    // and the name-derived rm below would miss it.
    for (const container of groupApps.filter((a) => a.isGroupContainer)) {
      try {
        await this.teardownApp(container.name);
      } catch (err) {
        this.logger.error(
          `Failed to tear down container '${container.name}' of group '${groupName}'`,
          'MONOREPO',
          err
        );
      }
    }

    // The name-derived sweep, for an UNMARKED PHANTOM: a container folder left
    // by an older platform version with no state entry of its own. Every
    // container that HAS an entry was already removed above through its own
    // recorded path, and `teardownApp` deregisters state + config — so by this
    // point a legitimately torn-down container no longer holds its name.
    //
    // `groupName` is TENANT-AUTHORED (drop.yaml `group:`, validated only as a
    // non-empty string) and `<appsDirectory>/<groupName>` is exactly where every
    // other app lives. Deleting that path on the NAME alone let one tenant
    // declare another tenant's app as their group and have the folder recursively
    // removed — reachable with no interactive step at all from the ephemeral
    // reaper, which calls this on a timer.
    //
    // The character-class check is CONTAINMENT, never authorization: it proves
    // the path cannot escape the webapps directory and proves nothing about who
    // owns it. So refuse whenever the name still resolves to something
    // REGISTERED — that is someone's app. If it belonged to this group it was
    // torn down above via its own entry; if it did not, it is not ours to touch.
    // Fails CLOSED. If the registry cannot be consulted there is no way to tell
    // whose folder this is, and an unverifiable recursive delete of a path built
    // from a tenant string is precisely what this guard exists to prevent.
    const claimedByAnApp =
      !this.stateManager ||
      !this.appConfigService ||
      this.stateManager.hasApp(groupName) ||
      this.appConfigService.hasConfig(groupName);

    if (!/^[a-zA-Z0-9_-]+$/.test(groupName)) {
      this.logger.warn(
        `Refusing to remove container folder for group '${groupName}': unsafe name`,
        'MONOREPO'
      );
    } else if (claimedByAnApp) {
      this.logger.warn(
        `Refusing name-derived container-folder removal for group '${groupName}': ` +
          'a registered app holds that name',
        'MONOREPO'
      );
    } else {
      try {
        await fs.rm(path.join(this.config.appsDirectory, groupName), { recursive: true, force: true });
      } catch (err) {
        this.logger.warn(`Failed to remove group container folder for '${groupName}'`, 'MONOREPO', err);
      }
    }

    return { removed };
  }

  /**
   * Return (and create) the scratch directory for a build's ephemeral
   * artifacts.  Lives at data/temp/{appName}/ — well outside the watched
   * webapps directory, so the watcher never sees build-context tarballs,
   * generated Dockerfiles, layer caches, or any other temp output.
   */
  private async getBuildWorkDir(appName: string): Promise<string> {
    const workDir = path.join(this.config.dropRoot, 'data', 'temp', appName);
    await fs.mkdir(workDir, { recursive: true });
    return workDir;
  }

  /**
   * Compute the effective post-deploy quiet window for an app.
   * The adaptive formula prevents a slow Docker build from triggering an
   * immediate re-build caused by its own output files, while still allowing
   * fast hot-reloads for quick builds.
   */
  private getEffectiveCooldownMs(appName: string): number {
    const last = this.appBuildDurations.get(appName) ?? 0;
    return Math.min(
      this.DEPLOY_COOLDOWN_MS_MAX,
      Math.max(this.DEPLOY_COOLDOWN_MS_MIN, last * 2)
    );
  }

  /**
   * One bounded, single-shot probe of a boot-reconciliation SKIP candidate
   * (M1 review item 1, round-2 diff pass — CRITICAL). Deliberately NOT
   * awaitReadiness: that's a per-deploy 60s polling loop, and running it here
   * — serially per app, on the boot path — would reintroduce exactly the
   * blocking-startup problem item 9 exists to bound. This mirrors only
   * awaitReadiness's TAIL classification (a bound alone satisfies PM2, but
   * not Docker, whose userland proxy accepts connections before the
   * in-container app listens; an unbound port with no declared healthCheck
   * is the same "background worker" exemption), with no retry — the app is
   * already believed running, so one answer (or one silence) is the verdict.
   * Converts "the runtime says it's up" into "it answers": restartApp and
   * handleAppUpdate write status 'running' immediately after runtime.start()
   * with no readiness gate of their own, so a wedged app can otherwise carry
   * a matching signature straight through to a routing-only skip that never
   * actually checks it.
   */
  private async probeSkipReadiness(port: number, healthCheckPath: string | undefined): Promise<boolean> {
    const isDocker = this.config.isolation === 'docker';
    const bound = await probePort('127.0.0.1', port, 1000);
    if (bound) {
      const r = await probeHttp('127.0.0.1', port, healthCheckPath || '/', 3000);
      if (r.responded) return true;
      // Bound but no HTTP answer: PM2 accepts a bare bind (awaitReadiness's
      // own leniency for a slow-booting app); Docker's userland proxy
      // accepts connections before the in-container app listens, so a bind
      // alone proves nothing there — the HTTP answer is required.
      return !isDocker;
    }
    // Not bound: a declared healthCheck means this app is expected to serve
    // HTTP, so an unbound port is a real failure. No healthCheck at all is
    // awaitReadiness's own "background worker" exemption — never expected to
    // bind, so absence proves nothing.
    return !healthCheckPath;
  }

  /**
   * Arm the two watches that keep an already-running app supervised: the
   * health prober (PM2 mode only, and only when the app declares a
   * healthCheckPath — Docker uses its own HEALTHCHECK mechanism) and the
   * crash-loop watch (both modes, unconditional — see startCrashLoopWatch,
   * which re-baselines the restart count each time this is called, so a
   * fresh process/container always starts its crash-loop watch from zero).
   * Shared by every path that leaves an app running and must supervise it:
   * handleStartApp (a fresh deploy), handleAppUpdate (hot-reload),
   * restartApp, and reconcileAppsOnBoot's skip path (M1: an app left
   * running, unbuilt, across a restart) — a boot-skipped app is never
   * watched worse than a freshly deployed one, and neither a hot-reloaded
   * nor a restarted app is left with a prober but no crash-loop watch. A
   * skip (or any of these) with no crash-loop watch would silently stop
   * noticing a dead or crash-looping app for the rest of the process's life.
   */
  private armPostDeployWatches(appName: string, port: number, healthCheckPath: string | undefined): void {
    if (healthCheckPath && this.runtime?.type === 'pm2') {
      this.startHealthProber(appName, port, healthCheckPath);
    }
    this.startCrashLoopWatch(appName);
  }

  /**
   * Periodically probe an app's health endpoint (PM2 mode).
   * After 3 consecutive failures, restarts the app.
   * Docker mode handles health checks via the container HEALTHCHECK directive.
   */
  private startHealthProber(appName: string, port: number, healthPath: string): void {
    this.stopHealthProber(appName); // clear any previous prober
    let failures = 0;
    const interval = setInterval(async () => {
      try {
        const http = await import('http');
        const ok = await new Promise<boolean>((resolve) => {
          const req = http.get(
            { hostname: '127.0.0.1', port, path: healthPath, timeout: 5000 },
            (res) => resolve(res.statusCode !== undefined && res.statusCode < 400)
          );
          req.on('error', () => resolve(false));
          req.on('timeout', () => { req.destroy(); resolve(false); });
        });
        if (ok) {
          failures = 0;
        } else {
          failures++;
          this.logger.warn(`Health check failed for ${appName} (${failures}/3)`, 'HEALTH');
          if (failures >= 3 && this.runtime) {
            failures = 0;
            this.logger.appEvent('error', appName, 'health check failed — restarting');
            // A suspended app is left down quietly (restartInstance would throw).
            if (refusalForApp(appName)) {
              this.stopHealthProber(appName);
              return;
            }
            this.restartInstance(appName).catch(() => undefined);
          }
        }
      } catch {
        // Ignore errors in the prober itself
      }
    }, 30_000);
    interval.unref?.();
    this.healthProbers.set(appName, interval);
  }

  private stopHealthProber(appName: string): void {
    const t = this.healthProbers.get(appName);
    if (t) {
      clearInterval(t);
      this.healthProbers.delete(appName);
    }
  }

  /**
   * Block until a just-started app proves it's actually up, or fail. Returns
   * `{ ok: false }` (caller writes `errored`, closing the deploy episode) when:
   *  - the process exits or crash-loops (runtime restart count climbs) during
   *    the startup window; or
   *  - a web app never answers an HTTP probe within the window.
   * A background worker that never binds its assigned port AND declares no
   * healthCheck passes on process-liveness alone (never HTTP-gated). An HTTP
   * probe counts as success on ANY response (4xx/5xx included) — "the app
   * answered" means it's serving; a 404-at-`/` JSON API is healthy. Docker
   * port-bind alone is NOT trusted (the userland proxy accepts connections
   * before the in-container app listens), so in docker mode the HTTP probe is
   * required; in PM2 mode a bind is sufficient (lenient for slow-booting apps).
   * Never throws.
   *
   * SCOPE of the `{ ok: true, warning }` branch — narrower than it looks, and
   * the reason AppState.readinessUnverified does not catch every wrong-port
   * app. It is reachable only for:
   *   - docker + port bound + no HTTP answer, or
   *   - a declared `healthCheckPath` whose port never bound.
   * Under PM2 with no declared health check, an app listening on the WRONG
   * port hits the background-worker exemption above and resolves to a plain
   * `{ ok: true }` with no warning at all — so it is reported as verified.
   * Any test asserting wrong-port detection must therefore run in docker mode
   * or declare a healthCheck, or it asserts nothing.
   */
  private async awaitReadiness(
    appName: string,
    port: number,
    spec: AppStartSpec
  ): Promise<{
    ok: boolean;
    reason?: string;
    /**
     * DROP-generated category for the failure, alongside the human `reason`
     * string. Consumers must key on this, never parse `reason` — that text is
     * diagnostic and free to change.
     */
    failure?: DeployFailureReason;
    warning?: string;
  }> {
    if (!this.runtime) return { ok: true };
    const windowMs = this.readinessTimeoutMs;
    const isDocker = this.config.isolation === 'docker';
    const healthPath = spec.healthCheckPath || '/';
    const baselineRestarts = (await this.runtime.getStatus(appName))?.restarts ?? 0;
    const start = Date.now();

    /**
     * Whether the process died or restarted (crash-loop) since start, and
     * whether the runtime CONFIRMED an OOM kill.
     *
     * `oomKilled` rides on the `dead` branch only, and that is not an
     * oversight: DROP runs containers with `RestartPolicy: on-failure`, and
     * Docker clears `State.OOMKilled` on the new run — so a container that is
     * back up after an OOM reports `false`. The flag is therefore readable
     * exactly when the app has stopped for good, which is the `dead` case.
     * A crash-loop that happens to be OOM is reported as `crash-looped`,
     * because at that moment nothing can prove otherwise.
     */
    const liveness = async (): Promise<{ dead: boolean; crashed: boolean; oomKilled: boolean }> => {
      const info = await this.runtime?.getStatus(appName);
      if (!info || info.status === 'stopped' || info.status === 'errored') {
        return { dead: true, crashed: false, oomKilled: info?.oomKilled === true };
      }
      return { dead: false, crashed: info.restarts > baselineRestarts, oomKilled: false };
    };

    /** The configured ceiling, named in the reason so the app owner can act. */
    const limitText = spec.limits?.memory ? ` (memory limit ${spec.limits.memory})` : '';
    const oomVerdict = () => ({
      ok: false,
      reason: `killed for exceeding its memory limit${limitText}`,
      failure: 'oom-killed' as const,
    });

    // Poll: succeed as soon as an HTTP probe answers; fail as soon as the
    // process dies or crash-loops.
    while (Date.now() - start < windowMs) {
      const l = await liveness();
      if (l.dead) {
        if (l.oomKilled) return oomVerdict();
        return { ok: false, reason: 'process exited during startup', failure: 'process-exited' };
      }
      if (l.crashed)
        return {
          ok: false,
          reason: 'process crash-looped during startup',
          failure: 'crash-looped',
        };
      if (await probePort('127.0.0.1', port, 1000)) {
        const r = await probeHttp('127.0.0.1', port, healthPath, 3000);
        if (r.responded) return { ok: true };
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(500, windowMs)));
    }

    // Window elapsed with no HTTP success — classify the (stable) process.
    const l = await liveness();
    if (l.dead) {
      if (l.oomKilled) return oomVerdict();
      return { ok: false, reason: 'process exited during startup', failure: 'process-exited' };
    }
    if (l.crashed)
      return { ok: false, reason: 'process crash-looped during startup', failure: 'crash-looped' };
    const bound = await probePort('127.0.0.1', port, 1000);
    if (!bound && !spec.healthCheckPath) return { ok: true }; // worker: no port, no health check
    if (bound && !isDocker) return { ok: true }; // PM2: a bind proves it's listening

    // Alive, never crash-looped, but it didn't answer HTTP in time. At the
    // deadline "still booting" and "hung" are indistinguishable, so this is a
    // choice about which way to be wrong. Failing here declared healthy apps
    // dead whenever they booted slower than the window (migrations, big
    // dependency graphs, connection warm-up) — the deploy reported failure
    // for an app that was seconds away from serving, and did so while the
    // process kept running. Being wrong the other way shows the app as
    // running and its URL answers late, which is self-evident and recovers on
    // its own. Only a process that died or crash-looped is a real failure,
    // and both return above, well before this point.
    return {
      ok: true,
      warning: `no HTTP response on :${port} within ${Math.round(windowMs / 1000)}s — treating as slow start`,
    };
  }

  /**
   * After a successful deploy, watch for the process entering a crash-loop and
   * flip its status to 'crash-looping'. Keyed on the runtime's restart count
   * (PM2 restart_time / Docker RestartCount), NOT an HTTP health rule, so a
   * healthy JSON API returning 4xx at `/` is never mis-flagged. Only escalates
   * an app that is currently 'running'. Both isolation modes.
   */
  private startCrashLoopWatch(appName: string): void {
    this.stopCrashLoopWatch(appName);
    let baseline: number | null = null;
    const interval = setInterval(async () => {
      try {
        const info = await this.runtime?.getStatus(appName);
        if (!info) return;
        if (baseline === null) {
          baseline = info.restarts;
          return;
        }
        if (this.stateManager?.getApp(appName)?.status !== 'running') return;
        if (info.restarts - baseline >= this.CRASHLOOP_RESTART_THRESHOLD) {
          // Docker clears OOMKilled on the next run, so this is true only on a
          // tick that catches the app down. When it does, say so — "restarting
          // repeatedly" sends an operator looking for a crash bug, and raising
          // the memory limit is a different fix entirely.
          const oom = info.oomKilled === true;
          this.logger.appEvent(
            'error',
            appName,
            oom
              ? `crash-looping — killed for exceeding its memory limit ` +
                  `(${info.restarts - baseline} restarts since deploy)`
              : `crash-looping (${info.restarts - baseline} restarts since deploy)`
          );
          await this.stateManager?.setAppStatus(appName, 'crash-looping', {
            error: oom
              ? 'Killed for exceeding its memory limit'
              : 'Process is restarting repeatedly',
          });
          baseline = info.restarts; // re-baseline so we don't re-flag every tick
        }
      } catch {
        // Ignore errors in the watch itself.
      }
    }, 30_000);
    interval.unref?.();
    this.crashLoopWatchers.set(appName, interval);
  }

  /**
   * Periodic per-app disk accounting (Step 8c).
   *
   * Its own timer rather than riding the log-retention sweep: that one runs
   * DAILY, and a day of unchecked growth is most of a disk. Hourly bounds the
   * overshoot to what an app can write in an hour.
   */
  private startDiskCeilingSweep(): void {
    if (this.diskSweepTimer) return;
    if (configuredCeilingBytes() <= 0) {
      this.logger.debug('Disk ceiling disabled (DROP_MAX_APP_DISK_MB=0)', 'DISK');
      return;
    }
    void this.sweepDiskCeiling();
    this.diskSweepTimer = setInterval(() => void this.sweepDiskCeiling(), DISK_SWEEP_INTERVAL_MS);
    this.diskSweepTimer.unref?.();
  }

  /**
   * Measure every app and park the ones over their ceiling.
   *
   * PARK = stop + an explicit reason, never a delete. The whole point is to
   * stop growth while leaving the evidence — and the data — in place for an
   * operator to look at. A ceiling that deleted would turn a misconfigured
   * limit into data loss.
   */
  private async sweepDiskCeiling(): Promise<void> {
    if (!this.stateManager || !this.runtime) return;
    try {
      const apps = this.stateManager.getAllApps().filter((a) => !a.isGroupContainer);
      const targets = apps.map((app) => ({
        name: app.name,
        // Both trees the app can grow: its own source/build output, and its
        // persistent data dir. Logs are excluded — those are DROP-generated and
        // already bounded by log retention, and charging an app for DROP's own
        // diagnostics would park apps for being verbose.
        paths: [
          app.path,
          path.join(this.config.dropRoot, 'data', 'appdata', app.name),
          // The rollback snapshot (#296) is charged to the app it belongs to.
          path.join(this.config.dropRoot, 'data', 'rollback', app.name),
          // Release directories (#298): current, previous and a held build.
          path.join(this.config.dropRoot, 'data', 'releases', app.name),
        ],
        maxDiskMb: this.appConfigService?.getConfig(app.name)?.maxDiskMb,
      }));

      const over = await findOverCeiling(targets);
      for (const verdict of over) {
        const app = this.stateManager.getApp(verdict.name);
        // Only a LIVE app is worth stopping. Parking something already stopped
        // would rewrite its reason on every sweep and bury the real one.
        if (!app || (app.status !== 'running' && app.status !== 'crash-looping')) continue;

        // A snapshot is DROP's own convenience copy: when it is part of what
        // pushes an app over, it goes first, and the app keeps running. The
        // next sweep re-measures without it and parks only if still over.
        const rollback = getRollbackStore();
        if (rollback && (await rollback.get(verdict.name))) {
          await rollback.remove(verdict.name);
          this.logger.warn(
            `Dropped the rollback snapshot of ${verdict.name} to keep it under its disk ceiling`,
            'DISK'
          );
          continue;
        }
        // The same for the previous release (#298 step 6), the rollback target
        // of an app on the zero-downtime strategy.
        if (await this.dropPreviousRelease(verdict.name)) {
          this.logger.warn(
            `Dropped the previous release of ${verdict.name} to keep it under its disk ceiling`,
            'DISK'
          );
          continue;
        }

        const reason =
          `Over its disk ceiling: ${toMb(verdict.bytes)} MB used of ` +
          `${toMb(verdict.ceilingBytes)} MB allowed` +
          (verdict.truncated ? ' (measured tree was truncated, so usage is at least this)' : '');
        this.logger.warn(`Parking ${verdict.name} — ${reason}`, 'DISK');

        this.stopHealthProber(verdict.name);
        this.stopCrashLoopWatch(verdict.name);
        try {
          await this.runtime.stop(verdict.name);
        } catch {
          // Already down, or the runtime is unhappy. Record the park anyway —
          // the operator still needs to know why, and a stop that failed is not
          // a reason to leave the reason unwritten.
        }
        await this.stateManager.setAppStatus(verdict.name, 'stopped', { parkedReason: reason });
        await tryLogActivity({
          action: 'disk-park',
          appName: verdict.name,
          userId: app.userId,
          detail: reason,
        });
      }
    } catch (err) {
      this.logger.debug(
        `Disk ceiling sweep failed: ${err instanceof Error ? err.message : 'unknown'}`,
        'DISK'
      );
    }
  }

  /**
   * Forget an app's previous release and delete it. True when there was one.
   * The current release and a held build are kept.
   */
  private async dropPreviousRelease(appName: string): Promise<boolean> {
    const cfg = this.appConfigService?.getConfig(appName);
    if (!cfg?.previousRelease || !this.releaseStore) return false;
    await this.appConfigService?.updateSystemConfig(appName, { previousRelease: undefined });
    await this.releaseStore
      .prune(appName, [cfg.currentRelease?.path, cfg.pendingPromotion?.releasePath])
      .catch(() => undefined);
    return true;
  }

  /**
   * Hold a finished build when the app is set to manual promotion.
   *
   * Returns true when the caller must NOT start or swap. The running version is
   * left exactly as it is — see managers/guardrail/promotion.ts for why the
   * hold is here rather than at a port swap.
   */
  private async holdForPromotion(
    appName: string,
    outputPath?: string,
    deployId?: string
  ): Promise<boolean> {
    const mode: PromotionMode = promotionModeFor(
      this.appConfigService?.getConfig(appName)?.promotion
    );
    if (!shouldHoldForPromotion(mode)) return false;

    // The held build keeps the release it was built into; promotion starts
    // from it. Taken OUT of deployTargets so no failure path discards it.
    const target = this.deployTargets.get(appName);
    this.deployTargets.delete(appName);
    const releasePath = this.releaseStore?.isReleasePathOf(appName, target) ? target : undefined;
    const pending = {
      deployId,
      builtAt: new Date().toISOString(),
      outputDirectory: outputPath,
      ...(releasePath ? { releasePath } : {}),
    };
    await this.appConfigService?.updateConfig(appName, { pendingPromotion: pending });

    const app = this.stateManager?.getApp(appName);
    // Status is left ALONE on purpose. A running app keeps `running` because
    // the old version really is still serving; a new app keeps whatever it had
    // because nothing has ever served. Overwriting it would make the flag lie
    // about what is running.
    await this.stateManager?.updateApp(appName, { awaitingPromotion: true });

    this.logger.info(
      `Build for ${appName} is held awaiting promotion (POST /api/v1/apps/${appName}/promote)`,
      'PROMOTE'
    );
    await tryLogActivity({
      action: 'promotion-held',
      appName,
      userId: app?.userId,
      detail: `Build held; promotion is manual`,
    });
    return true;
  }

  /**
   * Put a held build in front of traffic. Owner/admin only — see the route.
   *
   * Starts exactly what was built rather than rebuilding: a rebuild could pick
   * up source that changed since the operator looked, which would promote
   * something nobody approved.
   */
  async promoteApp(appName: string): Promise<void> {
    // First: a refusal here keeps the held build held (nothing is cleared yet).
    this.assertStartable(appName);
    const config = this.appConfigService?.getConfig(appName);
    const pending = config?.pendingPromotion;
    if (!pending) {
      throw new Error(`No build is awaiting promotion for '${appName}'`);
    }

    // Before the held build is cleared below: a refusal keeps it held.
    const heldPath = this.releaseStore?.isReleasePathOf(appName, pending.releasePath)
      ? pending.releasePath
      : this.servingPathOf(appName, config, this.stateManager?.getApp(appName));
    await this.assertDependenciesCurrent(appName, heldPath);
    await this.assertMcpStorable(appName, heldPath);
    // Also before the hold is cleared: a failed pull keeps the build held, rather
    // than discarding it while the old version still serves (#423).
    await this.prepareStartAt(heldPath);

    // Claimed BEFORE the held state is cleared, so a refusal keeps the build
    // held and nothing else can be writing this app while it swaps.
    if (this.isBusy(appName)) {
      throw new AppInProgressError(appName);
    }
    this.appsInProgress.add(appName);
    // 'refused': a suspension refused the swap BEFORE it happened, so the held build is
    // given back. 'swapped': the refusal came AFTER traffic moved, so the release is
    // current, the hold stays cleared and the held episode is closed.
    const promotion: { outcome: 'none' | 'refused' | 'swapped' } = { outcome: 'none' };
    // What the app was before this attempt wrote its transient 'starting'.
    const entrySnapshot = this.stateManager?.snapshotTransientStatus(appName);
    try {
      await this.appConfigService?.updateConfig(appName, { pendingPromotion: undefined });
      await this.stateManager?.updateApp(appName, { awaitingPromotion: false });

      const app = this.stateManager?.getApp(appName);
      await tryLogActivity({
        action: 'promote',
        appName,
        userId: app?.userId,
        detail: `Promoted build from ${pending.builtAt}`,
      });
    } catch (err) {
      this.appsInProgress.delete(appName);
      throw err;
    }

    // The swap itself is an ordinary start path, so promotion has no second
    // implementation of starting an app to drift from the first: a held
    // release of a running app is cut over to (#298 step 6), anything else
    // goes through the deploy path's start.
    try {
      // Re-validated: pendingPromotion is not a system-tier field.
      if (this.releaseStore?.isReleasePathOf(appName, pending.releasePath)) {
        this.deployTargets.set(appName, pending.releasePath);
        const oldPort = await this.cutoverEligibility(appName, pending.releasePath);
        if (oldPort !== null && this.detector) {
          const detection = await this.detector.detect(pending.releasePath, { silent: true });
          let result;
          try {
            result = await this.cutoverTo(
              appName,
              pending.releasePath,
              detection,
              pending.outputDirectory,
              oldPort
            );
          } catch (error) {
            // Not settled by handleStartApp on this branch: revoke the key and
            // leave the status true, but keep the held release (see the finally below).
            const settled = await this.settleSwapRefusal(appName, error, {
              closeEpisode: 'if-replaced',
              label: { what: 'Promotion', serving: 'the promoted release', tag: 'PROMOTE' },
            });
            if (settled) {
              promotion.outcome = settled.replaced ? 'swapped' : 'refused';
              throw settled.toThrow;
            }
            throw error;
          }
          if (result.ok) return;
          await this.discardDeployTarget(appName);
          const reason = result.error instanceof Error ? result.error.message : String(result.error);
          throw new Error(
            `The held build of '${appName}' was not promoted: ${reason}. The previous version is still serving.`
          );
        }
      }
      await this.handleStartApp(appName, pending.outputDirectory, { closeEpisode: false, callerOwnsTarget: true });
    } catch (err) {
      if (err instanceof AppSuspendedError && promotion.outcome === 'none') promotion.outcome = 'refused';
      throw err;
    } finally {
      try {
        // The promoted release is current: its target is consumed, never restored.
        if (promotion.outcome === 'swapped') this.deployTargets.delete(appName);
        // A refused promotion gives the held build back exactly as it was: forget
        // (never discard) the target, restore the hold, and leave the held episode
        // open. Keyed on the refusal, not on how the closer fared.
        if (promotion.outcome === 'refused') {
          this.deployTargets.delete(appName);
          // Each write is log-and-continue: none may replace the AppSuspendedError.
          const restore = async (what: string, step: () => unknown): Promise<void> => {
            try {
              await step();
            } catch (restoreError) {
              this.logger.error(`Could not restore ${what} of ${appName} after a refused promotion`, 'PROMOTE', restoreError);
            }
          };
          await restore('the held build', () => this.appConfigService?.updateConfig(appName, { pendingPromotion: pending }));
          await restore('the held flag', () => this.stateManager?.updateApp(appName, { awaitingPromotion: true }));
          // Only the transient 'starting' is undone (compare-and-set, and silent: announcing
          // 'running' would close the held build's episode).
          if (entrySnapshot) {
            await restore('the status', () => this.stateManager?.revertTransientStarting(appName, entrySnapshot));
          }
        }
      } finally {
        this.appsInProgress.delete(appName);
      }
    }
  }

  /**
   * Idle reaper (Step 9). Sweeps every 15 minutes so a CPU delta reflects a
   * useful slice of time — an hourly sample would miss short bursts of work
   * and a one-minute sample is mostly noise.
   */
  private startIdleReaper(): void {
    if (this.idleSweepTimer) return;
    // NOT gated on idleWindowMs: disabling idle reaping must not also disable
    // ephemeral expiry, which is a deadline the caller explicitly asked for.
    // planIdleSweep itself no-ops when the window is 0.
    if (idleWindowMs() <= 0) {
      this.logger.debug('Idle reaping disabled; ephemeral expiry still runs', 'REAP');
    }
    this.idleSweepTimer = setInterval(() => {
      void this.sweepExpiredEphemerals().then(() => this.sweepIdleApps());
      // Guest retention rides the SAME cadence but its own chain, so a
      // failure in either sweep cannot stop the other. Boot-only would have
      // made "a stated retention window" true of a box that reboots and
      // false of one that does not — and the long-lived box is the one
      // accumulating the data.
      void this.sweepGuestRetention();
      void this.sweepRetiredObjectStorage();
      // Its own chain too: retries a take-down that failed, and finds an
      // instance a suspension missed.
      void this.enforceSuspensions({ quiet: true });
    }, 15 * 60 * 1000);
    this.idleSweepTimer.unref?.();
  }

  /**
   * Make every suspension RECORD true, idempotently: each target the policy
   * names (`enforcementTargets`: the record's own app, if one is known by
   * exactly that name, and its `childrenOf`) has nothing live, no route, no
   * minted key, and is 'stopped'. Retries whatever `suspendApp` could not
   * finish. Record-driven, so an unreadable store (an empty list) does nothing;
   * and the runtime is only consulted per target, never as a source of targets
   * (it holds processes that are not DROP's). Single-flight; a call that arrives
   * during a pass earns exactly one more.
   *
   * ONE concurrency rule: a target is acted on only while this pass holds its
   * name in `appsInProgress`. A busy target is skipped (debug when `quiet`, a
   * warning otherwise: the caller expected it to be free) and caught by the
   * next pass; the pass never acts unreserved. (`suspendApp`'s own immediate
   * take-down is the one exception: it acts directly, under the record it has
   * just written.)
   */
  private enforceSuspensions(opts: { quiet: boolean }): Promise<void> {
    if (this.suspensionSweep) {
      this.suspensionAgain = true;
      return this.suspensionSweep;
    }
    const run = (async () => {
      do {
        this.suspensionAgain = false;
        // The runtime is listed at most once per pass, and only if a step needs it.
        const listing = this.runtimeListingOnce();
        await this.runSuspensionEnforcement(opts, listing);
        // The runtime-only half: an instance a record names that nothing of ours knows.
        await this.removeSuspendedOrphans(listing).catch((err) =>
          this.logger.warn(
            `Could not remove suspended orphans: ${err instanceof Error ? err.message : String(err)}`,
            'SUSPEND'
          )
        );
      } while (this.suspensionAgain && !this.stopping);
    })().finally(() => {
      this.suspensionSweep = null;
    });
    this.suspensionSweep = run;
    return run;
  }

  /**
   * A once-per-pass view of the runtime: its instances grouped by APP name, listed on
   * first use; null (warned) when it cannot be listed.
   */
  private runtimeListingOnce(): () => Promise<Map<string, AppProcessInfo[]> | null> {
    let memo: Promise<Map<string, AppProcessInfo[]> | null> | undefined;
    return () => (memo ??= this.listRuntimeByApp());
  }

  private async listRuntimeByApp(): Promise<Map<string, AppProcessInfo[]> | null> {
    try {
      const byApp = new Map<string, AppProcessInfo[]>();
      for (const p of await this.runtime!.getAllStatus()) {
        const app = appNameOfInstance(p.instance ?? p.name);
        byApp.set(app, [...(byApp.get(app) ?? []), p]);
      }
      return byApp;
    } catch (err) {
      this.logger.warn(
        `Could not list the runtime to enforce suspensions: ${err instanceof Error ? err.message : String(err)}`,
        'SUSPEND'
      );
      return null;
    }
  }

  private async runSuspensionEnforcement(
    opts: { quiet: boolean },
    listing: () => Promise<Map<string, AppProcessInfo[]> | null>
  ): Promise<void> {
    const state = this.stateManager;
    if (!this.runtime || !state) return;
    // A store that cannot answer fails OPEN for serving (starts are refused, but no route
    // is withdrawn and nothing is taken down): say so every pass, not once. The pass goes
    // on: an app whose config could not be loaded is held without the store.
    const unavailable = suspensionStoreUnavailable();
    if (unavailable) {
      this.logger.error(
        `The suspension store is ${unavailable === 'store-unreadable' ? 'unreadable' : 'not loaded'}: suspensions are NOT enforced for serving ` +
          '(no route withdrawn, no instance taken down); repair or delete suspensions.json and restart',
        'SUSPEND'
      );
    }
    let targets: Map<string, string>;
    try {
      targets = enforcementTargets();
    } catch (err) {
      this.logger.warn(
        `Could not work out which apps a suspension holds: ${err instanceof Error ? err.message : String(err)}`,
        'SUSPEND'
      );
      return;
    }
    if (targets.size === 0) return;

    const live = (await listing()) ?? new Map<string, AppProcessInfo[]>();

    for (const [name, record] of targets) {
      if (this.stopping) return;
      try {
        if (this.isBusy(name)) {
          if (opts.quiet) this.logger.debug(`Suspended app '${name}' is busy: left for the next pass`, 'SUSPEND');
          else this.logger.warn(`Suspended app '${name}' is busy and could not be enforced now`, 'SUSPEND');
          continue;
        }
        // Reserved from here; the policy is re-asked on the line before the take-down.
        this.appsInProgress.add(name);
        try {
          if (!isStillEnforced(name)) continue;
          const current = state.getApp(name);
          const unloaded = refusalForApp(name)?.reason === 'config-unreadable';
          // 'errored' is where an app held for its config rests.
          const resting = current?.status === 'stopped' || (unloaded && current?.status === 'errored');
          const wasLive = live.has(name) || (current !== undefined && !resting);
          const errors = await this.takeSuspendedDown(name);
          if (wasLive || errors.length > 0) {
            const why = record === name ? 'its own record' : `via '${record}'`;
            this.logger.warn(
              (unloaded
                ? `App '${name}' (its config could not be loaded) `
                : `Suspended app '${name}' (${why}) `) +
                (wasLive ? 'was still up: taken down' : 'was checked') +
                (errors.length > 0 ? `; NOT fully down: ${errors.join('; ')}` : ''),
              'SUSPEND'
            );
          }
        } finally {
          this.appsInProgress.delete(name);
        }
      } catch (err) {
        this.logger.warn(
          `Could not enforce the suspension of '${name}': ${err instanceof Error ? err.message : String(err)}`,
          'SUSPEND'
        );
      }
    }
  }

  /**
   * At boot: an app no longer held for its config drops the text that said it was, and
   * the 'errored' that only that put there, so it is deployed again. For one still held
   * the enforcement pass, next, leaves both.
   */
  private async clearLiftedConfigHolds(): Promise<void> {
    const state = this.stateManager;
    if (!state) return;
    for (const app of state.getAllApps()) {
      if (app.error !== new AppSuspendedError(app.name, 'config-unreadable').tenantMessage) continue;
      if (hasUnreadableConfig(app.name)) continue;
      if (app.status === 'errored') await state.setAppStatus(app.name, 'pending', { error: undefined });
      else await state.updateApp(app.name, { error: undefined });
    }
  }

  /**
   * Boot enforcement: make the suspension records true (processes and orphans, via
   * `enforceSuspensions`) before Caddy starts, after `syncStateWithProcesses` and
   * the router, before the proxy, the watcher and the API. It protects the PROCESS
   * (direct port, env key); the route control is the add gate in
   * `handleConfigureRoute`, since the managed Caddyfile is reset to its template at
   * every start. It never regenerates the Caddyfile. Keys cannot be revoked yet (the
   * credentials load in `ApiServer.initialize`): `revokeSuspendedKeys` does it, so
   * the pass defers its own revoke. Never throws; the periodic pass retries.
   */
  private async enforceSuspensionsAtBoot(): Promise<void> {
    if (this.keysCanExist()) this.keyRevokeDeferred = true;
    else this.logger.info('API authentication is off: there are no minted keys to revoke for suspended apps', 'SUSPEND');
    try {
      await this.enforceSuspensions({ quiet: false });
    } catch (err) {
      this.logger.warn(
        `Could not enforce suspensions at boot: ${err instanceof Error ? err.message : String(err)}`,
        'SUSPEND'
      );
    }
  }

  /** Whether an app's minted DROP_API_KEY can exist at all: the API runs and authenticates. */
  private keysCanExist(): boolean {
    return this.config.enableApi && this.config.enableApiAuth;
  }

  /**
   * Revoke an app's minted key. Throws when a usable key may remain (see
   * `revokeAppProvisionKey`); the callers report the throw. While the boot defers
   * revocation, the name is kept for `revokeSuspendedKeys`.
   */
  private async revokeProvisionKey(appName: string): Promise<void> {
    if (this.keyRevokeDeferred) {
      this.deferredRevocations.add(appName);
      return;
    }
    await revokeAppProvisionKey(appName, this.keysCanExist());
  }

  /**
   * Revoke the minted key of EVERY recorded name (record names, what runs under
   * them, and names with no app behind them), and of every name deferred during boot,
   * after the API has loaded the credentials and before it listens. Needs no
   * reservation and skips nobody for
   * being busy: a revoke touches only the credential store. Best-effort per name.
   */
  private async revokeSuspendedKeys(): Promise<void> {
    this.keyRevokeDeferred = false;
    const names = new Set([...recordedNames(), ...this.deferredRevocations]);
    this.deferredRevocations.clear();
    for (const name of names) {
      try {
        await this.revokeProvisionKey(name);
      } catch (err) {
        this.logger.warn(
          `Could not revoke the key of app '${name}': ${err instanceof Error ? err.message : String(err)}`,
          'SUSPEND'
        );
      }
    }
  }

  /**
   * At boot, delete the minted key of every app that holds no grant: one whose scopes
   * were cleared, or whose config went away, while the key could not be revoked. Never
   * throws: a key that cannot be deleted must not stop the boot.
   */
  private async revokeUngrantedKeys(): Promise<void> {
    const configs = this.appConfigService;
    // Without the configs every app would read as holding no grant.
    if (!configs) return;
    try {
      const apps = await deleteUngrantedProvisionKeys((name) => grantedScopesOf(configs.getConfig(name)).length > 0);
      if (apps.length > 0) {
        this.logger.info(`Revoked the API key of apps that hold no grant: ${apps.map(printableName).join(', ')}`, 'SECURITY');
      }
    } catch (err) {
      this.logger.warn('Could not revoke the API keys of apps that hold no grant', 'SECURITY', err);
    }
  }

  /**
   * The ORPHANS: runtime instances a record names that the platform has no state
   * or config for (an app deleted while suspended, or left by a crash), which the
   * pass cannot see because it takes its targets from records and state, never
   * from the runtime. Exact names only (`suspendedOrphans`, never DROP's own
   * service), only what the runtime calls DROP's own (`managed`), both slots, each
   * under the same reservation as the pass, then verified by listing again.
   */
  private async removeSuspendedOrphans(
    listing: () => Promise<Map<string, AppProcessInfo[]> | null>
  ): Promise<void> {
    if (!this.runtime || !this.stateManager || recordedNames().size === 0) return;
    const byApp = await listing();
    if (!byApp) return;
    for (const app of suspendedOrphans(byApp.keys())) {
      if (this.stopping) return;
      // Only what the runtime itself calls DROP's own (PM2's daemon lists every process of the host).
      if (!byApp.get(app)!.every((p) => p.managed === true)) continue;
      if (this.isBusy(app)) {
        this.logger.warn(`Suspended orphan '${app}' is busy and was not removed`, 'SUSPEND');
        continue;
      }
      this.appsInProgress.add(app);
      try {
        // Re-asked on the line before it acts, as the pass does.
        if (!isSuspendedOrphan(app)) continue;
        this.logger.warn(
          `Deleting the runtime instances of held app '${app}' (${refusalForApp(app)?.reason}): ` +
            'a suspension record or an unloadable config names it and nothing else of ours does',
          'SUSPEND'
        );
        const errors = await this.deleteInstances(app);
        if (errors.length > 0) {
          this.logger.warn(`Suspended orphan '${app}' is not fully removed: ${errors.join('; ')}`, 'SUSPEND');
        }
      } finally {
        this.appsInProgress.delete(app);
      }
    }
  }

  /**
   * The ONE take-down of a held app: `takeAppDown` (idempotent, so it always
   * runs, revoke and route removal included) and the status it leaves ('stopped'
   * for a suspension, else see `markConfigUnreadable`), written only when it is
   * not already so (a converged pass writes nothing). Returns what did not work;
   * shared by `suspendApp` and the enforcement pass.
   */
  private async takeSuspendedDown(name: string): Promise<string[]> {
    const errors = await this.takeAppDown(name, { revokeKey: true });
    const app = this.stateManager?.getApp(name);
    try {
      if (refusalForApp(name)?.reason === 'config-unreadable') {
        await this.markConfigUnreadable(name);
      } else if (app && (app.status !== 'stopped' || app.error !== 'Suspended by admin')) {
        await this.stateManager!.setAppStatus(name, 'stopped', { error: 'Suspended by admin' });
      }
    } catch (err) {
      errors.push(`status: ${err instanceof Error ? err.message : 'write failed'}`);
    }
    return errors;
  }

  /**
   * What an app whose config could not be loaded reads as: 'errored' with why,
   * not 'stopped', which would outlive the repair and keep it from being
   * deployed again. An app already 'stopped' is left so. Writes only what differs.
   */
  private async markConfigUnreadable(name: string): Promise<void> {
    const app = this.stateManager?.getApp(name);
    const error = new AppSuspendedError(name, 'config-unreadable').tenantMessage;
    if (!app || app.status === 'stopped' || (app.status === 'errored' && app.error === error)) return;
    await this.stateManager!.setAppStatus(name, 'errored', { error });
  }

  /**
   * Reap agent-created apps that are demonstrably doing nothing.
   *
   * This DELETES, database included, so for each app the first
   * `DROP_IDLE_REAP_DRY_RUNS` sweeps that would have reaped IT only log what
   * they would have done. A signal that is subtly wrong should surface as
   * would-have-reaped lines, not as a fleet that is gone.
   */
  private async sweepIdleApps(): Promise<void> {
    if (!this.stateManager || !this.runtime) return;
    try {
      const apps = this.stateManager.getAllApps().filter((a) => !a.isGroupContainer);
      const candidates = [];
      for (const app of apps) {
        const info = await this.runtime.getStatus(app.name).catch(() => null);
        const config = this.appConfigService?.getConfig(app.name);
        candidates.push({
          name: app.name,
          agentCreated: config?.agentCreated,
          // An app with object storage attached is never reaped (#301): the
          // teardown deletes the bucket, and unlike a database there is no
          // dump to fall back on — an idle app is not an app whose files
          // nobody wants.
          noReap: config?.noReap || config?.services?.['object-storage'] === 'attached',
          createdAt: app.createdAt,
          cpuTotalNs: info?.cpuTotalNs,
          status: app.status,
        });
      }

      const { reap, abortReason } = planIdleSweep(candidates, this.idleState, Date.now());
      if (abortReason) {
        this.logger.debug(`Idle sweep took no action: ${abortReason}`, 'REAP');
        return;
      }

      if (reap.length === 0) {
        // Distinguishable from a dead timer when someone asks "is the reaper
        // alive?" — which matters, because a healthy sweep reaps nothing the
        // overwhelming majority of the time.
        this.logger.debug('Idle sweep: no candidates', 'REAP');
        return;
      }

      // The budget is PER APP, and counts only the sweeps in which that app was
      // actually a reap candidate.
      //
      // Two defects are being avoided here. A budget counted per SWEEP was
      // spent on no-ops: nothing is reapable until the platform has been up for
      // a full idle window (the first sweep after a restart re-baselines
      // lastActive to now) while sweeps run every 15 minutes, so it was gone
      // ~93 sweeps before the first candidate could exist. A budget counted
      // once per PROCESS is spent by the first app that legitimately qualifies,
      // leaving nothing for the app reaped months later on a signal that has
      // since broken — the case the guard was written for. Per app, per
      // candidate sweep, every deletion is preceded by exactly N logged
      // would-reap lines, forever.
      for (const name of reap) {
        const seen = (this.idleDryRuns.get(name) ?? 0) + 1;
        if (seen <= dryRunSweeps()) {
          this.idleDryRuns.set(name, seen);
          this.logger.info(
            `[dry run ${seen}/${dryRunSweeps()}] would reap idle app '${name}'`,
            'REAP'
          );
          // Also recorded durably: a log line nobody was tailing at 3am is not
          // the operator warning this guard is supposed to be.
          await tryLogActivity({
            action: 'idle-reap-dryrun',
            appName: name,
            userId: this.stateManager.getApp(name)?.userId,
            detail: `Idle beyond the reap window (dry run ${seen}/${dryRunSweeps()})`,
          });
          continue;
        }
        const app = this.stateManager.getApp(name);
        this.logger.info(`Reaping idle agent-created app '${name}'`, 'REAP');
        await tryLogActivity({
          action: 'idle-reap',
          appName: name,
          userId: app?.userId,
          detail: 'Idle beyond the reap window',
        });
        // The existing teardown, not a second one — it is the only path that
        // knows about routes, the database, secrets and deploy history.
        await this.teardownApp(name).catch((err) => {
          this.logger.warn(
            `Idle reap of '${name}' failed: ${err instanceof Error ? err.message : 'unknown'}`,
            'REAP'
          );
        });
        // Forget it, or a name reused later inherits this app's history —
        // including its spent dry-run budget, which would let a NEW app of the
        // same name be deleted with no warning at all.
        this.idleState.lastCpu.delete(name);
        this.idleState.lastActive.delete(name);
        this.idleDryRuns.delete(name);
      }
    } catch (err) {
      this.logger.debug(
        `Idle sweep failed: ${err instanceof Error ? err.message : 'unknown'}`,
        'REAP'
      );
    }
  }

  /**
   * Reap ephemerals whose lifetime has run out (Step 10).
   *
   * Runs on the idle sweep's timer rather than its own: both tear apps down,
   * and two timers racing to delete the same app is a needless hazard.
   *
   * Deliberately NOT subject to the idle reaper's liveness precondition. That
   * exists because idleness is INFERRED and a broken signal looks like a dead
   * fleet; an expiry is a recorded deadline the caller asked for, so there is
   * no inference to get wrong.
   */
  private async sweepExpiredEphemerals(): Promise<void> {
    if (!this.appConfigService) return;
    const now = Date.now();
    try {
      const expired = this.appConfigService
        .getAllConfigs()
        .filter((c) => c.ephemeral === true && isExpired({ expiresAt: c.expiresAt }, now));

      for (const config of expired) {
        const app = this.stateManager?.getApp(config.name);
        this.logger.info(`Reaping expired ephemeral app '${config.name}'`, 'REAP');
        await tryLogActivity({
          action: 'ephemeral-reap',
          appName: config.name,
          userId: app?.userId,
          detail: `Expired at ${config.expiresAt}`,
        });
        // A monorepo container is not a single app. Only the CONTAINER carries
        // the ephemeral flag (it is the app that was deployed; the children are
        // synthesized later by expandMonorepo), so tearing down just the
        // container would leave every child service running and routed, with
        // nothing left that any sweep could ever collect them by. removeGroup
        // is the existing group-aware path — children first, then the
        // container, then the container folder. The sibling sweeps sidestep
        // this by excluding containers outright; an expiry is a deadline the
        // caller asked for, so the group goes instead of nothing going.
        //
        // removeGroup takes no skipDatabaseBackup, so a group's children keep
        // their dump. That errs toward keeping data on the rarer path.
        // The group cascade only when the WHOLE group is this owner's.
        //
        // `group` is tenant-authored, and removeGroup destroys every app
        // carrying that tag. Without this check a tenant could name another
        // tenant's group in their own throwaway app's drop.yaml and have the
        // reaper tear down that group's children and databases. An automatic,
        // timer-driven destructive path must be gated at least as tightly as
        // the interactive one — DELETE /apps/:name checks ownership across
        // every entry it would destroy, and this had no check at all.
        const groupEntries =
          app?.isGroupContainer && app.group
            ? (this.stateManager?.getAllApps().filter(a => a.group === app.group) ?? [])
            : [];
        const wholeGroupIsOwnedByThisApp =
          groupEntries.length > 0 && groupEntries.every(a => a.userId === app?.userId);

        if (app?.isGroupContainer && app.group && !wholeGroupIsOwnedByThisApp) {
          this.logger.warn(
            `Ephemeral '${config.name}' is tagged group '${app.group}' whose members are not all ` +
              'its owner\'s; reaping only this app.',
            'REAP'
          );
        }

        const reap =
          app?.isGroupContainer && app.group && wholeGroupIsOwnedByThisApp
            ? this.removeGroup(app.group).then(() => undefined)
            : // skipDatabaseBackup: an ephemeral's data is throwaway by
              // construction, and dumping it on the way out would fill the box
              // with backups of scratch databases nobody will ever read.
              this.teardownApp(config.name, { skipDatabaseBackup: true });
        await reap.catch((err) => {
          this.logger.warn(
            `Ephemeral reap of '${config.name}' failed: ${err instanceof Error ? err.message : 'unknown'}`,
            'REAP'
          );
        });
        this.idleState.lastCpu.delete(config.name);
        this.idleState.lastActive.delete(config.name);
        this.idleDryRuns.delete(config.name);
      }
    } catch (err) {
      this.logger.debug(
        `Ephemeral sweep failed: ${err instanceof Error ? err.message : 'unknown'}`,
        'REAP'
      );
    }
  }

  private stopCrashLoopWatch(appName: string): void {
    const t = this.crashLoopWatchers.get(appName);
    if (t) {
      clearInterval(t);
      this.crashLoopWatchers.delete(appName);
    }
  }

  /** True if `p` exists on disk (best-effort; any access error → false). */
  private async pathExists(p: string): Promise<boolean> {
    try {
      await fs.access(p);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Constrain a static app's build-output subdir to a safe relative path.
   * The value is interpolated into nginx.conf (`root /app/<subdir>`) and can
   * originate from a user-supplied drop.yaml `build.output`, so absolute
   * paths, traversal, and anything that could smuggle nginx directives
   * (whitespace, `;`, `{`) must not pass. Invalid or root-ish values
   * collapse to '' — serve the app root, the pre-existing default.
   */
  private sanitizeOutputSubdir(subdir: string): string {
    const trimmed = subdir.replace(/^\.\/+/, '').replace(/\/+$/, '');
    if (!trimmed || trimmed === '.') return '';
    if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(trimmed)) return '';
    if (trimmed.split('/').some((seg) => seg === '..')) return '';
    return trimmed;
  }

  /**
   * Build the runtime-agnostic start specification for an app.  Called by both
   * handleStartApp (on first deploy) and handleUpdateApp (on hot-reload) so the
   * two paths can't drift apart.
   *
   * DB env vars are passed in by the caller: handleStartApp provisions the DB
   * first and passes the resulting vars; handleUpdateApp fetches the existing
   * vars for an already-provisioned DB.
   */
  private async buildStartSpec(
    appName: string,
    appPath: string,
    detection: DetectionResult,
    port: number,
    dataDir: string,
    dbEnvVars: Record<string, string>,
    redisEnvVars: Record<string, string> = {},
    buildOutputDir?: string
  ): Promise<AppStartSpec> {
    let script: string;
    let interpreter: string | undefined;
    let args: string[] | undefined;

    // Honor an explicit `start` command from drop.yaml as an override. The
    // manifest detector only reads the object form `start.command`, so a plain
    // `start: node dist/server.js` string (including the ones monorepo
    // expansion writes into each child's drop.yaml) was previously ignored,
    // leaving e.g. a TypeScript backend stuck on the `node index.js` default.
    const dropYamlCfg = await parseDropYaml(appPath);

    // DROP-130 Q1 — the fail-OPEN half of item 9, closed behind a flag.
    //
    // Every read of this result below is `dropYamlCfg.success ? … : undefined`,
    // which is correct field by field and wrong in aggregate: on a parse
    // failure the whole manifest is discarded silently, so `secrets:` reads as
    // "none declared", the preflight gate finds nothing missing, and the app
    // starts with none of the configuration its author wrote. A typo like
    // `JWT-SECRET` is enough. Refusing is the only sound response — the one
    // thing we cannot know after a failed parse is what was declared.
    //
    // Gated OFF by default: turning this on refuses to start any app already
    // carrying a malformed manifest, and that population is unknowable from
    // here. `warnParseFailure` (item 9) makes it knowable from the live log
    // first. See DropPlatformConfig.strictManifest.
    if (this.config.strictManifest && dropYamlCfg.exists && !dropYamlCfg.success) {
      throw new AppManifestInvalidError(appName, dropYamlCfg.error ?? 'unknown parse error');
    }

    await this.assertDependenciesCurrent(appName, appPath, detection.type);

    const startOverride = dropYamlCfg.success ? dropYamlCfg.config?.start : undefined;

    // Procfile `web:` is the next rung down: a user-provided, language-agnostic
    // start command (e.g. App B's Flask `python3 app.py`) that should win over
    // the detector's guessed framework default (e.g. a gunicorn invocation
    // against an app with no gunicorn dependency installed). Computed once so
    // both the go and generic branches below share the same precedence.
    const procfileWeb = await getProcfileWebCommand(appPath);

    if (detection.type === 'static' || detection.type === 'spa') {
      // Detection alone can't always name the build output dir: the manifest
      // detector wins detection for any app carrying a drop.yaml (confidence
      // 1.0) but only knows an explicit `build.output` — for a Vite/CRA app
      // typed `static` without one, serving the app root delivers the SOURCE
      // index.html (→ /src/main.tsx → octet-stream). Fall back to the dir the
      // build strategy reported: fresh from this build's payload, else the
      // value persisted after the last successful build (plain restarts).
      const outputSubdir = this.sanitizeOutputSubdir(
        detection.suggestedConfig?.outputDirectory ||
          buildOutputDir ||
          this.appConfigService?.getConfig(appName)?.outputDirectory ||
          ''
      );
      if (this.config.isolation === 'docker') {
        const nginxConf = buildNginxConf(port, outputSubdir);
        const nginxConfPath = path.join(dataDir, 'nginx.conf');
        await fs.writeFile(nginxConfPath, nginxConf, 'utf-8');
        this.logger.info(`Wrote nginx.conf for ${appName} → port ${port}`, 'STATIC');

        // Tier B: nginx runs unprivileged (uid 101, zero caps), so the full
        // config is passed via -c from the bind-mounted data dir instead of
        // being copied into root-owned /etc/nginx.
        //
        // The path in the COMMAND is the in-container one, which since Tier B
        // M-3 is no longer the host path: the data dir mounts at
        // CONTAINER_DATA_DIR, so `nginx -c <hostPath>/nginx.conf` would name a
        // file that does not exist inside the container and every static app
        // would fail to start. `nginxConfPath` above stays a host path because
        // that is where DROP writes the file; only the argument nginx receives
        // is translated.
        script = '/bin/sh';
        interpreter = 'none';
        args = [
          '-c',
          `nginx -c ${CONTAINER_DATA_DIR}/nginx.conf -g 'daemon off;'`,
        ];
      } else {
        const serveDir = path.join(appPath, outputSubdir || '.');
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fsSync = require('fs');
        const distPath = path.join(__dirname, '..', '..', 'dist', 'core', 'static-server.js');
        const localPath = path.join(__dirname, 'static-server.js');
        script = fsSync.existsSync(localPath)
          ? localPath
          : fsSync.existsSync(distPath)
          ? distPath
          : localPath;
        args = [serveDir, '-s'];
      }
    } else if (detection.type === 'go') {
      // Precedence: drop.yaml `start` (explicit override) → Procfile `web:` →
      // detector-suggested command → the built binary default.
      const startCommand =
        startOverride || procfileWeb || detection.suggestedConfig?.startCommand || `./${appName}`;
      if (this.config.isolation === 'docker') {
        // Docker execs the container Cmd array directly, with no shell — so a
        // multi-token command or an env ref (e.g. $PORT) must go through
        // /bin/sh -c to split args and expand vars.
        script = '/bin/sh';
        interpreter = 'none';
        args = ['-c', startCommand];
      } else {
        script = startCommand;
        interpreter = 'none';
      }
    } else {
      // Precedence: drop.yaml `start` (explicit override, DROP's own manifest,
      // sits above everything else) → Procfile `web:` (a user-provided,
      // language-agnostic start command) → the detector's framework-guessed
      // command → the generic default. This is why a Flask app's Procfile
      // `python3 app.py` wins over the python detector's gunicorn default —
      // the gunicorn command is never reached, so a missing gunicorn
      // dependency can't break the start.
      const startCommand =
        startOverride || procfileWeb || detection.suggestedConfig?.startCommand || 'node index.js';
      // Python deps are installed into an in-app-dir virtualenv (.venv) by
      // PythonBuildStrategy so they survive into the fresh runtime; put its
      // bin dir first on PATH so `gunicorn`/`uvicorn`/`python` resolve to the
      // installed packages. The venv is always written to the real (host)
      // appPath by the build step — check for it there regardless of run
      // mode — but embed whichever base dir the command will actually run
      // against: the container's /app mount under docker, or appPath itself
      // under PM2 (no remapping on the host).
      const isPython = ['python', 'django', 'flask', 'fastapi'].includes(detection.type);
      const venvPrefixFor = async (baseDir: string): Promise<string> =>
        isPython && (await this.pathExists(path.join(appPath, '.venv')))
          ? `export PATH="${baseDir}/.venv/bin:$PATH"; `
          : '';

      if (this.config.isolation === 'docker') {
        // Docker execs the Cmd array directly with NO shell, so a multi-token
        // start command — the python detector's `gunicorn --bind 0.0.0.0:$PORT
        // app:app`/`uvicorn ... --port $PORT`, or `node dist/server.js` — would
        // be treated as one bogus executable name and $PORT would never expand.
        // Run it through /bin/sh -c. `exec` replaces the shell with the app
        // process so the container's PID 1 is the real app (correct signal
        // handling / metrics / crash-restart).
        const venvPrefix = await venvPrefixFor('/app');
        script = '/bin/sh';
        interpreter = 'none';
        args = ['-c', `${venvPrefix}exec ${startCommand}`];
      } else {
        // PM2 fork mode: previously this branch passed the raw, possibly
        // multi-token startCommand as a bare `script` (with any leading
        // `node ` stripped) and no args/interpreter — PM2 treated it as a
        // single executable name, so a multi-token command (gunicorn/uvicorn
        // invocations, `python app.py --flag`) failed with ENOENT and $PORT
        // (only present in the child env) never expanded. Mirror the docker
        // branch's shape: run through /bin/sh -c so the command is split and
        // $PORT expands, and `exec` so the shell is replaced by the app
        // process — PM2 then monitors the real app's PID (correct
        // metrics/restart/memory-cap). Node gets no venv prefix (isPython is
        // false for it), so its command stays prefix-free:
        // `/bin/sh -c 'exec node …'`.
        const venvPrefix = await venvPrefixFor(appPath);
        script = '/bin/sh';
        interpreter = 'none';
        args = ['-c', `${venvPrefix}exec ${startCommand}`];
      }
    }

    const depEnvVars = await this.resolveDependencies(appPath, appName);

    // Secret preflight — generation (PRD-051). Auto-fill any declared
    // `generate` secret that isn't set yet, BEFORE reading the secret env below
    // so the generated value is injected. Names (never values) are logged.
    if (this.config.enableSecretPreflight && this.secretManager) {
      const declaredSecrets = dropYamlCfg.success ? dropYamlCfg.config?.secrets : undefined;
      if (declaredSecrets) {
        // "Already provided" for generation = secrets set to a NON-EMPTY value.
        // Presence alone (list()) is not enough: a `generate` secret that exists
        // with an empty-string value must be (re)generated, never accepted — it
        // would otherwise boot the app with an empty signing/session key.
        const setSecrets = this.secretManager.hasSecrets(appName)
          ? this.secretManager.getAll(appName)
          : {};
        const nonEmptyKeys = Object.entries(setSecrets)
          .filter(([, value]) => value.length > 0)
          .map(([key]) => key);
        const { toGenerate } = planSecretPreflight(declaredSecrets, nonEmptyKeys);
        for (const decl of toGenerate) {
          await this.secretManager.set(appName, decl.name, generateSecretValue(decl.generate));
        }
        if (toGenerate.length > 0) {
          this.logger.info(
            `Generated ${toGenerate.length} declared secret(s): ${toGenerate.map(d => d.name).join(', ')}`,
            'SECURITY'
          );
        }
      }
    }

    let secretEnvVars: Record<string, string> = {};
    if (this.secretManager && this.secretManager.hasSecrets(appName)) {
      secretEnvVars = this.secretManager.getAll(appName);
      this.logger.info(`Injecting ${Object.keys(secretEnvVars).length} secret(s)`, 'SECURITY');
    }

    const healthCheckPath = dropYamlCfg.success ? dropYamlCfg.config?.healthCheck : undefined;

    const { outFile, errorFile } = await this.getAppLogPaths(appName);

    // In docker mode, pass the Postgres socket dir so ContainerManager can
    // bind-mount it; containers connect via unix socket instead of TCP.
    // DROP-072 follow-up (security review item 2): gated on the app actually
    // HAVING a database (dbEnvVars carries a DATABASE_URL), not merely on
    // isolation mode — without this, every docker container (a static site,
    // a Go binary, anything with no DB at all) got a direct bind-mounted
    // channel to the bundled Postgres and could attempt to authenticate as
    // any role, the same least-privilege gap this ticket set out to close,
    // one layer up. This also makes the runtimeSpecFingerprint (below,
    // recordDeploySignature/decideOneAppOnBoot) correctly diverge per-app:
    // non-DB docker apps stop being force-redeployed by a socket-dir change.
    const pgSocketDir =
      this.config.isolation === 'docker' && dbEnvVars['DATABASE_URL']
        ? (this.postgresServer?.getSocketDir() ?? undefined)
        : undefined;

    // Optional per-app resource caps. Only set when an operator has configured
    // them (> 0), so we never silently kill an existing PM2 app or override
    // docker's own 256 MB / 0.5-core container defaults. When set, PM2 honors
    // `memory` (via max_memory_restart); docker honors both `memory` and `cpus`.
    const memory =
      this.config.maxMemoryMbPerApp > 0 ? `${this.config.maxMemoryMbPerApp}M` : undefined;
    const cpus = this.config.maxCpusPerApp > 0 ? this.config.maxCpusPerApp : undefined;
    const limits = memory !== undefined || cpus !== undefined ? { memory, cpus } : undefined;

    // The DROP control-plane API is reachable from docker-isolated containers
    // via the `drop-host` ExtraHosts alias (ContainerManager); non-isolated
    // (PM2) apps share the host's loopback directly. Placed after
    // ...secretEnvVars below so it is platform-authoritative — a tenant
    // secret must not be able to redirect the destination of an admin
    // Bearer credential.
    const dropApiUrl =
      this.config.isolation === 'docker'
        ? `http://${HOST_ALIAS}:${this.config.apiPort}`
        : `http://127.0.0.1:${this.config.apiPort}`;

    // Admin-conferred capability grant (PR2): apps with a non-empty
    // grantedApiScopes get a fresh, scope-only (role: 'none') provisioning
    // key minted and rotated on every start. Ungranted apps get no
    // DROP_API_KEY at all. Minting is best-effort: if auth isn't initialized
    // (e.g. DROP_DISABLE_AUTH), skip rather than fail the deploy.
    const grantedScopes = grantedScopesOf(this.appConfigService?.getConfig(appName));
    // M1 review item 8 (round-2 diff pass): delete the previous key
    // UNCONDITIONALLY, before the grant check — not just when re-minting.
    // Revoking a capability (PUT .../capabilities with an empty scope list)
    // must actually invalidate the old key; with the delete nested inside
    // `if (grantedScopes.length > 0)` a revocation to `[]` never reached this
    // branch at all, so the previous key stayed valid indefinitely — and the
    // app is skip-eligible on top of that (grantedApiScopesCount is now 0).
    try {
      // A revocation that failed earlier is made good once this removal is saved.
      if (await deleteApiKeysByName(appProvisionKeyName(appName))) owedKeyRevocations.delete(appName);
    } catch (err) {
      this.logger.warn(`Could not delete previous provisioning key for ${appName}`, 'SECURITY', err);
    }
    let dropApiKey: string | undefined;
    if (grantedScopes.length > 0) {
      try {
        const { key } = await createApiKey(appProvisionKeyName(appName), 'none', undefined, grantedScopes);
        // A narrowing may have been written while the key was being minted: it must not keep it.
        const current = grantedScopesOf(this.appConfigService?.getConfig(appName));
        if (grantedScopes.every((scope) => current.includes(scope))) dropApiKey = key;
        else await this.revokeProvisionKey(appName);
      } catch (err) {
        this.logger.warn(`Could not mint provisioning key for ${appName}`, 'SECURITY', err);
      }
    }

    // Object storage (#301): attach-only, so this is read back here rather
    // than threaded through both start paths like the database/Redis vars.
    const storageEnvVars = await this.objectStorageEnvVars(appName);

    // Everything that is NOT tenant-authored free text: the app's own secrets
    // plus every value DROP derives for it. Assembled as one object so the
    // `depends_on` filter below has something concrete to compare against.
    const platformEnv: Record<string, string> = {
      ...secretEnvVars,
      NODE_ENV: 'production',
      PORT: port.toString(),
      DROP_DATA_DIR: dataDir,
      DROP_API_URL: dropApiUrl,
      ...(dropApiKey ? { DROP_API_KEY: dropApiKey } : {}),
      ...dbEnvVars,
      ...redisEnvVars,
      ...storageEnvVars,
    };

    // DROP-150 / B1: resolved `depends_on` URLs used to be spread LAST, so
    // whatever name a manifest chose silently won. A reserved-NAME list cannot
    // make that safe, because the hijackable set includes every owner-set
    // secret and those names are unbounded: on the deploy_from_git path (where
    // the manifest author is not the app owner) `depends_on: [{name: <any
    // registered app>, env: SESSION_SECRET}]` replaced the owner's encrypted
    // secret with a fully predictable `http://<dep>` URL.
    //
    // So refuse POSITIONALLY instead — a dependency may fill a gap, never
    // overwrite something already assembled. That is complete by construction:
    // a provisioner variable added later (REDIS_DB, a future DB_SSLMODE) is
    // covered the day it appears, with no list to keep in sync.
    //
    // This also keeps the required-secret gate below honest. `providedKeys` is
    // read from the MERGED env, so a dependency overwriting a declared secret
    // used to satisfy the preflight with an attacker-chosen value — the app
    // booted with a known signing key instead of parking in `needs-config`.
    //
    // Skip-and-warn, never throw: one collision must not fail a deploy that is
    // otherwise valid.
    const safeDepEnvVars: Record<string, string> = {};
    for (const [key, value] of Object.entries(depEnvVars)) {
      if (key in platformEnv) {
        this.logger.warn(
          `${appName}: depends_on claims '${key}', which DROP already sets for this app — ` +
            `refusing to override it`,
          'DEPS'
        );
        continue;
      }
      safeDepEnvVars[key] = value;
    }

    // Static/SPA apps get the dependency URLs written into a browser-served
    // config file. It gets the FILTERED set, so what the browser reads matches
    // what the app actually runs with.
    if (
      (detection.type === 'static' || detection.type === 'spa') &&
      Object.keys(safeDepEnvVars).length > 0
    ) {
      await this.generateStaticConfig(appPath, safeDepEnvVars);
    }

    const env: Record<string, string> = {
      // drop.yaml `env` (tenant config) is the base layer — now injected at
      // START as well as build, so `env:` is honored end-to-end. Placed
      // FIRST so secrets and every platform-authoritative var (PORT,
      // DROP_DATA_DIR, DROP_API_URL/KEY, DATABASE_URL) still override it and
      // a tenant cannot hijack them. `build_env` is intentionally NOT
      // injected here — it is build-only by design.
      //
      // `dropYaml.env` is deliberately outside `platformEnv`, so a dependency
      // still overrides it — that precedence predates this change and is the
      // point of `depends_on` (a build must see the current dependency URL,
      // not a stale default baked into `env:`).
      ...this.coerceEnvRecord(dropYamlCfg.success ? dropYamlCfg.config?.env : undefined),
      ...platformEnv,
      ...safeDepEnvVars,
    };

    // Secret preflight — gate (PRD-051). A declared-required secret that is
    // neither auto-generated above nor present (non-empty) in the assembled
    // env — after set secrets, drop.yaml `env`, and every platform-injected
    // var (DATABASE_URL, REDIS_URL, depends_on URLs, ...) — parks the app in
    // `needs-config`. Throwing here (caught by the start/restart path) prevents
    // the process from ever starting, so a missing secret becomes an actionable
    // state instead of a runtime crash-loop.
    if (this.config.enableSecretPreflight) {
      const declaredSecrets = dropYamlCfg.success ? dropYamlCfg.config?.secrets : undefined;
      const providedKeys = Object.entries(env)
        .filter(([, value]) => value.length > 0)
        .map(([key]) => key);
      const { missing } = planSecretPreflight(declaredSecrets, providedKeys);
      if (missing.length > 0) {
        throw new AppNeedsConfigError(appName, missing.map(m => m.name));
      }
    }

    return {
      name: appName,
      // The app's LIVE instance (#298): slot a is the bare name, i.e. today's
      // behaviour; after a cutover to slot b, a restart must restart slot b.
      // A cutover overrides this with the idle slot.
      instance: this.runtime ? instanceName(appName, this.runtime.getLiveInstance(appName)) : undefined,
      script,
      interpreter,
      args,
      cwd: appPath,
      port,
      outFile,
      errorFile,
      appType: detection.type,
      healthCheckPath,
      pgSocketDir,
      limits,
      env,
    };
  }

  /**
   * Record where this deploy's runtime output begins, immediately before the
   * process starts.
   *
   * The one part of deploy-detail capture that cannot be a bus subscriber: it
   * reads file sizes that `runtime.start()` is about to change, so it has to
   * run inline, at every start site. Runtime logs are per-app and per-DAY, so
   * the path alone cannot identify one deploy's output — the offset is what
   * separates this deploy's lines from the previous one's.
   *
   * Best-effort and never throws: this is observability, and it sits directly
   * in front of the start it must not be able to break.
   */
  private async noteRuntimeLogStart(appName: string): Promise<void> {
    try {
      const { outFile, errorFile } = await this.getAppLogPaths(appName);
      const sizeOf = async (file: string): Promise<number> => {
        try {
          return (await fs.stat(file)).size;
        } catch {
          // Not created yet — this deploy's output starts at byte 0.
          return 0;
        }
      };
      const [outStartOffset, errStartOffset] = await Promise.all([
        sizeOf(outFile),
        sizeOf(errorFile),
      ]);
      getDeployDetailStore().noteRuntimeLog(appName, {
        outFile,
        errFile: errorFile,
        outStartOffset,
        errStartOffset,
      });
    } catch {
      // Store not initialised (isolated tests), or the log dir is unreadable.
      // A missing offset costs a log tail, never a deploy.
    }
  }

  /**
   * Record where this deploy's runtime output ENDS. Mirror of
   * noteRuntimeLogStart, called on the failure path — the only path that
   * produces a retained record. Best-effort; a missing end just means the
   * copy falls back to its byte cap.
   */
  private async noteRuntimeLogEnd(appName: string): Promise<void> {
    try {
      const { outFile, errorFile } = await this.getAppLogPaths(appName);
      const sizeOf = async (file: string): Promise<number> => {
        try {
          return (await fs.stat(file)).size;
        } catch {
          return 0;
        }
      };
      const [outEndOffset, errEndOffset] = await Promise.all([
        sizeOf(outFile),
        sizeOf(errorFile),
      ]);
      getDeployDetailStore().noteRuntimeLogEnd(appName, { outEndOffset, errEndOffset });
    } catch {
      // Store not initialised, or the log dir is unreadable.
    }
  }

  private async getAppLogPaths(appName: string): Promise<{ outFile: string; errorFile: string; logDir: string }> {
    const logDir = path.join(this.config.dropRoot, 'data', 'logs', 'webapps', appName);

    // Ensure log directory exists
    try {
      await fs.mkdir(logDir, { recursive: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        this.logger.warn(`Failed to create log directory for ${appName}`, 'LOGS', error);
      }
    }

    // Format: appName-YYYY-MM-DD-out.log
    const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
    const outFile = path.join(logDir, `${appName}-${today}-out.log`);
    const errorFile = path.join(logDir, `${appName}-${today}-err.log`);

    return { outFile, errorFile, logDir };
  }

  /**
   * Ensure a persistent data directory exists for an app.
   * This directory survives app upgrades (source code replacements).
   * Returns the absolute path to the app's data directory.
   */
  private async ensureAppDataDirectory(appName: string): Promise<string> {
    const dataDir = path.join(this.config.dropRoot, 'data', 'appdata', appName);

    try {
      await fs.mkdir(dataDir, { recursive: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        this.logger.warn(`Failed to create data directory for ${appName}`, 'DATA', error);
      }
    }

    // Create common subdirectories that apps often need
    const commonSubdirs = ['uploads', 'logs', 'cache'];
    for (const subdir of commonSubdirs) {
      try {
        await fs.mkdir(path.join(dataDir, subdir), { recursive: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          this.logger.debug(`Failed to create ${subdir} subdirectory for ${appName}`, 'DATA');
        }
      }
    }

    // In docker isolation mode the container runs as a non-root user (e.g. UID
    // 1000 'node' in node:22-slim).  Make the data dir world-writable so the
    // container user can write to it without a chown step.  This is acceptable
    // because the dir is only bind-mounted into this app's own container; Tier B
    // will tighten this with explicit UID alignment.
    if (this.config.isolation === 'docker') {
      try {
        await fs.chmod(dataDir, 0o777);
        for (const subdir of commonSubdirs) {
          await fs.chmod(path.join(dataDir, subdir), 0o777).catch(() => {});
        }
      } catch {
        this.logger.warn(`Could not chmod data directory for ${appName}`, 'DATA');
      }
    }

    return dataDir;
  }

  /**
   * Allocate a port for an app
   * If the app already has a port in config/state and it's available, reuse it
   * Otherwise allocate a new port from the configured range
   */
  /**
   * Honour a `port:` declared in the app's own drop.yaml, as a PREFERENCE.
   *
   * The field has always been accepted and validated by the parser and then
   * silently ignored — it never reached this allocator, so an operator who
   * declared one got an arbitrary port anyway. That matters wherever something
   * outside DROP hardcodes the port (the apex Caddy host file being the case
   * that prompted this): a remembered port is stable in practice, but a
   * declared one is stable by construction.
   *
   * Deliberately a preference, not a claim. drop.yaml is tenant-authored, and
   * on the deploy_from_git path it is attacker-authored, so a hard claim would
   * let a tenant contend for the control plane's own port or evict another
   * app. Anything unavailable or out of bounds falls through to normal
   * allocation with a warning rather than failing the deploy.
   */
  private preferredPortFor(appName: string, declared: number | undefined): number | undefined {
    if (!declared) return undefined;

    // The control plane's own port is never available, whatever the range says.
    if (declared === this.config.apiPort) {
      this.logger.warn(
        `Ignoring declared port ${declared} for ${appName}: it is the DROP API port`,
        'PORT'
      );
      return undefined;
    }
    if (declared < this.config.portRangeStart || declared > this.config.portRangeEnd) {
      this.logger.warn(
        `Ignoring declared port ${declared} for ${appName}: outside the configured range ` +
          `${this.config.portRangeStart}-${this.config.portRangeEnd}`,
        'PORT'
      );
      return undefined;
    }
    const owner = this.usedPorts.get(declared);
    if (owner && owner !== appName) {
      this.logger.warn(
        `Ignoring declared port ${declared} for ${appName}: already used by ${owner}`,
        'PORT'
      );
      return undefined;
    }
    return declared;
  }

  private allocatePort(appName?: string, declaredPort?: number): number {
    // A port the app declared in its own drop.yaml wins over a previously
    // auto-allocated one — otherwise adding `port:` to an existing app would
    // never take effect, since the persisted port below always matched first.
    // Passed in rather than read from AppConfig: the declaration must apply on
    // the SAME deploy that introduces it, and updateConfig silently no-ops
    // before an app's config exists, so a persist-then-read round trip would
    // lag by one deploy and do nothing at all on the first.
    if (appName) {
      const preferred = this.preferredPortFor(appName, declaredPort);
      if (preferred !== undefined) {
        this.logger.debug(`Using declared port ${preferred} for ${appName}`, 'PORT');
        this.usedPorts.set(preferred, appName);
        return preferred;
      }
    }

    // Check if app already has a port assigned in config file (source of truth)
    if (appName && this.appConfigService) {
      const config = this.appConfigService.getConfig(appName);
      if (config?.port) {
        const portOwner = this.usedPorts.get(config.port);
        // Allow reuse if port is free OR owned by the same app
        if (!portOwner || portOwner === appName) {
          this.logger.debug(`Reusing port ${config.port} for ${appName} (from config)`, 'PORT');
          this.usedPorts.set(config.port, appName);
          return config.port;
        }
        this.logger.debug(`Port ${config.port} for ${appName} is used by ${portOwner}, allocating new`, 'PORT');
      }
    }

    // Fallback: check state manager
    if (appName && this.stateManager) {
      const appState = this.stateManager.getApp(appName);
      if (appState?.port) {
        const portOwner = this.usedPorts.get(appState.port);
        // Allow reuse if port is free OR owned by the same app
        if (!portOwner || portOwner === appName) {
          this.logger.debug(`Reusing port ${appState.port} for ${appName} (from state)`, 'PORT');
          this.usedPorts.set(appState.port, appName);
          return appState.port;
        }
        this.logger.debug(`Port ${appState.port} for ${appName} is used by ${portOwner}, allocating new`, 'PORT');
      }
    }

    // Allocate a new port: scan the full configured range for the first free
    // slot so interior gaps freed by app:deleted are reused, rather than a
    // monotonic cursor that only ever moves forward. Synchronous — no await
    // between the scan and the claim — so two concurrent callers can't race
    // onto the same port (see docs/plans/2026-07-07-p2-5-disk-and-port-guards.md).
    for (let p = this.config.portRangeStart; p <= this.config.portRangeEnd; p++) {
      if (!this.usedPorts.has(p)) {
        this.usedPorts.set(p, appName ?? '__anonymous__');
        return p;
      }
    }

    throw new Error('No available ports in configured range');
  }

  releasePort(port: number): void {
    this.usedPorts.delete(port);
  }

  /**
   * Load used ports from config files, state manager, and PM2 processes
   * This ensures we don't allocate ports that are already in use
   * Priority: Config files (source of truth) > PM2 running processes > State manager
   */
  private async loadUsedPorts(): Promise<void> {
    const portSources: Map<number, string> = new Map();

    // 1. Load from app config files (source of truth for port assignments)
    if (this.appConfigService) {
      for (const config of this.appConfigService.getAllConfigs()) {
        if (config.port) {
          portSources.set(config.port, config.name);
          this.logger.debug(`Port ${config.port} assigned to ${config.name} (from config)`, 'PORT');
        }
      }
    }

    // 2. Load from state manager (fallback for apps not yet in config)
    if (this.stateManager) {
      for (const app of this.stateManager.getAllApps()) {
        if (app.port && !portSources.has(app.port)) {
          portSources.set(app.port, app.name);
          this.logger.debug(`Port ${app.port} assigned to ${app.name} (from state)`, 'PORT');
        }
      }
    }

    // 3. Load from PM2 (actually running processes)
    //    These take precedence as they represent the current runtime state
    if (this.runtime) {
      try {
        const processes = await this.runtime.getAllStatus();
        for (const proc of processes) {
          if (proc.port && proc.status === 'running') {
            portSources.set(proc.port, proc.name);
            this.logger.debug(`Port ${proc.port} in use by ${proc.name} (from PM2)`, 'PORT');
          }
        }
      } catch (error) {
        this.logger.warn('Failed to load used ports from PM2', 'PORT', error);
      }
    }

    // Add all ports to usedPorts with their owning app name
    for (const [port, appName] of portSources.entries()) {
      this.usedPorts.set(port, appName);
    }

    this.logger.info(`Loaded ${this.usedPorts.size} used ports from running apps and state`, 'PORT');
  }

  /** @deprecated Use this.logger instead */
  private log(level: 'debug' | 'info' | 'warn' | 'error', message: string, error?: unknown): void {
    this.logger.log(level, message, undefined, error);
  }

  /**
   * Start certificate expiry monitoring
   * Checks every 24 hours for expiring certificates
   */
  private startCertificateMonitoring(): void {
    this.logger.info('Starting certificate expiry monitoring (24h interval)', 'CERTS');

    // Run an initial check
    this.checkCertificateExpiry().catch(err => {
      this.logger.warn('Initial certificate check failed', 'CERTS', err);
    });

    // Schedule periodic checks. unref() so this background timer never keeps
    // the process (or a Jest worker) alive on its own.
    this.certExpiryTimer = setInterval(() => {
      this.checkCertificateExpiry().catch(err => {
        this.logger.warn('Certificate expiry check failed', 'CERTS', err);
      });
    }, this.CERT_CHECK_INTERVAL_MS);
    this.certExpiryTimer.unref?.();
  }

  /**
   * Check for expiring certificates and log warnings
   */
  private async checkCertificateExpiry(): Promise<void> {
    if (!this.caddyServer || this.caddyServer.getStatus() !== 'running') {
      return;
    }

    try {
      const expiringCerts = await this.caddyServer.getExpiringCertificates(7);

      if (expiringCerts.length > 0) {
        this.logger.warn(`${expiringCerts.length} certificate(s) expiring within 7 days:`, 'CERTS');
        for (const cert of expiringCerts) {
          const message = cert.daysUntilExpiry <= 0
            ? `  - ${cert.domain}: EXPIRED`
            : `  - ${cert.domain}: expires in ${cert.daysUntilExpiry} days`;
          this.logger.warn(message, 'CERTS');
        }

        // Publish event for monitoring integrations
        this.eventBus.publish('platform:warning' as never, {
          type: 'certificate_expiry',
          certificates: expiringCerts.map(c => ({
            domain: c.domain,
            daysUntilExpiry: c.daysUntilExpiry,
            status: c.status,
          })),
        } as never);
      } else {
        this.logger.debug('All certificates are healthy', 'CERTS');
      }
    } catch (err) {
      this.logger.log('debug', 'Could not check certificate expiry', 'CERTS', err);
    }
  }

  /**
   * Validate domain configuration for HTTPS
   * Called before starting services when HTTPS is enabled
   */
  private async validateDomainConfig(): Promise<void> {
    const domainSuffix = this.config.domainSuffix;

    if (!domainSuffix) {
      return;
    }

    // Skip validation for localhost (HTTPS will be disabled anyway)
    if (isLocalhostDomain(domainSuffix)) {
      this.logger.info('Localhost domain - HTTPS will use self-signed certificates or be disabled', 'HTTPS');
      return;
    }

    // Validate domain format
    if (!validateDomainFormat(domainSuffix)) {
      throw new Error(`Invalid domain format: ${domainSuffix}`);
    }

    this.logger.info(`Validating domain: ${domainSuffix}`, 'HTTPS');

    // Perform full domain validation
    const validation = await validateDomain(domainSuffix);

    // Log errors (blocking)
    for (const error of validation.errors) {
      this.logger.error(error, 'HTTPS');
      throw new Error(error);
    }

    // Log warnings (non-blocking)
    for (const warning of validation.warnings) {
      this.logger.warn(warning, 'HTTPS');
    }

    // Log HTTPS configuration
    this.logger.info(`HTTPS enabled for *.${domainSuffix}`, 'HTTPS');

    if (this.config.acmeEmail) {
      this.logger.info(`ACME email: ${this.config.acmeEmail}`, 'HTTPS');
    } else {
      this.logger.warn('No ACME email configured - certificate notifications will not be sent', 'HTTPS');
    }

    if (this.config.acmeStaging) {
      this.logger.info('Using ACME staging environment (Let\'s Encrypt testing)', 'HTTPS');
    }

    if (this.config.wildcardCert) {
      if (!this.config.dnsProvider) {
        this.logger.warn('Wildcard certificate requested but no DNS provider configured', 'HTTPS');
        this.logger.warn('Wildcard certificates require DNS-01 challenge via --dns-provider', 'HTTPS');
      } else {
        this.logger.info(`Wildcard certificate using ${this.config.dnsProvider} DNS challenge`, 'HTTPS');
      }
    }
  }

  // Public accessors
  getEventBus(): EventBus {
    return this.eventBus;
  }

  getConfig(): PlatformConfig {
    return { ...this.config };
  }

  getWatcher(): WatcherService | null {
    return this.watcher;
  }

  getDetector(): DetectorService | null {
    return this.detector;
  }

  getBuilder(): BuilderService | null {
    return this.builder;
  }

  getRuntime(): AppRuntime | null {
    return this.runtime;
  }

  /** @deprecated Use getRuntime() — kept for callers from the PM2-only era */
  getProcessManager(): AppRuntime | null {
    return this.runtime;
  }

  /**
   * Generate a fresh admin API key for local CLI use and write it to
   * data/drop-svc/local.key (mode 0600) so CLI commands can authenticate
   * without requiring the user to set DROP_API_KEY manually.
   * Called once per platform startup when auth is enabled.
   */
  private async writeLocalCliKey(): Promise<void> {
    try {
      const keyPath = path.join(this.config.dropRoot, 'data', 'drop-svc', 'local.key');
      await deleteApiKeysByName('cli-local');
      const { key } = await createApiKey('cli-local', 'admin');
      await fs.writeFile(keyPath, key, { encoding: 'utf-8', mode: 0o600 });
      this.logger.info('Local CLI auth key written', 'API');
    } catch (err) {
      this.logger.warn(
        `Could not write local CLI key: ${err instanceof Error ? err.message : String(err)}`,
        'API'
      );
    }
  }

  getRouter(): RouterService | null {
    return this.router;
  }

  getStateManager(): AppStateManager | null {
    return this.stateManager;
  }

  getAppConfigService(): AppConfigService | null {
    return this.appConfigService;
  }

  getPostgresServer(): PostgresServer | null {
    return this.postgresServer;
  }

  getDatabaseProvisioner(): DatabaseProvisioner | null {
    return this.dbProvisioner;
  }

  getCaddyServer(): CaddyServer | null {
    return this.caddyServer;
  }

  isActive(): boolean {
    return this.isRunning;
  }
}

// Factory function
export function createPlatform(config?: Partial<PlatformConfig>): DropPlatform {
  return new DropPlatform(config);
}
