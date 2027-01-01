import { FormEvent, useCallback, useEffect, useState } from 'react';
import { Plus, RefreshCw, Server } from 'lucide-react';
import { apiJson, jsonBody } from '../api/client';
import { useConfirm } from '../components/ConfirmDialog';
import { useToast } from '../components/Toast';
import Badge, { BadgeTone } from '../components/ui/Badge';
import Button from '../components/ui/Button';
import Card from '../components/ui/Card';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../components/ui/Dialog';
import EmptyState from '../components/ui/EmptyState';
import Input from '../components/ui/Input';
import { Table, TableBody, TableCell, TableHead, TableHeaderCell, TableRow } from '../components/ui/Table';

/** Mirrors `src/api/managed-nodes-wire.types.ts`. */
interface ManagedNode {
  id: string;
  name: string;
  address: string;
  port: number;
  status: { state: string; message?: string; version?: string; domainSuffix?: string; publicAddresses?: string[] };
}

const STATES: Record<string, { label: string; tone: BadgeTone }> = {
  healthy: { label: 'Healthy', tone: 'ok' },
  'no-tunnel': { label: 'No tunnel', tone: 'err' },
  'no-key': { label: 'Needs a key', tone: 'warn' },
  unreachable: { label: 'Unreachable', tone: 'err' },
  unauthorized: { label: 'Key refused', tone: 'warn' },
  'not-a-worker': { label: 'Not a worker', tone: 'warn' },
  'wrong-node': { label: 'Wrong server', tone: 'err' },
  incompatible: { label: 'Version mismatch', tone: 'warn' },
  'bad-response': { label: 'Bad response', tone: 'err' },
};

const POLL_MS = 15_000;
const EMPTY_FORM = { name: '', address: '', port: '3000', apiKey: '' };

