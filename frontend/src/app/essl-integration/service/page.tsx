'use client';

import { useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, ArrowUpCircle, Copy, Download, Pause, Play, Plus, RefreshCcw, RotateCcw, Stethoscope, Users } from 'lucide-react';
import { EsslShell, useEssl } from '@/components/essl/EsslShell';
import { ConnectionPill, EmptyState, ErrorBanner, Panel, Pill, SqlPill, TableSkeleton, inputCls, labelCls, tableWrap, td, th, useEsslData } from '@/components/essl/parts';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { Modal } from '@/components/ui/Modal';
import api from '@/lib/api';
import {
  COMMAND_LABEL,
  ESSL_LOCATIONS,
  SERVICE_STATE_LABEL,
  compareVersions,
  errorText,
  fmtDateTime,
  fmtNumber,
  fmtRelative,
  locationName,
  type AgentCommand,
  type SyncAgent,
  type SyncEvent,
} from '@/lib/esslIntegration';

const CMD_TONE: Record<string, string> = { PENDING: 'gray', DELIVERED: 'info', DONE: 'success', FAILED: 'danger', EXPIRED: 'gray' };

function EnrollmentCode({ code, expiresAt }: { code: string; expiresAt?: string | null }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3 rounded-xl border-2 border-dashed border-[#1346a1]/30 bg-[#1346a1]/5 px-4 py-3 dark:border-sky-500/30 dark:bg-sky-500/10">
        <span className="font-mono text-xl font-bold tracking-[0.15em] text-[#0b1c30] dark:text-slate-100">{code}</span>
        <Button
          size="sm"
          variant="outline"
          onClick={async () => {
            await navigator.clipboard.writeText(code);
            setCopied(true);
          }}
        >
          <Copy className="mr-1 h-3.5 w-3.5" /> {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <p className="text-xs text-slate-600 dark:text-slate-300">
        This code is shown only once, works for one installation and expires {expiresAt ? fmtDateTime(expiresAt) : 'in 48 hours'}. Enter it in the
        setup wizard of <b>BSC HRMS Biometric Sync</b> on the computer next to the eSSL SQL Server. If it is lost, issue a new one here.
      </p>
      <Link href="/essl-integration/installer" className="inline-flex items-center gap-1 text-xs font-semibold text-[#1346a1] hover:underline dark:text-sky-300">
        <Download className="h-3.5 w-3.5" /> Installer and setup guide
      </Link>
    </div>
  );
}

function RegisterDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState('');
  const [locationCode, setLocationCode] = useState('BEL');
  const [intervalSec, setIntervalSec] = useState('10');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ code: string; agent: SyncAgent } | null>(null);

  const create = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await api.post('/essl-integration/agents', {
        name: name.trim() || `${locationName(locationCode)} eSSL sync`,
        locationCode,
        syncIntervalSeconds: Number(intervalSec),
      });
      setResult({ code: res.data.enrollmentCode, agent: res.data.agent });
      onDone();
    } catch (err) {
      setError(errorText(err, 'Could not register the service.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={result ? 'Service registered' : 'Register a sync service'}>
      {result ? (
        <div className="space-y-4">
          <p className="text-sm text-slate-600 dark:text-slate-300">
            <b>{result.agent.name}</b> ({result.agent.locationCode}) is waiting to be installed.
          </p>
          <EnrollmentCode code={result.code} expiresAt={result.agent.enrollmentExpiresAt} />
          <div className="flex justify-end">
            <Button onClick={onClose}>Done</Button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <ErrorBanner message={error} />
          <div>
            <label className={labelCls} htmlFor="reg-loc">Location</label>
            <select id="reg-loc" className={inputCls} value={locationCode} onChange={(e) => setLocationCode(e.target.value)}>
              {ESSL_LOCATIONS.map((l) => (
                <option key={l.code} value={l.code}>{l.code} — {l.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="reg-name">Name</label>
            <input id="reg-name" className={inputCls} placeholder={`${locationName(locationCode)} eSSL sync`} value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
          </div>
          <div>
            <label className={labelCls} htmlFor="reg-int">Polling interval (seconds)</label>
            <input id="reg-int" type="number" min={5} max={300} className={inputCls} value={intervalSec} onChange={(e) => setIntervalSec(e.target.value)} />
            <p className="mt-1 text-xs text-slate-500">How often new punches are read from SQL Server. 5–15 seconds is typical.</p>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button onClick={create} loading={saving}>Register and get enrollment code</Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

function ResyncDialog({ agent, onClose, send }: { agent: SyncAgent; onClose: () => void; send: (cmd: string, payload?: any) => Promise<void> }) {
  const [from, setFrom] = useState(() => new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10));
  const [busy, setBusy] = useState(false);
  return (
    <Modal open onClose={onClose} title={`Re-read history — ${agent.name}`}>
      <div className="space-y-4">
        <p className="text-sm text-slate-600 dark:text-slate-300">
          The service reads every punch from this date again. Punches already in the HRMS are recognised and skipped as duplicates, so attendance is not doubled. Use this after restoring the eSSL database or fixing a mapping problem.
        </p>
        <div>
          <label className={labelCls} htmlFor="resync-from">Read again from</label>
          <input id="resync-from" type="date" className={inputCls} value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            loading={busy}
            onClick={async () => {
              setBusy(true);
              await send('RESYNC', { from });
              setBusy(false);
              onClose();
            }}
          >
            Re-read history
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function DiagnosticsDialog({ agent, onClose }: { agent: SyncAgent; onClose: () => void }) {
  const { data, error, loading } = useEsslData<{ at: string | null; snapshot: any }>(`/essl-integration/agents/${agent.id}/diagnostics`);
  const text = data?.snapshot ? JSON.stringify(data.snapshot, null, 2) : '';
  return (
    <Modal open onClose={onClose} title={`Diagnostics — ${agent.name}`} className="max-w-4xl">
      <div className="space-y-3">
        <ErrorBanner message={error} />
        {loading && !data ? (
          <TableSkeleton rows={6} cols={1} />
        ) : !data?.snapshot ? (
          <p className="text-sm text-slate-500">No diagnostics collected yet. Use “Collect diagnostics”; the service uploads them within 30 seconds.</p>
        ) : (
          <>
            <div className="flex items-center justify-between text-xs text-slate-500">
              <span>Collected {fmtDateTime(data.at)} · contains no passwords or tokens</span>
              <Button
                size="xs"
                variant="outline"
                onClick={() => {
                  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `essl-sync-diagnostics-${agent.locationCode}-${(data.at || '').slice(0, 10)}.json`;
                  a.click();
                  URL.revokeObjectURL(url);
                }}
              >
                <Download className="mr-1 h-3.5 w-3.5" /> Download
              </Button>
            </div>
            <pre className="max-h-[60vh] overflow-auto rounded-lg bg-slate-950 p-3 text-[11px] leading-relaxed text-slate-200">{text}</pre>
          </>
        )}
      </div>
    </Modal>
  );
}

function AgentDetail({ agent }: { agent: SyncAgent }) {
  const { data, loading } = useEsslData<{ commands: AgentCommand[]; events: SyncEvent[] }>(`/essl-integration/agents/${agent.id}`);
  if (loading && !data) return <TableSkeleton rows={4} cols={4} />;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <div>
        <h4 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-500">Recent events</h4>
        {!data?.events.length ? (
          <p className="text-sm text-slate-500">No events yet.</p>
        ) : (
          <ul className="space-y-1.5">
            {data.events.slice(0, 8).map((e) => (
              <li key={e.id} className="flex gap-2 text-xs">
                <Pill tone={e.level === 'ERROR' ? 'danger' : e.level === 'WARN' ? 'warning' : 'info'}>{e.level}</Pill>
                <span className="min-w-0 flex-1 text-slate-700 dark:text-slate-200">{e.message}</span>
                <span className="whitespace-nowrap text-slate-400">{fmtRelative(e.occurredAt || e.createdAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {!!data?.commands && (
        <div>
          <h4 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-500">Commands</h4>
          {!data.commands.length ? (
            <p className="text-sm text-slate-500">No commands sent yet.</p>
          ) : (
            <div className={tableWrap}>
              <table className="min-w-full">
                <thead className="bg-slate-50 dark:bg-slate-800/60">
                  <tr>
                    <th className={th}>Command</th>
                    <th className={th}>By</th>
                    <th className={th}>Sent</th>
                    <th className={th}>Result</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {data.commands.slice(0, 8).map((c) => (
                    <tr key={c.id}>
                      <td className={td + ' text-xs'}>{COMMAND_LABEL[c.command] || c.command}</td>
                      <td className={td + ' text-xs'}>{c.requestedBy || '—'}</td>
                      <td className={td + ' whitespace-nowrap text-xs'}>{fmtRelative(c.requestedAt)}</td>
                      <td className={td + ' text-xs'}>
                        <Pill tone={CMD_TONE[c.status]}>{c.status}</Pill>
                        {c.resultMessage && <p className="mt-0.5 text-slate-500">{c.resultMessage}</p>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function AgentCard({ agent, latestVersion, onChanged }: { agent: SyncAgent; latestVersion: string | null; onChanged: () => void }) {
  const { can } = useEssl();
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [code, setCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [dialog, setDialog] = useState<null | 'resync' | 'diagnostics' | 'revoke' | 'restart'>(null);
  const [expanded, setExpanded] = useState(false);
  const installed = agent.status === 'ACTIVE';
  const online = agent.connection === 'ONLINE';
  const updateAvailable = installed && latestVersion && agent.agentVersion && compareVersions(latestVersion, agent.agentVersion) > 0;

  const send = async (command: string, payload?: any) => {
    setBusy(command);
    setMessage(null);
    try {
      await api.post(`/essl-integration/agents/${agent.id}/commands`, { command, payload });
      setMessage({ ok: true, text: `${COMMAND_LABEL[command]}: sent. ${online ? 'The service picks it up within 30 seconds.' : 'It will run when the service is back online (commands expire after 24 hours).'}` });
      onChanged();
    } catch (err) {
      setMessage({ ok: false, text: errorText(err, 'The command could not be sent.') });
    } finally {
      setBusy(null);
    }
  };

  const newCode = async () => {
    setBusy('code');
    try {
      const res = await api.post(`/essl-integration/agents/${agent.id}/enrollment-code`);
      setCode({ code: res.data.enrollmentCode, expiresAt: res.data.expiresAt });
    } catch (err) {
      setMessage({ ok: false, text: errorText(err, 'Could not issue a new code.') });
    } finally {
      setBusy(null);
    }
  };

  const revoke = async () => {
    setBusy('revoke');
    try {
      await api.post(`/essl-integration/agents/${agent.id}/revoke`);
      setDialog(null);
      onChanged();
    } catch (err) {
      setMessage({ ok: false, text: errorText(err, 'Could not revoke the service.') });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Panel
      title={
        <span className="flex flex-wrap items-center gap-2">
          {agent.name} <ConnectionPill agent={agent} />
          {updateAvailable && (
            <Pill tone="info">
              <ArrowUpCircle className="mr-1 h-3 w-3" /> v{latestVersion} available
            </Pill>
          )}
        </span>
      }
      subtitle={`${agent.locationCode} — ${locationName(agent.locationCode)}${agent.hostname ? ` · ${agent.hostname}` : ''}`}
      actions={
        <button type="button" onClick={() => setExpanded(!expanded)} className="text-xs font-semibold text-[#1346a1] hover:underline dark:text-sky-300">
          {expanded ? 'Hide details' : 'Events & commands'}
        </button>
      }
    >
      <div className="space-y-4">
        {message && (
          <div className={`rounded-lg px-3 py-2 text-sm ${message.ok ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300' : 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300'}`}>
            {message.text}
          </div>
        )}

        {!installed && agent.status !== 'REVOKED' && (
          <div className="rounded-lg border border-sky-200 bg-sky-50 px-4 py-3 text-sm text-sky-800 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-200">
            Waiting for installation{agent.enrollmentExpiresAt ? ` · enrollment code valid until ${fmtDateTime(agent.enrollmentExpiresAt)}` : ''}.
          </div>
        )}
        {code && <EnrollmentCode code={code.code} expiresAt={code.expiresAt} />}

        {installed && (
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm md:grid-cols-4 xl:grid-cols-6">
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Service</dt>
              <dd className="mt-0.5">{online ? SERVICE_STATE_LABEL[agent.serviceState || 'RUNNING'] || agent.serviceState : 'Not reporting'}</dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Heartbeat</dt>
              <dd className="mt-0.5" title={fmtDateTime(agent.lastHeartbeatAt)}>{fmtRelative(agent.lastHeartbeatAt)}</dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Running since</dt>
              <dd className="mt-0.5">{online ? fmtDateTime(agent.startedAt) : '—'}</dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Version</dt>
              <dd className="mt-0.5">{agent.agentVersion ? `v${agent.agentVersion}` : '—'}</dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">SQL Server</dt>
              <dd className="mt-0.5"><SqlPill agent={agent} /></dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Last upload</dt>
              <dd className="mt-0.5">{fmtRelative(agent.lastSuccessAt)}</dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Waiting to upload</dt>
              <dd className="mt-0.5 tabular-nums">{fmtNumber(agent.queueDepth)}</dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Failed records</dt>
              <dd className={`mt-0.5 tabular-nums ${agent.deadLetterCount ? 'font-semibold text-red-600' : ''}`}>{fmtNumber(agent.deadLetterCount)}</dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Uploaded</dt>
              <dd className="mt-0.5 tabular-nums">{fmtNumber(agent.totals.uploaded)}</dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">New attendance</dt>
              <dd className="mt-0.5 tabular-nums">{fmtNumber(agent.totals.inserted)}</dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Interval</dt>
              <dd className="mt-0.5">{agent.syncIntervalSeconds} s</dd>
            </div>
            <div>
              <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Diagnostics</dt>
              <dd className="mt-0.5">{agent.diagnosticsAt ? fmtRelative(agent.diagnosticsAt) : 'none'}</dd>
            </div>
          </dl>
        )}

        {installed && online && (agent.sql.lastError || agent.apiLastError) && agent.serviceState !== 'RUNNING' && (
          <div className="flex gap-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{agent.sql.lastError || agent.apiLastError}</span>
          </div>
        )}
        {installed && !online && (
          <div className="flex gap-2 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              No heartbeat since {fmtDateTime(agent.lastHeartbeatAt)}. The service is stopped, the computer is off, or it cannot reach the HRMS. Punches are not lost: they stay in eSSL and are read when the service is back. On that computer use <b>Start Service</b> or <b>Service Status</b> from the Start menu.
            </span>
          </div>
        )}

        {can('manage') && agent.status !== 'REVOKED' && (
          <div className="flex flex-wrap gap-2 border-t border-slate-100 pt-3 dark:border-slate-800">
            {installed && (
              <>
                {agent.paused ? (
                  <Button size="sm" variant="success" loading={busy === 'RESUME'} onClick={() => send('RESUME')}>
                    <Play className="mr-1 h-3.5 w-3.5" /> Resume
                  </Button>
                ) : (
                  <Button size="sm" variant="outline" loading={busy === 'PAUSE'} onClick={() => send('PAUSE')}>
                    <Pause className="mr-1 h-3.5 w-3.5" /> Pause
                  </Button>
                )}
                <Button size="sm" variant="outline" loading={busy === 'RESTART'} onClick={() => setDialog('restart')}>
                  <RotateCcw className="mr-1 h-3.5 w-3.5" /> Restart
                </Button>
                {agent.deadLetterCount > 0 && (
                  <Button size="sm" variant="outline" loading={busy === 'RETRY_FAILED'} onClick={() => send('RETRY_FAILED')}>
                    <RefreshCcw className="mr-1 h-3.5 w-3.5" /> Retry failed ({fmtNumber(agent.deadLetterCount)})
                  </Button>
                )}
                <Button size="sm" variant="outline" onClick={() => setDialog('resync')}>
                  <RefreshCcw className="mr-1 h-3.5 w-3.5" /> Re-read history
                </Button>
                <Button size="sm" variant="outline" loading={busy === 'REFRESH_MASTER'} onClick={() => send('REFRESH_MASTER')}>
                  <Users className="mr-1 h-3.5 w-3.5" /> Refresh employees & terminals
                </Button>
                <Button size="sm" variant="outline" loading={busy === 'COLLECT_DIAGNOSTICS'} onClick={() => send('COLLECT_DIAGNOSTICS')}>
                  <Stethoscope className="mr-1 h-3.5 w-3.5" /> Collect diagnostics
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setDialog('diagnostics')}>
                  View diagnostics
                </Button>
                <Button size="sm" variant="ghost" loading={busy === 'ROTATE_TOKEN'} onClick={() => send('ROTATE_TOKEN')}>
                  Rotate API token
                </Button>
              </>
            )}
            <Button size="sm" variant="ghost" loading={busy === 'code'} onClick={newCode}>
              {installed ? 'New enrollment code (reinstall)' : 'New enrollment code'}
            </Button>
            {can('revoke') && (
              <Button size="sm" variant="ghost" className="text-red-600 hover:text-red-700" onClick={() => setDialog('revoke')}>
                Revoke
              </Button>
            )}
          </div>
        )}

        {expanded && <AgentDetail agent={agent} />}
      </div>

      {dialog === 'resync' && <ResyncDialog agent={agent} onClose={() => setDialog(null)} send={send} />}
      {dialog === 'diagnostics' && <DiagnosticsDialog agent={agent} onClose={() => setDialog(null)} />}
      <ConfirmDialog
        open={dialog === 'restart'}
        title="Restart the sync service?"
        message="The service finishes its current step, saves its position and restarts within about a minute. No punches are lost."
        confirmLabel="Restart"
        loading={busy === 'RESTART'}
        onConfirm={async () => {
          await send('RESTART');
          setDialog(null);
        }}
        onCancel={() => setDialog(null)}
      />
      <ConfirmDialog
        open={dialog === 'revoke'}
        title={`Revoke ${agent.name}?`}
        message="Its API token stops working immediately and it can no longer upload attendance. Attendance already received is kept. To use this computer again, register a new service and reinstall."
        confirmLabel="Revoke"
        tone="danger"
        loading={busy === 'revoke'}
        onConfirm={revoke}
        onCancel={() => setDialog(null)}
      />
    </Panel>
  );
}

function ServiceBody() {
  const { location, can } = useEssl();
  const { data, error, loading, reload } = useEsslData<{ agents: SyncAgent[] }>('/essl-integration/agents', location ? { locationCode: location } : {});
  const installer = useEsslData<{ manifest: { version: string } | null }>('/essl-integration/installer');
  const [registering, setRegistering] = useState(false);
  const [showRevoked, setShowRevoked] = useState(false);
  const agents = (data?.agents || []).filter((a) => showRevoked || a.status !== 'REVOKED');
  const revokedCount = (data?.agents || []).filter((a) => a.status === 'REVOKED').length;

  return (
    <div className="space-y-5">
      <ErrorBanner message={error} />
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
        <span>
          Commands reach a service with its next heartbeat (every 30 seconds). A stopped service cannot receive commands: start it on its computer with <b>Start Service</b> in the Start menu. It also starts automatically with Windows.
        </span>
        <div className="flex items-center gap-2">
          {revokedCount > 0 && (
            <button type="button" className="font-semibold text-slate-500 hover:underline" onClick={() => setShowRevoked(!showRevoked)}>
              {showRevoked ? 'Hide' : 'Show'} {revokedCount} revoked
            </button>
          )}
          {can('manage') && (
            <Button size="sm" onClick={() => setRegistering(true)}>
              <Plus className="mr-1 h-3.5 w-3.5" /> Register sync service
            </Button>
          )}
        </div>
      </div>

      {loading && !data ? (
        <Panel>
          <TableSkeleton rows={6} cols={6} />
        </Panel>
      ) : !agents.length ? (
        <Panel>
          <EmptyState title="No sync service registered" hint="Register one per location. You get a one-time enrollment code to enter in the installer." />
        </Panel>
      ) : (
        agents.map((a) => <AgentCard key={a.id} agent={a} latestVersion={installer.data?.manifest?.version || null} onChanged={() => void reload()} />)
      )}

      {registering && <RegisterDialog onClose={() => setRegistering(false)} onDone={() => void reload()} />}
    </div>
  );
}

export default function EsslServicePage() {
  return (
    <EsslShell title="Service Management" description="Status and remote control of the BSC HRMS Biometric Sync Windows services." locationFilter>
      <ServiceBody />
    </EsslShell>
  );
}
