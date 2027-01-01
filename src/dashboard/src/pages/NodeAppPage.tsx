import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Activity, ArrowLeft, History, LayoutDashboard, Server, Terminal } from 'lucide-react';
import DeployTimeline from '../components/DeployTimeline';
import LogViewer from '../components/LogViewer';
import MetricsTab from '../components/MetricsTab';
import StatusBadge from '../components/StatusBadge';
import Tabs, { TabDef, TabPanel } from '../components/Tabs';
import Badge from '../components/ui/Badge';
import Card from '../components/ui/Card';
import { appLinkInfo } from '../api/client';
import { NodeApp, nodeApiPrefix, useNodeApp } from '../hooks/useApi';

const TABS: TabDef[] = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'activity', label: 'Activity', icon: History },
  { id: 'logs', label: 'Logs', icon: Terminal },
  { id: 'metrics', label: 'Metrics', icon: Activity },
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

/** An app on a worker, read through this server. Changing it is done on the worker. */
function NodeAppPage() {
  const { nodeId = '', name = '' } = useParams<{ nodeId: string; name: string }>();
  const { app, loading, error } = useNodeApp(nodeId, name);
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
          </TabPanel>
        </>
      )}
    </div>
  );
}

export default NodeAppPage;
