'use client';

import { useEffect, useState } from 'react';
import { CheckCircle2, Link2, Search } from 'lucide-react';
import { EsslShell, useEssl } from '@/components/essl/EsslShell';
import { EmployeeAvatar, EmptyState, ErrorBanner, Pagination, Panel, Pill, TableSkeleton, inputCls, tableWrap, td, th, useEsslData } from '@/components/essl/parts';
import { Button } from '@/components/ui/Button';
import { Modal } from '@/components/ui/Modal';
import api from '@/lib/api';
import { errorText, fmtNumber, fmtRelative } from '@/lib/esslIntegration';

interface MappingItem {
  key: string;
  biometricId: string;
  sourceName: string | null;
  sourceCode: string | null;
  sourceDepartment: string | null;
  locationCode: string | null;
  agentName: string | null;
  employeeId: string | null;
  employeeCode: string | null;
  employeeName: string | null;
  employeeLocationCode: string | null;
  photoUrl: string | null;
  designation: string | null;
  status: 'MAPPED' | 'UNMAPPED' | 'AMBIGUOUS';
  rule: string;
  candidateCount: number;
  heldPunches: number;
  lastSeenAt: string | null;
  inEsslMaster: boolean;
}

interface MappingData {
  items: MappingItem[];
  total: number;
  page: number;
  limit: number;
  counts: { total: number; mapped: number; unmapped: number; ambiguous: number };
}

interface EmployeeHit {
  id: string;
  employeeCode: string;
  fullName: string;
  designation: string | null;
  photoUrl: string | null;
  biometricDeviceEmployeeId: string | null;
  status: string;
  locationCode: string | null;
  departmentName: string | null;
}

const RULE_LABEL: Record<string, string> = {
  EXACT_FULL: 'Exact ID match',
  SUFFIX_LAST6: 'Last 6 digits',
  NONE: 'No match',
};

