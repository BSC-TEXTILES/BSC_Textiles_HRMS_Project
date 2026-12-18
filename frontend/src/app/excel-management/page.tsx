'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, FileSpreadsheet, RefreshCcw, UploadCloud, UserCheck, UserPlus, Users } from 'lucide-react';
import { ExcelShell, useExcel } from '@/components/excel/ExcelShell';
import { EmptyState, JobProgress, JobStatusPill, Panel, Pill, StatCard, TableSkeleton, TriggerLabel, td, th, tableWrap } from '@/components/excel/parts';
import { Button } from '@/components/ui/Button';
import api from '@/lib/api';
import { errorTextSync, fieldLabel, fmtDateTime, fmtRelative, type JobView } from '@/lib/excelSync';

interface DashboardData {
  cards: {
    totalEmployees: number;
    activeEmployees: number;
    newEmployees: number;
    updatedEmployees: number;
    pendingRecords: number;
    queuedJobs: number;
    failedRecords: number;
  };
  sync: {
    status: string;
    scheduleMode: string;
    watchFolder: boolean;
    sourceType: string;
    lastSuccessAt: string | null;
    lastCheckedAt: string | null;
    nextRunAt: string | null;
    confirmedAt: string | null;
    confirmedByName: string | null;
    runningJob: JobView | null;
  };
  recentJobs: JobView[];
  activity: Array<{ id: string; employeeCode: string; employeeName: string; field: string; oldValue: string | null; newValue: string | null; source: string; changedByName: string; changedAt: string }>;
  errors: Array<{ id: string; job_ref: string; sheet_name: string; row_no: number; employee_code: string | null; employee_name: string | null; field_name: string | null; error_code: string; message: string; created_at: string }>;
  locations: Array<{ id: string; code: string; name: string; total: number; active: number; created30: number; updated30: number; openErrors: number }>;
  windowDays: number;
}

const SCHEDULE_LABEL: Record<string, string> = { MANUAL: 'Manual / on upload', INTERVAL: 'Fixed interval', DAILY: 'Daily', CUSTOM: 'Custom window' };

