import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  Activity,
  ArrowLeft,
  GitBranch,
  Globe,
  History,
  Key,
  LayoutDashboard,
  Play,
  RotateCw,
  Server,
  Square,
  Terminal,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { useConfirm } from '../components/ConfirmDialog';
import CustomDomainSection from '../components/CustomDomainSection';
import DeployTimeline from '../components/DeployTimeline';
import LogViewer from '../components/LogViewer';
import MetricsTab from '../components/MetricsTab';
import StatusBadge from '../components/StatusBadge';
import Tabs, { TabDef, TabPanel } from '../components/Tabs';
import { useToast } from '../components/Toast';
import Badge from '../components/ui/Badge';
import Button from '../components/ui/Button';
import Card from '../components/ui/Card';
import Input from '../components/ui/Input';
import { apiJson, appLinkInfo, jsonBody } from '../api/client';
import { NodeApp, nodeApiPrefix, nodeAppRequest, useNodeApp } from '../hooks/useApi';
import { asStringArray } from '../lib/api-shape';

const TABS: TabDef[] = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'activity', label: 'Activity', icon: History },
  { id: 'logs', label: 'Logs', icon: Terminal },
  { id: 'metrics', label: 'Metrics', icon: Activity },
  { id: 'environment', label: 'Environment', icon: Key },
  { id: 'domains', label: 'Domains', icon: Globe },
];

const dateOf = (iso?: string): string => (iso ? new Date(iso).toLocaleString() : 'Never');