function NodesPage() {
  const [nodes, setNodes] = useState<ManagedNode[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  /** What the dialog edits: a node, or 'new'. */
  const [editing, setEditing] = useState<ManagedNode | 'new' | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [formError, setFormError] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const confirm = useConfirm();
  const { toast } = useToast();

  const load = useCallback(async () => {
    setLoading(true);
    const res = await apiJson<ManagedNode[]>('/admin/nodes');
    setLoading(false);
    if (res.success && Array.isArray(res.data)) {
      setNodes(res.data);
      setLoadError(null);
    } else {
      setLoadError(res.error?.message || 'The nodes could not be loaded');
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  const open = (target: ManagedNode | 'new') => {
    setForm(target === 'new' ? EMPTY_FORM : { name: target.name, address: target.address, port: String(target.port), apiKey: '' });
    setFormError(undefined);
    setEditing(target);
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    setSaving(true);
    setFormError(undefined);
    const body = {
      name: form.name.trim(),
      address: form.address.trim(),
      port: Number(form.port),
      ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
    };
    const res =
      editing === 'new'
        ? await apiJson<ManagedNode>('/admin/nodes', { method: 'POST', ...jsonBody(body) })
        : await apiJson<ManagedNode>(`/admin/nodes/${editing.id}`, { method: 'PUT', ...jsonBody(body) });
    setSaving(false);
    if (!res.success) {
      setFormError(res.error?.message || 'The node was not saved');
      return;
    }
    setEditing(null);
    toast('success', editing === 'new' ? 'Node added' : 'Node saved');
    load();
  };

  const remove = async (node: ManagedNode) => {
    const ok = await confirm({
      title: `Remove ${node.name}?`,
      message:
        'This server stops managing it and forgets its API key. Nothing changes on the worker and its apps keep running. ' +
        'Revoke the API key there as well.',
      confirmText: 'Remove',
      variant: 'danger',
    });
    if (!ok) return;
    const res = await apiJson(`/admin/nodes/${node.id}`, { method: 'DELETE' });
    if (res.success) toast('success', 'Node removed');
    else toast('error', res.error?.message || 'The node was not removed');
    load();
  };

  const set = (field: keyof typeof form) => (e: { target: { value: string } }) =>
    setForm(f => ({ ...f, [field]: e.target.value }));

  return (
    <div className="p-6">
      <div className="mb-6 flex items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-fg">Nodes</h1>
          <p className="mt-1 text-sm text-muted">Worker servers this DROP can reach over its private tunnel</p>
        </div>
        <div className="flex gap-2">
          <Button variant="secondary" onClick={load} loading={loading}>
            {!loading && <RefreshCw className="h-4 w-4" />}
            Refresh
          </Button>
          <Button onClick={() => open('new')}>
            <Plus className="h-4 w-4" /> Add node
          </Button>
        </div>
      </div>

      {loadError && (
        <p role="alert" className="mb-4 text-sm text-err">
          {loadError}
        </p>
      )}

      {nodes && nodes.length === 0 && !loadError && (
        <Card>
          <EmptyState
            icon={Server}
            title="No worker servers yet"
            description="Set a second server up as a worker, make an admin API key on it, then add it here."
          />
        </Card>
      )}

      {nodes && nodes.length > 0 && (
        <Card padded={false} className="overflow-hidden">
          <Table>
            <TableHead>
              <TableRow header>
                <TableHeaderCell>Node</TableHeaderCell>
                <TableHeaderCell>Status</TableHeaderCell>
                <TableHeaderCell className="hidden md:table-cell">Version</TableHeaderCell>
                <TableHeaderCell className="hidden md:table-cell">App domain</TableHeaderCell>
                <TableHeaderCell align="right">Actions</TableHeaderCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {nodes.map(node => {
                const state = STATES[node.status.state] ?? { label: node.status.state, tone: 'neutral' as const };
                return (
                  <TableRow key={node.id}>
                    <TableCell>
                      <div className="font-medium text-fg">{node.name}</div>
                      <div className="font-mono text-xs text-faint">
                        {node.address}:{node.port}
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge tone={state.tone} dot>
                        {state.label}
                      </Badge>
                      {node.status.message && (
                        <p className="mt-1 max-w-md whitespace-normal text-xs text-muted">{node.status.message}</p>
                      )}
                    </TableCell>
                    <TableCell className="hidden text-muted md:table-cell">{node.status.version ?? '-'}</TableCell>
                    <TableCell className="hidden text-muted md:table-cell">
                      <div>{node.status.domainSuffix ?? '-'}</div>
                      {node.status.publicAddresses && (
                        <div className="text-xs text-faint">
                          {node.status.publicAddresses.length > 0
                            ? `Public IP ${node.status.publicAddresses.join(', ')}`
                            : 'No public IP on this server'}
                        </div>
                      )}
                    </TableCell>
                    <TableCell align="right">
                      <div className="flex justify-end gap-2">
                        <Button size="sm" variant="secondary" onClick={() => open(node)} aria-label={`Edit ${node.name}`}>
                          Edit
                        </Button>
                        <Button size="sm" variant="danger" onClick={() => remove(node)} aria-label={`Remove ${node.name}`}>
                          Remove
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </Card>
      )}

      <Dialog open={editing !== null} onOpenChange={isOpen => !isOpen && !saving && setEditing(null)}>
        <DialogContent widthClassName="max-w-md">
          <form onSubmit={save} className="space-y-4">
            <div>
              <DialogTitle>{editing === 'new' ? 'Add a node' : 'Edit node'}</DialogTitle>
              <DialogDescription className="mt-1">
                The API key is stored encrypted and is never shown again.
              </DialogDescription>
            </div>
            <Input label="Name" value={form.name} onChange={set('name')} placeholder="n2" required autoFocus />
            <Input
              label="Tunnel address"
              value={form.address}
              onChange={set('address')}
              placeholder="10.99.0.2"
              hint="The worker's WireGuard IP address, not its public one"
              required
            />
            <Input label="Port" type="number" min={1} max={65535} value={form.port} onChange={set('port')} required />
            <Input
              label="Admin API key"
              type="password"
              autoComplete="off"
              value={form.apiKey}
              onChange={set('apiKey')}
              hint={
                editing === 'new'
                  ? 'Made on the worker, in its Settings'
                  : 'Leave empty to keep the stored key. Needed when the address or port changes'
              }
              required={editing === 'new'}
            />
            {formError && (
              <p role="alert" className="text-sm text-err">
                {formError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => setEditing(null)} disabled={saving}>
                Cancel
              </Button>
              <Button type="submit" loading={saving}>
                {editing === 'new' ? 'Add node' : 'Save'}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default NodesPage;
