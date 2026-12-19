'use client';

import { Fragment, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { EsslShell, useEssl } from '@/components/essl/EsslShell';
import { EmptyState, ErrorBanner, Pagination, Panel, Pill, TableSkeleton, inputCls, tableWrap, td, th, useEsslData } from '@/components/essl/parts';
import { RUN_STATUS_TONE, fmtDateTime, fmtNumber, type SyncEvent, type SyncRun } from '@/lib/esslIntegration';

function duration(a: string | null, b: string | null): string {
  if (!a || !b) return '—';
  const ms = new Date(b).getTime() - new Date(a).getTime();
  if (!Number.isFinite(ms) || ms < 0) return '—';
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function Filters({ from, to, setFrom, setTo, children }: { from: string; to: string; setFrom: (v: string) => void; setTo: (v: string) => void; children?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {children}
      <input type="date" aria-label="From" className={inputCls + ' w-40 py-1.5'} value={from} onChange={(e) => setFrom(e.target.value)} />
      <span className="text-xs text-slate-400">to</span>
      <input type="date" aria-label="To" className={inputCls + ' w-40 py-1.5'} value={to} onChange={(e) => setTo(e.target.value)} />
    </div>
  );
}

function RunsTable() {
  const { location } = useEssl();
  const [status, setStatus] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => setPage(1), [status, from, to, location]);
  const { data, error, loading } = useEsslData<{ runs: SyncRun[]; total: number; page: number; limit: number }>('/essl-integration/runs', {
    status: status || undefined,
    from: from || undefined,
    to: to || undefined,
    locationCode: location || undefined,
    page,
    limit: 25,
  });

  return (
    <Panel
      title="Synchronisation runs"
      subtitle="Every cycle that read from SQL Server, uploaded to the HRMS, or failed. Quiet cycles with nothing new are not logged."
      actions={
        <Filters from={from} to={to} setFrom={setFrom} setTo={setTo}>
          <select aria-label="Status" className={inputCls + ' w-36 py-1.5'} value={status} onChange={(e) => setStatus(e.target.value)}>
            <option value="">All statuses</option>
            <option value="SUCCESS">Success</option>
            <option value="PARTIAL">Partial</option>
            <option value="RETRYING">Retrying</option>
            <option value="FAILED">Failed</option>
          </select>
        </Filters>
      }
    >
      <ErrorBanner message={error} />
      {loading && !data ? (
        <TableSkeleton rows={8} cols={9} />
      ) : !data?.runs.length ? (
        <EmptyState title="No runs for this selection" />
      ) : (
        <>
          <div className={tableWrap}>
            <table className="min-w-full">
              <thead className="bg-slate-50 dark:bg-slate-800/60">
                <tr>
                  <th className={th} />
                  <th className={th}>Started</th>
                  <th className={th}>Service</th>
                  <th className={th}>Duration</th>
                  <th className={th}>Read</th>
                  <th className={th}>Uploaded</th>
                  <th className={th}>New</th>
                  <th className={th}>Duplicates</th>
                  <th className={th}>Unmapped</th>
                  <th className={th}>Failed</th>
                  <th className={th}>Retries</th>
                  <th className={th}>Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {data.runs.map((r) => {
                  const expandable = Boolean(r.errorMessage || r.retryHistory?.length || r.sourceTables);
                  return (
                    <Fragment key={r.id}>
                      <tr className={expandable ? 'cursor-pointer hover:bg-slate-50/60 dark:hover:bg-slate-800/40' : ''} onClick={() => expandable && setOpen(open === r.id ? null : r.id)}>
                        <td className={td + ' w-6'}>{expandable && (open === r.id ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />)}</td>
                        <td className={td + ' whitespace-nowrap text-xs'}>{fmtDateTime(r.startedAt)}</td>
                        <td className={td + ' text-xs'}>
                          {r.agentName} <span className="text-slate-400">({r.locationCode})</span>
                        </td>
                        <td className={td + ' text-xs tabular-nums'}>{duration(r.startedAt, r.completedAt)}</td>
                        <td className={td + ' tabular-nums'}>{fmtNumber(r.fetched)}</td>
                        <td className={td + ' tabular-nums'}>{fmtNumber(r.uploaded)}</td>
                        <td className={td + ' tabular-nums'}>{fmtNumber(r.inserted)}</td>
                        <td className={td + ' tabular-nums'}>{fmtNumber(r.duplicates)}</td>
                        <td className={td + ' tabular-nums'}>{fmtNumber(r.unmapped)}</td>
                        <td className={td + ' tabular-nums'}>{r.failed ? <span className="font-semibold text-red-600">{fmtNumber(r.failed)}</span> : 0}</td>
                        <td className={td + ' tabular-nums'}>{fmtNumber(r.retries)}</td>
                        <td className={td}>
                          <Pill tone={RUN_STATUS_TONE[r.status]}>{r.status}</Pill>
                        </td>
                      </tr>
                      {open === r.id && (
                        <tr className="bg-slate-50/70 dark:bg-slate-800/30">
                          <td />
                          <td colSpan={11} className="px-3 py-3 text-xs text-slate-600 dark:text-slate-300">
                            {r.sourceTables && (
                              <p>
                                <b>Tables:</b> <span className="font-mono">{r.sourceTables}</span>
                              </p>
                            )}
                            {r.errorMessage && (
                              <p className="mt-1 text-red-600 dark:text-red-400">
                                <b>Error:</b> {r.errorMessage}
                              </p>
                            )}
                            {!!r.retryHistory?.length && (
                              <div className="mt-2">
                                <b>Retry history</b>
                                <ul className="mt-1 space-y-0.5">
                                  {r.retryHistory.map((h, i) => (
                                    <li key={i}>
                                      <span className="tabular-nums text-slate-500">{fmtDateTime(h.at)}</span> — {h.error}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                            <p className="mt-1 font-mono text-[11px] text-slate-400">run {r.runRef}</p>
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          <Pagination page={data.page} limit={data.limit} total={data.total} onPage={setPage} />
        </>
      )}
    </Panel>
  );
}

const LEVEL_TONE: Record<string, string> = { INFO: 'info', WARN: 'warning', ERROR: 'danger' };

function EventsTable() {
  const { location } = useEssl();
  const [level, setLevel] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  useEffect(() => setPage(1), [level, from, to, location]);
  const { data, error, loading } = useEsslData<{ events: SyncEvent[]; total: number; page: number; limit: number }>('/essl-integration/events', {
    level: level || undefined,
    from: from || undefined,
    to: to || undefined,
    locationCode: location || undefined,
    page,
    limit: 25,
  });

  return (
    <Panel
      title="Service events"
      subtitle="Starts, stops, connection problems, rejected records and update notices reported by the sync services."
      actions={
        <Filters from={from} to={to} setFrom={setFrom} setTo={setTo}>
          <select aria-label="Level" className={inputCls + ' w-32 py-1.5'} value={level} onChange={(e) => setLevel(e.target.value)}>
            <option value="">All levels</option>
            <option value="ERROR">Errors</option>
            <option value="WARN">Warnings</option>
            <option value="INFO">Information</option>
          </select>
        </Filters>
      }
    >
      <ErrorBanner message={error} />
      {loading && !data ? (
        <TableSkeleton rows={6} cols={4} />
      ) : !data?.events.length ? (
        <EmptyState title="No events for this selection" />
      ) : (
        <>
          <div className={tableWrap}>
            <table className="min-w-full">
              <thead className="bg-slate-50 dark:bg-slate-800/60">
                <tr>
                  <th className={th}>Time</th>
                  <th className={th}>Service</th>
                  <th className={th}>Level</th>
                  <th className={th}>Event</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {data.events.map((e) => (
                  <tr key={e.id}>
                    <td className={td + ' whitespace-nowrap text-xs'}>{fmtDateTime(e.occurredAt || e.createdAt)}</td>
                    <td className={td + ' text-xs'}>{e.agentName}</td>
                    <td className={td}>
                      <Pill tone={LEVEL_TONE[e.level]}>{e.level}</Pill>
                    </td>
                    <td className={td}>
                      <p className="text-sm">{e.message}</p>
                      <p className="font-mono text-[11px] text-slate-400">{e.code}</p>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination page={data.page} limit={data.limit} total={data.total} onPage={setPage} />
        </>
      )}
    </Panel>
  );
}

function LogsBody() {
  const [tab, setTab] = useState<'runs' | 'events'>('runs');
  return (
    <div className="space-y-4">
      <div className="flex w-fit rounded-lg border border-slate-200 bg-white p-0.5 text-sm font-semibold dark:border-slate-700 dark:bg-slate-900">
        {(['runs', 'events'] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={`rounded-md px-3 py-1.5 ${tab === t ? 'bg-[#1346a1] text-white' : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'}`}
          >
            {t === 'runs' ? 'Synchronisation runs' : 'Service events'}
          </button>
        ))}
      </div>
      {tab === 'runs' ? <RunsTable /> : <EventsTable />}
    </div>
  );
}

export default function EsslSyncLogsPage() {
  return (
    <EsslShell title="Synchronization Logs" description="What each sync service read, uploaded, skipped and retried." locationFilter>
      <LogsBody />
    </EsslShell>
  );
}
