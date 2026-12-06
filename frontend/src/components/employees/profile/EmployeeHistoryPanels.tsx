'use client';

/**
 * Employee profile history tabs backed by the live HRMS API.
 *
 * These replace hard-coded sample rows that previously rendered identical
 * attendance, break, leave, payslip and audit history for every employee.
 * Each panel loads only when its tab is opened and shows loading, empty and
 * error states instead of inventing data.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import toast from 'react-hot-toast';
import api from '@/lib/api';
import { formatDateSafe, formatDateTimeSafe, formatTime12 } from '@/lib/utils';

// ---------------------------------------------------------------------------
// Shared plumbing
// ---------------------------------------------------------------------------

interface LoadState<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

function apiErrorMessage(err: any, fallback: string): string {
  const status = err?.response?.status;
  if (status === 403) return err?.response?.data?.error || 'You do not have permission to view this information.';
  return err?.response?.data?.error || err?.response?.data?.message || fallback;
}

/** Loads data when `key` changes (or on reload). `loader` may be an inline closure. */
function useLoad<T>(loader: () => Promise<T>, key: string, fallbackError: string): LoadState<T> {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    loaderRef.current()
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch((err) => {
        if (!cancelled) {
          setData(null);
          setError(apiErrorMessage(err, fallbackError));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [key, nonce, fallbackError]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { data, loading, error, reload };
}

const CARD = 'bg-white dark:bg-[#0e172a] rounded-xl border border-slate-200/80 dark:border-slate-800 shadow-xs';
const TH = 'py-2.5 px-3';
const THEAD =
  'bg-slate-50 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-700 uppercase font-medium text-[11px]';
const LINK_BUTTON =
  'px-3 py-1.5 text-[12px] font-medium text-[#1346a1] dark:text-blue-300 bg-blue-50 dark:bg-blue-950/50 hover:bg-blue-100 dark:hover:bg-blue-900/60 rounded-lg border border-blue-200 dark:border-blue-800 transition-colors cursor-pointer';

function TableStatusRow({
  colSpan,
  loading,
  error,
  empty,
  emptyText,
  onRetry,
}: {
  colSpan: number;
  loading: boolean;
  error: string | null;
  empty: boolean;
  emptyText: string;
  onRetry: () => void;
}) {
  if (!loading && !error && !empty) return null;
  return (
    <tr>
      <td colSpan={colSpan} className="py-6 px-3 text-center text-[12px]">
        {loading ? (
          <span className="text-slate-500 dark:text-slate-400">Loading…</span>
        ) : error ? (
          <span className="text-rose-600 dark:text-rose-400">
            {error}{' '}
            <button type="button" onClick={onRetry} className="underline font-medium cursor-pointer">
              Retry
            </button>
          </span>
        ) : (
          <span className="text-slate-500 dark:text-slate-400">{emptyText}</span>
        )}
      </td>
    </tr>
  );
}

function PanelHeader({
  title,
  subtitle,
  action,
}: {
  title: string;
  subtitle: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="p-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between gap-3">
      <div>
        <h3 className="text-[15px] font-semibold text-slate-900 dark:text-white">{title}</h3>
        <p className="text-[11px] text-slate-500 dark:text-slate-400">{subtitle}</p>
      </div>
      {action}
    </div>
  );
}

const inr = (value: unknown) => `₹${Math.round(Number(value) || 0).toLocaleString('en-IN')}`;

function formatDuration(seconds: unknown): string {
  const total = Number(seconds) || 0;
  if (total <= 0) return '—';
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

// ---------------------------------------------------------------------------
// Attendance
// ---------------------------------------------------------------------------

const ATTENDANCE_LIMIT = 30;

export function AttendanceHistoryPanel({ employeeId }: { employeeId: string }) {
  const router = useRouter();
  const { data, loading, error, reload } = useLoad<any[]>(
    async () => {
      const res = await api.get(`/attendance/employee/${employeeId}`, { params: { limit: ATTENDANCE_LIMIT } });
      return res.data?.attendances || res.data?.attendance || [];
    },
    employeeId,
    'Could not load attendance records.'
  );
  const rows = useMemo(() => data || [], [data]);

  const summary = useMemo(() => {
    const matched = rows
      .map((r) => Number(r.faceMatchPercentage))
      .filter((v) => Number.isFinite(v) && v > 0);
    const avgMatch = matched.length ? matched.reduce((a, b) => a + b, 0) / matched.length : null;
    const incentive = rows.reduce((sum, r) => sum + (Number(r.earlyLoginIncentive) || 0) + (Number(r.overtimeIncentive) || 0), 0);
    const penalties = rows.reduce((sum, r) => sum + (Number(r.lateLoginPenalty) || 0) + (Number(r.earlyLogoutPenalty) || 0), 0);
    return { avgMatch, matchedCount: matched.length, incentive, penalties };
  }, [rows]);

  return (
    <div id="panel-attendance" role="tabpanel" aria-labelledby="tab-attendance" className="space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className={`${CARD} p-4 flex items-center gap-3`}>
          <div className="w-10 h-10 rounded-lg bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0 border border-emerald-200 dark:border-emerald-800">
            <span className="material-symbols-outlined text-[22px]">fingerprint</span>
          </div>
          <div>
            <span className="text-[11px] font-medium text-slate-400 uppercase tracking-wider block">Face Verification</span>
            <span className="text-[15px] font-semibold text-slate-900 dark:text-white">
              {loading ? '…' : summary.avgMatch !== null ? `${summary.avgMatch.toFixed(1)}% avg match` : 'No verified punches'}
            </span>
            <span className="text-[11px] text-slate-500 dark:text-slate-400 block font-medium">
              {summary.matchedCount} of {rows.length} recent records face-verified
            </span>
          </div>
        </div>

        <div className={`${CARD} p-4 flex items-center gap-3`}>
          <div className="w-10 h-10 rounded-lg bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0 border border-amber-200 dark:border-amber-800">
            <span className="material-symbols-outlined text-[22px]">price_check</span>
          </div>
          <div>
            <span className="text-[11px] font-medium text-slate-400 uppercase tracking-wider block">Incentives / Penalties</span>
            <span className="text-[15px] font-semibold text-slate-900 dark:text-white">
              {loading ? '…' : `${inr(summary.incentive)} earned`}
            </span>
            <span className="text-[11px] text-amber-600 dark:text-amber-400 block font-medium">
              {inr(summary.penalties)} penalties · last {rows.length} records
            </span>
          </div>
        </div>
      </div>

      <div className={`${CARD} overflow-hidden`}>
        <PanelHeader
          title="Recent Attendance Records"
          subtitle={`Latest ${ATTENDANCE_LIMIT} attendance days recorded for this employee`}
          action={
            <button type="button" onClick={() => router.push('/attendance/punches')} className={LINK_BUTTON}>
              View All Hub Punches
            </button>
          }
        />
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[12px]">
            <thead className={THEAD}>
              <tr>
                <th className={TH}>Date</th>
                <th className={TH}>Shift</th>
                <th className={TH}>In Punch</th>
                <th className={TH}>Out Punch</th>
                <th className={TH}>Worked</th>
                <th className={TH}>Face Match</th>
                <th className={TH}>Status</th>
                <th className={`${TH} text-right`}>Incentive</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              <TableStatusRow
                colSpan={8}
                loading={loading}
                error={error}
                empty={rows.length === 0}
                emptyText="No attendance has been recorded for this employee yet."
                onRetry={reload}
              />
              {!loading &&
                !error &&
                rows.map((row) => {
                  const incentive = (Number(row.earlyLoginIncentive) || 0) + (Number(row.overtimeIncentive) || 0);
                  const penalty = (Number(row.lateLoginPenalty) || 0) + (Number(row.earlyLogoutPenalty) || 0);
                  const status = String(row.status || '—');
                  return (
                    <tr key={row.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                      <td className="py-2.5 px-3 font-medium text-slate-800 dark:text-slate-200">{formatDateSafe(row.attendanceDate)}</td>
                      <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">{row.shift?.name || '—'}</td>
                      <td className="py-2.5 px-3 font-semibold text-emerald-700 dark:text-emerald-400">
                        {row.actualLogin ? formatTime12(row.actualLogin, true) : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">
                        {row.actualLogout ? formatTime12(row.actualLogout, true) : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">
                        {formatDuration(row.effectiveWorkingSeconds || row.totalWorkingSeconds)}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">
                        {row.faceMatchPercentage != null && Number(row.faceMatchPercentage) > 0
                          ? `${Number(row.faceMatchPercentage).toFixed(1)}%`
                          : 'Not verified'}
                      </td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-medium uppercase border ${
                            status === 'PRESENT'
                              ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800'
                              : status === 'ABSENT'
                                ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-400 border-rose-200 dark:border-rose-800'
                                : 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-800'
                          }`}
                        >
                          {status.replace(/_/g, ' ')}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-semibold">
                        {incentive > 0 && <span className="text-emerald-700 dark:text-emerald-400">+{inr(incentive)}</span>}
                        {penalty > 0 && <span className="text-rose-600 dark:text-rose-400 ml-1">−{inr(penalty)}</span>}
                        {incentive <= 0 && penalty <= 0 && <span className="text-slate-400">₹0</span>}
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Breaks
// ---------------------------------------------------------------------------

const BREAK_LABEL: Record<string, string> = { LUNCH: 'Lunch Break', TEA: 'Tea Break', OTHER: 'Other Break' };

export function BreakHistoryPanel({ employeeId }: { employeeId: string }) {
  const router = useRouter();
  const { data, loading, error, reload } = useLoad<any[]>(
    async () => {
      const res = await api.get('/breaks', { params: { employeeId, limit: 30 } });
      return (res.data?.breaks || []).filter((b: any) => b.employeeId === employeeId);
    },
    employeeId,
    'Could not load break records.'
  );
  const rows = useMemo(() => data || [], [data]);

  const byType = useMemo(() => {
    const out: Record<string, { count: number; total: number; allowed: number; exceeded: number }> = {};
    for (const b of rows) {
      const key = String(b.breakType || 'OTHER');
      out[key] ||= { count: 0, total: 0, allowed: 0, exceeded: 0 };
      if (b.actualDuration != null) {
        out[key].count += 1;
        out[key].total += Number(b.actualDuration) || 0;
      }
      out[key].allowed = Number(b.allowedDuration) || out[key].allowed;
      if ((Number(b.excessDuration) || 0) > 0) out[key].exceeded += 1;
    }
    return out;
  }, [rows]);

  return (
    <div id="panel-breaks" role="tabpanel" aria-labelledby="tab-breaks" className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        {(['TEA', 'LUNCH', 'OTHER'] as const).map((type) => {
          const s = byType[type];
          return (
            <div key={type} className={`${CARD} p-4`}>
              <span className="text-[11px] font-medium text-slate-400 uppercase tracking-wider block">{BREAK_LABEL[type]}</span>
              <div className="text-[18px] font-semibold text-slate-900 dark:text-white mt-1">
                {loading ? '…' : s?.allowed ? `${s.allowed} Mins Quota` : 'No records'}
              </div>
              <div
                className={`text-[12px] mt-0.5 font-medium ${
                  s && s.exceeded > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'
                }`}
              >
                {s && s.count > 0
                  ? `Avg: ${(s.total / s.count).toFixed(1)} Mins · ${s.exceeded} over limit`
                  : '—'}
              </div>
            </div>
          );
        })}
      </div>

      <div className={`${CARD} overflow-hidden`}>
        <PanelHeader
          title="Break Log"
          subtitle="Latest 30 breaks recorded for this employee"
          action={
            <button type="button" onClick={() => router.push('/attendance/breaks')} className={LINK_BUTTON}>
              Manage Policies
            </button>
          }
        />
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[12px]">
            <thead className={THEAD}>
              <tr>
                <th className={TH}>Date</th>
                <th className={TH}>Break</th>
                <th className={TH}>Out</th>
                <th className={TH}>Back In</th>
                <th className={TH}>Duration</th>
                <th className={TH}>Limit</th>
                <th className={`${TH} text-right`}>Adherence</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              <TableStatusRow
                colSpan={7}
                loading={loading}
                error={error}
                empty={rows.length === 0}
                emptyText="No breaks have been recorded for this employee."
                onRetry={reload}
              />
              {!loading &&
                !error &&
                rows.map((row) => {
                  const excess = Number(row.excessDuration) || 0;
                  const open = !row.endTime;
                  return (
                    <tr key={row.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                      <td className="py-2.5 px-3 font-medium text-slate-800 dark:text-slate-200">{formatDateSafe(row.breakDate)}</td>
                      <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">{BREAK_LABEL[row.breakType] || row.breakType}</td>
                      <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">{row.startTime ? formatTime12(row.startTime) : '—'}</td>
                      <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">{row.endTime ? formatTime12(row.endTime) : '—'}</td>
                      <td className="py-2.5 px-3 font-semibold text-slate-900 dark:text-white">
                        {row.actualDuration != null ? `${row.actualDuration}m` : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-500 dark:text-slate-400">{row.allowedDuration ? `${row.allowedDuration}m` : '—'}</td>
                      <td className="py-2.5 px-3 text-right">
                        <span
                          className={`px-2 py-0.5 rounded font-medium text-[10px] border ${
                            open
                              ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-400 border-blue-200 dark:border-blue-800'
                              : excess > 0
                                ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-800'
                                : 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800'
                          }`}
                        >
                          {open ? 'On Break' : excess > 0 ? `Over by ${excess}m` : 'Within Policy'}
                        </span>
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Leaves
// ---------------------------------------------------------------------------

export function LeaveHistoryPanel({ employeeId }: { employeeId: string }) {
  const router = useRouter();
  const year = new Date().getFullYear();
  const balances = useLoad<any[]>(
    async () => {
      const res = await api.get('/leaves/balances', { params: { employeeId, year } });
      return Array.isArray(res.data) ? res.data : res.data?.balances || [];
    },
    `${employeeId}:${year}`,
    'Could not load leave balances.'
  );
  const applications = useLoad<any[]>(
    async () => {
      const res = await api.get('/leaves/applications', { params: { employeeId, limit: 20 } });
      // The API pins employee-level users to their own records; never show
      // somebody else's rows under this profile.
      return (res.data?.applications || []).filter((a: any) => a.employee_id === employeeId);
    },
    employeeId,
    'Could not load leave applications.'
  );
  const balanceRows = balances.data || [];
  const appRows = applications.data || [];

  return (
    <div id="panel-leaves" role="tabpanel" aria-labelledby="tab-leaves" className="space-y-4">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
        {balances.loading ? (
          <div className={`${CARD} p-4 text-[12px] text-slate-500`}>Loading balances…</div>
        ) : balances.error ? (
          <div className={`${CARD} p-4 text-[12px] text-rose-600 col-span-2 sm:col-span-4`}>
            {balances.error}{' '}
            <button type="button" onClick={balances.reload} className="underline font-medium cursor-pointer">
              Retry
            </button>
          </div>
        ) : balanceRows.length === 0 ? (
          <div className={`${CARD} p-4 text-[12px] text-slate-500 col-span-2 sm:col-span-4`}>
            No leave balances have been credited for {year}.
          </div>
        ) : (
          balanceRows.map((b) => (
            <div key={b.id || b.leave_type_id} className={`${CARD} p-4`}>
              <span className="text-[11px] font-medium text-slate-400 uppercase tracking-wider block">
                {b.leave_type_name || b.leave_type_code}
                {b.leave_type_code && b.leave_type_name ? ` (${b.leave_type_code})` : ''}
              </span>
              <div className="text-[18px] font-semibold text-slate-900 dark:text-white mt-1">
                {Number(b.balance ?? 0).toFixed(1)} / {Number(b.total_credited ?? 0).toFixed(1)}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                {Number(b.used ?? 0).toFixed(1)} used · {Number(b.pending ?? 0).toFixed(1)} pending
              </div>
            </div>
          ))
        )}
      </div>

      <div className={`${CARD} overflow-hidden`}>
        <PanelHeader
          title="Leave Application History"
          subtitle="Most recent 20 applications"
          action={
            <button type="button" onClick={() => router.push('/leaves')} className={LINK_BUTTON}>
              Apply Leave
            </button>
          }
        />
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[12px]">
            <thead className={THEAD}>
              <tr>
                <th className={TH}>Leave Type</th>
                <th className={TH}>From</th>
                <th className={TH}>To</th>
                <th className={TH}>Days</th>
                <th className={TH}>Reason</th>
                <th className={TH}>Reviewed</th>
                <th className={`${TH} text-right`}>Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              <TableStatusRow
                colSpan={7}
                loading={applications.loading}
                error={applications.error}
                empty={appRows.length === 0}
                emptyText="No leave applications on record."
                onRetry={applications.reload}
              />
              {!applications.loading &&
                !applications.error &&
                appRows.map((row) => (
                  <tr key={row.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td className="py-2.5 px-3 font-medium text-slate-900 dark:text-white">{row.leave_type_name || row.leave_type_code || '—'}</td>
                    <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">{formatDateSafe(row.start_date)}</td>
                    <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">{formatDateSafe(row.end_date)}</td>
                    <td className="py-2.5 px-3 font-semibold text-slate-900 dark:text-white">{Number(row.days_count ?? 0).toFixed(1)}</td>
                    <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">{row.reason || '—'}</td>
                    <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">{formatDateSafe(row.reviewed_at)}</td>
                    <td className="py-2.5 px-3 text-right">
                      <span
                        className={`px-2 py-0.5 rounded font-medium text-[10px] border ${
                          row.status === 'APPROVED'
                            ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800'
                            : row.status === 'REJECTED' || row.status === 'CANCELLED'
                              ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-400 border-rose-200 dark:border-rose-800'
                              : 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-800'
                        }`}
                        title={row.rejection_reason || undefined}
                      >
                        {row.status}
                      </span>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Payslips
// ---------------------------------------------------------------------------

function payPeriodLabel(p: any): string {
  if (p.salaryMonth && p.salaryYear) return `${p.salaryMonth} ${p.salaryYear}`;
  if (p.periodEnd) {
    const d = new Date(p.periodEnd);
    if (!Number.isNaN(d.getTime())) return d.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
  }
  return '—';
}

export function PayslipHistoryPanel({ employeeId }: { employeeId: string }) {
  const router = useRouter();
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const { data, loading, error, reload } = useLoad<any[]>(
    async () => {
      const res = await api.get('/payroll/payslips', { params: { employeeId, limit: 12 } });
      // Non-HR users always receive their own payslips regardless of the
      // requested employee, so filter to this profile.
      return (res.data?.payslips || []).filter((p: any) => p.employeeId === employeeId);
    },
    employeeId,
    'Could not load payslips.'
  );
  const rows = useMemo(() => data || [], [data]);

  const downloadPdf = async (row: any) => {
    setDownloadingId(row.id);
    try {
      const res = await api.get(`/payroll/payslip/${row.id}/pdf`, { responseType: 'blob' });
      const blob = new Blob([res.data], { type: 'application/pdf' });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `payslip_${row.employeeCode || employeeId}_${payPeriodLabel(row).replace(/\s+/g, '_')}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
      toast.success(`Payslip for ${payPeriodLabel(row)} downloaded.`);
    } catch (err: any) {
      let message = 'Could not download the payslip PDF.';
      // Blob error bodies need decoding to show the server's reason.
      const body = err?.response?.data;
      if (body instanceof Blob) {
        try {
          const parsed = JSON.parse(await body.text());
          message = parsed?.error || parsed?.message || message;
        } catch {
          /* non-JSON error body: keep the generic message */
        }
      }
      toast.error(message);
    } finally {
      setDownloadingId(null);
    }
  };

  return (
    <div id="panel-payroll" role="tabpanel" aria-labelledby="tab-payroll" className="space-y-4">
      <div className={`${CARD} overflow-hidden`}>
        <PanelHeader
          title="Monthly Payslips"
          subtitle="Last 12 payslips generated by payroll for this employee"
          action={
            <button type="button" onClick={() => router.push('/payroll')} className={LINK_BUTTON}>
              View Master Payroll
            </button>
          }
        />
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[12px]">
            <thead className={THEAD}>
              <tr>
                <th className={TH}>Pay Period</th>
                <th className={TH}>Basic</th>
                <th className={TH}>HRA</th>
                <th className={TH}>Allowances</th>
                <th className={TH}>Incentives</th>
                <th className={TH}>Gross Earnings</th>
                <th className={TH}>Deductions</th>
                <th className={TH}>Net Pay</th>
                <th className={TH}>Status</th>
                <th className={`${TH} text-right`}>Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              <TableStatusRow
                colSpan={10}
                loading={loading}
                error={error}
                empty={rows.length === 0}
                emptyText="No payslips have been generated for this employee yet."
                onRetry={reload}
              />
              {!loading &&
                !error &&
                rows.map((row) => {
                  const incentives =
                    (Number(row.earlyIncentive) || 0) +
                    (Number(row.attendanceIncentive) || 0) +
                    (Number(row.performanceIncentive) || 0) +
                    (Number(row.salesIncentive) || 0);
                  return (
                    <tr key={row.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                      <td className="py-2.5 px-3 font-semibold text-slate-900 dark:text-white">{payPeriodLabel(row)}</td>
                      <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">{inr(row.basicSalary)}</td>
                      <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">{inr(row.hra)}</td>
                      <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">{inr(row.allowances)}</td>
                      <td className="py-2.5 px-3 text-emerald-600 dark:text-emerald-400 font-medium">{inr(incentives)}</td>
                      <td className="py-2.5 px-3 font-semibold text-slate-900 dark:text-white">{inr(row.grossSalary)}</td>
                      <td className="py-2.5 px-3 text-rose-600 dark:text-rose-400 font-medium">{inr(row.deductions)}</td>
                      <td className="py-2.5 px-3 font-semibold text-[#1346a1] dark:text-blue-400">{inr(row.netPay)}</td>
                      <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400 text-[11px] uppercase">{row.status || '—'}</td>
                      <td className="py-2.5 px-3 text-right">
                        <button
                          type="button"
                          disabled={downloadingId === row.id}
                          onClick={() => downloadPdf(row)}
                          className="px-2.5 py-1 text-[11px] font-medium text-[#1346a1] dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950/50 border border-blue-200 dark:border-blue-800 rounded transition-colors inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-wait"
                        >
                          <span className="material-symbols-outlined text-[14px]">download</span>
                          {downloadingId === row.id ? 'Preparing…' : 'PDF'}
                        </button>
                      </td>
                    </tr>
                  );
                })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Audit trail
// ---------------------------------------------------------------------------

function describeChange(log: any): string | null {
  const parse = (v: any) => {
    if (!v) return null;
    if (typeof v === 'object') return v;
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  };
  const before = parse(log.oldValue);
  const after = parse(log.newValue);
  if (!after || typeof after !== 'object') return null;
  const parts = Object.keys(after).map((k) => {
    const from = before && typeof before === 'object' ? before[k] : undefined;
    const fmt = (v: any) => (v === null || v === undefined || v === '' ? '—' : String(v));
    return from !== undefined ? `${k}: ${fmt(from)} → ${fmt(after[k])}` : `${k}: ${fmt(after[k])}`;
  });
  return parts.length ? parts.join(' · ') : null;
}

export function EmployeeAuditPanel({ employeeId }: { employeeId: string }) {
  const { data, loading, error, reload } = useLoad<any[]>(
    async () => {
      const res = await api.get('/audit/logs', { params: { entityType: 'employee', entityId: employeeId, limit: 25 } });
      return res.data?.logs || [];
    },
    employeeId,
    'Could not load the audit trail.'
  );
  const logs = data || [];

  return (
    <div id="panel-audit" role="tabpanel" aria-labelledby="tab-audit" className={`${CARD} p-4`}>
      <div className="pb-2.5 mb-3 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between gap-2">
        <div>
          <h3 className="text-[15px] font-semibold text-slate-900 dark:text-white">Employee Record Audit Log</h3>
          <p className="text-[11px] text-slate-400">Latest 25 recorded changes to this employee record</p>
        </div>
        <button type="button" onClick={reload} className={LINK_BUTTON}>
          Refresh
        </button>
      </div>

      {loading ? (
        <p className="text-[12px] text-slate-500 py-4 text-center">Loading…</p>
      ) : error ? (
        <p className="text-[12px] text-rose-600 py-4 text-center">{error}</p>
      ) : logs.length === 0 ? (
        <p className="text-[12px] text-slate-500 py-4 text-center">No audit entries have been recorded for this employee.</p>
      ) : (
        <div className="space-y-2.5">
          {logs.map((log) => {
            const detail = describeChange(log);
            return (
              <div
                key={log.id}
                className="flex items-start gap-3 p-3 bg-slate-50 dark:bg-slate-800/60 rounded-lg border border-slate-200/60 dark:border-slate-700"
              >
                <div className="w-7 h-7 rounded bg-blue-100 dark:bg-blue-950/60 text-[#1346a1] dark:text-blue-400 flex items-center justify-center shrink-0 mt-0.5 border border-blue-200 dark:border-blue-800">
                  <span className="material-symbols-outlined text-[16px]">verified</span>
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center justify-between gap-1">
                    <span className="text-[12px] font-semibold text-slate-900 dark:text-white">{log.action}</span>
                    <span className="text-[11px] text-slate-400">{formatDateTimeSafe(log.createdAt)}</span>
                  </div>
                  {detail && <p className="text-[12px] text-slate-700 dark:text-slate-300 mt-0.5 leading-snug break-words">{detail}</p>}
                  <span className="text-[11px] text-slate-400 dark:text-slate-500 mt-1 block">
                    Actor: {log.user?.fullName || log.userId || 'System'}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
