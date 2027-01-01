/**
 * THE answer to "is this app refused, and why?".
 *
 * A suspension is a record keyed by one app NAME (`SuspensionStore`), but what
 * it must stop is wider than that name: a monorepo container's children serve
 * on the container's hostname, and a renamed service must not be a way out of
 * a child's suspension. So every reader (the start choke point, the update and
 * redeploy gates, the upload and git paths, the DTO, the MCP status tools, the
 * prober) asks THIS module and never the store's name-keyed `refusalFor`; a
 * test pins that, and pins who may import the store at all.
 *
 * Rules, in order (the first that applies answers):
 *  1. the app's OWN record; then `config-unreadable`, when a config file that
 *     could not be loaded names it (the name compared ignoring case); then the
 *     store's own state (`store-unreadable` and `not-loaded` refuse every app);
 *  2. its CONTAINER's record: the container is the app named by the config
 *     `groupContainer` stamp, or any state app marked `isGroupContainer` whose
 *     group equals the app's group. A stamp counts while its container is
 *     CURRENT: in state with `isGroupContainer` for that group, or absent from
 *     state altogether (a folder-dropped container never has an entry). A state
 *     entry that is NOT a container makes the stamp stale, and it is ignored;
 *  3. if the app IS a container (current, or folder-dropped with stamped
 *     children), a record held by ANY member of its group ("group frozen").
 *
 * A group that is undefined never matches anything. Group names are compared
 * by what is being asked. GATING (refuse more) compares exactly only when
 * `expandMonorepo` persisted `groupTrusted === true` on the container's state
 * entry; an untrusted or legacy (no field) container compares ignoring case.
 * Something DESTRUCTIVE (`childrenOf`, and everything built on it: the fan-out,
 * the enforcement pass) ALWAYS compares exactly, whatever the trust, and a child
 * with a current `groupContainer` stamp belongs only to its stamp. So a doubt
 * never widens a take-down, and `ezsign` and `EzSign` never cross. For gating,
 * a child that matches a trusted container exactly belongs to it alone.
 *
 * `via` names the other app whose record is the cause. Only a `record` reason
 * ever has one (an expansion also names the app behind a `config-unreadable`).
 *
 * A `config-unreadable` app is held like a recorded one (`holdsApp`): its
 * instances are taken down, its route withheld, its host kept from others. It
 * holds that app only, not its group or a container's children: their own
 * configs, and so their own rules, are sound.
 *
 * The state and config services default to the platform singletons (a missing
 * one answers from the app's own record alone) and are overridden only in tests.
 */

import { getSuspensionStore } from '../managers/suspension';
import type { SuspensionStore, SuspensionRefusal } from '../managers/suspension';
import type { AppSuspendedReason } from '../api/platform-ops';
import { getStateManager } from '../managers/app/state-manager';
import type { AppStateManager } from '../managers/app/state-manager';
import { getAppConfigServiceOrNull } from '../managers/app/app-config';
import type { AppConfigService } from '../managers/app/app-config';
import { AppSuspendedError } from '../api/platform-ops';
import { isPlatformServiceName } from '../managers/runtime/platform-containers';

/** Why an app is refused: the reason, and the OTHER app whose record it is, if any. */
export interface SuspensionVerdict {
  reason: AppSuspendedReason;
  via?: string;
}

/**
 * Whether the refusal is about THIS app, which is then taken down and not served,
 * rather than about the suspension store being unable to answer (which only
 * refuses starts).
 */
export function holdsApp(reason: AppSuspendedReason | undefined): boolean {
  return reason === 'record' || reason === 'config-unreadable';
}

/**
 * Why a start was cut short, which decides the status text and what to do with
 * an instance that is still live (see the platform's settleRefusedStart).
 * `stopped` is the user-stop cause the closer is shaped for.
 */
export type StartRefusalCause =
  | { kind: 'suspended'; reason: AppSuspendedReason; via?: string }
  | { kind: 'stopped'; error?: string };

/**
 * Thrown by a gate that refuses a start, carrying the cause the closer settles by.
 * `replaced` says the swap had already happened when the refusal came (a cutover
 * that moved traffic and was refused afterwards), so a caller must treat the new
 * version as applied. (Named `refusal`, not `cause`: that would shadow Error.cause.)
 */
