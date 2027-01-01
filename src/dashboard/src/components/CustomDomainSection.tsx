import { useEffect, useState } from 'react';
import { Globe } from 'lucide-react';
import { apiJson, jsonBody } from '../api/client';
import { useToast } from './Toast';
import Button from './ui/Button';
import Card from './ui/Card';
import Input from './ui/Input';

/** GET/POST /apps/:name/domain[/verify] (#302). Mirrors src/api/custom-domain.ts. */
interface CustomDomainStatus {
  domain: string | null;
  state: 'none' | 'pending' | 'verified' | 'unverifiable' | 'blocked';
  routed: boolean;
  records: { type: string; name: string; value: string; use: string }[];
  dns: { resolves: boolean; pointsHere: boolean } | null;
  certificate: { status: string; notAfter: string | null; issuer: string } | null;
  message: string;
}

const DOMAIN_STATE_LABEL: Record<CustomDomainStatus['state'], string> = {
  none: 'Not set',
  pending: 'Waiting for DNS',
  verified: 'Verified and routed',
  unverifiable: 'Cannot check DNS',
  blocked: 'Cannot be used',
};

function CustomDomainSection({
  appName,
  currentDomain,
  onUpdate,
  apiPrefix = '',
}: {
  appName: string;
  /** Set for an app on a worker; see `nodeApiPrefix`. */
  apiPrefix?: string;
  currentDomain?: string;
  onUpdate: () => void;
}) {
  const [domain, setDomain] = useState(currentDomain || '');
  const [saving, setSaving] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [status, setStatus] = useState<CustomDomainStatus | null>(null);
  const [loadError, setLoadError] = useState<string | undefined>();
  const { toast } = useToast();

  const path = `${apiPrefix}/apps/${appName}/domain`;

  useEffect(() => {
    let current = true;
    apiJson<CustomDomainStatus>(path).then(json => {
      if (!current) return;
      if (json.success && json.data) setStatus(json.data);
      setLoadError(json.success ? undefined : json.error?.message || 'The domain could not be loaded');
    });
    return () => {
      current = false;
    };
  }, [path]);

  const handleSave = async () => {
    setSaving(true);
    const wanted = domain.trim();
    const json = await apiJson<{ status?: CustomDomainStatus }>(path, {
      method: 'PUT',
      ...jsonBody({ domain: wanted || undefined }),
    });
    setSaving(false);
    if (!json.success) {
      toast('error', json.error?.message || 'Failed');
      return;
    }
    toast('success', wanted ? `Domain set to ${wanted}` : 'Domain removed');
    setLoadError(undefined);
    if (json.data?.status) setStatus(json.data.status);
    onUpdate();
  };

  const handleVerify = async () => {
    setVerifying(true);
    const json = await apiJson<CustomDomainStatus>(`${path}/verify`, { method: 'POST' });
    setVerifying(false);
    if (!json.success || !json.data) {
      toast('error', json.error?.message || 'Verification failed');
      return;
    }
    setStatus(json.data);
    if (json.data.state === 'verified') toast('success', `${json.data.domain} is verified`);
    else toast('info', json.data.message || 'Not verified yet');
  };

  const showRecords = status && (status.state === 'pending' || status.state === 'unverifiable');

  return (
    <Card>
      <div className="mb-3 flex items-center gap-2 text-muted">
        <Globe className="h-4 w-4" />
        <span className="text-sm font-medium">Custom Domain</span>
      </div>
      <div className="flex max-w-md gap-2">
        <div className="flex-1">
          <Input
            type="text"
            value={domain}
            onChange={e => setDomain(e.target.value)}
            placeholder="myapp.example.com"
            aria-label="Custom domain"
          />
        </div>
        <Button variant="primary" onClick={handleSave} loading={saving}>
          Save
        </Button>
      </div>

      {loadError && (
        <p role="alert" className="mt-3 text-sm text-err">
          {loadError}
        </p>
      )}

      {status && status.state !== 'none' && (
        <div className="mt-4 space-y-3 text-sm">
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-medium">{DOMAIN_STATE_LABEL[status.state]}</span>
            {status.state !== 'verified' && status.state !== 'blocked' && (
              <Button variant="secondary" onClick={handleVerify} loading={verifying}>
                Verify DNS
              </Button>
            )}
          </div>
          <p className="text-muted">{status.message}</p>

          {showRecords && status.records.length > 0 && (
            <div className="overflow-x-auto">
              <p className="mb-1 text-xs text-muted">
                Create ONE of these records at your DNS provider, then verify:
              </p>
              <table className="text-xs">
                <tbody>
                  {status.records.map(r => (
                    <tr key={`${r.type}-${r.value}`}>
                      <td className="pr-3 font-mono">{r.type}</td>
                      <td className="pr-3 font-mono">{r.name}</td>
                      <td className="pr-3 font-mono">{r.value}</td>
                      <td className="text-muted">{r.use}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {status.certificate && (
            <p className="text-xs text-muted">
              Certificate: {status.certificate.status}
              {status.certificate.notAfter &&
                ` · expires ${new Date(status.certificate.notAfter).toLocaleDateString()}`}
            </p>
          )}
        </div>
      )}
    </Card>
  );
}

export default CustomDomainSection;
