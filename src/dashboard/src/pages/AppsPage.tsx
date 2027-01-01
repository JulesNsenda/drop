import { ReactNode, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  Clock,
  Cpu,
  ExternalLink,
  Filter,
  GitBranch,
  Layers,
  MoreHorizontal,
  Play,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  Square,
  Trash2,
  User,
} from 'lucide-react';
import { useApps, useNodeApps, nodeAppRequest, appAction, deleteApp, appBucketRisk } from '../hooks/useApi';
import { describeDeleteBucketWarning } from '../components/attach-state';
import type { App, AppNode } from '../hooks/useApi';
import { useAuth } from '../hooks/useAuth';
import { appLinkInfo } from '../api/client';
import StatusBadge from '../components/StatusBadge';
import Badge, { statusToTone } from '../components/ui/Badge';
import Button from '../components/ui/Button';
import Card from '../components/ui/Card';
import EmptyState from '../components/ui/EmptyState';
import StatCard from '../components/ui/StatCard';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '../components/ui/DropdownMenu';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/ConfirmDialog';

const STATUS_OPTIONS = ['all', 'running', 'stopped', 'building', 'errored', 'pending'] as const;

const DOT_COLOR: Record<string, string> = {
  ok: 'var(--ok)',
  err: 'var(--err)',
  warn: 'var(--warn)',
  accent: 'var(--accent)',
  neutral: 'var(--text-3)',
};

/**
 * The `/apps` list endpoint joins in live runtime stats (memory/cpu, and now
 * uptime — PRD-048) for running apps (see `src/api/routes/apps.ts`); the
 * shared `App` type (hooks/useApi.ts) already declares these as optional.
 * Kept as a local alias for narrower typing at the two call sites below.
 */
type AppWithStats = App & { cpu?: number; memory?: number };

/** An app in the merged list. `node` is absent for one on this server. */
type ListedApp = Omit<App, 'path'> & { node?: AppNode };

/** Two servers can each have an app of the same name, or a group. */
const keyOf = (app: ListedApp): string => `${app.node?.id ?? ''}/${app.name}`;

/** The node filter's values beside a worker's id. */
const ALL_NODES = 'all';
const THIS_SERVER = 'local';

function FilterPill({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      onClick={onClick}
      aria-pressed={active}
      className="rounded-full px-3 py-1.5 text-xs font-medium transition-colors"
      style={
        active
          ? { background: 'var(--accent)', color: 'var(--accent-ink)' }
          : { background: 'var(--bg-2)', color: 'var(--text-2)' }
      }
    >
      {children}
    </button>
  );
}

function formatDate(dateString?: string) {
  if (!dateString) return 'Never';
  const date = new Date(dateString);
  return date.toLocaleString();
}