export class StartRefused extends Error {
  constructor(
    readonly appName: string,
    readonly refusal: StartRefusalCause,
    readonly replaced: boolean = false
  ) {
    super(
      refusal.kind === 'stopped'
        ? `Application '${appName}' was stopped`
        : `Starting '${appName}' is refused (${refusal.reason}${refusal.via ? `, via '${refusal.via}'` : ''})`
    );
    this.name = 'StartRefused';
  }
}

/**
 * The cause (and whether the swap had happened) of a refusal error, or null when
 * `err` is not one. Accepts both shapes a refusal arrives in: `StartRefused`
 * (a gate) and `AppSuspendedError` (the start choke point, which has no swap
 * stage to speak of). Every catch that settles a refusal goes through this.
 */
export function refusalCauseOf(err: unknown): { cause: StartRefusalCause; replaced: boolean } | null {
  if (err instanceof StartRefused) return { cause: err.refusal, replaced: err.replaced };
  if (err instanceof AppSuspendedError) {
    return { cause: { kind: 'suspended', reason: err.reason, via: err.via }, replaced: false };
  }
  return null;
}

/**
 * The deploy-episode code for a refused start. ONE rule for every surface that
 * closes an episode on a refusal. `replaced` says whether the old version was
 * already taken away; `live` what the closer saw of the runtime (`null`: nobody
 * looked, or it could not be read). Both are required so no caller can forget:
 *  - an administrator's record, or a user stop, is DEPLOY_STOPPED;
 *  - otherwise (the store merely cannot answer) it is DEPLOY_STOPPED only when
 *    the old version was replaced AND nothing is live now;
 *  - otherwise nobody stopped anything and the old instance may still be
 *    serving, so it is a refusal: DEPLOY_REFUSED.
 */
export function refusalEpisodeCode(
  cause: StartRefusalCause,
  stage: { replaced: boolean; live: boolean | null }
): 'DEPLOY_STOPPED' | 'DEPLOY_REFUSED' {
  if (cause.kind === 'stopped' || cause.reason === 'record') return 'DEPLOY_STOPPED';
  return stage.replaced && stage.live === false ? 'DEPLOY_STOPPED' : 'DEPLOY_REFUSED';
}

/** The code for a refusal that came BEFORE the old version was touched, with nobody having looked at the runtime. */
export function preSwapEpisodeCode(reason: AppSuspendedReason): 'DEPLOY_STOPPED' | 'DEPLOY_REFUSED' {
  return refusalEpisodeCode({ kind: 'suspended', reason }, { replaced: false, live: null });
}

export interface SuspensionPolicyDeps {
  store: Pick<SuspensionStore, 'refusalFor' | 'list' | 'availability'>;
  state: Pick<AppStateManager, 'getApp' | 'getAllApps'> | null;
  configs: Pick<AppConfigService, 'getConfig' | 'getAllConfigs' | 'getDomainOwners' | 'getUnreadableApps'> | null;
}

function defaultDeps(): SuspensionPolicyDeps {
  let state: SuspensionPolicyDeps['state'] = null;
  try {
    state = getStateManager();
  } catch {
    // Not initialised (a context that never built a platform): the app's own record decides.
  }
  return { store: getSuspensionStore(), state, configs: getAppConfigServiceOrNull() };
}

type NameMatch = (x: string | undefined, y: string | undefined) => boolean;
type Use = 'gate' | 'destructive';

const exact: NameMatch = (x, y) => x !== undefined && x === y;
/**
 * App, group and container names are compared ignoring case wherever they are
 * claims on a name: hostnames are case-insensitive, so `EZS` and `ezs` collide
 * even though the state maps key them apart.
 */
export const sameNameIgnoringCase: NameMatch = (x, y) =>
  x !== undefined && y !== undefined && x.toLowerCase() === y.toLowerCase();

