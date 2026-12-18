'use client';

import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Search, Users } from 'lucide-react';
import { ExcelShell, useExcel } from '@/components/excel/ExcelShell';
import { EmptyState, Pagination, Panel, Pill, TableSkeleton, inputCls, td, th } from '@/components/excel/parts';
import api from '@/lib/api';
import { errorTextSync, fmtDate, fmtRelative } from '@/lib/excelSync';

const SCOPES = [
  { key: 'all', label: 'All' },
  { key: 'active', label: 'Active' },
  { key: 'inactive', label: 'Inactive' },
  { key: 'new', label: 'New (30 days)' },
  { key: 'updated', label: 'Updated (30 days)' },
  { key: 'missing', label: 'Missing information' },
];

const MISSING = [
  { key: '', label: 'Any missing field' },
  { key: 'mobile', label: 'Mobile number' },
  { key: 'dob', label: 'Date of birth' },
  { key: 'father', label: 'Father / husband name' },
  { key: 'address', label: 'Address' },
  { key: 'pincode', label: 'PIN code' },
  { key: 'department', label: 'Department' },
  { key: 'designation', label: 'Designation' },
  { key: 'photo', label: 'Photograph' },
  { key: 'bank', label: 'Bank account' },
];

const STATUS_TONE: Record<string, string> = { ACTIVE: 'success', INACTIVE: 'gray', SUSPENDED: 'warning', TERMINATED: 'danger', RESIGNED: 'danger', ON_LEAVE: 'info', PROBATION: 'info' };

function photoSrc(id: string, v?: string | null) {
  const base = String(api.defaults.baseURL || '/api').replace(/\/+$/, '');
  const ver = v ? /[?&]v=([^&]+)/.exec(v)?.[1] : '';
  return `${base}/employees/${encodeURIComponent(id)}/photo?size=thumb${ver ? `&v=${ver}` : ''}`;
}

function Avatar({ id, name, photoUrl, hasPhoto }: { id: string; name: string; photoUrl?: string | null; hasPhoto: boolean }) {
  const [failed, setFailed] = useState(false);
  const initials = (name || '?')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase())
    .join('');
  if (!hasPhoto || failed) {
    return <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#1346a1]/10 text-xs font-bold text-[#1346a1] dark:bg-sky-500/15 dark:text-sky-300">{initials}</span>;
  }
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={photoSrc(id, photoUrl)} alt="" loading="lazy" onError={() => setFailed(true)} className="h-9 w-9 shrink-0 rounded-full object-cover ring-1 ring-slate-200 dark:ring-slate-700" />;
}

