'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { AlertTriangle, CheckCircle2, Download, RotateCcw, Search } from 'lucide-react';
import { ExcelShell, useExcel } from '@/components/excel/ExcelShell';
import { EmptyState, Pagination, Panel, Pill, TableSkeleton, inputCls, labelCls, td, th } from '@/components/excel/parts';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import api from '@/lib/api';
import { downloadExport, errorText, errorTextSync, fmtRelative } from '@/lib/excelSync';

interface RowError {
  id: string;
  jobRef: string;
  sheet: string;
  rowNo: number;
  employeeCode: string | null;
  employeeName: string | null;
  locationCode: string | null;
  field: string | null;
  code: string;
  message: string;
  suggestion: string | null;
  status: 'OPEN' | 'CORRECTED' | 'RETRYING' | 'RESOLVED' | 'IGNORED';
  retryJobRef: string | null;
  resolvedBy: string | null;
  createdAt: string;
  values: Record<string, string>;
}

const STATUS_TONE: Record<string, string> = { OPEN: 'danger', CORRECTED: 'info', RETRYING: 'info', RESOLVED: 'success', IGNORED: 'gray' };
const STATUS_LABEL: Record<string, string> = { OPEN: 'Open', CORRECTED: 'Corrected', RETRYING: 'Retrying', RESOLVED: 'Resolved', IGNORED: 'Ignored' };
const CONFLICT_CODES = new Set(['UNCERTAIN_MATCH', 'IDENTITY_CONFLICT']);
// Values the browser only sees masked; they can be replaced but never pre-filled.
const MASKED_KEYS = new Set(['bank_account_reference', 'pan_number']);