/** How `container` compares group names for this use (see the module doc). */
function sameNameFor(container: string, use: Use, deps: SuspensionPolicyDeps): NameMatch {
  // Something that DESTROYS never reads a group name loosely, trusted or not.
  if (use === 'destructive') return exact;
  const trusted = deps.state?.getApp(container)?.groupTrusted;
  if (trusted === true) return exact;
  return sameNameIgnoringCase;
}

function isStateContainer(name: string, deps: SuspensionPolicyDeps): boolean {
  return deps.state?.getApp(name)?.isGroupContainer === true;
}

/** Whether `name` has children stamped with it but no state entry of its own: a folder-dropped container. */
function isFolderDroppedContainer(name: string, deps: SuspensionPolicyDeps): boolean {
  if (!deps.state || deps.state.getApp(name)) return false;
  return (deps.configs?.getAllConfigs() ?? []).some((config) => config.groupContainer === name);
}

function isContainer(name: string, deps: SuspensionPolicyDeps): boolean {
  return isStateContainer(name, deps) || isFolderDroppedContainer(name, deps);
}

/** An app's groups: the config's and the state's, whichever are defined. */
function groupsOf(name: string, deps: SuspensionPolicyDeps): string[] {
  const groups = [deps.configs?.getConfig(name)?.group, deps.state?.getApp(name)?.group];
  return [...new Set(groups.filter((g): g is string => typeof g === 'string' && g !== ''))];
}

function groupOfContainer(container: string, deps: SuspensionPolicyDeps): string | undefined {
  return deps.state?.getApp(container)?.group || deps.configs?.getConfig(container)?.group || undefined;
}

function allNames(deps: SuspensionPolicyDeps): string[] {
  const names = new Set<string>();
  for (const app of deps.state?.getAllApps() ?? []) names.add(app.name);
  for (const config of deps.configs?.getAllConfigs() ?? []) names.add(config.name);
  return [...names];
}

/** The CONTAINERS `name` is a member of (never `name` itself, never when `name` is one). */
function containersOf(name: string, use: Use, deps: SuspensionPolicyDeps): string[] {
  if (!deps.state || isStateContainer(name, deps)) return [];
  const groups = groupsOf(name, deps);
  const found = new Map<string, { exactly: boolean; trusted: boolean; stamped: boolean }>();
  let stampStateless = false;
  const add = (container: string, exactly: boolean, stamped: boolean, trusted?: boolean): void => {
    found.set(container, {
      exactly,
      trusted: trusted ?? deps.state?.getApp(container)?.groupTrusted === true,
      stamped,
    });
  };
  const stamp = deps.configs?.getConfig(name)?.groupContainer;
  if (stamp && stamp !== name) {
    const entry = deps.state.getApp(stamp);
    if (!entry) {
      // No state entry at all: a folder-dropped (or unregistered) container, the operator's
      // own. Nothing to compare: it is trusted and its stamp is exact.
      add(stamp, true, true, true);
      stampStateless = isFolderDroppedContainer(stamp, deps);
    } else if (entry.isGroupContainer) {
      // For THAT group: with no group to compare (a child mid-materialisation) the
      // stamp stands, because "cannot tell" must not read as "not a member".
      const group = groupOfContainer(stamp, deps);
      const same = sameNameFor(stamp, use, deps);
      if (groups.length === 0 || groups.some((g) => same(group, g))) {
        add(stamp, groups.some((g) => exact(group, g)), true);
      }
    }
    // A state entry that is not a container: the stamp is stale and names nothing.
  }
  for (const app of deps.state.getAllApps()) {
    if (!app.isGroupContainer || app.name === name || app.group === undefined) continue;
    const same = sameNameFor(app.name, use, deps);
    if (groups.some((g) => same(app.group, g)) && !found.has(app.name)) {
      add(app.name, groups.some((g) => exact(app.group, g)), false);
    }
  }
  // A child that matches a TRUSTED container exactly is that container's alone: it
  // narrows the containers found by GROUP NAME, never the one explicitly stamped.
  const exactlyTrusted = new Set([...found].filter(([, v]) => v.trusted && v.exactly).map(([c]) => c));
  // For something destructive a child with a current stamp belongs ONLY to its stamped container.
  // A stamp with no state entry names an operator's folder-dropped container: a state container
  // whose group matches exactly is kept beside it, or the stamp would strip it of its own member.
  const stampOnly = use === 'destructive' && [...found.values()].some((v) => v.stamped);
  return [...found]
    .filter(([container, v]) =>
      stampOnly
        ? v.stamped || (stampStateless && v.exactly)
        : v.stamped || exactlyTrusted.size === 0 || exactlyTrusted.has(container)
    )
    .map(([container]) => container);
}