function MasterBody() {
  const { me, live } = useExcel();
  const [scope, setScope] = useState('all');
  const [missing, setMissing] = useState('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [locationId, setLocationId] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [sort, setSort] = useState('code');
  const [dir, setDir] = useState<'asc' | 'desc'>('asc');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ employees: any[]; total: number; limit: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [locations, setLocations] = useState<any[]>([]);
  const [departments, setDepartments] = useState<any[]>([]);

  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 350);
    return () => clearTimeout(t);
  }, [search]);

  useEffect(() => {
    setPage(1);
  }, [scope, missing, query, locationId, departmentId, sort, dir]);

  useEffect(() => {
    api.get('/locations/all').then((r) => setLocations(Array.isArray(r.data) ? r.data : r.data?.locations || [])).catch(() => setLocations([]));
    api.get('/departments?limit=100').then((r) => setDepartments(r.data?.departments || (Array.isArray(r.data) ? r.data : []))).catch(() => setDepartments([]));
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await api.get('/excel-sync/employees', {
        params: {
          scope,
          missing: scope === 'missing' && missing ? missing : undefined,
          search: query || undefined,
          locationId: locationId || undefined,
          departmentId: departmentId || undefined,
          sort,
          dir,
          page,
          limit: 25,
        },
      });
      setData(res.data);
      setError(null);
    } catch (err) {
      setError(errorTextSync(err, 'Could not load employee master data'));
    }
  }, [scope, missing, query, locationId, departmentId, sort, dir, page]);

  useEffect(() => {
    void load();
  }, [load, live.version]);

  const deptOptions = useMemo(() => {
    const list = locationId ? departments.filter((d) => !d.locationId || d.locationId === locationId) : departments;
    return [...list].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }, [departments, locationId]);

  const sortHeader = (key: string, label: string, right = false) => (
    <th className={`${th} ${right ? 'text-right' : ''}`}>
      <button
        type="button"
        className="inline-flex items-center gap-1 uppercase hover:text-slate-800 dark:hover:text-slate-200"
        onClick={() => {
          if (sort === key) setDir(dir === 'asc' ? 'desc' : 'asc');
          else {
            setSort(key);
            setDir(key === 'updated' ? 'desc' : 'asc');
          }
        }}
      >
        {label}
        {sort === key && (dir === 'asc' ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)}
      </button>
    </th>
  );

  return (
    <div className="space-y-4">
      <Panel>
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap gap-1">
            {SCOPES.map((s) => (
              <button
                key={s.key}
                type="button"
                onClick={() => setScope(s.key)}
                className={`rounded-full px-3 py-1 text-xs font-semibold ring-1 transition-colors ${
                  scope === s.key ? 'bg-[#1346a1] text-white ring-[#1346a1]' : 'bg-white text-slate-600 ring-slate-200 hover:bg-slate-50 dark:bg-slate-900 dark:text-slate-300 dark:ring-slate-700'
                }`}
              >
                {s.label}
              </button>
            ))}
          </div>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input className={`${inputCls} pl-9`} placeholder="Employee ID, name, mobile or email" value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
            {!me?.locationId && (
              <select className={inputCls} value={locationId} onChange={(e) => setLocationId(e.target.value)} aria-label="Location">
                <option value="">All locations</option>
                {locations.map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.code} — {l.name}
                  </option>
                ))}
              </select>
            )}
            <select className={inputCls} value={departmentId} onChange={(e) => setDepartmentId(e.target.value)} aria-label="Department">
              <option value="">All departments</option>
              {deptOptions.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
            {scope === 'missing' && (
              <select className={inputCls} value={missing} onChange={(e) => setMissing(e.target.value)} aria-label="Missing field">
                {MISSING.map((m) => (
                  <option key={m.key} value={m.key}>
                    {m.label}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
      </Panel>

      <Panel bodyClassName="p-0" title={data ? `${data.total.toLocaleString('en-IN')} employees` : 'Employees'} subtitle={me?.locationId ? 'Limited to your location' : undefined}>
        {error && <p className="m-4 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300">{error}</p>}
        {!data ? (
          <div className="p-4">
            <TableSkeleton rows={10} cols={7} />
          </div>
        ) : data.employees.length === 0 ? (
          <EmptyState icon={Users} title="No employees match these filters" />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
                <thead>
                  <tr>
                    {sortHeader('code', 'Employee')}
                    {sortHeader('location', 'Location')}
                    <th className={th}>Department / designation</th>
                    <th className={th}>Mobile</th>
                    {sortHeader('joining', 'Joined')}
                    {sortHeader('status', 'Status')}
                    <th className={th}>Missing</th>
                    {sortHeader('updated', 'Last update')}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50 dark:divide-slate-800/60">
                  {data.employees.map((e) => (
                    <tr key={e.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className={td}>
                        <div className="flex items-center gap-3">
                          <Avatar id={e.id} name={e.fullName} photoUrl={e.photoUrl} hasPhoto={e.hasPhoto} />
                          <div className="min-w-0">
                            <Link href={`/employees/profile/${e.id}`} className="block truncate font-medium text-[#1346a1] hover:underline dark:text-sky-300">
                              {e.fullName}
                            </Link>
                            <span className="font-mono text-xs text-slate-500">{e.employeeCode}</span>
                            {e.fatherName && <span className="ml-2 text-xs text-slate-400">s/o {e.fatherName}</span>}
                          </div>
                        </div>
                      </td>
                      <td className={`${td} whitespace-nowrap`}>
                        <span className="font-semibold">{e.locationCode || '—'}</span>
                        {e.sectionName && <span className="block text-xs text-slate-500">{e.sectionName}</span>}
                      </td>
                      <td className={td}>
                        <span className="block">{e.departmentName || '—'}</span>
                        <span className="text-xs text-slate-500">{e.designation || ''}</span>
                      </td>
                      <td className={`${td} whitespace-nowrap font-mono text-xs`}>{e.phone || '—'}</td>
                      <td className={`${td} whitespace-nowrap text-xs`}>{fmtDate(e.joiningDate)}</td>
                      <td className={td}>
                        <Pill tone={STATUS_TONE[e.status] || 'gray'}>{e.status}</Pill>
                      </td>
                      <td className={`${td} text-xs`}>
                        {e.missing.length === 0 ? (
                          <span className="text-emerald-600 dark:text-emerald-400">Complete</span>
                        ) : (
                          <span className="text-amber-700 dark:text-amber-300" title={e.missing.join(', ')}>
                            {e.missing.slice(0, 2).join(', ')}
                            {e.missing.length > 2 ? ` +${e.missing.length - 2}` : ''}
                          </span>
                        )}
                      </td>
                      <td className={`${td} whitespace-nowrap text-xs text-slate-500`}>
                        {fmtRelative(e.updatedAt)}
                        {e.lastSyncedAt && <span className="block text-[11px] text-slate-400">synced {fmtRelative(e.lastSyncedAt)}</span>}
                      </td>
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
    </div>
  );
}

export default function ExcelMasterDataPage() {
  return (
    <ExcelShell title="Employee Master Data" description="The central employee records every HRMS module reads from" requires={['master']}>
      <MasterBody />
    </ExcelShell>
  );
}
