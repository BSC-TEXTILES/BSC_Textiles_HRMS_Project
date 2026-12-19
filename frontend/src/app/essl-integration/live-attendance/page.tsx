'use client';

import { useEffect, useState } from 'react';
import { Clock, LogIn, Search, UserCheck, UserX, Users } from 'lucide-react';
import { EsslShell, useEssl } from '@/components/essl/EsslShell';
import { EmployeeAvatar, EmptyState, ErrorBanner, Pagination, Panel, Pill, StatCard, TableSkeleton, formatIstTime, inputCls, tableWrap, td, th, useEsslData } from '@/components/essl/parts';
import { fmtDate, fmtRelative } from '@/lib/esslIntegration';

interface LiveRow {
  id: string;
  employeeId: string;
  attendanceDate: string;
  actualLogin: string | null;
  actualLogout: string | null;
  status: string;
  employeeCode: string;
  fullName: string;
  designation: string | null;
  photoUrl: string | null;
  locationCode: string | null;
  locationName: string | null;
  departmentName: string | null;
  biometricNumber: string | null;
  isMissingPunch: boolean;
  workingHoursFormatted: string;
  lateMinutes: number;
  overtimeMinutes: number;
}

interface LiveData {
  from: string;
  to: string;
  page: number;
  limit: number;
  total: number;
  rows: LiveRow[];
  summary: { present: number; late: number; early: number; missing: number; overtime: number; totalEmployees: number; absent: number; insideNow: number; onLeave: number };
  lastSyncAt: string | null;
}

const STATUS_TONE: Record<string, string> = {
  PRESENT: 'success',
  FACE_VERIFIED: 'success',
  LATE: 'warning',
  EARLY: 'warning',
  OVERTIME: 'info',
  HALF_DAY: 'warning',
  ABSENT: 'danger',
};

const PRESETS = [
  { key: 'today', label: 'Today' },
  { key: 'yesterday', label: 'Yesterday' },
  { key: '7d', label: 'Last 7 days' },
];

function LiveBody() {
  const { location, live } = useEssl();
  const [preset, setPreset] = useState('today');
  const [status, setStatus] = useState('ALL');
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [page, setPage] = useState(1);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 350);
    return () => clearTimeout(t);
  }, [query]);
  useEffect(() => setPage(1), [preset, status, debounced, location]);

  const { data, error, loading } = useEsslData<LiveData>('/essl-biometric/live-attendance', {
    preset: preset === 'today' ? undefined : preset,
    status,
    employeeQuery: debounced || undefined,
    locationCode: location || undefined,
    page,
    limit: 25,
  });
  const s = data?.summary;
  const busy = loading && !data;

  return (
    <div className="space-y-5">
      <ErrorBanner message={error} />
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <StatCard label="Employees" value={s?.totalEmployees ?? null} icon={Users} loading={busy} />
        <StatCard label="Present" value={s?.present ?? null} icon={UserCheck} tone="green" loading={busy} />
        <StatCard label="Inside now" value={s?.insideNow ?? null} hint="Punched in, not yet out" icon={LogIn} tone="sky" loading={busy} />
        <StatCard label="Late" value={s?.late ?? null} icon={Clock} tone="amber" loading={busy} />
        <StatCard label="Absent" value={s?.absent ?? null} hint={s ? `${s.onLeave} on approved leave` : undefined} icon={UserX} tone="red" loading={busy} />
      </div>

      <Panel
        title="Attendance from eSSL terminals"
        subtitle={
          <span>
            Updates automatically when a sync service uploads punches{live.lastEvent ? ` · last activity ${fmtRelative(live.lastEvent.at)}` : ''}.
          </span>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex rounded-lg border border-slate-200 p-0.5 text-xs font-semibold dark:border-slate-700">
              {PRESETS.map((p) => (
                <button
                  key={p.key}
                  type="button"
                  onClick={() => setPreset(p.key)}
                  className={`rounded-md px-2.5 py-1 ${preset === p.key ? 'bg-[#1346a1] text-white' : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'}`}
                >
                  {p.label}
                </button>
              ))}
            </div>
            <select aria-label="Status" className={inputCls + ' w-36 py-1.5'} value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="ALL">All statuses</option>
              <option value="PRESENT">Present</option>
              <option value="LATE">Late</option>
              <option value="EARLY">Early exit</option>
              <option value="MISSING_PUNCH">Missing out-punch</option>
              <option value="OVERTIME">Overtime</option>
            </select>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-4 w-4 text-slate-400" />
              <input aria-label="Search employees" className={inputCls + ' w-56 py-1.5 pl-8'} placeholder="Name, code or biometric id" value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
          </div>
        }
      >
        {busy ? (
          <TableSkeleton rows={8} cols={8} />
        ) : !data?.rows.length ? (
          <EmptyState title="No attendance for this selection" hint="Punches appear here within seconds of the sync service uploading them." />
        ) : (
          <>
            <div className={tableWrap}>
              <table className="min-w-full">
                <thead className="bg-slate-50 dark:bg-slate-800/60">
                  <tr>
                    <th className={th}>Employee</th>
                    <th className={th}>Biometric ID</th>
                    <th className={th}>Location</th>
                    <th className={th}>Date</th>
                    <th className={th}>First punch</th>
                    <th className={th}>Last punch</th>
                    <th className={th}>Hours</th>
                    <th className={th}>Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {data.rows.map((r) => (
                    <tr key={r.id} className="hover:bg-slate-50/60 dark:hover:bg-slate-800/40">
                      <td className={td}>
                        <div className="flex items-center gap-3">
                          <EmployeeAvatar photoUrl={r.photoUrl} name={r.fullName} />
                          <div className="min-w-0">
                            <p className="truncate font-semibold">{r.fullName}</p>
                            <p className="truncate text-xs text-slate-500">
                              {r.employeeCode}
                              {r.departmentName ? ` · ${r.departmentName}` : ''}
                            </p>
                          </div>
                        </div>
                      </td>
                      <td className={td + ' font-mono text-xs'}>{r.biometricNumber || '—'}</td>
                      <td className={td + ' text-xs'}>{r.locationCode || '—'}</td>
                      <td className={td + ' whitespace-nowrap text-xs'}>{fmtDate(r.attendanceDate)}</td>
                      <td className={td + ' whitespace-nowrap tabular-nums'}>{formatIstTime(r.actualLogin)}</td>
                      <td className={td + ' whitespace-nowrap tabular-nums'}>
                        {r.isMissingPunch ? <span className="text-xs text-amber-600 dark:text-amber-400">Inside</span> : formatIstTime(r.actualLogout)}
                      </td>
                      <td className={td + ' tabular-nums'}>{r.workingHoursFormatted || '—'}</td>
                      <td className={td}>
                        <Pill tone={STATUS_TONE[r.status] || 'gray'}>{String(r.status || '—').replace(/_/g, ' ')}</Pill>
                        {r.lateMinutes > 0 && <p className="mt-0.5 text-[11px] text-amber-600">{r.lateMinutes} min late</p>}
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
    </div>
  );
}

export default function EsslLiveAttendancePage() {
  return (
    <EsslShell title="Live Attendance" description="Today's punches from the eSSL terminals, as recorded in HRMS attendance." locationFilter>
      <LiveBody />
    </EsslShell>
  );
}
