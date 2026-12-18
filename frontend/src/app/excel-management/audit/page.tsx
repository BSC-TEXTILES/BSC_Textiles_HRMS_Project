'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { History, Search } from 'lucide-react';
import { ExcelShell, useExcel } from '@/components/excel/ExcelShell';
import { EmptyState, Pagination, Panel, Pill, TableSkeleton, inputCls, labelCls, td, th } from '@/components/excel/parts';
import { Button } from '@/components/ui/Button';
import api from '@/lib/api';
import { errorTextSync, fieldLabel, fmtDateTime } from '@/lib/excelSync';

const SOURCES: Record<string, { label: string; tone: string }> = {
  EXCEL_SYNC: { label: 'Excel sync', tone: 'info' },
  APPROVAL: { label: 'Approval', tone: 'warning' },
  PHOTO_SYNC: { label: 'Photo sync', tone: 'success' },
};

function AuditBody() {
  const { live } = useExcel();
  const params = useSearchParams();
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [field, setField] = useState('');
  const [source, setSource] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [jobRef, setJobRef] = useState(params?.get('job') || '');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ changes: any[]; total: number; limit: number; fields: string[] } | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 350);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => setPage(1), [query, field, source, from, to, jobRef]);

  const load = useCallback(async () => {
    try {
      const res = await api.get('/excel-sync/audit', {
        params: { search: query || undefined, field: field || undefined, source: source || undefined, from: from || undefined, to: to || undefined, jobRef: jobRef || undefined, page, limit: 30 },
      });
      setData(res.data);
    } catch (err) {
      toast.error(errorTextSync(err, 'Could not load the audit history'));
    }
  }, [query, field, source, from, to, jobRef, page]);

  useEffect(() => {
    void load();
  }, [load, live.version]);

  const clear = () => {
    setSearch('');
    setField('');
    setSource('');
    setFrom('');
    setTo('');
    setJobRef('');
  };

  return (
    <div className="space-y-4">
      <Panel>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
          <div className="lg:col-span-2">
            <label className={labelCls} htmlFor="q">Search</label>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input id="q" className={`${inputCls} pl-9`} placeholder="Employee ID, name, value or user" value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
          </div>
          <div>
            <label className={labelCls} htmlFor="field">Field</label>
            <select id="field" className={inputCls} value={field} onChange={(e) => setField(e.target.value)}>
              <option value="">All fields</option>
              {(data?.fields || []).map((f) => (
                <option key={f} value={f}>{fieldLabel(f)}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="source">Source</label>
            <select id="source" className={inputCls} value={source} onChange={(e) => setSource(e.target.value)}>
              <option value="">All sources</option>
              {Object.entries(SOURCES).map(([k, v]) => (
                <option key={k} value={k}>{v.label}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelCls} htmlFor="from">From</label>
            <input id="from" type="date" className={inputCls} value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <label className={labelCls} htmlFor="to">To</label>
            <input id="to" type="date" className={inputCls} value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
        </div>
        {(jobRef || query || field || source || from || to) && (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-500">
            {jobRef && <Pill tone="info">Job {jobRef}</Pill>}
            <Button size="xs" variant="ghost" onClick={clear}>Clear filters</Button>
          </div>
        )}
      </Panel>

      <Panel bodyClassName="p-0" title={data ? `${data.total.toLocaleString('en-IN')} recorded change(s)` : 'Changes'} subtitle="Every field changed by synchronisation, approvals and photo uploads — old value, new value, who and when. Statutory numbers are stored masked.">
        {!data ? (
          <div className="p-4"><TableSkeleton rows={10} cols={6} /></div>
        ) : data.changes.length === 0 ? (
          <EmptyState icon={History} title="No changes match these filters" />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
                <thead>
                  <tr>
                    <th className={th}>When</th>
                    <th className={th}>Employee</th>
                    <th className={th}>Field</th>
                    <th className={th}>Old value</th>
                    <th className={th}>New value</th>
                    <th className={th}>Source</th>
                    <th className={th}>Changed by</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50 dark:divide-slate-800/60">
                  {data.changes.map((c) => {
                    const s = SOURCES[c.source] || { label: c.source, tone: 'gray' };
                    return (
                      <tr key={c.id}>
                        <td className={`${td} whitespace-nowrap text-xs text-slate-500`}>{fmtDateTime(c.changedAt)}</td>
                        <td className={td}>
                          <span className="font-mono text-xs">{c.employeeCode}</span>
                          <span className="block">{c.employeeName}</span>
                        </td>
                        <td className={`${td} text-xs font-medium`}>{fieldLabel(c.field)}</td>
                        <td className={`${td} max-w-[220px] break-words text-xs text-slate-500`}>{c.field === '*' ? '—' : c.oldValue || 'empty'}</td>
                        <td className={`${td} max-w-[220px] break-words text-xs`}>{c.newValue || 'empty'}</td>
                        <td className={td}>
                          <Pill tone={s.tone}>{s.label}</Pill>
                          {c.sourceRef && (
                            <button type="button" className="mt-0.5 block font-mono text-[10px] text-slate-400 hover:text-[#1346a1] hover:underline" onClick={() => setJobRef(c.sourceRef)}>
                              {c.sourceRef}
                            </button>
                          )}
                        </td>
                        <td className={`${td} text-xs`}>{c.changedByName || '—'}</td>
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
    </div>
  );
}

export default function ExcelAuditPage() {
  return (
    <ExcelShell title="Audit History" description="Field-level history of every synchronised change" requires={['audit']}>
      <Suspense fallback={<TableSkeleton rows={8} cols={6} />}>
        <AuditBody />
      </Suspense>
    </ExcelShell>
  );
}