/** Whether `group`'s exact spelling belongs to a trusted container other than `except`. */
function exactlyHeldByOtherTrusted(group: string | undefined, except: string, deps: SuspensionPolicyDeps): boolean {
  if (group === undefined) return false;
  return (deps.state?.getAllApps() ?? []).some(
    (app) => app.isGroupContainer && app.groupTrusted === true && app.name !== except && app.group === group
  );
}

/**
 * The apps (state and config) whose group is `group` by `same`: members only,
 * or with the containers of that group too.
 */
function membersOfGroup(
  group: string,
  same: NameMatch,
  deps: SuspensionPolicyDeps,
  includeContainers = false
): Set<string> {
  const found = new Set<string>();
  for (const app of deps.state?.getAllApps() ?? []) {
    if ((includeContainers || !app.isGroupContainer) && same(app.group, group)) found.add(app.name);
  }
  for (const config of deps.configs?.getAllConfigs() ?? []) {
    const container = deps.state?.getApp(config.name)?.isGroupContainer;
    if ((includeContainers || !container) && same(config.group, group)) found.add(config.name);
  }
  return found;
}

/** The members of container `container`, by the same attribution `refusalForApp`'s rule 2 uses. */
function membersOf(container: string, use: Use, deps: SuspensionPolicyDeps): string[] {
  if (!isContainer(container, deps)) return [];
  return allNames(deps).filter((name) => name !== container && containersOf(name, use, deps).includes(container));
}

/** The apps whose config could not be loaded, spelled as their files spell them. */
function unreadableApps(deps: SuspensionPolicyDeps): string[] {
  return deps.configs?.getUnreadableApps() ?? [];
}

/**
 * Whether a config file that could not be loaded names this app. `refusalForApp`
 * answers `config-unreadable` from it, but a suspension record answers first
 * there, and onboarding must not write a config for such an app either way.
 */
export function hasUnreadableConfig(name: string, deps: SuspensionPolicyDeps = defaultDeps()): boolean {
  return unreadableApps(deps).some((app) => sameNameIgnoringCase(app, name));
}

/**
 * Why a start or build of the app must be refused, or null. Synchronous (the
 * store, state and config services all answer from memory), so it can sit
 * directly in front of an irreversible step with nothing awaited between.
 */
export function refusalForApp(name: string, deps: SuspensionPolicyDeps = defaultDeps()): SuspensionVerdict | null {
  const own = deps.store.refusalFor(name);
  if (own === 'record') return { reason: own };
  // Ahead of the store's own state: that only refuses starts, this also keeps the app unserved.
  if (hasUnreadableConfig(name, deps)) return { reason: 'config-unreadable' };
  if (own) return { reason: own };
  // A loaded, readable store with no records refuses nothing: skip the group scans.
  if (deps.store.list().length === 0) return null;
  for (const container of containersOf(name, 'gate', deps)) {
    if (deps.store.refusalFor(container) === 'record') return { reason: 'record', via: container };
  }
  for (const member of membersOf(name, 'gate', deps)) {
    if (deps.store.refusalFor(member) === 'record') return { reason: 'record', via: member };
  }
  return null;
}

/**
 * The apps that run under `container`: exactly those `refusalForApp` would
 * refuse on its record (rule 2), read the cautious way for something that
 * DESTROYS (see the module doc). Empty unless `container` is a container, so an
 * ordinary app, or a stale name, has none.
 */
export function childrenOf(container: string, deps: SuspensionPolicyDeps = defaultDeps()): string[] {
  return membersOf(container, 'destructive', deps);
}

/** Whether the platform knows an app under exactly this name: a state entry or a config. */
function knowsApp(name: string, deps: SuspensionPolicyDeps): boolean {
  return deps.state?.getApp(name) !== undefined || deps.configs?.getConfig(name) !== undefined;
}