function MapDialog({ item, onClose, onSaved }: { item: MappingItem; onClose: () => void; onSaved: (msg: string) => void }) {
  const [q, setQ] = useState(item.sourceName || item.sourceCode || '');
  const [hits, setHits] = useState<EmployeeHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [chosen, setChosen] = useState<EmployeeHit | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const term = q.trim();
    if (term.length < 2) {
      setHits([]);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const t = setTimeout(async () => {
      try {
        const res = await api.get('/essl-integration/mappings/employees', { params: { q: term } });
        if (!cancelled) setHits(res.data.employees || []);
      } catch (err) {
        if (!cancelled) setError(errorText(err, 'Search failed.'));
      } finally {
        if (!cancelled) setSearching(false);
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [q]);

  const save = async () => {
    if (!chosen) return;
    setSaving(true);
    setError(null);
    try {
      const res = await api.post('/essl-integration/mappings', { biometricId: item.biometricId, employeeId: chosen.id });
      const replayed = Number(res.data?.replay?.mapped ?? 0);
      onSaved(
        [`Biometric ID ${item.biometricId} is now mapped to ${chosen.fullName}.`, replayed ? `${replayed} held punch(es) were recorded as attendance.` : '', res.data?.note || '']
          .filter(Boolean)
          .join(' ')
      );
      onClose();
    } catch (err) {
      setError(errorText(err, 'Could not save the mapping.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={`Map biometric ID ${item.biometricId}`}>
      <div className="space-y-4">
        <div className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">
          {item.inEsslMaster ? (
            <>
              eSSL employee: <b>{item.sourceName || '—'}</b>
              {item.sourceCode ? ` (code ${item.sourceCode})` : ''}
              {item.sourceDepartment ? ` · ${item.sourceDepartment}` : ''} · {item.locationCode}
            </>
          ) : (
            'This ID punched on a terminal but is not in the eSSL employee list.'
          )}
          {item.heldPunches > 0 && <span className="block pt-1 font-semibold text-amber-700 dark:text-amber-400">{fmtNumber(item.heldPunches)} punch(es) are held and will be recorded once mapped.</span>}
        </div>
        <ErrorBanner message={error} />
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
          <input autoFocus aria-label="Search HRMS employees" className={inputCls + ' pl-8'} placeholder="Search HRMS employee by name or code" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <div className="max-h-72 space-y-1 overflow-y-auto">
          {searching && <TableSkeleton rows={3} cols={1} />}
          {!searching && q.trim().length >= 2 && !hits.length && <p className="px-1 py-3 text-sm text-slate-500">No matching employee.</p>}
          {hits.map((h) => {
            const taken = h.biometricDeviceEmployeeId && h.biometricDeviceEmployeeId.replace(/^0+/, '') !== item.biometricId.replace(/^0+/, '');
            return (
              <button
                key={h.id}
                type="button"
                onClick={() => setChosen(h)}
                className={`flex w-full items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors ${
                  chosen?.id === h.id ? 'border-[#1346a1] bg-[#1346a1]/5 dark:border-sky-400 dark:bg-sky-500/10' : 'border-transparent hover:bg-slate-50 dark:hover:bg-slate-800'
                }`}
              >
                <EmployeeAvatar photoUrl={h.photoUrl} name={h.fullName} size={32} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-slate-800 dark:text-slate-100">{h.fullName}</p>
                  <p className="truncate text-xs text-slate-500">
                    {h.employeeCode} · {h.locationCode || '—'}
                    {h.departmentName ? ` · ${h.departmentName}` : ''}
                    {h.status !== 'ACTIVE' ? ` · ${h.status}` : ''}
                  </p>
                </div>
                {taken && <Pill tone="warning">Has ID {h.biometricDeviceEmployeeId}</Pill>}
                {chosen?.id === h.id && <CheckCircle2 className="h-4 w-4 text-[#1346a1] dark:text-sky-300" />}
              </button>
            );
          })}
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={save} disabled={!chosen} loading={saving}>
            Save mapping
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function MappingBody() {
  const { location } = useEssl();
  const [status, setStatus] = useState('UNMAPPED');
  const [q, setQ] = useState('');
  const [debounced, setDebounced] = useState('');
  const [page, setPage] = useState(1);
  const [mapping, setMapping] = useState<MappingItem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);
  useEffect(() => setPage(1), [status, debounced, location]);

  const { data, error, loading, reload } = useEsslData<MappingData>('/essl-integration/mappings', {
    status,
    q: debounced || undefined,
    locationCode: location || undefined,
    page,
    limit: 50,
  });
  const c = data?.counts;
  const tabs = [
    { key: 'UNMAPPED', label: 'Needs mapping', n: c ? c.unmapped + c.ambiguous : null },
    { key: 'AMBIGUOUS', label: 'Ambiguous', n: c?.ambiguous ?? null },
    { key: 'MAPPED', label: 'Mapped', n: c?.mapped ?? null },
    { key: 'ALL', label: 'All', n: c?.total ?? null },
  ];

  return (
    <div className="space-y-5">
      {notice && (
        <div className="flex items-start justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300">
          <span>{notice}</span>
          <button type="button" className="text-xs font-semibold" onClick={() => setNotice(null)}>Dismiss</button>
        </div>
      )}
      <ErrorBanner message={error} />
      <Panel
        title="Biometric IDs from eSSL"
        subtitle="Matched automatically in this order: 1. biometric device ID on the employee profile, 2. HRMS employee ID, 3. verified mapping. Punches from unmatched IDs are held, never dropped."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex rounded-lg border border-slate-200 p-0.5 text-xs font-semibold dark:border-slate-700">
              {tabs.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => setStatus(t.key)}
                  className={`rounded-md px-2.5 py-1 ${status === t.key ? 'bg-[#1346a1] text-white' : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'}`}
                >
                  {t.label}
                  {t.n !== null && <span className="ml-1 tabular-nums opacity-75">{t.n}</span>}
                </button>
              ))}
            </div>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
              <input aria-label="Search" className={inputCls + ' w-56 py-1.5 pl-8'} placeholder="ID, name or code" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
          </div>
        }
      >
        {loading && !data ? (
          <TableSkeleton rows={8} cols={6} />
        ) : !data?.items.length ? (
          <EmptyState
            icon={status === 'UNMAPPED' ? CheckCircle2 : undefined}
            title={status === 'UNMAPPED' ? 'Every biometric ID is mapped' : 'Nothing to show'}
            hint={status === 'UNMAPPED' ? 'New IDs appear here when the sync service reads them from eSSL or a terminal sends a punch for an unknown ID.' : undefined}
          />
        ) : (
          <>
            <div className={tableWrap}>
              <table className="min-w-full">
                <thead className="bg-slate-50 dark:bg-slate-800/60">
                  <tr>
                    <th className={th}>Biometric ID</th>
                    <th className={th}>eSSL employee</th>
                    <th className={th}>HRMS employee</th>
                    <th className={th}>Matched by</th>
                    <th className={th}>Held punches</th>
                    <th className={th}>Last seen</th>
                    <th className={th} />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {data.items.map((it) => (
                    <tr key={it.key}>
                      <td className={td}>
                        <span className="font-mono text-sm font-semibold">{it.biometricId}</span>
                        <p className="text-xs text-slate-500">{it.locationCode || 'Unknown location'}</p>
                      </td>
                      <td className={td}>
                        {it.inEsslMaster ? (
                          <>
                            <p className="font-medium">{it.sourceName || '—'}</p>
                            <p className="text-xs text-slate-500">
                              {it.sourceCode || ''}
                              {it.sourceDepartment ? ` · ${it.sourceDepartment}` : ''}
                            </p>
                          </>
                        ) : (
                          <span className="text-xs text-slate-500">Not in eSSL employee list</span>
                        )}
                      </td>
                      <td className={td}>
                        {it.employeeId ? (
                          <div className="flex items-center gap-2">
                            <EmployeeAvatar photoUrl={it.photoUrl} name={it.employeeName} size={30} />
                            <div>
                              <p className="font-medium">{it.employeeName}</p>
                              <p className="text-xs text-slate-500">
                                {it.employeeCode} · {it.employeeLocationCode || '—'}
                              </p>
                            </div>
                          </div>
                        ) : it.status === 'AMBIGUOUS' ? (
                          <Pill tone="warning">{it.candidateCount} possible employees</Pill>
                        ) : (
                          <Pill tone="danger">Unmapped</Pill>
                        )}
                      </td>
                      <td className={td + ' text-xs'}>{RULE_LABEL[it.rule] || it.rule}</td>
                      <td className={td + ' tabular-nums'}>{it.heldPunches ? <span className="font-semibold text-amber-700 dark:text-amber-400">{fmtNumber(it.heldPunches)}</span> : '—'}</td>
                      <td className={td + ' whitespace-nowrap text-xs'}>{fmtRelative(it.lastSeenAt)}</td>
                      <td className={td + ' text-right'}>
                        <Button size="xs" variant={it.employeeId ? 'outline' : 'primary'} onClick={() => setMapping(it)}>
                          <Link2 className="mr-1 h-3.5 w-3.5" />
                          {it.employeeId ? 'Correct' : 'Map'}
                        </Button>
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
      {mapping && (
        <MapDialog
          item={mapping}
          onClose={() => setMapping(null)}
          onSaved={(msg) => {
            setNotice(msg);
            void reload();
          }}
        />
      )}
    </div>
  );
}

export default function EsslEmployeeMappingPage() {
  return (
    <EsslShell title="Employee Mapping" description="Link eSSL biometric IDs to HRMS employees and correct wrong links." requires="map" locationFilter>
      <MappingBody />
    </EsslShell>
  );
}
