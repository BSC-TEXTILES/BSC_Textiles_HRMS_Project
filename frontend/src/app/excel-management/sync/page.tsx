'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { CheckCircle2, Clock, FolderSync, PauseCircle, PlayCircle, RefreshCcw, ShieldCheck } from 'lucide-react';
import { ExcelShell, useExcel } from '@/components/excel/ExcelShell';
import { EmptyState, JobProgress, JobStatusPill, Pagination, Panel, Pill, StatCard, TableSkeleton, TriggerLabel, td, th } from '@/components/excel/parts';
import { Button } from '@/components/ui/Button';
import api from '@/lib/api';
import { errorTextSync, fieldLabel, fmtDateTime, fmtRelative, type JobView } from '@/lib/excelSync';

const REASON_LABEL: Record<string, string> = {
  SENSITIVE_FIELD: 'Bank / statutory detail',
  STATUS_CHANGE: 'Status change',
  REACTIVATION: 'Reactivation',
  IDENTITY_CONFLICT: 'Name does not match the ID',
  UNCERTAIN_MATCH: 'Uncertain match',
};

const SCHEDULE_TEXT = (s: any): string => {
  if (!s) return '—';
  switch (s.mode) {
    case 'INTERVAL':
      return `Every ${s.intervalMinutes} minutes`;
    case 'DAILY':
      return `Daily at ${s.dailyTime} IST`;
    case 'CUSTOM': {
      const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      return `Every ${s.customIntervalMinutes} min, ${s.customWindowStart}–${s.customWindowEnd} IST, ${(s.customDays || []).map((d: number) => days[d]).join(' ')}`;
    }
    default:
      return 'Manual (uploads and Sync Now)';
  }
};