function Overview({ app }: { app: NodeApp }) {
  const facts: [string, React.ReactNode][] = [
    [
      'URL',
      app.url ? (
        <a href={app.url} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">
          {appLinkInfo(app).label}
        </a>
      ) : (
        'Not assigned'
      ),
    ],
    ['Type', [app.type, app.framework].filter(Boolean).join(' · ')],
    ['Port on the worker', app.port ?? 'None'],
    ['Last deployed', dateOf(app.lastDeployedAt)],
    ['Created', dateOf(app.createdAt)],
    ['Owner on the worker', app.ownerName ?? 'None'],
  ];
  return (
    <Card>
      <dl className="grid gap-4 md:grid-cols-3">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt className="text-sm text-muted">{label}</dt>
            <dd className="break-all text-sm font-semibold text-fg">{value}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}

function Environment({ nodeId, name }: { nodeId: string; name: string }) {
  const { toast } = useToast();
  const [keys, setKeys] = useState<string[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [newKey, setNewKey] = useState('');
  const [newValue, setNewValue] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    const json = await apiJson<unknown>(`${nodeApiPrefix(nodeId)}/secrets/${name}`);
    setLoadError(json.success ? null : json.error?.message || 'The variables could not be loaded');
    if (json.success) setKeys(asStringArray(json.data, 'keys'));
  }, [nodeId, name]);
  useEffect(() => {
    load();
  }, [load]);

  const add = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    const res = await nodeAppRequest(nodeId, `/secrets/${name}`, {
      method: 'PUT',
      ...jsonBody({ key: newKey.trim(), value: newValue }),
    });
    setSaving(false);
    if (!res.success) return toast('error', res.error || 'The variable was not saved');
    setNewKey('');
    setNewValue('');
    toast('success', 'Variable saved');
    load();
  };

  const remove = async (key: string) => {
    const res = await nodeAppRequest(nodeId, `/secrets/${name}/${key}`, { method: 'DELETE' });
    toast(res.success ? 'success' : 'error', res.success ? `Removed ${key}` : res.error || `${key} was not removed`);
    load();
  };

  return (
    <Card>
      <h2 className="mb-4 font-semibold text-fg">Environment variables</h2>
      {loadError && <p className="mb-4 text-sm text-err">{loadError}</p>}
      {keys?.length === 0 && <p className="mb-4 text-sm text-muted">No environment variables set</p>}
      {keys && keys.length > 0 && (
        <ul className="mb-4 space-y-2">
          {keys.map(key => (
            <li key={key} className="flex items-center gap-2 text-sm">
              <span className="flex-1 break-all font-mono font-medium text-fg">{key}</span>
              <button type="button" onClick={() => remove(key)} aria-label={`Remove ${key}`} className="text-faint hover:text-fg">
                <X className="h-4 w-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={add} className="flex flex-col gap-2 sm:flex-row sm:items-end">
        <Input label="Name" value={newKey} onChange={e => setNewKey(e.target.value.toUpperCase())} className="font-mono" />
        <Input label="Value" value={newValue} onChange={e => setNewValue(e.target.value)} className="font-mono" />
        <Button type="submit" loading={saving} disabled={!newKey.trim()}>
          Save
        </Button>
      </form>
      <p className="mt-2 text-xs text-muted">Changes take effect on the next restart.</p>
    </Card>
  );
}

type Action = 'start' | 'stop' | 'restart' | 'redeploy' | 'rollback';
const DONE: Record<Action, string> = {
  start: 'Started',
  stop: 'Stopped',
  restart: 'Restarted',
  redeploy: 'Redeploying',
  rollback: 'Rolled back',
};

function Actions({ app, onChanged }: { app: NodeApp; onChanged: () => Promise<void> }) {
  const { toast } = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const [busy, setBusy] = useState<Action | 'delete' | null>(null);
  const { id, name: node } = app.node;

  const send = async (what: Action | 'delete', path: string, method: string): Promise<boolean> => {
    setBusy(what);
    const res = await nodeAppRequest(id, path, { method });
    if (!res.success) toast('error', res.error || `The ${what} did not go through`);
    setBusy(null);
    return res.success;
  };
  const run = async (action: Action) => {
    if (await send(action, `/apps/${app.name}/${action}`, 'POST')) toast('success', `${DONE[action]} ${app.name}`);
    await onChanged();
  };

  const rollback = async () => {
    setBusy('rollback');
    const json = await apiJson<{ available?: boolean; snapshotTakenAt?: string }>(
      `${nodeApiPrefix(id)}/apps/${app.name}/rollback`
    );
    setBusy(null);
    if (!json.success) return toast('error', json.error?.message || 'The worker did not answer');
    if (!json.data?.available) return toast('error', `There is no earlier version of ${app.name} to go back to`);
    const ok = await confirm({
      title: `Roll back ${app.name}?`,
      message:
        `It goes back to the version from ${dateOf(json.data.snapshotTakenAt)}. ` +
        'Only the code goes back: the database, files and environment variables stay as they are.',
      confirmText: 'Roll back',
      variant: 'danger',
    });
    if (ok) await run('rollback');
  };

  const remove = async () => {
    const ok = await confirm({
      title: `Delete ${app.name} from ${node}?`,
      message: `This removes the app and all its files on ${node} permanently.`,
      confirmText: 'Delete',
      variant: 'danger',
    });
    if (ok && (await send('delete', `/apps/${app.name}`, 'DELETE'))) {
      toast('success', `Deleted ${app.name}`);
      navigate('/apps');
    }
  };

  const button = (what: Action | 'delete', label: string, Icon: typeof Play, onClick: () => void, danger = false) => (
    <Button
      variant={danger ? 'danger' : 'secondary'}
      size="sm"
      onClick={onClick}
      loading={busy === what}
      disabled={busy !== null}
    >
      {busy !== what && <Icon className="h-4 w-4" />}
      {label}
    </Button>
  );

  return (
    <div className="flex flex-wrap gap-2 sm:ml-auto">
      {app.status === 'running' ? (
        <>
          {button('restart', 'Restart', RotateCw, () => run('restart'))}
          {button('stop', 'Stop', Square, () => run('stop'))}
        </>
      ) : (
        button('start', 'Start', Play, () => run('start'))
      )}
      {button('redeploy', 'Redeploy', GitBranch, () => run('redeploy'))}
      {button('rollback', 'Roll back', Undo2, rollback)}
      {button('delete', 'Delete', Trash2, remove, true)}
    </div>
  );
}

/** An app on a worker, read and changed through this server. */
function NodeAppPage() {
  const { nodeId = '', name = '' } = useParams<{ nodeId: string; name: string }>();
  const { app, loading, error, refresh } = useNodeApp(nodeId, name);
  const [tab, setTab] = useState('overview');
  const apiPrefix = nodeApiPrefix(nodeId);

  return (
    <div className="p-6">
      <Link to="/apps" className="mb-4 inline-flex items-center gap-1 text-sm text-muted hover:text-fg">
        <ArrowLeft className="h-4 w-4" aria-hidden="true" />
        Applications
      </Link>
      <div className="mb-6 flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-bold text-fg">{name}</h1>
        {app && <StatusBadge status={app.status} />}
        {app && (
          <Badge tone="neutral">
            <Server className="h-3 w-3" aria-hidden="true" />
            {app.node.name}
          </Badge>
        )}
        {app && <Actions app={app} onChanged={refresh} />}
      </div>

      {error && (
        <Card role="alert" className="mb-6">
          <p className="text-sm text-err">{error}</p>
          {app && <p className="mt-1 text-sm text-muted">What you see below is the last answer from the worker.</p>}
        </Card>
      )}
      {loading && <div className="h-40 animate-pulse rounded-xl bg-surface-2" aria-hidden="true" />}

      {app && (
        <>
          {app.error && (
            <Card className="mb-6">
              <p className="break-words text-sm text-err">{app.error}</p>
            </Card>
          )}
          <Tabs tabs={TABS} active={tab} onChange={setTab} label="App sections" />
          <TabPanel id={tab}>
            {tab === 'overview' && <Overview app={app} />}
            {tab === 'activity' && <DeployTimeline appName={app.name} apiPrefix={apiPrefix} />}
            {tab === 'logs' && <LogViewer appName={app.name} appStatus={app.status} apiPrefix={apiPrefix} />}
            {tab === 'metrics' && <MetricsTab app={app} />}
            {tab === 'environment' && <Environment nodeId={nodeId} name={app.name} />}
            {tab === 'domains' && (
              <CustomDomainSection
                appName={app.name}
                currentDomain={app.customDomain}
                onUpdate={refresh}
                apiPrefix={apiPrefix}
              />
            )}
          </TabPanel>
        </>
      )}
    </div>
  );
}

export default NodeAppPage;