function DashboardBody() {
  const { live, can, me } = useExcel();
  const [data, setData] = useState<DashboardData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.get('/excel-sync/dashboard');
      setData(res.data);
      setError(null);
    } catch (err) {
      setError(errorTextSync(err, 'Could not load the dashboard'));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, live.version]);

  const c = data?.cards;
  const running = data?.sync.runningJob;

  return (
    <div className="space-y-5">
      {me?.configStatus !== 'ACTIVE' && me?.configStatus !== 'PAUSED' && (
        <div className="flex flex-col gap-3 rounded-xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-900 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-100 sm:flex-row sm:items-center sm:justify-between">
          <p>
            {me?.configStatus === 'DRAFT'
              ? 'The synchronisation settings have changes that a Super Admin must review and confirm before files are processed.'
              : 'Automatic synchronisation has not been set up yet. A Super Admin completes the one-time setup once; after that every sync runs automatically.'}
          </p>
          {can('settings') && (
            <Link href="/excel-management/settings">
              <Button size="sm">Open setup</Button>
            </Link>
          )}
        </div>
      )}

      {error && <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">{error}</div>}

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <StatCard label="Total employees" value={c?.totalEmployees} icon={Users} loading={!data} hint={me?.locationId ? 'Your location' : 'All locations'} />
        <StatCard label="Active" value={c?.activeEmployees} icon={UserCheck} tone="green" loading={!data} />
        <StatCard label="New" value={c?.newEmployees} icon={UserPlus} tone="sky" loading={!data} hint={`Last ${data?.windowDays ?? 30} days`} />
        <StatCard label="Updated" value={c?.updatedEmployees} icon={RefreshCcw} tone="violet" loading={!data} hint={`Last ${data?.windowDays ?? 30} days`} />
        <StatCard label="Pending" value={c ? c.pendingRecords + c.queuedJobs : undefined} icon={Clock} tone="amber" loading={!data} hint={c ? `${c.pendingRecords} approvals · ${c.queuedJobs} jobs` : undefined} />
        <StatCard label="Failed records" value={c?.failedRecords} icon={AlertTriangle} tone="red" loading={!data} hint="Open errors" />
      </div>

      <div className="grid gap-5 xl:grid-cols-3">
        <Panel
          title="Synchronisation status"
          className="xl:col-span-1"
          actions={
            can('upload') ? (
              <Link href="/excel-management/sync">
                <Button size="xs" variant="outline">
                  Manage
                </Button>
              </Link>
            ) : undefined
          }
        >
          {!data ? (
            <TableSkeleton rows={5} cols={2} />
          ) : (
            <div className="space-y-4">
              {running ? (
                <div className="rounded-lg border border-sky-100 bg-sky-50/60 p-3 dark:border-sky-900 dark:bg-sky-950/30">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-semibold text-slate-800 dark:text-slate-100">{running.sourceName || running.jobRef}</span>
                    <JobStatusPill status={live.jobs[running.jobRef]?.status || running.status} />
                  </div>
                  <JobProgress job={running} live={live.jobs[running.jobRef]} />
                </div>
              ) : (
                <div className="flex items-center gap-2 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-200">
                  <CheckCircle2 className="h-4 w-4" /> No synchronisation running
                </div>
              )}
              <dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
                <dt className="text-slate-500 dark:text-slate-400">Last successful sync</dt>
                <dd className="text-right font-medium text-slate-800 dark:text-slate-100" title={fmtDateTime(data.sync.lastSuccessAt)}>
                  {fmtRelative(data.sync.lastSuccessAt)}
                </dd>
                <dt className="text-slate-500 dark:text-slate-400">Schedule</dt>
                <dd className="text-right font-medium text-slate-800 dark:text-slate-100">
                  {SCHEDULE_LABEL[data.sync.scheduleMode] || data.sync.scheduleMode}
                  {data.sync.watchFolder ? ' + folder watch' : ''}
                </dd>
                <dt className="text-slate-500 dark:text-slate-400">Next scheduled run</dt>
                <dd className="text-right font-medium text-slate-800 dark:text-slate-100">{data.sync.nextRunAt ? fmtDateTime(data.sync.nextRunAt) : '—'}</dd>
                <dt className="text-slate-500 dark:text-slate-400">Source</dt>
                <dd className="text-right font-medium text-slate-800 dark:text-slate-100">{data.sync.sourceType === 'FOLDER' ? 'Shared folder' : 'Uploads'}</dd>
                <dt className="text-slate-500 dark:text-slate-400">Confirmed by</dt>
                <dd className="text-right font-medium text-slate-800 dark:text-slate-100">{data.sync.confirmedByName || '—'}</dd>
              </dl>
              {can('upload') && (
                <Link href="/excel-management/upload" className="block">
                  <Button className="w-full" size="sm">
                    <UploadCloud className="h-4 w-4" /> Upload Excel file
                  </Button>
                </Link>
              )}
            </div>
          )}
        </Panel>

        <Panel title="Recent imports" className="xl:col-span-2" actions={<Link href="/excel-management/history" className="text-xs font-semibold text-[#1346a1] hover:underline dark:text-sky-300">View all</Link>} bodyClassName="p-0">
          {!data ? (
            <div className="p-4"><TableSkeleton rows={5} cols={6} /></div>
          ) : data.recentJobs.length === 0 ? (
            <EmptyState icon={FileSpreadsheet} title="No imports yet" hint="Uploaded and scheduled files appear here with their results." />
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
                <thead>
                  <tr>
                    <th className={th}>File</th>
                    <th className={th}>Trigger</th>
                    <th className={th}>Status</th>
                    <th className={`${th} text-right`}>New</th>
                    <th className={`${th} text-right`}>Updated</th>
                    <th className={`${th} text-right`}>Failed</th>
                    <th className={th}>When</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50 dark:divide-slate-800/60">
                  {data.recentJobs.map((j) => {
                    const ev = live.jobs[j.jobRef];
                    return (
                      <tr key={j.jobRef} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                        <td className={td}>
                          <Link href={`/excel-management/history?job=${encodeURIComponent(j.jobRef)}`} className="block max-w-[260px] truncate font-medium text-[#1346a1] hover:underline dark:text-sky-300">
                            {j.sourceName || j.jobRef}
                          </Link>
                          <span className="font-mono text-[11px] text-slate-400">{j.jobRef}</span>
                        </td>
                        <td className={td}><TriggerLabel trigger={j.trigger} /></td>
                        <td className={td}><JobStatusPill status={ev?.status || j.status} /></td>
                        <td className={`${td} text-right tabular-nums`}>{ev?.created ?? j.created}</td>
                        <td className={`${td} text-right tabular-nums`}>{ev?.updated ?? j.updated}</td>
                        <td className={`${td} text-right tabular-nums ${(ev?.failed ?? j.failed) ? 'text-red-600 dark:text-red-400' : ''}`}>{ev?.failed ?? j.failed}</td>
                        <td className={`${td} whitespace-nowrap text-xs text-slate-500`}>{fmtRelative(j.createdAt)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>

      <div className="grid gap-5 xl:grid-cols-2">
        <Panel title="Location summary" subtitle={`Employees per location; new and updated in the last ${data?.windowDays ?? 30} days`} bodyClassName="p-0">
          {!data ? (
            <div className="p-4"><TableSkeleton rows={3} cols={6} /></div>
          ) : (
            <div className={`${tableWrap} m-4`}>
              <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
                <thead>
                  <tr>
                    <th className={th}>Location</th>
                    <th className={`${th} text-right`}>Total</th>
                    <th className={`${th} text-right`}>Active</th>
                    <th className={`${th} text-right`}>New</th>
                    <th className={`${th} text-right`}>Updated</th>
                    <th className={`${th} text-right`}>Open errors</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50 dark:divide-slate-800/60">
                  {data.locations.map((l) => (
                    <tr key={l.id}>
                      <td className={td}>
                        <span className="font-semibold">{l.code}</span> <span className="text-slate-500">{l.name}</span>
                      </td>
                      <td className={`${td} text-right tabular-nums`}>{l.total.toLocaleString('en-IN')}</td>
                      <td className={`${td} text-right tabular-nums`}>{l.active.toLocaleString('en-IN')}</td>
                      <td className={`${td} text-right tabular-nums`}>{l.created30}</td>
                      <td className={`${td} text-right tabular-nums`}>{l.updated30}</td>
                      <td className={`${td} text-right tabular-nums ${l.openErrors ? 'font-semibold text-red-600 dark:text-red-400' : ''}`}>{l.openErrors}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel title="Recent employee changes" actions={can('audit') ? <Link href="/excel-management/audit" className="text-xs font-semibold text-[#1346a1] hover:underline dark:text-sky-300">Audit history</Link> : undefined}>
          {!data ? (
            <TableSkeleton rows={6} cols={3} />
          ) : data.activity.length === 0 ? (
            <EmptyState title="No changes recorded yet" />
          ) : (
            <ul className="divide-y divide-slate-100 dark:divide-slate-800">
              {data.activity.map((a) => (
                <li key={a.id} className="flex items-start justify-between gap-3 py-2 text-sm">
                  <div className="min-w-0">
                    <p className="truncate font-medium text-slate-800 dark:text-slate-100">
                      <span className="font-mono text-xs text-slate-500">{a.employeeCode}</span> {a.employeeName}
                    </p>
                    <p className="truncate text-xs text-slate-500 dark:text-slate-400">
                      {a.field === '*' ? 'Profile created' : (
                        <>
                          {fieldLabel(a.field)}: <span className="line-through opacity-70">{a.oldValue || 'empty'}</span> → <span className="font-medium text-slate-700 dark:text-slate-200">{a.newValue || 'empty'}</span>
                        </>
                      )}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <Pill tone="gray">{a.source.replace(/_/g, ' ').toLowerCase()}</Pill>
                    <p className="mt-0.5 text-[11px] text-slate-400">{fmtRelative(a.changedAt)}</p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      {data && data.errors.length > 0 && can('errors') && (
        <Panel title="Latest open errors" actions={<Link href="/excel-management/errors" className="text-xs font-semibold text-[#1346a1] hover:underline dark:text-sky-300">Error management</Link>} bodyClassName="p-0">
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
              <thead>
                <tr>
                  <th className={th}>Row</th>
                  <th className={th}>Employee</th>
                  <th className={th}>Field</th>
                  <th className={th}>Problem</th>
                  <th className={th}>When</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50 dark:divide-slate-800/60">
                {data.errors.map((e) => (
                  <tr key={e.id}>
                    <td className={`${td} whitespace-nowrap text-xs`}>{e.sheet_name} · row {e.row_no}</td>
                    <td className={td}>
                      <span className="font-mono text-xs">{e.employee_code || '—'}</span> {e.employee_name}
                    </td>
                    <td className={`${td} text-xs`}>{e.field_name || '—'}</td>
                    <td className={`${td} text-xs text-red-700 dark:text-red-300`}>{e.message}</td>
                    <td className={`${td} whitespace-nowrap text-xs text-slate-500`}>{fmtRelative(e.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </div>
  );
}

export default function ExcelDashboardPage() {
  return (
    <ExcelShell title="Excel Dashboard" description="Employee master synchronisation across every BSC location" requires={['dashboard']}>
      <DashboardBody />
    </ExcelShell>
  );
}
