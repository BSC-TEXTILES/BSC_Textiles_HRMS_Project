'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { FileSpreadsheet, RotateCcw, Search } from 'lucide-react';
import { ExcelShell, useExcel } from '@/components/excel/ExcelShell';
import { EmptyState, JobProgress, JobStatusPill, Pagination, Panel, Pill, TableSkeleton, TriggerLabel, inputCls, td, th } from '@/components/excel/parts';
import { Button } from '@/components/ui/Button';
import { Drawer } from '@/components/ui/Drawer';
import api from '@/lib/api';
import { errorTextSync, fmtBytes, fmtDateTime, fmtDuration, JOB_STATUS_LABEL, TRIGGER_LABEL, type JobView } from '@/lib/excelSync';

function JobDetail({ jobRef, onClose }: { jobRef: string; onClose: () => void }) {
  const { can, live } = useExcel();
  const router = useRouter();
  const [job, setJob] = useState<JobView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await api.get(`/excel-sync/jobs/${encodeURIComponent(jobRef)}`);
      setJob(res.data.job);
      setError(null);
    } catch (err) {
      setError(errorTextSync(err, 'Job not found'));
    }
  }, [jobRef]);

  useEffect(() => {
    void load();
  }, [load, live.version]);

  const retry = async () => {
    setBusy(true);
    try {
      const res = await api.post(`/excel-sync/jobs/${encodeURIComponent(jobRef)}/retry-failed`);
      if (res.data.queued) toast.success(res.data.message || `Queued ${res.data.queued}`);
      else toast(res.data.message, { icon: 'ℹ️' });
    } catch (err) {
      toast.error(errorTextSync(err, 'Retry could not be started'));
    } finally {
      setBusy(false);
    }
  };

  const ev = job ? live.jobs[job.jobRef] : undefined;
  const status = ev?.status || job?.status;
  const counters: Array<[string, number | undefined, string?]> = job
    ? [
        ['Rows read', job.totalRows],
        ['New employees', ev?.created ?? job.created],
        ['Updated', ev?.updated ?? job.updated],
        ['Unchanged', ev?.unchanged ?? job.unchanged],
        ['Awaiting approval', ev?.pending ?? job.pending],
        ['Conflicts', ev?.conflicts ?? job.conflicts, 'text-amber-700 dark:text-amber-300'],
        ['Failed', ev?.failed ?? job.failed, 'text-red-700 dark:text-red-300'],
        ['Photos synced', job.photos],
        ['Active employees not in file', job.absent],
      ]
    : [];

  return (
    <Drawer open onClose={onClose} title={job?.sourceName || jobRef} size="md">
      {error ? (
        <p className="text-sm text-red-600">{error}</p>
      ) : !job ? (
        <TableSkeleton rows={8} cols={2} />
      ) : (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-2">
            <JobStatusPill status={status || job.status} />
            <Pill tone="gray">{TRIGGER_LABEL[job.trigger] || job.trigger}</Pill>
            {job.fullResync && <Pill tone="info">Full re-sync</Pill>}
            {job.attempts > 1 && <Pill tone="warning">Resumed after interruption (attempt {job.attempts})</Pill>}
          </div>

          {(status === 'RUNNING' || status === 'QUEUED') && <JobProgress job={job} live={ev} />}
          {job.errorMessage && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300">{job.errorMessage}</p>}
          {job.status === 'DUPLICATE' && (
            <p className="rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-700 dark:bg-slate-800 dark:text-slate-200">
              This file is identical to one already processed{job.duplicateOf ? ` (${job.duplicateOf})` : ''}. It was recorded but not applied again.
            </p>
          )}

          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {counters.map(([label, value, cls]) => (
              <div key={label} className="rounded-lg border border-slate-200 px-3 py-2 dark:border-slate-700">
                <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{label}</p>
                <p className={`text-lg font-bold tabular-nums ${value ? cls || '' : ''}`}>{(value ?? 0).toLocaleString('en-IN')}</p>
              </div>
            ))}
          </div>

          <dl className="grid grid-cols-[140px_1fr] gap-x-3 gap-y-1.5 text-sm">
            <dt className="text-slate-500">Job reference</dt>
            <dd className="font-mono text-xs">{job.jobRef}</dd>
            <dt className="text-slate-500">Requested by</dt>
            <dd>{job.requestedByName || '—'}</dd>
            <dt className="text-slate-500">Queued</dt>
            <dd>{fmtDateTime(job.createdAt)}</dd>
            <dt className="text-slate-500">Started / finished</dt>
            <dd>
              {fmtDateTime(job.startedAt)} → {fmtDateTime(job.finishedAt)}
            </dd>
            <dt className="text-slate-500">Duration</dt>
            <dd>{fmtDuration(job.durationMs)}</dd>
            <dt className="text-slate-500">File size</dt>
            <dd>{fmtBytes(job.fileSize)}</dd>
            <dt className="text-slate-500">Fingerprint</dt>
            <dd className="break-all font-mono text-[11px] text-slate-500">{job.fingerprint || '—'}</dd>
          </dl>

          {Array.isArray(job.sheets) && job.sheets.length > 0 && (
            <div>
              <h3 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-500">Sheets</h3>
              <ul className="space-y-1.5 text-sm">
                {job.sheets.map((s: any) => (
                  <li key={s.name} className="rounded-lg border border-slate-100 px-3 py-2 dark:border-slate-800">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold">{s.name}</span>
                      <Pill tone={s.included ? 'success' : 'gray'}>{s.included ? `${s.dataRows} rows` : 'Skipped'}</Pill>
                    </div>
                    {s.reason && <p className="text-xs text-slate-500">{s.reason}</p>}
                    {s.unmappedHeaders?.length > 0 && <p className="text-xs text-slate-500">Not mapped: {s.unmappedHeaders.slice(0, 12).join(', ')}</p>}
                    {s.refusedHeaders?.length > 0 && (
                      <p className="text-xs text-amber-700 dark:text-amber-300">Deliberately not imported: {s.refusedHeaders.map((r: any) => r.header).join(', ')}</p>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {job.summary?.warnings?.length > 0 && (
            <div>
              <h3 className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-500">Warnings ({job.summary.warningCount})</h3>
              <ul className="max-h-48 space-y-1 overflow-y-auto text-xs text-amber-800 dark:text-amber-200">
                {job.summary.warnings.map((w: string, i: number) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex flex-wrap gap-2 border-t border-slate-100 pt-4 dark:border-slate-800">
            {can('errors') && job.failed + job.conflicts > 0 && (
              <Button size="sm" variant="outline" onClick={() => router.push(`/excel-management/errors?job=${encodeURIComponent(job.jobRef)}`)}>
                View failed rows
              </Button>
            )}
            {can('errors') && can('upload') && job.failed > 0 && (
              <Button size="sm" onClick={retry} loading={busy}>
                <RotateCcw className="h-4 w-4" /> Retry failed rows only
              </Button>
            )}
            {can('audit') && (job.created > 0 || job.updated > 0) && (
              <Link href={`/excel-management/audit?job=${encodeURIComponent(job.jobRef)}`}>
                <Button size="sm" variant="ghost">Field changes</Button>
              </Link>
            )}
          </div>
        </div>
      )}
    </Drawer>
  );
}

function HistoryBody() {
  const { live } = useExcel();
  const params = useSearchParams();
  const router = useRouter();
  const openJob = params?.get('job');
  const [status, setStatus] = useState('');
  const [trigger, setTrigger] = useState('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ jobs: JobView[]; total: number; limit: number } | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 350);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => setPage(1), [status, trigger, query]);

  const load = useCallback(async () => {
    try {
      const res = await api.get('/excel-sync/jobs', { params: { status: status || undefined, trigger: trigger || undefined, search: query || undefined, page, limit: 20 } });
      setData(res.data);
    } catch (err) {
      toast.error(errorTextSync(err, 'Could not load import history'));
    }
  }, [status, trigger, query, page]);

  useEffect(() => {
    void load();
  }, [load, live.version]);

  const setOpen = (ref: string | null) => router.replace(ref ? `/excel-management/history?job=${encodeURIComponent(ref)}` : '/excel-management/history', { scroll: false });

  return (
    <div className="space-y-4">
      <Panel>
        <div className="grid gap-2 sm:grid-cols-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input className={`${inputCls} pl-9`} placeholder="File name, job reference or user" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <select className={inputCls} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
            <option value="">All statuses</option>
            {Object.entries(JOB_STATUS_LABEL).map(([k, v]) => (
              <option key={k} value={k}>{v}</option>
            ))}
          </select>
          <select className={inputCls} value={trigger} onChange={(e) => setTrigger(e.target.value)} aria-label="Trigger">
            <option value="">All triggers</option>
            {Object.entries(TRIGGER_LABEL).map(([k, v]) => (
              <option key={k} value={k}>{v}</option>
            ))}
          </select>
        </div>
      </Panel>

      <Panel bodyClassName="p-0" title={data ? `${data.total.toLocaleString('en-IN')} imports` : 'Imports'}>
        {!data ? (
          <div className="p-4"><TableSkeleton rows={10} cols={8} /></div>
        ) : data.jobs.length === 0 ? (
          <EmptyState icon={FileSpreadsheet} title="No imports found" />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
                <thead>
                  <tr>
                    <th className={th}>File</th>
                    <th className={th}>Trigger</th>
                    <th className={th}>By</th>
                    <th className={th}>Status</th>
                    <th className={`${th} text-right`}>Rows</th>
                    <th className={`${th} text-right`}>New</th>
                    <th className={`${th} text-right`}>Updated</th>
                    <th className={`${th} text-right`}>Failed</th>
                    <th className={th}>Duration</th>
                    <th className={th}>Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50 dark:divide-slate-800/60">
                  {data.jobs.map((j) => {
                    const ev = live.jobs[j.jobRef];
                    return (
                      <tr key={j.jobRef} onClick={() => setOpen(j.jobRef)} className="cursor-pointer hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                        <td className={td}>
                          <span className="block max-w-[260px] truncate font-medium text-[#1346a1] dark:text-sky-300">{j.sourceName || '—'}</span>
                          <span className="font-mono text-[11px] text-slate-400">{j.jobRef}</span>
                        </td>
                        <td className={td}><TriggerLabel trigger={j.trigger} /></td>
                        <td className={`${td} text-xs`}>{j.requestedByName || '—'}</td>
                        <td className={td}><JobStatusPill status={ev?.status || j.status} /></td>
                        <td className={`${td} text-right tabular-nums`}>{j.totalRows.toLocaleString('en-IN')}</td>
                        <td className={`${td} text-right tabular-nums`}>{ev?.created ?? j.created}</td>
                        <td className={`${td} text-right tabular-nums`}>{ev?.updated ?? j.updated}</td>
                        <td className={`${td} text-right tabular-nums ${(ev?.failed ?? j.failed) ? 'text-red-600 dark:text-red-400' : ''}`}>{ev?.failed ?? j.failed}</td>
                        <td className={`${td} text-xs`}>{fmtDuration(j.durationMs)}</td>
                        <td className={`${td} whitespace-nowrap text-xs text-slate-500`}>{fmtDateTime(j.createdAt)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="px-4 pb-3">
              <Pagination page={page} limit={data.limit} total={data.total} onPage={setPage} />
            </div>
          </>
        )}
      </Panel>

      {openJob && <JobDetail jobRef={openJob} onClose={() => setOpen(null)} />}
    </div>
  );
}

export default function ExcelHistoryPage() {
  return (
    <ExcelShell title="Import History" description="Every file processed, who sent it, and what changed" requires={['dashboard']}>
      <Suspense fallback={<TableSkeleton rows={8} cols={6} />}>
        <HistoryBody />
      </Suspense>
    </ExcelShell>
  );
}