/**
 * Every (name, record) pair a suspension makes true: each record's own name, and
 * each of its `childrenOf` (the exact attribution), under the record that holds
 * it. DROP's own service name is filtered here, once. A legacy record's key is
 * its exact name. An app whose config could not be loaded is held the same way,
 * under its own name alone. While the store is unreadable (its list is empty)
 * only those are left.
 */
function* recordedPairs(deps: SuspensionPolicyDeps): Generator<[name: string, record: string]> {
  for (const { name: record } of deps.store.list()) {
    if (!isPlatformServiceName(record)) yield [record, record];
    for (const child of childrenOf(record, deps)) if (!isPlatformServiceName(child)) yield [child, record];
  }
  // As state or config spells the name (the take-down looks it up by that), matched
  // ignoring case as the refusal is; as the file spells it when nothing else does.
  const known = allNames(deps);
  for (const name of unreadableApps(deps)) {
    const spelled = known.filter((app) => sameNameIgnoringCase(app, name));
    for (const app of spelled.length > 0 ? spelled : [name]) if (!isPlatformServiceName(app)) yield [app, app];
  }
}

/** Whether the store can answer for ANY app. While it cannot, `list()` is empty: nothing is enforced for serving. */
export function suspensionStoreUnavailable(
  deps: SuspensionPolicyDeps = defaultDeps()
): Exclude<SuspensionRefusal, 'record'> | null {
  return deps.store.availability();
}

/**
 * What a record makes true, for the enforcement pass: target app to the record
 * that holds it (the first). A record's own name is a target only when an app of
 * EXACTLY that name is known (a record can name something that is not an app, and
 * the runtime holds processes that are not DROP's); its `childrenOf` always are.
 */
export function enforcementTargets(deps: SuspensionPolicyDeps = defaultDeps()): Map<string, string> {
  const targets = new Map<string, string>();
  for (const [name, record] of recordedPairs(deps)) {
    if (name === record && !knowsApp(name, deps)) continue;
    if (!targets.has(name)) targets.set(name, record);
  }
  return targets;
}

/**
 * Whether ANY record holds `target` by the exact attribution (the pass re-asks on
 * the line before it acts; `reconfigureRoute` asks it before withdrawing a route):
 * its own record, if an app by that name is known, or a container's record. Where
 * `refusalForApp` answers "refuse a start or an add?", this answers "take
 * something away?": a corrupt or not-loaded store answers false, because it must
 * never withdraw or delete.
 */
export function isStillEnforced(target: string, deps: SuspensionPolicyDeps = defaultDeps()): boolean {
  return enforcementTargets(deps).has(target);
}

/**
 * The names a record names with or without an app behind them: each record's
 * exact name and its `childrenOf`, never DROP's own service. What a key
 * revocation covers, and the superset the orphan step draws from.
 */
export function recordedNames(deps: SuspensionPolicyDeps = defaultDeps()): Set<string> {
  return new Set([...recordedPairs(deps)].map(([name]) => name));
}

/**
 * Of the runtime's app names, those a record names that nothing of the platform
 * knows (no state, no config): the leftovers of an app deleted while suspended,
 * or of a crash. Exact names only. The caller still has to establish that the
 * process is DROP's own.
 */
export function suspendedOrphans(runtimeNames: Iterable<string>, deps: SuspensionPolicyDeps = defaultDeps()): Set<string> {
  const recorded = recordedNames(deps);
  const orphans = new Set<string>();
  for (const name of runtimeNames) if (recorded.has(name) && !knowsApp(name, deps)) orphans.add(name);
  return orphans;
}

/**
 * Whether `name` is STILL such an orphan (the orphan step asks on the line before
 * it deletes): its own record exists (or its config could not be loaded) and
 * nothing of the platform knows it. An orphan has no state or config, so it can
 * only be held by its own name.
 */
export function isSuspendedOrphan(name: string, deps: SuspensionPolicyDeps = defaultDeps()): boolean {
  if (isPlatformServiceName(name) || knowsApp(name, deps)) return false;
  return deps.store.list().some((r) => r.name === name) || unreadableApps(deps).includes(name);
}