function SyncBody() {
  const { can, live, reloadMe } = useExcel();
  const [config, setConfig] = useState<any>(null);
  const [dash, setDash] = useState<any>(null);
  const [pending, setPending] = useState<{ items: any[]; total: number; limit: number } | null>(null);
  const [pendingPage, setPendingPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [c, d] = await Promise.all([api.get('/excel-sync/config'), api.get('/excel-sync/dashboard')]);
      setConfig(c.data);
      setDash(d.data);
    } catch (err) {
      toast.error(errorTextSync(err, 'Could not load synchronisation status'));
    }
  }, []);

  const loadPending = useCallback(async () => {
    try {
      const res = await api.get('/excel-sync/pending', { params: { status: 'PENDING', page: pendingPage, limit: 25 } });
      setPending(res.data);
    } catch {
      setPending({ items: [], total: 0, limit: 25 });
    }
  }, [pendingPage]);

  useEffect(() => {
    void load();
  }, [load, live.version]);
  useEffect(() => {
    void loadPending();
  }, [loadPending, live.version]);

  const runnable = config && (config.status === 'ACTIVE' || config.status === 'PAUSED');

  const syncNow = async (full: boolean) => {
    setBusy(full ? 'full' : 'sync');
    try {
      const res = await api.post('/excel-sync/sync-now', { full });
      if (res.data.queued?.length) toast.success(res.data.message);
      else toast(res.data.message, { icon: 'ℹ️' });
      await load();
    } catch (err) {
      toast.error(errorTextSync(err, 'Synchronisation could not be started'));
    } finally {
      setBusy(null);
    }
  };

  const togglePause = async () => {
    setBusy('pause');
    try {
      const action = config.status === 'PAUSED' ? 'resume' : 'pause';
      const res = await api.post(`/excel-sync/config/${action}`);
      setConfig(res.data);
      await reloadMe();
      toast.success(action === 'pause' ? 'Automatic synchronisation paused' : 'Automatic synchronisation resumed');
    } catch (err) {
      toast.error(errorTextSync(err, 'Could not change the status'));
    } finally {
      setBusy(null);
    }
  };

  const decide = async (decision: 'APPROVED' | 'REJECTED', ids: string[]) => {
    if (!ids.length) return;
    setBusy(decision);
    try {
      const res = await api.post('/excel-sync/pending/decide', { ids, decision });
      const r = res.data;
      toast.success(decision === 'APPROVED' ? `${r.applied} change(s) applied` : `${r.rejected} change(s) rejected`);
      if (r.skipped) toast(`${r.skipped} item(s) were already decided`, { icon: 'ℹ️' });
      setSelected(new Set());
      await loadPending();
    } catch (err) {
      toast.error(errorTextSync(err, 'Could not save the decision'));
    } finally {
      setBusy(null);
    }
  };

  const running: JobView | null = dash?.sync?.runningJob || null;
  const s = config?.settings;

  return (
    <div className="space-y-5">
      {config && !runnable && (
        <div className="flex flex-col gap-3 rounded-xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-900 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-100 sm:flex-row sm:items-center sm:justify-between">
          <p>Automatic synchronisation starts after the one-time setup is confirmed by a Super Admin.</p>
          {can('settings') && (
            <Link href="/excel-management/settings">
              <Button size="sm">Open setup</Button>
            </Link>
          )}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard label="Status" value={config ? (config.status === 'ACTIVE' ? 'Active' : config.status === 'PAUSED' ? 'Paused' : config.status === 'DRAFT' ? 'Awaiting confirmation' : 'Not configured') : undefined} icon={ShieldCheck} tone={config?.status === 'ACTIVE' ? 'green' : 'amber'} loading={!config} />
        <StatCard label="Last successful sync" value={config ? fmtRelative(config.lastSuccessAt) : undefined} hint={config?.lastSuccessAt ? fmtDateTime(config.lastSuccessAt) : undefined} icon={CheckCircle2} tone="green" loading={!config} />
        <StatCard label="Next scheduled run" value={config ? (config.nextRunAt && config.status === 'ACTIVE' ? fmtRelative(config.nextRunAt) : '—') : undefined} hint={config?.nextRunAt ? fmtDateTime(config.nextRunAt) : undefined} icon={Clock} tone="sky" loading={!config} />
        <StatCard label="Awaiting approval" value={pending?.total} icon={ShieldCheck} tone="amber" loading={!pending} />
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <Panel
          title="Synchronisation control"
          className="lg:col-span-1"
        >
          {!config ? (
            <TableSkeleton rows={5} cols={2} />
          ) : (
            <div className="space-y-4">
              <dl className="space-y-2 text-sm">
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-500 dark:text-slate-400">Source</dt>
                  <dd className="text-right font-medium text-slate-800 dark:text-slate-100">{s?.source.type === 'FOLDER' ? 'Shared folder' : 'Uploaded files'}</dd>
                </div>
                {s?.source.type === 'FOLDER' && (
                  <div className="flex justify-between gap-3">
                    <dt className="text-slate-500 dark:text-slate-400">Folder</dt>
                    <dd className="break-all text-right font-mono text-xs text-slate-700 dark:text-slate-200">
                      {s.source.folderPath} <span className="text-slate-400">({s.source.filePattern})</span>
                    </dd>
                  </div>
                )}
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-500 dark:text-slate-400">Schedule</dt>
                  <dd className="text-right font-medium text-slate-800 dark:text-slate-100">{SCHEDULE_TEXT(s?.schedule)}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-500 dark:text-slate-400">Folder watch</dt>
                  <dd className="text-right font-medium text-slate-800 dark:text-slate-100">{s?.schedule.watchFolder ? 'On — new files sync automatically' : 'Off'}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-500 dark:text-slate-400">Last folder check</dt>
                  <dd className="text-right text-slate-700 dark:text-slate-200">{fmtRelative(config.lastCheckedAt)}</dd>
                </div>
                <div className="flex justify-between gap-3">
                  <dt className="text-slate-500 dark:text-slate-400">Confirmed</dt>
                  <dd className="text-right text-slate-700 dark:text-slate-200">
                    {config.confirmedByName ? `${config.confirmedByName}, ${fmtDateTime(config.confirmedAt)}` : '—'}
                  </dd>
                </div>
              </dl>
              {can('upload') && (
                <div className="grid gap-2">
                  <Button onClick={() => syncNow(false)} loading={busy === 'sync'} disabled={!runnable || Boolean(busy)}>
                    <RefreshCcw className="h-4 w-4" /> Sync Now
                  </Button>
                  <Button variant="outline" onClick={() => syncNow(true)} loading={busy === 'full'} disabled={!runnable || Boolean(busy)} title="Re-applies the latest source file row by row, including rows that look unchanged">
                    <FolderSync className="h-4 w-4" /> Full re-sync of latest file
                  </Button>
                </div>
              )}
              {can('settings') && runnable && (
                <Button variant={config.status === 'PAUSED' ? 'success' : 'secondary'} className="w-full" onClick={togglePause} loading={busy === 'pause'} disabled={Boolean(busy)}>
                  {config.status === 'PAUSED' ? <PlayCircle className="h-4 w-4" /> : <PauseCircle className="h-4 w-4" />}
                  {config.status === 'PAUSED' ? 'Resume automatic sync' : 'Pause automatic sync'}
                </Button>
              )}
              {config.status === 'PAUSED' && <p className="text-xs text-amber-700 dark:text-amber-300">Paused: schedules and folder watching are stopped. Uploads and Sync Now still work.</p>}
            </div>
          )}
        </Panel>

        <Panel title="Current and recent synchronisations" className="lg:col-span-2" bodyClassName="p-0" actions={<Link href="/excel-management/history" className="text-xs font-semibold text-[#1346a1] hover:underline dark:text-sky-300">Import history</Link>}>
          {running && (
            <div className="border-b border-slate-100 p-4 dark:border-slate-800">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="truncate text-sm font-semibold">{running.sourceName || running.jobRef}</span>
                <JobStatusPill status={live.jobs[running.jobRef]?.status || running.status} />
              </div>
              <JobProgress job={running} live={live.jobs[running.jobRef]} />
            </div>
          )}
          {!dash ? (
            <div className="p-4"><TableSkeleton rows={5} cols={5} /></div>
          ) : dash.recentJobs.length === 0 ? (
            <EmptyState title="Nothing synchronised yet" />
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
                <thead>
                  <tr>
                    <th className={th}>File</th>
                    <th className={th}>Trigger</th>
                    <th className={th}>Status</th>
                    <th className={`${th} text-right`}>New / updated / failed</th>
                    <th className={th}>When</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50 dark:divide-slate-800/60">
                  {dash.recentJobs.map((j: JobView) => (
                    <tr key={j.jobRef}>
                      <td className={`${td} max-w-[240px] truncate`}>
                        <Link href={`/excel-management/history?job=${encodeURIComponent(j.jobRef)}`} className="font-medium text-[#1346a1] hover:underline dark:text-sky-300">
                          {j.sourceName || j.jobRef}
                        </Link>
                      </td>
                      <td className={td}><TriggerLabel trigger={j.trigger} /></td>
                      <td className={td}><JobStatusPill status={live.jobs[j.jobRef]?.status || j.status} /></td>
                      <td className={`${td} text-right tabular-nums text-xs`}>
                        {j.created} / {j.updated} / <span className={j.failed ? 'text-red-600 dark:text-red-400' : ''}>{j.failed}</span>
                      </td>
                      <td className={`${td} whitespace-nowrap text-xs text-slate-500`}>{fmtRelative(j.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>

      <Panel
        title="Changes awaiting approval"
        subtitle="Sensitive details, reactivations and identity conflicts are never applied automatically. Everything else in the same row has already been synchronised."
        bodyClassName="p-0"
        actions={
          can('approve') && selected.size > 0 ? (
            <>
              <Button size="xs" variant="danger" onClick={() => decide('REJECTED', [...selected])} loading={busy === 'REJECTED'}>
                Reject {selected.size}
              </Button>
              <Button size="xs" variant="success" onClick={() => decide('APPROVED', [...selected])} loading={busy === 'APPROVED'}>
                Approve {selected.size}
              </Button>
            </>
          ) : undefined
        }
      >
        {!pending ? (
          <div className="p-4"><TableSkeleton rows={4} cols={6} /></div>
        ) : pending.items.length === 0 ? (
          <EmptyState icon={CheckCircle2} title="Nothing is waiting for approval" />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
                <thead>
                  <tr>
                    {can('approve') && (
                      <th className={`${th} w-8`}>
                        <input
                          type="checkbox"
                          aria-label="Select all"
                          checked={pending.items.length > 0 && pending.items.every((p) => selected.has(p.id))}
                          onChange={(e) => setSelected(e.target.checked ? new Set(pending.items.map((p) => p.id)) : new Set())}
                        />
                      </th>
                    )}
                    <th className={th}>Employee</th>
                    <th className={th}>Field</th>
                    <th className={th}>Current</th>
                    <th className={th}>From file</th>
                    <th className={th}>Reason</th>
                    <th className={th}>Job</th>
                    {can('approve') && <th className={th} />}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50 dark:divide-slate-800/60">
                  {pending.items.map((p) => (
                    <tr key={p.id}>
                      {can('approve') && (
                        <td className={td}>
                          <input
                            type="checkbox"
                            aria-label={`Select ${p.employeeCode} ${p.field}`}
                            checked={selected.has(p.id)}
                            onChange={(e) => {
                              const next = new Set(selected);
                              if (e.target.checked) next.add(p.id);
                              else next.delete(p.id);
                              setSelected(next);
                            }}
                          />
                        </td>
                      )}
                      <td className={td}>
                        <span className="font-mono text-xs">{p.employeeCode}</span> {p.employeeName}
                      </td>
                      <td className={`${td} text-xs`}>{fieldLabel(p.field)}</td>
                      <td className={`${td} text-xs text-slate-500`}>{p.oldValue || 'empty'}</td>
                      <td className={`${td} text-xs font-medium`}>{p.newValue || 'empty'}</td>
                      <td className={td}>
                        <Pill tone={p.reason === 'IDENTITY_CONFLICT' || p.reason === 'UNCERTAIN_MATCH' ? 'danger' : 'warning'}>{REASON_LABEL[p.reason] || p.reason}</Pill>
                      </td>
                      <td className={`${td} font-mono text-[11px] text-slate-500`}>{p.jobRef}</td>
                      {can('approve') && (
                        <td className={`${td} whitespace-nowrap text-right`}>
                          <Button size="xs" variant="ghost" onClick={() => decide('REJECTED', [p.id])} disabled={Boolean(busy)}>
                            Reject
                          </Button>
                          <Button size="xs" variant="outline" onClick={() => decide('APPROVED', [p.id])} disabled={Boolean(busy)}>
                            Approve
                          </Button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="px-4 pb-3">
              <Pagination page={pendingPage} limit={pending.limit} total={pending.total} onPage={setPendingPage} />
            </div>
          </>
        )}
        {!can('approve') && pending && pending.items.length > 0 && (
          <p className="px-4 pb-3 text-xs text-slate-500">Your role can view these items; an authorised approver decides them.</p>
        )}
      </Panel>
    </div>
  );
}

export default function ExcelSyncPage() {
  return (
    <ExcelShell title="Automatic Synchronisation" description="Scheduled, folder-watch and on-demand synchronisation of employee data" requires={['dashboard']}>
      <SyncBody />
    </ExcelShell>
  );
}