/** A single app row, shared by the flat (ungrouped) list and grouped sections. */
function AppListCard({
  app,
  isAdmin,
  showNode,
  onChanged,
}: {
  app: ListedApp;
  isAdmin: boolean;
  /** Say which server it is on: only once there is more than one. */
  showNode: boolean;
  onChanged: () => void;
}) {
  const { toast } = useToast();
  const confirmDialog = useConfirm();
  const [busy, setBusy] = useState<string | null>(null);

  const run = async (action: 'start' | 'stop' | 'restart') => {
    setBusy(action);
    try {
      if (app.node) {
        const res = await nodeAppRequest(app.node.id, `/apps/${app.name}/${action}`, { method: 'POST' });
        toast(res.success ? 'success' : 'error', res.success ? `${app.name}: ${action} done` : res.error || `Failed to ${action} ${app.name}`);
        onChanged();
        return;
      }
      const okAction = await appAction(app.name, action);
      toast(okAction ? 'success' : 'error', okAction ? `${app.name}: ${action} requested` : `Failed to ${action} ${app.name}`);
      if (okAction) onChanged();
    } catch {
      toast('error', `Failed to ${action} ${app.name}`);
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    const bucketRisk = await appBucketRisk(app.name);
    const confirmed = await confirmDialog({
      title: `Delete ${app.name}?`,
      message:
        'This removes the app and its routing. Deployed files are not recoverable from here.' +
        describeDeleteBucketWarning(bucketRisk),
      confirmText: 'Delete',
      variant: 'danger',
    });
    if (!confirmed) return;
    setBusy('delete');
    try {
      const okDelete = await deleteApp(app.name, { confirmBucket: bucketRisk !== 'none' });
      toast(okDelete ? 'success' : 'error', okDelete ? `Deleted ${app.name}` : `Failed to delete ${app.name}`);
      if (okDelete) onChanged();
    } catch {
      toast('error', `Failed to delete ${app.name}`);
    } finally {
      setBusy(null);
    }
  };

  const isRunning = app.status === 'running';
  // The fallback link guesses this browser's own host, which is right only for an app on this server.
  const hasLink = isRunning && (app.node ? !!app.url : !!app.port);

  return (
    <Link to={app.node ? `/nodes/${app.node.id}/apps/${app.name}` : `/apps/${app.name}`} className="block">
      <Card className="transition-colors hover:!border-[var(--accent-2)]">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
              style={{ background: DOT_COLOR[statusToTone(app.status)] }}
              aria-hidden="true"
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h3 className="truncate font-semibold text-fg">
                  {app.name}
                </h3>
                <StatusBadge status={app.status} />
                {showNode && (
                  <Badge tone="neutral">
                    <Server className="h-3 w-3" aria-hidden="true" />
                    {app.node?.name ?? 'this server'}
                  </Badge>
                )}
              </div>
              <p className="truncate text-sm text-faint">
                {app.type}
                {app.framework && ` · ${app.framework}`}
                {app.port ? ` · :${app.port}` : ''}
              </p>
            </div>
          </div>

          <div
            className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm sm:justify-end text-muted"
          >
            {hasLink && (
              <a
                href={appLinkInfo(app).href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={e => e.stopPropagation()}
                className="inline-flex items-center gap-1.5 hover:underline text-accent"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                <span>{appLinkInfo(app).label}</span>
              </a>
            )}
            <span className="inline-flex items-center gap-1.5">
              <Clock className="h-3.5 w-3.5 text-faint" />
              {formatDate(app.lastDeployedAt)}
            </span>
            {isAdmin && app.ownerName && (
              <span className="inline-flex items-center gap-1.5">
                <User className="h-3.5 w-3.5 text-faint" />
                {app.ownerName}
              </span>
            )}

            {/* Row actions. The whole card is a <Link>, so every handler here
                stops propagation — otherwise opening the menu navigates. */}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label={`Actions for ${app.name}`}
                  disabled={busy !== null}
                  onClick={e => {
                    e.preventDefault();
                    e.stopPropagation();
                  }}
                  className="dui-focus-ring rounded p-1 text-faint transition-colors hover:text-fg focus-visible:outline-none disabled:opacity-50"
                >
                  <MoreHorizontal className="h-4 w-4" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent onClick={e => e.stopPropagation()}>
                {isRunning ? (
                  <>
                    <DropdownMenuItem onSelect={() => run('restart')}>
                      <RotateCw className="h-4 w-4" aria-hidden="true" />
                      Restart
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => run('stop')}>
                      <Square className="h-4 w-4" aria-hidden="true" />
                      Stop
                    </DropdownMenuItem>
                  </>
                ) : (
                  <DropdownMenuItem onSelect={() => run('start')}>
                    <Play className="h-4 w-4" aria-hidden="true" />
                    Start
                  </DropdownMenuItem>
                )}
                {/* Deleting a worker's app is on its own page, which can pass on what the worker asks. */}
                {!app.node && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem tone="danger" onSelect={remove}>
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                      Delete
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        {app.error && (
          <div
            className="mt-3 truncate rounded-lg px-3 py-2 text-xs"
            style={{
              background: 'color-mix(in srgb, var(--err) 15%, transparent)',
              color: 'var(--err)',
            }}
          >
            {app.error}
          </div>
        )}
      </Card>
    </Link>
  );
}

function AppsPage() {
  const { apps: localApps, loading, error, refresh: refreshLocal } = useApps();
  const { role } = useAuth();
  const isAdmin = role === 'admin';
  const { nodes, nodeApps, error: nodesError, refresh: refreshNodes } = useNodeApps(isAdmin);
  const [nodeFilter, setNodeFilter] = useState<string>(ALL_NODES);
  const allApps = useMemo<ListedApp[]>(() => [...localApps, ...nodeApps], [localApps, nodeApps]);
  // A node that was removed takes its filter with it.
  const shownNode = nodeFilter === THIS_SERVER || nodes.some(n => n.id === nodeFilter) ? nodeFilter : ALL_NODES;
  const apps = useMemo(
    () => (shownNode === ALL_NODES ? allApps : allApps.filter(app => (app.node?.id ?? THIS_SERVER) === shownNode)),
    [allApps, shownNode]
  );
  const missingNodes = nodes.filter(
    n => n.state !== 'healthy' && (shownNode === ALL_NODES || shownNode === n.id)
  );
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');

  // Spinner feedback for a CLICK, not for the 5s background poll. Sourcing it
  // from the hook's in-flight state instead would leave the button dead — and
  // twitching — for a slice of every interval on a page nobody is touching.
  const [manualRefreshing, setManualRefreshing] = useState(false);
  const handleRefresh = async () => {
    setManualRefreshing(true);
    try {
      await Promise.all([refreshLocal(), refreshNodes()]);
    } finally {
      setManualRefreshing(false);
    }
  };

  const filteredApps = useMemo(() => {
    return apps.filter(app => {
      const matchesSearch =
        !search ||
        app.name.toLowerCase().includes(search.toLowerCase()) ||
        app.type.toLowerCase().includes(search.toLowerCase()) ||
        (app.framework && app.framework.toLowerCase().includes(search.toLowerCase()));

      const matchesStatus = statusFilter === 'all' || app.status === statusFilter;

      return matchesSearch && matchesStatus;
    });
  }, [apps, search, statusFilter]);

  // Monorepo grouping (purely presentational, on top of filteredApps): apps
  // that share a non-empty `group` (e.g. multiple services from the same repo
  // root) are clustered under a labeled section; apps with no group render as
  // a plain flat list, same as before grouping existed.
  const { groupedSections, ungroupedApps } = useMemo(() => {
    const sections: { key: string; group: string; apps: ListedApp[] }[] = [];
    const sectionIndexByGroup = new Map<string, number>();
    const ungrouped: ListedApp[] = [];

    for (const app of filteredApps) {
      if (app.group) {
        const key = `${app.node?.id ?? ''}/${app.group}`;
        let idx = sectionIndexByGroup.get(key);
        if (idx === undefined) {
          idx = sections.length;
          sectionIndexByGroup.set(key, idx);
          sections.push({ key, group: app.group, apps: [] });
        }
        sections[idx].apps.push(app);
      } else {
        ungrouped.push(app);
      }
    }

    return { groupedSections: sections, ungroupedApps: ungrouped };
  }, [filteredApps]);

  const statusCounts = useMemo(() => {
    const counts: Record<string, number> = { all: apps.length };
    for (const app of apps) {
      counts[app.status] = (counts[app.status] || 0) + 1;
    }
    return counts;
  }, [apps]);

  // Overview strip (PRD-047 §2.3) — real data only. "Apps online" is a count
  // from the apps list already fetched. "Avg CPU" only renders when at least
  // one running app actually carries a `cpu` sample; there is no
  // "Databases"/"Requests per min" data source on this endpoint, so those
  // cards are omitted rather than fabricated (PRD-048 territory).
  const runningCount = useMemo(() => apps.filter(app => app.status === 'running').length, [apps]);

  const avgCpu = useMemo(() => {
    const samples = (apps as (ListedApp & AppWithStats)[])
      .filter(app => app.status === 'running' && typeof app.cpu === 'number')
      .map(app => app.cpu as number);
    if (samples.length === 0) return null;
    return samples.reduce((sum, v) => sum + v, 0) / samples.length;
  }, [apps]);

  return (
    <div className="p-6">
      {/* Header */}
      <div className="mb-6 flex items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-fg">
            Applications
          </h1>
          <p className="text-muted">
            {apps.length} app{apps.length !== 1 ? 's' : ''} deployed
          </p>
        </div>
        <Button variant="secondary" onClick={handleRefresh} disabled={manualRefreshing}>
          <RefreshCw className={`h-4 w-4 ${manualRefreshing ? 'animate-spin' : ''}`} />
          Refresh
        </Button>
      </div>

      {/* Overview stat strip */}
      {apps.length > 0 && (
        <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <StatCard label="Apps online" value={`${runningCount}/${apps.length}`} icon={GitBranch} />
          {avgCpu !== null && (
            <StatCard label="Avg CPU" value={`${avgCpu.toFixed(1)}%`} icon={Cpu} />
          )}
        </div>
      )}

      {nodes.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-1" role="group" aria-label="Filter by server">
          <Server className="mr-1 h-4 w-4 text-faint" aria-hidden="true" />
          {[{ id: ALL_NODES, name: 'All servers' }, { id: THIS_SERVER, name: 'This server' }, ...nodes].map(n => (
            <FilterPill key={n.id} active={shownNode === n.id} onClick={() => setNodeFilter(n.id)}>
              {n.name}
            </FilterPill>
          ))}
        </div>
      )}

      {/* Search and filter bar */}
      {apps.length > 0 && (
        <div className="mb-6 flex flex-col gap-3 sm:flex-row">
          {/* Search */}
          <div className="relative max-w-md flex-1">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-faint"
            />
            <input
              type="text"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search apps..."
              className="dui-input w-full rounded-lg py-2 pl-10 pr-3 text-sm outline-none"
            />
          </div>

          {/* Status filter */}
          <div className="flex flex-wrap items-center gap-2">
            <Filter className="h-4 w-4 text-faint" />
            <div className="flex flex-wrap gap-1">
              {STATUS_OPTIONS.map(s => (
                <FilterPill key={s} active={statusFilter === s} onClick={() => setStatusFilter(s)}>
                  {s === 'all'
                    ? `All (${statusCounts.all || 0})`
                    : `${s} (${statusCounts[s] || 0})`}
                </FilterPill>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Error state */}
      {error && (
        <div
          role="alert"
          className="mb-6 rounded-lg border px-4 py-3 text-sm"
          style={{
            background: 'color-mix(in srgb, var(--err) 15%, transparent)',
            borderColor: 'color-mix(in srgb, var(--err) 35%, transparent)',
            color: 'var(--err)',
          }}
        >
          {error}
        </div>
      )}

      {/* A worker that cannot be read takes only its own rows with it. */}
      {(nodesError || missingNodes.length > 0) && (
        <div className="mb-6 flex flex-col gap-3">
          {nodesError && <p className="text-sm text-err">{nodesError}</p>}
          {missingNodes.map(n => (
            <Card key={n.id} role="status">
              <div className="flex items-center gap-2">
                <Server className="h-4 w-4 text-faint" aria-hidden="true" />
                <h2 className="font-semibold text-fg">{n.name}</h2>
                <Badge tone="err" dot>
                  {n.state === 'unreachable' || n.state === 'no-tunnel' ? 'node unreachable' : 'node not usable'}
                </Badge>
              </div>
              <p className="mt-1 text-sm text-muted">
                Its apps are not shown, and may still be running. {n.message}{' '}
                <Link to="/nodes" className="text-accent hover:underline">
                  Nodes
                </Link>
              </p>
            </Card>
          ))}
        </div>
      )}

      {/* First load only. Without this the body was empty until the first
          response arrived — every block below is gated on either `!loading` or
          `apps.length > 0`, so there was nothing at all to render at t=0. */}
      {loading && (
        <div className="flex animate-pulse flex-col gap-3" aria-hidden="true">
          {[0, 1, 2].map(i => (
            <div key={i} className="h-20 rounded-xl bg-surface-2" />
          ))}
        </div>
      )}

      {/* Empty state - onboarding. Gated on `!error` too: a failed first load
          leaves `apps` empty without ever having loaded, and telling someone
          whose API is down to "deploy your first app" is a lie — that is
          exactly the population reporting this page. */}
      {!loading && !error && localApps.length === 0 && nodeApps.length === 0 && shownNode === ALL_NODES && (
        <Card className="mx-auto max-w-lg p-10 text-center">
          <div
            className="mx-auto mb-6 flex h-16 w-16 items-center justify-center rounded-2xl bg-accent-soft"
          >
            <GitBranch className="h-8 w-8 text-accent" />
          </div>
          <h2 className="mb-2 text-xl font-bold text-fg">
            Deploy your first app
          </h2>
          <p className="mb-8 leading-relaxed text-muted">
            Paste a GitHub repo URL and your app will be live in seconds. Supports Node.js, Python,
            Go, static sites, and Docker.
          </p>
          <Button variant="primary" onClick={() => navigate('/deploy')}>
            Deploy from GitHub
            <ArrowRight className="h-4 w-4" />
          </Button>
        </Card>
      )}

      {shownNode !== ALL_NODES && apps.length === 0 && missingNodes.length === 0 && !loading && (
        <EmptyState icon={Server} title="No apps on this server" />
      )}

      {/* No results from filter */}
      {apps.length > 0 && filteredApps.length === 0 && (
        <EmptyState
          icon={Search}
          title="No apps match your search"
          action={
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setSearch('');
                setStatusFilter('all');
              }}
            >
              Clear filters
            </Button>
          }
        />
      )}

      {/* Apps list */}
      {filteredApps.length > 0 && (
        <div className="flex flex-col gap-6">
          {/* Monorepo groups — sibling apps deployed from the same repo root */}
          {groupedSections.map(section => (
            <div key={section.key}>
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <Layers className="h-4 w-4 text-faint" />
                <h2 className="text-sm font-semibold text-fg">
                  {section.group}
                  <span className="font-normal text-faint">
                    {' '}
                    · {section.apps.length} service{section.apps.length !== 1 ? 's' : ''}
                  </span>
                </h2>
                <Badge tone="neutral">monorepo</Badge>
              </div>
              <div
                className="flex flex-col gap-3 border-l-2 pl-4 border-line"
              >
                {section.apps.map(app => (
                  <AppListCard key={keyOf(app)} app={app} isAdmin={isAdmin} showNode={nodes.length > 0} onChanged={app.node ? refreshNodes : refreshLocal} />
                ))}
              </div>
            </div>
          ))}

          {/* Ungrouped apps render as a plain flat list, same as before grouping existed */}
          {ungroupedApps.length > 0 && (
            <div className="flex flex-col gap-3">
              {ungroupedApps.map(app => (
                <AppListCard key={keyOf(app)} app={app} isAdmin={isAdmin} showNode={nodes.length > 0} onChanged={app.node ? refreshNodes : refreshLocal} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default AppsPage;