function CorrectionModal({ error, labels, onClose, onSaved }: { error: RowError; labels: Record<string, string>; onClose: () => void; onSaved: () => void }) {
  const keys = useMemo(() => {
    const present = Object.keys(error.values || {});
    const first = error.field && !present.includes(error.field) ? [error.field] : [];
    const ordered = [...first, ...present];
    if (error.field) ordered.sort((a, b) => (a === error.field ? -1 : b === error.field ? 1 : 0));
    return ordered.filter((k) => k !== 'role');
  }, [error]);
  const [values, setValues] = useState<Record<string, string>>(() => {
    const v: Record<string, string> = {};
    for (const k of keys) v[k] = MASKED_KEYS.has(k) ? '' : error.values?.[k] ?? '';
    return v;
  });
  const [busy, setBusy] = useState(false);

  const changed = useMemo(() => {
    const out: Record<string, string> = {};
    for (const k of keys) {
      const orig = MASKED_KEYS.has(k) ? '' : error.values?.[k] ?? '';
      if ((values[k] ?? '') !== orig && !(MASKED_KEYS.has(k) && !values[k])) out[k] = values[k] ?? '';
    }
    return out;
  }, [keys, values, error.values]);

  const save = async (retry: boolean) => {
    setBusy(true);
    try {
      if (Object.keys(changed).length) await api.patch(`/excel-sync/errors/${error.id}`, { values: changed });
      if (retry) {
        const res = await api.post('/excel-sync/errors/retry', { ids: [error.id] });
        if (res.data.queued) toast.success(`Retry queued (${res.data.queued})`);
        else toast(res.data.message, { icon: 'ℹ️' });
      } else {
        toast.success('Correction saved');
      }
      onSaved();
      onClose();
    } catch (err) {
      toast.error(errorTextSync(err, 'The correction could not be saved'));
    } finally {
      setBusy(false);
    }
  };

  const conflict = CONFLICT_CODES.has(error.code);

  return (
    <Modal open onClose={onClose} title={`Correct ${error.sheet} · row ${error.rowNo}`} className="max-w-2xl">
      <div className="space-y-4">
        <div className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-800 dark:bg-red-950/40 dark:text-red-200">
          <p className="font-semibold">{error.message}</p>
          {error.suggestion && <p className="mt-1 text-red-700/90 dark:text-red-300">{error.suggestion}</p>}
        </div>
        {conflict && (
          <p className="text-sm text-amber-800 dark:text-amber-200">
            The Employee ID in this row belongs to a different person, or the row was matched by something other than its ID. Correct the Employee ID or name so it identifies
            the right employee before retrying — the HRMS never overwrites a record on an uncertain match.
          </p>
        )}
        <div className="grid max-h-[50vh] gap-3 overflow-y-auto pr-1 sm:grid-cols-2">
          {keys.map((k) => (
            <div key={k}>
              <label className={labelCls} htmlFor={`f-${k}`}>
                {labels[k] || k}
                {k === error.field && <span className="ml-1 text-red-600">•</span>}
              </label>
              <input
                id={`f-${k}`}
                className={`${inputCls} ${k === error.field ? 'border-red-300 ring-1 ring-red-200 dark:border-red-800' : ''}`}
                value={values[k] ?? ''}
                placeholder={MASKED_KEYS.has(k) ? `${error.values?.[k] || ''} (enter a new value to replace)` : ''}
                maxLength={500}
                onChange={(e) => setValues({ ...values, [k]: e.target.value })}
              />
            </div>
          ))}
        </div>
        <div className="flex flex-wrap justify-end gap-2 border-t border-slate-100 pt-3 dark:border-slate-800">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="outline" onClick={() => save(false)} loading={busy} disabled={!Object.keys(changed).length}>
            Save correction
          </Button>
          <Button onClick={() => save(true)} loading={busy} disabled={conflict && !Object.keys(changed).length}>
            <RotateCcw className="h-4 w-4" /> Save and retry this row
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function ErrorsBody() {
  const { can, live } = useExcel();
  const params = useSearchParams();
  const [jobRef, setJobRef] = useState(params?.get('job') || '');
  const [status, setStatus] = useState('OPEN');
  const [code, setCode] = useState('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ errors: RowError[]; total: number; limit: number; byCode: Array<{ code: string; count: number }> } | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState<RowError | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const canFix = can('upload');

  useEffect(() => {
    api.get('/excel-sync/fields').then((r) => setLabels(Object.fromEntries((r.data.fields || []).map((f: any) => [f.key, f.label])))).catch(() => undefined);
  }, []);
  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 350);
    return () => clearTimeout(t);
  }, [search]);
  useEffect(() => {
    setPage(1);
    setSelected(new Set());
  }, [status, code, query, jobRef]);

  const load = useCallback(async () => {
    try {
      const res = await api.get('/excel-sync/errors', { params: { status: status || undefined, code: code || undefined, search: query || undefined, jobRef: jobRef || undefined, page, limit: 25 } });
      setData(res.data);
    } catch (err) {
      toast.error(errorTextSync(err, 'Could not load errors'));
    }
  }, [status, code, query, jobRef, page]);

  useEffect(() => {
    void load();
  }, [load, live.version]);

  const retry = async (body: { ids?: string[]; all?: boolean }) => {
    setBusy('retry');
    try {
      const res = await api.post('/excel-sync/errors/retry', body);
      if (res.data.queued) toast.success(res.data.message || `Retry queued (${res.data.queued})`);
      else toast(res.data.message, { icon: 'ℹ️' });
      setSelected(new Set());
      await load();
    } catch (err) {
      toast.error(errorTextSync(err, 'Retry could not be started'));
    } finally {
      setBusy(null);
    }
  };

  const ignore = async (id: string) => {
    if (!window.confirm('Ignore this error? The row stays unimported and the decision is recorded in the audit log.')) return;
    try {
      await api.post(`/excel-sync/errors/${id}/ignore`);
      toast.success('Marked as ignored');
      await load();
    } catch (err) {
      toast.error(errorTextSync(err, 'Could not update the error'));
    }
  };

  const report = async () => {
    setBusy('report');
    try {
      const out = await downloadExport({ status: status || undefined, code: code || undefined, search: query || undefined, jobRef: jobRef || undefined }, '/excel-sync/errors/report');
      toast.success(`Error report downloaded (${out.count} rows)`);
    } catch (err) {
      toast.error(await errorText(err, 'The report could not be generated'));
    } finally {
      setBusy(null);
    }
  };

  const openStatuses = new Set(['OPEN', 'CORRECTED']);

  return (
    <div className="space-y-4">
      <Panel>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input className={`${inputCls} pl-9`} placeholder="Employee ID, name or message" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <select className={inputCls} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
            <option value="OPEN">Open and corrected</option>
            <option value="RETRYING">Retrying</option>
            <option value="RESOLVED">Resolved</option>
            <option value="IGNORED">Ignored</option>
            <option value="">All</option>
          </select>
          <select className={inputCls} value={code} onChange={(e) => setCode(e.target.value)} aria-label="Error type">
            <option value="">All error types</option>
            {(data?.byCode || []).map((c) => (
              <option key={c.code} value={c.code}>
                {c.code.replace(/_/g, ' ').toLowerCase()} ({c.count})
              </option>
            ))}
          </select>
          <input className={inputCls} placeholder="Job reference (optional)" value={jobRef} onChange={(e) => setJobRef(e.target.value.trim())} />
        </div>
      </Panel>

      <Panel
        bodyClassName="p-0"
        title={data ? `${data.total.toLocaleString('en-IN')} error(s)` : 'Errors'}
        subtitle="Rows are never discarded silently. Correct a row and retry it — only the failed rows are processed again."
        actions={
          <>
            <Button size="xs" variant="outline" onClick={report} loading={busy === 'report'}>
              <Download className="h-3.5 w-3.5" /> Excel error report
            </Button>
            {canFix && selected.size > 0 && (
              <Button size="xs" onClick={() => retry({ ids: [...selected] })} loading={busy === 'retry'}>
                <RotateCcw className="h-3.5 w-3.5" /> Retry {selected.size} selected
              </Button>
            )}
            {canFix && status === 'OPEN' && selected.size === 0 && (data?.total || 0) > 0 && (
              <Button size="xs" onClick={() => retry({ all: true })} loading={busy === 'retry'}>
                <RotateCcw className="h-3.5 w-3.5" /> Retry all open
              </Button>
            )}
          </>
        }
      >
        {!data ? (
          <div className="p-4"><TableSkeleton rows={8} cols={7} /></div>
        ) : data.errors.length === 0 ? (
          <EmptyState icon={status === 'OPEN' ? CheckCircle2 : AlertTriangle} title={status === 'OPEN' ? 'No open errors' : 'No errors found'} hint={status === 'OPEN' ? 'Every row of every processed file has been imported, corrected or reviewed.' : undefined} />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
                <thead>
                  <tr>
                    {canFix && (
                      <th className={`${th} w-8`}>
                        <input
                          type="checkbox"
                          aria-label="Select all"
                          checked={data.errors.some((e) => openStatuses.has(e.status)) && data.errors.filter((e) => openStatuses.has(e.status)).every((e) => selected.has(e.id))}
                          onChange={(ev) => setSelected(ev.target.checked ? new Set(data.errors.filter((e) => openStatuses.has(e.status)).map((e) => e.id)) : new Set())}
                        />
                      </th>
                    )}
                    <th className={th}>Row</th>
                    <th className={th}>Employee</th>
                    <th className={th}>Field</th>
                    <th className={th}>Error description</th>
                    <th className={th}>Suggested correction</th>
                    <th className={th}>Status</th>
                    {canFix && <th className={th} />}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50 dark:divide-slate-800/60">
                  {data.errors.map((e) => (
                    <tr key={e.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      {canFix && (
                        <td className={td}>
                          {openStatuses.has(e.status) && (
                            <input
                              type="checkbox"
                              aria-label={`Select row ${e.rowNo}`}
                              checked={selected.has(e.id)}
                              onChange={(ev) => {
                                const next = new Set(selected);
                                if (ev.target.checked) next.add(e.id);
                                else next.delete(e.id);
                                setSelected(next);
                              }}
                            />
                          )}
                        </td>
                      )}
                      <td className={`${td} whitespace-nowrap text-xs`}>
                        <span className="block font-semibold">Row {e.rowNo}</span>
                        <span className="text-slate-500">{e.sheet}</span>
                        <span className="block font-mono text-[10px] text-slate-400">{e.jobRef}</span>
                      </td>
                      <td className={td}>
                        <span className="font-mono text-xs">{e.employeeCode || '—'}</span>
                        <span className="block text-sm">{e.employeeName || '—'}</span>
                        {e.locationCode && <span className="text-xs text-slate-500">{e.locationCode}</span>}
                      </td>
                      <td className={`${td} text-xs`}>{e.field ? labels[e.field] || e.field : '—'}</td>
                      <td className={`${td} max-w-xs text-xs text-red-700 dark:text-red-300`}>
                        <Pill tone="danger" className="mb-1">{e.code.replace(/_/g, ' ').toLowerCase()}</Pill>
                        <span className="block">{e.message}</span>
                      </td>
                      <td className={`${td} max-w-xs text-xs text-slate-600 dark:text-slate-300`}>{e.suggestion || '—'}</td>
                      <td className={`${td} whitespace-nowrap`}>
                        <Pill tone={STATUS_TONE[e.status]}>{STATUS_LABEL[e.status] || e.status}</Pill>
                        <span className="mt-0.5 block text-[11px] text-slate-400">{fmtRelative(e.createdAt)}</span>
                        {e.resolvedBy && <span className="block text-[11px] text-slate-400">by {e.resolvedBy}</span>}
                      </td>
                      {canFix && (
                        <td className={`${td} whitespace-nowrap text-right`}>
                          {openStatuses.has(e.status) && (
                            <>
                              <Button size="xs" variant="outline" onClick={() => setEditing(e)}>
                                Correct
                              </Button>
                              <Button size="xs" variant="ghost" onClick={() => ignore(e.id)}>
                                Ignore
                              </Button>
                            </>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="px-4 pb-3">
              <Pagination page={page} limit={data.limit} total={data.total} onPage={setPage} />
            </div>
          </>
        )}
      </Panel>

      {editing && <CorrectionModal error={editing} labels={labels} onClose={() => setEditing(null)} onSaved={load} />}
    </div>
  );
}

export default function ExcelErrorsPage() {
  return (
    <ExcelShell title="Error Management" description="Rows that could not be imported, with the reason and a suggested fix" requires={['errors']}>
      <Suspense fallback={<TableSkeleton rows={8} cols={6} />}>
        <ErrorsBody />
      </Suspense>
    </ExcelShell>
  );
}