/**
 * The apps whose standing may have changed when `name`'s record is lifted: the
 * app itself, what runs under it, and the container it is a member of (a member's
 * record freezes its container, so lifting it can free the container). Candidates
 * only: the caller settles each one that is no longer refused.
 */
export function settleSetFor(name: string, deps: SuspensionPolicyDeps = defaultDeps()): string[] {
  return [...new Set([name, ...childrenOf(name, deps), ...containersOf(name, 'destructive', deps)])];
}

/**
 * What a container's expansion asks before it creates or overwrites anything:
 * `repoName` is about to expand `group`, with the `trusted` decision it just
 * made. Asked by GROUP because a folder-dropped container is not in state, so
 * the container-keyed rules cannot see it.
 *  - `verdict`: a record held by a member of the group (a renamed service must
 *    not escape it), or a record, or an app whose config could not be loaded,
 *    that IS the group's name (the children would be served on that app's host);
 *  - `hasMembers`: whether the group exists. With none, a verdict or a
 *    `hostOwner` is a naming conflict for a group that does not exist, not a
 *    suspension of the owner's own group;
 *  - `hostOwner`: with `host` given and no members, another app that holds the
 *    group's host `<group>.<suffix>` (first holder wins).
 */
export function refusalForExpansion(
  repoName: string,
  group: string,
  trusted: boolean,
  deps: SuspensionPolicyDeps = defaultDeps(),
  host?: { suffix: string; owners?: Map<string, string> }
): { verdict: SuspensionVerdict | null; hasMembers: boolean; hostOwner?: string } {
  const members = membersOfGroup(group, trusted ? exact : sameNameIgnoringCase, deps);
  members.delete(repoName);
  const mine = [...members].filter((m) => !groupsOf(m, deps).every((g) => exactlyHeldByOtherTrusted(g, repoName, deps)));
  const hasMembers = mine.length > 0;
  for (const member of mine) {
    if (deps.store.refusalFor(member) === 'record') {
      return { verdict: { reason: 'record', via: member }, hasMembers };
    }
  }
  const isTheGroups = (n: string): boolean => sameNameIgnoringCase(n, group) && !sameNameIgnoringCase(n, repoName);
  const recorded = deps.store.list().find((r) => isTheGroups(r.name))?.name;
  const unloaded = unreadableApps(deps).find(isTheGroups);
  const verdict: SuspensionVerdict | null = recorded
    ? { reason: 'record', via: recorded }
    : unloaded
      ? { reason: 'config-unreadable', via: unloaded }
      : null;
  let hostOwner: string | undefined;
  if (host && !hasMembers) {
    // The OWNER map only, not the group claims: a case-variant of an existing group
    // is the expansion guards' question, and they answer it by trust.
    const owners = host.owners ?? deps.configs?.getDomainOwners(host.suffix);
    const owner = owners?.get(`${group}.${host.suffix}`.toLowerCase());
    if (owner !== undefined && owner !== repoName) hostOwner = owner;
  }
  return { verdict, hasMembers, ...(hostOwner !== undefined ? { hostOwner } : {}) };
}

/**
 * Host (lower-cased) to the apps allowed to use it. `covering` is the subset that
 * came from a group or a suspension record: only those can make a wildcard
 * `domains:` entry conflict. A host that is merely some app's persisted domain
 * is an exact-match claim and never refuses or prunes a covering wildcard.
 */
export class HostClaims extends Map<string, Set<string>> {
  readonly covering = new Set<string>();
}

/**
 * Who may route each hostname under `domainSuffix` through a drop.yaml
 * `domains:` entry, for the hosts someone already holds that the per-app owner
 * map does not list. Host (lower-cased) to the app names allowed to use it:
 *  - `<group>.<suffix>` ALWAYS belongs to its group's container and members,
 *    suspended or not (a group's host is nobody's config entry, so any other
 *    tenant's `domains:` could otherwise take it). Each config's group counts,
 *    so it stays claimed after the members' state entries are gone;
 *  - `<recordName>.<suffix>` belongs to the record: it outlives the app, and a
 *    deleted app's name reads as free. An app whose config could not be loaded
 *    keeps `<name>.<suffix>` the same way (no config lists it any more), unless
 *    that is a group's host, which stays the group's;
 * Record claims come from `store.list()`, which is empty while the store is
 * unreadable: a corrupt store claims nothing and so withdraws no route.
 */
