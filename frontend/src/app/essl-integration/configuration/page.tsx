'use client';

import { useState } from 'react';
import { Database, KeyRound, Lock, Pencil } from 'lucide-react';
import { EsslShell, useEssl } from '@/components/essl/EsslShell';
import { ConnectionPill, EmptyState, ErrorBanner, Panel, Pill, SqlPill, TableSkeleton, inputCls, labelCls, tableWrap, td, th, useEsslData } from '@/components/essl/parts';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import api from '@/lib/api';
import { ESSL_LOCATIONS, errorText, fmtDateTime, fmtRelative, locationName, type SourceDevice, type SyncAgent } from '@/lib/esslIntegration';

function Field({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</dt>
      <dd className={`mt-0.5 truncate text-sm text-slate-800 dark:text-slate-100 ${mono ? 'font-mono text-xs' : ''}`}>{value ?? '—'}</dd>
    </div>
  );
}

function EditAgent({ agent, onClose, onSaved }: { agent: SyncAgent; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(agent.name);
  const [locationCode, setLocationCode] = useState(agent.locationCode);
  const [intervalSec, setIntervalSec] = useState(String(agent.syncIntervalSeconds));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.patch(`/essl-integration/agents/${agent.id}`, { name, locationCode, syncIntervalSeconds: Number(intervalSec) });
      onSaved();
      onClose();
    } catch (err) {
      setError(errorText(err, 'Could not save.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={`Edit ${agent.name}`}>
      <div className="space-y-4">
        <ErrorBanner message={error} />
        <div>
          <label className={labelCls} htmlFor="agent-name">Name</label>
          <input id="agent-name" className={inputCls} value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
        </div>
        <div>
          <label className={labelCls} htmlFor="agent-loc">Location</label>
          <select id="agent-loc" className={inputCls} value={locationCode} onChange={(e) => setLocationCode(e.target.value)}>
            {ESSL_LOCATIONS.map((l) => (
              <option key={l.code} value={l.code}>{l.code} — {l.name}</option>
            ))}
          </select>
        </div>
        <div>
          <label className={labelCls} htmlFor="agent-int">Polling interval (seconds, 5–300)</label>
          <input id="agent-int" type="number" min={5} max={300} className={inputCls} value={intervalSec} onChange={(e) => setIntervalSec(e.target.value)} />
          <p className="mt-1 text-xs text-slate-500">The service applies the new interval at its next heartbeat (within 30 seconds).</p>
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          SQL Server address and credentials are stored only on the service computer, encrypted with Windows DPAPI. Change them there with <b>Configure Biometric Sync</b> in the Start menu.
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={save} loading={saving}>Save</Button>
        </div>
      </div>
    </Modal>
  );
}

function AgentConfig({ agent, devices, canEdit, onEdit }: { agent: SyncAgent; devices: SourceDevice[]; canEdit: boolean; onEdit: () => void }) {
  const cols = agent.schema?.columns || {};
  const tables = agent.schema?.logTables || [];
  return (
    <Panel
      title={
        <span className="flex items-center gap-2">
          {agent.name} <ConnectionPill agent={agent} />
        </span>
      }
      subtitle={`${agent.locationCode} — ${locationName(agent.locationCode)}`}
      actions={canEdit && agent.status !== 'REVOKED' ? (
        <Button size="sm" variant="outline" onClick={onEdit}>
          <Pencil className="mr-1.5 h-3.5 w-3.5" /> Edit
        </Button>
      ) : undefined}
    >
      <div className="space-y-5">
        <div>
          <h3 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-600 dark:text-slate-300">
            <Database className="h-3.5 w-3.5" /> SQL Server connection
          </h3>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 md:grid-cols-4">
            <Field label="Server" value={agent.sql.serverLabel} mono />
            <Field label="Authentication" value={agent.sql.authMode} />
            <Field label="Password" value={<span className="inline-flex items-center gap-1 text-slate-500"><Lock className="h-3 w-3" /> Stored encrypted on the service computer</span>} />
            <Field label="Status" value={<SqlPill agent={agent} />} />
          </dl>
          {agent.sql.lastError && agent.connection === 'ONLINE' && agent.sql.status !== 'CONNECTED' && (
            <p className="mt-2 rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300">{agent.sql.lastError}</p>
          )}
        </div>

        <div>
          <h3 className="mb-2 flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-600 dark:text-slate-300">
            <KeyRound className="h-3.5 w-3.5" /> Service and HRMS access
          </h3>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 md:grid-cols-4">
            <Field label="Computer" value={agent.hostname} />
            <Field label="Version" value={agent.agentVersion ? `v${agent.agentVersion}` : null} />
            <Field label="Polling interval" value={`${agent.syncIntervalSeconds} s`} />
            <Field label="API token" value={agent.tokenHint ? `bsa1.${agent.id}.${agent.tokenHint}` : agent.enrollmentPending ? 'Waiting for enrollment' : null} mono />
            <Field label="Token issued" value={fmtDateTime(agent.tokenIssuedAt)} />
            <Field label="Last address" value={agent.lastIp} mono />
            <Field label="Registered" value={`${fmtDateTime(agent.createdAt)}${agent.createdBy ? ` by ${agent.createdBy}` : ''}`} />
            <Field label="Operating system" value={agent.osInfo} />
          </dl>
        </div>

        <div>
          <h3 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-600 dark:text-slate-300">Attendance source (discovered automatically)</h3>
          {!agent.schema ? (
            <p className="text-sm text-slate-500">The service reports the eSSL database structure after its first connection.</p>
          ) : (
            <>
              <dl className="grid grid-cols-2 gap-x-6 gap-y-3 md:grid-cols-4">
                <Field label="Product" value={agent.schema.product} />
                <Field label="Table layout" value={agent.schema.logTableMode === 'monthly' ? 'Monthly tables' : 'Single table'} />
                <Field label="Latest table" value={tables[tables.length - 1]?.name} mono />
                <Field label="Discovered" value={fmtDateTime(agent.schema.discoveredAt)} />
              </dl>
              <div className="mt-3 flex flex-wrap gap-1.5">
                {Object.entries(cols)
                  .filter(([, v]) => typeof v === 'string' && v)
                  .map(([k, v]) => (
                    <span key={k} className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                      {k}: {String(v)}
                    </span>
                  ))}
              </div>
            </>
          )}
        </div>

        <div>
          <h3 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-600 dark:text-slate-300">Terminals ({devices.length})</h3>
          {!devices.length ? (
            <p className="text-sm text-slate-500">No terminals reported yet.</p>
          ) : (
            <div className={tableWrap}>
              <table className="min-w-full">
                <thead className="bg-slate-50 dark:bg-slate-800/60">
                  <tr>
                    <th className={th}>Terminal</th>
                    <th className={th}>Serial number</th>
                    <th className={th}>IP address</th>
                    <th className={th}>Last contact</th>
                    <th className={th}>Last punch</th>
                    <th className={th}>Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {devices.map((d) => (
                    <tr key={d.id}>
                      <td className={td}>{d.name || `Device ${d.sourceDeviceId}`}</td>
                      <td className={td + ' font-mono text-xs'}>{d.serialNumber || '—'}</td>
                      <td className={td + ' font-mono text-xs'}>{d.ipAddress || '—'}</td>
                      <td className={td + ' text-xs'}>{fmtRelative(d.lastPingAt)}</td>
                      <td className={td + ' text-xs'}>{fmtDateTime(d.lastLogAt)}</td>
                      <td className={td}>{d.reachable === null ? <Pill tone="gray">Unknown</Pill> : d.reachable ? <Pill tone="success">Active</Pill> : <Pill tone="danger">No contact</Pill>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </Panel>
  );
}

function ConfigurationBody() {
  const { location, can } = useEssl();
  const params = location ? { locationCode: location } : {};
  const agents = useEsslData<{ agents: SyncAgent[] }>('/essl-integration/agents', params);
  const devices = useEsslData<{ devices: SourceDevice[] }>('/essl-integration/devices', params);
  const [editing, setEditing] = useState<SyncAgent | null>(null);

  if (agents.loading && !agents.data) return <Panel><TableSkeleton rows={8} cols={4} /></Panel>;
  const list = (agents.data?.agents || []).filter((a) => a.status !== 'REVOKED');
  return (
    <div className="space-y-5">
      <ErrorBanner message={agents.error || devices.error} />
      {!list.length ? (
        <Panel>
          <EmptyState title="No sync service configured" hint="Register a service in Service Management, then install it on the computer next to the eSSL SQL Server." />
        </Panel>
      ) : (
        list.map((a) => (
          <AgentConfig key={a.id} agent={a} devices={(devices.data?.devices || []).filter((d) => d.agentId === a.id)} canEdit={can('manage')} onEdit={() => setEditing(a)} />
        ))
      )}
      {editing && <EditAgent agent={editing} onClose={() => setEditing(null)} onSaved={() => void agents.reload()} />}
    </div>
  );
}

export default function EsslConfigurationPage() {
  return (
    <EsslShell title="Device Configuration" description="SQL Server, service and terminal settings. Passwords and tokens are never shown." locationFilter>
      <ConfigurationBody />
    </EsslShell>
  );
}