export function hostClaims(
  domainSuffix: string,
  deps: SuspensionPolicyDeps = defaultDeps(),
  owners?: Map<string, string>
): HostClaims {
  const groupHolders = new Map<string, Set<string>>();
  const recordHolders = new Map<string, Set<string>>();
  const put = (into: Map<string, Set<string>>, label: string, holder: string): void => {
    const host = `${label}.${domainSuffix}`.toLowerCase();
    if (!into.has(host)) into.set(host, new Set());
    into.get(host)!.add(holder);
  };
  const names = allNames(deps);
  const labels = new Map<string, string>();
  for (const name of names) for (const group of groupsOf(name, deps)) labels.set(group.toLowerCase(), group);
  for (const group of labels.values()) {
    for (const holder of membersOfGroup(group, sameNameIgnoringCase, deps, true)) put(groupHolders, group, holder);
  }
  for (const name of names) {
    const stamp = deps.configs?.getConfig(name)?.groupContainer;
    // Only a CURRENT container: a stale stamp (the named app is no longer one) holds nothing.
    if (stamp && containersOf(name, 'gate', deps).includes(stamp)) {
      for (const group of groupsOf(name, deps)) put(groupHolders, group, stamp);
    }
  }
  for (const record of deps.store.list()) put(recordHolders, record.name, record.name);
  for (const name of unreadableApps(deps)) {
    // Never over a group's host: a damaged container's services are other apps.
    if (!groupHolders.has(`${name}.${domainSuffix}`.toLowerCase())) put(recordHolders, name, name);
  }

  // The per-app owner map (persisted hostnames, `domains:`, verified custom domains,
  // default hostnames) folded in, so there is ONE map. FIRST HOLDER WINS for a
  // group host: a non-member that already owns it keeps it and the group yields;
  // a record's host is the record's whoever else listed it.
  const ownerOf = owners ?? deps.configs?.getDomainOwners(domainSuffix) ?? new Map<string, string>();
  const claims = new HostClaims();
  for (const host of [...groupHolders.keys(), ...recordHolders.keys()]) claims.covering.add(host);
  for (const host of new Set([...ownerOf.keys(), ...groupHolders.keys(), ...recordHolders.keys()])) {
    const owner = ownerOf.get(host);
    const record = recordHolders.get(host);
    const group = groupHolders.get(host);
    if (record) claims.set(host, record);
    else if (group) claims.set(host, owner !== undefined && !group.has(owner) ? new Set([owner]) : group);
    else if (owner !== undefined) claims.set(host, new Set([owner]));
  }
  // A held app's own dashboard domain, when nobody else holds it: never taken from anyone.
  for (const name of unreadableApps(deps)) {
    const custom = deps.state?.getApp(name)?.customDomain?.trim().toLowerCase();
    if (custom && !claims.has(custom)) claims.set(custom, new Set([name]));
  }
  return claims;
}

/**
 * Whether `appName` may route `entry` (a `domains:` entry) given `claims`:
 * refused when the host is claimed by others, or when it is a wildcard
 * (`*.rest`) that expands, by one label, to a GROUP or RECORD host claimed by
 * others (another app's persisted `domains:` never conflicts with a wildcard).
 */
export function claimedAgainst(claims: HostClaims, entry: string, appName: string): boolean {
  const host = entry.toLowerCase();
  const held = (h: string): boolean => {
    const holders = claims.get(h);
    return !!holders && !holders.has(appName);
  };
  if (!host.startsWith('*.')) return held(host);
  const rest = host.slice(1); // ".rest"
  for (const claimed of claims.covering) {
    const label = claimed.endsWith(rest) ? claimed.slice(0, claimed.length - rest.length) : '';
    if (label !== '' && !label.includes('.') && held(claimed)) {
      return true;
    }
  }
  return false;
}
