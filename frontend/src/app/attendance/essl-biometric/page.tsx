'use client';

import { useState, useEffect, useCallback } from 'react';
import Link from 'next/link';
import { useSession } from 'next-auth/react';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import api from '@/lib/api';
import { useSocket } from '@/context/SocketContext';
import toast from 'react-hot-toast';
import {
  Activity,
  AlertTriangle,
  Building2,
  Calendar,
  CheckCircle2,
  Clock,
  Cpu,
  Database,
  Download,
  FileSpreadsheet,
  FileText,
  Fingerprint,
  History,
  Link2,
  Loader2,
  MapPin,
  Phone,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Trash2,
  UserCheck,
  Users,
  UserX,
  X,
} from 'lucide-react';

type TabKey =
  | 'live'
  | 'daily'
  | 'monthly'
  | 'punches'
  | 'late'
  | 'early'
  | 'missing'
  | 'overtime'
  | 'shifts'
  | 'devices'
  | 'sql'
  | 'sync-logs'
  | 'unmatched'
  | 'audit'
  | 'reports';

const TABS: Array<{ key: TabKey; label: string; icon: any; adminOnly?: boolean }> = [
  { key: 'live', label: 'Live Attendance', icon: Activity },
  { key: 'daily', label: 'Daily Attendance', icon: Calendar },
  { key: 'monthly', label: 'Monthly Attendance', icon: FileSpreadsheet },
  { key: 'punches', label: 'Punch History', icon: Fingerprint },
  { key: 'late', label: 'Late Arrivals', icon: Clock },
  { key: 'early', label: 'Early Departures', icon: AlertTriangle },
  { key: 'missing', label: 'Missing Punches', icon: UserX },
  { key: 'overtime', label: 'Overtime Report', icon: Sparkles },
  { key: 'shifts', label: 'Shift Management', icon: Clock },
  { key: 'devices', label: 'Device Management', icon: Cpu },
  { key: 'sql', label: 'SQL Server Connection', icon: Database, adminOnly: true },
  { key: 'sync-logs', label: 'Sync History', icon: History, adminOnly: true },
  { key: 'unmatched', label: 'Unmatched Employees', icon: Link2, adminOnly: true },
  { key: 'audit', label: 'Audit Trail', icon: ShieldCheck, adminOnly: true },
  { key: 'reports', label: 'Attendance Reports', icon: Download },
];

function formatIstTime(val: any): string {
  if (!val) return '--';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

function formatIstDateTime(val: any): string {
  if (!val) return 'Never';
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

function EmployeeAvatar({ photoUrl, name }: { photoUrl?: string | null; name?: string | null }) {
  const [failed, setFailed] = useState(false);
  const initials = String(name || 'E')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('');

  if (!photoUrl || failed) {
    return (
      <div className="w-9 h-9 rounded-full bg-linear-to-br from-[#092b69] to-[#1346a1] text-white text-xs font-bold flex items-center justify-center shrink-0 border border-slate-200 dark:border-slate-700">
        {initials || 'E'}
      </div>
    );
  }

  return (
    <img
      src={photoUrl}
      alt={name || 'Employee'}
      onError={() => setFailed(true)}
      className="w-9 h-9 rounded-full object-cover shrink-0 border border-slate-200 dark:border-slate-700 bg-slate-100"
    />
  );
}

export default function EsslBiometricManagementPage() {
  const { data: session } = useSession();
  const { socket } = useSocket();
  const role = session?.user?.role || 'EMPLOYEE';
  const isSuperAdmin = role === 'SUPER_ADMIN';
  const isHrOrAdmin = ['SUPER_ADMIN', 'ADMIN', 'HR_MANAGER', 'HR_EXECUTIVE', 'HR_AUDITOR'].includes(role);
  const isManagerOrAbove =
    isHrOrAdmin || ['LOCATION_MANAGER', 'FLOOR_MANAGER', 'DEPARTMENT_MANAGER', 'TEAM_LEAD'].includes(role);

  const [activeTab, setActiveTab] = useState<TabKey>('live');

  // Filters
  const [preset, setPreset] = useState<'today' | 'yesterday' | '7d' | '30d' | 'custom'>('today');
  const [customFrom, setCustomFrom] = useState<string>(new Date().toISOString().slice(0, 10));
  const [customTo, setCustomTo] = useState<string>(new Date().toISOString().slice(0, 10));
  const [locationCode, setLocationCode] = useState<string>('ALL');
  const [departmentId, setDepartmentId] = useState<string>('ALL');
  const [employeeQuery, setEmployeeQuery] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [monthlyMonth, setMonthlyMonth] = useState<number>(new Date().getMonth() + 1);
  const [monthlyYear, setMonthlyYear] = useState<number>(new Date().getFullYear());

  // Datasets
  const [loading, setLoading] = useState(false);
  const [attendanceRows, setAttendanceRows] = useState<any[]>([]);
  const [summary, setSummary] = useState({
    totalEmployees: 0,
    present: 0,
    absent: 0,
    insideNow: 0,
    onLeave: 0,
    late: 0,
    early: 0,
    missing: 0,
    overtime: 0,
    devicesConnected: 0,
    devicesTotal: 0,
  });
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [empProfilePunches, setEmpProfilePunches] = useState<any[]>([]);
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [unmatchedCount, setUnmatchedCount] = useState(0);
  const [departments, setDepartments] = useState<any[]>([]);

  const [monthlyRows, setMonthlyRows] = useState<any[]>([]);
  const [punchRows, setPunchRows] = useState<any[]>([]);
  const [shifts, setShifts] = useState<any[]>([]);
  const [devices, setDevices] = useState<any[]>([]);
  const [sqlConnections, setSqlConnections] = useState<any[]>([]);
  const [syncLogs, setSyncLogs] = useState<any[]>([]);
  const [unmatchedList, setUnmatchedList] = useState<any[]>([]);
  const [hrmsEmployees, setHrmsEmployees] = useState<any[]>([]);

  // Employee detail drawer
  const [selectedEmpRow, setSelectedEmpRow] = useState<any | null>(null);

  // SQL Connection form & schema inspector
  const [showSqlForm, setShowSqlForm] = useState(false);
  const [sqlForm, setSqlForm] = useState({
    id: '',
    name: 'BSC Textiles eSSL SQL Server',
    host: '',
    port: 1433,
    databaseName: 'etimetracklite',
    username: '',
    password: '',
    locationCode: '',
    syncIntervalSeconds: 60,
    autoSyncEnabled: true,
    readOnlyMode: true,
    encryptConnection: false,
    trustServerCertificate: true,
    attendanceTable: '',
    monthlyTablePattern: 'DeviceLogs_{M}_{YYYY}',
    employeeCodeColumn: 'UserId',
    punchTimeColumn: 'LogDate',
    deviceSerialColumn: 'DeviceId',
    verifyModeColumn: 'C1',
    punchStateColumn: 'Direction',
    defaultSerialNumber: 'ESSL-SQL-01',
  });
  const [schemaInfo, setSchemaInfo] = useState<{ tables: any[]; suggestedMapping: any } | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Unmatched mapping state
  const [mappingTarget, setMappingTarget] = useState<Record<string, string>>({});

  useEffect(() => {
    if (typeof window !== 'undefined') {
      const sp = new URLSearchParams(window.location.search);
      const t = sp.get('tab') as TabKey | null;
      if (t && TABS.some((x) => x.key === t)) {
        setActiveTab(t);
      }
    }
  }, []);

  useEffect(() => {
    api.get('/departments').then((r) => setDepartments(r.data?.departments || r.data || [])).catch(() => {});
  }, []);

  const buildFilterParams = useCallback(
    (overrideReportType?: string) => {
      const params: any = {
        preset,
        locationCode,
        departmentId,
        status: statusFilter,
        limit: 200,
      };
      if (preset === 'custom') {
        params.from = customFrom;
        params.to = customTo;
      }
      if (employeeQuery.trim()) params.employeeQuery = employeeQuery.trim();
      if (overrideReportType) params.reportType = overrideReportType;
      return params;
    },
    [preset, customFrom, customTo, locationCode, departmentId, statusFilter, employeeQuery]
  );

  const loadTabData = useCallback(async () => {
    setLoading(true);
    try {
      if (['live', 'daily', 'late', 'early', 'missing', 'overtime', 'reports'].includes(activeTab)) {
        const reportType =
          activeTab === 'late' || activeTab === 'early' || activeTab === 'missing' || activeTab === 'overtime'
            ? activeTab
            : 'all';
        const res = await api.get('/essl-biometric/live-attendance', {
          params: buildFilterParams(reportType),
        });
        setAttendanceRows(res.data?.rows || []);
        setSummary(res.data?.summary || { present: 0, late: 0, early: 0, missing: 0, overtime: 0 });
        setLastSyncAt(res.data?.lastSyncAt || null);
        setUnmatchedCount(res.data?.unmatchedCount || 0);
      } else if (activeTab === 'monthly') {
        const res = await api.get('/essl-biometric/monthly-attendance', {
          params: { month: monthlyMonth, year: monthlyYear, locationCode },
        });
        setMonthlyRows(res.data?.rows || []);
      } else if (activeTab === 'punches') {
        const res = await api.get('/essl-biometric/punch-history', {
          params: buildFilterParams(),
        });
        setPunchRows(res.data?.punches || []);
      } else if (activeTab === 'shifts') {
        const res = await api.get('/shifts');
        setShifts(res.data?.shifts || res.data || []);
      } else if (activeTab === 'devices') {
        const [devRes, statusRes] = await Promise.all([
          api.get('/devices'),
          api.get('/devices/status').catch(() => ({ data: { devices: [] } })),
        ]);
        const statusMap = new Map<string, any>(
          (statusRes.data?.devices || []).map((s: any) => [s.deviceId || s.serialNumber, s])
        );
        const list = (devRes.data?.devices || devRes.data || []).map((d: any) => {
          const snap = statusMap.get(d.id) || statusMap.get(d.serialNumber);
          return {
            ...d,
            isLive: snap ? Boolean(snap.connected) : d.status === 'CONNECTED',
            lastHeartbeatAt: snap?.lastHeartbeatAt || d.lastHeartbeatAt || d.lastConnectionAt,
          };
        });
        setDevices(list);
      } else if (activeTab === 'sql') {
        const res = await api.get('/essl-biometric/sql-connections');
        setSqlConnections(res.data?.connections || []);
      } else if (activeTab === 'sync-logs') {
        const res = await api.get('/essl-biometric/sync-logs', { params: { limit: 100 } });
        setSyncLogs(res.data?.logs || []);
      } else if (activeTab === 'unmatched') {
        const [uRes, eRes] = await Promise.all([
          api.get('/essl-biometric/unmatched'),
          api.get('/employees', { params: { limit: 500 } }),
        ]);
        setUnmatchedList(uRes.data?.unmatched || []);
        setHrmsEmployees(eRes.data?.employees || eRes.data || []);
      } else if (activeTab === 'audit') {
        const res = await api.get('/essl-biometric/audit-logs');
        setAuditLogs(res.data?.logs || []);
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Failed to load ESSL biometric data');
    } finally {
      setLoading(false);
    }
  }, [activeTab, buildFilterParams, monthlyMonth, monthlyYear, locationCode]);

  useEffect(() => {
    loadTabData();
  }, [loadTabData]);

  // Live synchronization via Socket.IO + 30s background poll
  useEffect(() => {
    const onLiveUpdate = () => {
      if (['live', 'daily', 'punches', 'sync-logs'].includes(activeTab)) {
        loadTabData();
      }
    };
    if (socket) {
      socket.on('essl:sync', onLiveUpdate);
      socket.on('biometric:punch', onLiveUpdate);
      socket.on('attendance:updated', onLiveUpdate);
    }
    const timer = setInterval(() => {
      if (activeTab === 'live') loadTabData();
    }, 30_000);
    return () => {
      clearInterval(timer);
      if (socket) {
        socket.off('essl:sync', onLiveUpdate);
        socket.off('biometric:punch', onLiveUpdate);
        socket.off('attendance:updated', onLiveUpdate);
      }
    };
  }, [activeTab, loadTabData, socket]);

  const handleExport = async (format: 'xlsx' | 'pdf') => {
    try {
      setBusyAction(`export-${format}`);
      const reportType =
        activeTab === 'late' || activeTab === 'early' || activeTab === 'missing' || activeTab === 'overtime'
          ? activeTab
          : 'all';
      const res = await api.get('/essl-biometric/reports/export', {
        params: { ...buildFilterParams(reportType), format },
        responseType: 'blob',
      });
      const url = window.URL.createObjectURL(new Blob([res.data]));
      const a = document.createElement('a');
      a.href = url;
      a.download = `BSC_ESSL_Attendance_${preset}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
      toast.success(`Downloaded ${format.toUpperCase()} attendance report`);
    } catch {
      toast.error(`Failed to export ${format.toUpperCase()} report`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveSqlConnection = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setBusyAction('save-sql');
      await api.post('/essl-biometric/sql-connections', {
        id: sqlForm.id || undefined,
        name: sqlForm.name,
        host: sqlForm.host,
        port: Number(sqlForm.port || 1433),
        databaseName: sqlForm.databaseName,
        username: sqlForm.username,
        password: sqlForm.password || undefined,
        locationCode: sqlForm.locationCode || null,
        syncIntervalSeconds: Number(sqlForm.syncIntervalSeconds || 60),
        autoSyncEnabled: sqlForm.autoSyncEnabled,
        readOnlyMode: sqlForm.readOnlyMode,
        encryptConnection: sqlForm.encryptConnection,
        trustServerCertificate: sqlForm.trustServerCertificate,
        tableMapping: {
          attendanceTable: sqlForm.attendanceTable || undefined,
          monthlyTablePattern: sqlForm.monthlyTablePattern || undefined,
          employeeCodeColumn: sqlForm.employeeCodeColumn,
          punchTimeColumn: sqlForm.punchTimeColumn,
          deviceSerialColumn: sqlForm.deviceSerialColumn || undefined,
          verifyModeColumn: sqlForm.verifyModeColumn || undefined,
          punchStateColumn: sqlForm.punchStateColumn || undefined,
          defaultSerialNumber: sqlForm.defaultSerialNumber || undefined,
        },
      });
      toast.success('SQL Server connection saved');
      setShowSqlForm(false);
      loadTabData();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Failed to save SQL Server connection');
    } finally {
      setBusyAction(null);
    }
  };

  const handleTestSql = async (id: string) => {
    try {
      setBusyAction(`test-${id}`);
      const res = await api.post(`/essl-biometric/sql-connections/${id}/test`);
      if (res.data?.ok) {
        toast.success(res.data.message || 'SQL Server connected');
      } else {
        toast.error(res.data?.message || 'Connection test failed');
      }
      loadTabData();
    } catch (err: any) {
      toast.error(err?.response?.data?.message || 'Connection test failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleInspectSchema = async (id: string) => {
    try {
      setBusyAction(`schema-${id}`);
      const res = await api.get(`/essl-biometric/sql-connections/${id}/inspect-schema`);
      setSchemaInfo(res.data);
      toast.success(`Discovered ${res.data?.tables?.length || 0} SQL Server tables`);
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Failed to inspect SQL Server schema');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncSql = async (id: string) => {
    try {
      setBusyAction(`sync-${id}`);
      const res = await api.post(`/essl-biometric/sql-connections/${id}/sync`);
      if (res.data?.ok) {
        toast.success(
          `Synced ${res.data.imported} new punches (${res.data.duplicate} duplicates, ${res.data.unmatched} unmatched)`
        );
      } else {
        toast.error(res.data?.error || 'Sync failed');
      }
      loadTabData();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Sync failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleMapUnmatched = async (row: any) => {
    const employeeId = mappingTarget[row.enrollmentNumber];
    if (!employeeId) {
      toast.error('Select an HRMS employee first');
      return;
    }
    try {
      setBusyAction(`map-${row.enrollmentNumber}`);
      await api.post('/essl-biometric/unmatched/map', {
        employeeId,
        enrollmentNumber: row.enrollmentNumber,
        showroomCode: row.locationCode || 'DAV',
        serialNumber: row.serialNumber,
      });
      toast.success(`Mapped biometric ID ${row.enrollmentNumber} and reprocessed punches`);
      loadTabData();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Failed to map biometric employee');
    } finally {
      setBusyAction(null);
    }
  };

  const visibleTabs = TABS.filter((t) => !t.adminOnly || isHrOrAdmin);

  return (
    <DashboardLayout>
      <div className="space-y-5">
        {/* Header */}
        <div className="bg-linear-to-r from-[#092b69] via-[#0e3a8a] to-[#1346a1] rounded-2xl p-5 sm:p-6 text-white shadow-lg">
          <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
            <div>
              <div className="flex items-center gap-2 text-sky-200 text-xs font-semibold uppercase tracking-wider mb-1">
                <Server className="w-4 h-4" />
                <span>ESSL Biometric Management &amp; SQL Server Sync</span>
              </div>
              <h1 className="text-xl sm:text-2xl font-bold">
                BSC Textiles — ESSL Biometric Attendance Hub
              </h1>
              <p className="text-xs sm:text-sm text-sky-100/80 mt-1">
                Real-time eSSL device &amp; Microsoft SQL Server synchronization across BEL, DAV, and SHI showrooms.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="px-3 py-1.5 rounded-xl bg-white/10 border border-white/15 text-xs">
                <span className="text-sky-200">Last Sync: </span>
                <span className="font-semibold">{formatIstDateTime(lastSyncAt)}</span>
              </div>
              <button
                onClick={loadTabData}
                disabled={loading}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white text-[#092b69] text-xs font-semibold hover:bg-sky-50 transition cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
              <button
                onClick={() => handleExport('xlsx')}
                disabled={busyAction !== null}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-white text-xs font-semibold transition cursor-pointer"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                Excel
              </button>
              <button
                onClick={() => handleExport('pdf')}
                disabled={busyAction !== null}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-rose-500 hover:bg-rose-600 text-white text-xs font-semibold transition cursor-pointer"
              >
                <FileText className="w-3.5 h-3.5" />
                PDF
              </button>
            </div>
          </div>

          {/* KPI Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5 mt-5">
            <div className="bg-white/10 rounded-xl p-3 border border-white/10">
              <div className="text-[11px] text-sky-200">Total Staff</div>
              <div className="text-lg font-bold mt-0.5">{summary.totalEmployees || 0}</div>
            </div>
            <div className="bg-white/10 rounded-xl p-3 border border-white/10">
              <div className="text-[11px] text-emerald-200">Present</div>
              <div className="text-lg font-bold mt-0.5">{summary.present || 0}</div>
            </div>
            <div className="bg-white/10 rounded-xl p-3 border border-white/10">
              <div className="text-[11px] text-rose-200">Absent</div>
              <div className="text-lg font-bold mt-0.5">{summary.absent || 0}</div>
            </div>
            <div className="bg-white/10 rounded-xl p-3 border border-white/10">
              <div className="text-[11px] text-cyan-200">Inside Now</div>
              <div className="text-lg font-bold mt-0.5">{summary.insideNow || 0}</div>
            </div>
            <div className="bg-white/10 rounded-xl p-3 border border-white/10">
              <div className="text-[11px] text-amber-200">Late</div>
              <div className="text-lg font-bold mt-0.5">{summary.late || 0}</div>
            </div>
            <div className="bg-white/10 rounded-xl p-3 border border-white/10">
              <div className="text-[11px] text-orange-200">On Leave</div>
              <div className="text-lg font-bold mt-0.5">{summary.onLeave || 0}</div>
            </div>
            <div className="bg-white/10 rounded-xl p-3 border border-white/10">
              <div className="text-[11px] text-sky-200">Devices Online</div>
              <div className="text-lg font-bold mt-0.5">
                {summary.devicesConnected || 0}/{summary.devicesTotal || 0}
              </div>
            </div>
            <div className="bg-white/10 rounded-xl p-3 border border-white/10">
              <div className="text-[11px] text-yellow-200">Unmatched IDs</div>
              <div className="text-lg font-bold mt-0.5">{unmatchedCount}</div>
            </div>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="flex flex-wrap gap-1.5 bg-white dark:bg-slate-900 p-2 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs">
          {visibleTabs.map((t) => {
            const Icon = t.icon;
            const active = activeTab === t.key;
            return (
              <button
                key={t.key}
                onClick={() => setActiveTab(t.key)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold transition cursor-pointer ${
                  active
                    ? 'bg-[#092b69] text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        {/* Filter Bar for Attendance & Punch Views */}
        {['live', 'daily', 'punches', 'late', 'early', 'missing', 'overtime', 'reports'].includes(activeTab) && (
          <div className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1 bg-slate-100 dark:bg-slate-800 p-1 rounded-xl">
              {(
                [
                  ['today', 'Today'],
                  ['yesterday', 'Yesterday'],
                  ['7d', 'Last 7 Days'],
                  ['30d', 'Last 30 Days'],
                  ['custom', 'Custom'],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  onClick={() => setPreset(k)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium cursor-pointer ${
                    preset === k
                      ? 'bg-white dark:bg-slate-700 text-[#092b69] dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>

            {preset === 'custom' && (
              <div className="flex items-center gap-2">
                <input
                  type="date"
                  value={customFrom}
                  onChange={(e) => setCustomFrom(e.target.value)}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs"
                />
                <span className="text-xs text-slate-400">to</span>
                <input
                  type="date"
                  value={customTo}
                  onChange={(e) => setCustomTo(e.target.value)}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs"
                />
              </div>
            )}

            {isManagerOrAbove && (
              <>
                <select
                  value={locationCode}
                  onChange={(e) => setLocationCode(e.target.value)}
                  className="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium"
                >
                  <option value="ALL">All Showrooms (BEL/DAV/SHI)</option>
                  <option value="BEL">BEL — Belagavi</option>
                  <option value="DAV">DAV — Davanagere</option>
                  <option value="SHI">SHI — Shivamogga</option>
                </select>

                <select
                  value={departmentId}
                  onChange={(e) => setDepartmentId(e.target.value)}
                  className="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium"
                >
                  <option value="ALL">All Departments</option>
                  {departments.map((d: any) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </>
            )}

            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium"
            >
              <option value="ALL">All Statuses</option>
              <option value="PRESENT">Present</option>
              <option value="LATE">Late Arrival</option>
              <option value="EARLY">Early Departure</option>
              <option value="MISSING_PUNCH">Missing Punch</option>
              <option value="OVERTIME">Overtime</option>
              <option value="ABSENT">Absent</option>
            </select>

            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={employeeQuery}
                onChange={(e) => setEmployeeQuery(e.target.value)}
                placeholder="Search Employee ID, Name, Biometric ID..."
                className="w-full pl-8 pr-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs"
              />
            </div>
          </div>
        )}

        {/* TAB 1,2,3,6,7,8,9,15: Live / Daily / Late / Early / Missing / Overtime / Reports */}
        {['live', 'daily', 'late', 'early', 'missing', 'overtime', 'reports'].includes(activeTab) && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                    <th className="py-3 px-4">Employee</th>
                    <th className="py-3 px-3">Location</th>
                    <th className="py-3 px-3">Department</th>
                    <th className="py-3 px-3">Date</th>
                    <th className="py-3 px-3">First In</th>
                    <th className="py-3 px-3">Last Out</th>
                    <th className="py-3 px-3">Working Hrs</th>
                    <th className="py-3 px-3">Status</th>
                    <th className="py-3 px-4">Last Sync</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  {loading && attendanceRows.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="py-12 text-center text-slate-400">
                        <Loader2 className="w-5 h-5 animate-spin mx-auto mb-2" />
                        Loading ESSL biometric attendance...
                      </td>
                    </tr>
                  ) : attendanceRows.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="py-12 text-center text-slate-400">
                        No biometric attendance records found for the selected filters.
                      </td>
                    </tr>
                  ) : (
                    attendanceRows.map((row) => (
                      <tr
                        key={row.id}
                        onClick={() => {
                          setSelectedEmpRow(row);
                          setEmpProfilePunches([]);
                          api
                            .get(`/essl-biometric/employee-profile/${row.employeeId}`)
                            .then((r) => setEmpProfilePunches(r.data?.punches || []))
                            .catch(() => {});
                        }}
                        className="hover:bg-sky-50/50 dark:hover:bg-slate-800/50 cursor-pointer transition"
                      >
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-3">
                            <EmployeeAvatar photoUrl={row.photoUrl} name={row.fullName} />
                            <div>
                              <div className="font-semibold text-slate-900 dark:text-white">{row.fullName}</div>
                              <div className="text-[11px] text-slate-500">
                                ID: {row.employeeCode}
                                {row.biometricNumber ? ` • Bio: ${row.biometricNumber}` : ''}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="py-3 px-3">
                          <span className="px-2 py-0.5 rounded-md bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-semibold text-[11px]">
                            {row.locationCode || '--'}
                          </span>
                        </td>
                        <td className="py-3 px-3 text-slate-600 dark:text-slate-300">
                          {row.departmentName || '--'}
                        </td>
                        <td className="py-3 px-3 text-slate-600 dark:text-slate-300">
                          {String(row.attendanceDate).slice(0, 10)}
                        </td>
                        <td className="py-3 px-3 font-medium text-emerald-700 dark:text-emerald-400">
                          {formatIstTime(row.actualLogin)}
                        </td>
                        <td className="py-3 px-3 font-medium text-slate-700 dark:text-slate-300">
                          {formatIstTime(row.actualLogout)}
                        </td>
                        <td className="py-3 px-3 font-semibold text-slate-900 dark:text-white">
                          {row.workingHoursFormatted}
                          {row.overtimeMinutes > 0 && (
                            <span className="ml-1.5 text-[10px] text-emerald-600 font-semibold">
                              +{row.overtimeMinutes}m OT
                            </span>
                          )}
                        </td>
                        <td className="py-3 px-3">
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                              row.isMissingPunch
                                ? 'bg-rose-100 text-rose-700'
                                : row.lateMinutes > 0
                                  ? 'bg-amber-100 text-amber-700'
                                  : 'bg-emerald-100 text-emerald-700'
                            }`}
                          >
                            {row.isMissingPunch ? 'MISSING OUT' : row.status}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-[11px] text-slate-500">
                          {formatIstDateTime(row.updatedAt)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 4: Monthly Attendance */}
        {activeTab === 'monthly' && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 space-y-4">
            <div className="flex flex-wrap items-center gap-3">
              <select
                value={monthlyMonth}
                onChange={(e) => setMonthlyMonth(Number(e.target.value))}
                className="px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs"
              >
                {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                  <option key={m} value={m}>
                    Month {m}
                  </option>
                ))}
              </select>
              <input
                type="number"
                value={monthlyYear}
                onChange={(e) => setMonthlyYear(Number(e.target.value))}
                className="w-24 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 text-xs"
              />
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 dark:bg-slate-800/60 border-b text-[11px] text-slate-500 uppercase">
                    <th className="py-2.5 px-3">Employee</th>
                    <th className="py-2.5 px-3">Location</th>
                    <th className="py-2.5 px-3">Department</th>
                    <th className="py-2.5 px-3">Present</th>
                    <th className="py-2.5 px-3">Late</th>
                    <th className="py-2.5 px-3">Early</th>
                    <th className="py-2.5 px-3">Missing</th>
                    <th className="py-2.5 px-3">Total Hours</th>
                    <th className="py-2.5 px-3">Overtime</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {monthlyRows.map((r) => (
                    <tr key={r.employeeId}>
                      <td className="py-2.5 px-3">
                        <div className="flex items-center gap-2.5">
                          <EmployeeAvatar photoUrl={r.photoUrl} name={r.fullName} />
                          <div>
                            <div className="font-semibold">{r.fullName}</div>
                            <div className="text-[11px] text-slate-500">{r.employeeCode}</div>
                          </div>
                        </div>
                      </td>
                      <td className="py-2.5 px-3">{r.locationCode || '--'}</td>
                      <td className="py-2.5 px-3">{r.departmentName || '--'}</td>
                      <td className="py-2.5 px-3 font-semibold text-emerald-600">{r.presentDays || 0}</td>
                      <td className="py-2.5 px-3 text-amber-600">{r.lateDays || 0}</td>
                      <td className="py-2.5 px-3 text-orange-600">{r.earlyDays || 0}</td>
                      <td className="py-2.5 px-3 text-rose-600">{r.missingPunchDays || 0}</td>
                      <td className="py-2.5 px-3 font-semibold">{r.workingHoursFormatted}</td>
                      <td className="py-2.5 px-3">{r.overtimeFormatted}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 5: Employee Punch History */}
        {activeTab === 'punches' && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 dark:bg-slate-800/60 border-b text-[11px] text-slate-500 uppercase">
                    <th className="py-3 px-4">Employee</th>
                    <th className="py-3 px-3">Biometric ID</th>
                    <th className="py-3 px-3">Device / Serial</th>
                    <th className="py-3 px-3">Location</th>
                    <th className="py-3 px-3">Punch Time (IST)</th>
                    <th className="py-3 px-3">Type</th>
                    <th className="py-3 px-3">Sync Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {punchRows.map((p) => (
                    <tr key={p.id}>
                      <td className="py-2.5 px-4">
                        <div className="flex items-center gap-2.5">
                          <EmployeeAvatar photoUrl={p.photoUrl} name={p.fullName || p.enrollmentNumber} />
                          <div>
                            <div className="font-semibold">{p.fullName || 'Unmapped Biometric User'}</div>
                            <div className="text-[11px] text-slate-500">{p.employeeCode || '--'}</div>
                          </div>
                        </div>
                      </td>
                      <td className="py-2.5 px-3 font-mono">{p.enrollmentNumber}</td>
                      <td className="py-2.5 px-3">{p.deviceName || p.serialNumber}</td>
                      <td className="py-2.5 px-3">{p.locationCode || p.deviceLocationCode || '--'}</td>
                      <td className="py-2.5 px-3 font-medium">{formatIstDateTime(p.punchTime)}</td>
                      <td className="py-2.5 px-3">{p.punchType}</td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            p.syncStatus === 'PROCESSED'
                              ? 'bg-emerald-100 text-emerald-700'
                              : p.syncStatus === 'UNMAPPED'
                                ? 'bg-amber-100 text-amber-700'
                                : 'bg-slate-100 text-slate-700'
                          }`}
                        >
                          {p.syncStatus}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 10: Shift Management */}
        {activeTab === 'shifts' && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-sm">Configured Showroom Shifts</h2>
              <Link
                href="/attendance/shifts"
                className="px-3 py-1.5 rounded-xl bg-[#092b69] text-white text-xs font-semibold"
              >
                Manage Floor Shifts &amp; Rosters
              </Link>
            </div>
            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {shifts.map((s: any) => (
                <div key={s.id} className="p-4 rounded-xl border border-slate-200 dark:border-slate-800">
                  <div className="font-bold text-sm">{s.name}</div>
                  <div className="text-xs text-slate-500 mt-1">
                    {s.startTime} – {s.endTime} (Grace: {s.gracePeriod || 15} mins)
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* TAB 11: Biometric Device Management */}
        {activeTab === 'devices' && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="font-bold text-sm">ESSL Biometric Devices Across BEL, DAV &amp; SHI</h2>
              <Link
                href="/attendance/devices"
                className="px-3 py-1.5 rounded-xl bg-[#092b69] text-white text-xs font-semibold"
              >
                Open Full Device Console
              </Link>
            </div>
            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {devices.map((d: any) => (
                <div key={d.id} className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-bold text-sm truncate">{d.name}</span>
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${
                        d.isLive ? 'bg-emerald-100 text-emerald-700' : 'bg-rose-100 text-rose-700'
                      }`}
                    >
                      <span className={`w-1.5 h-1.5 rounded-full ${d.isLive ? 'bg-emerald-500 animate-pulse' : 'bg-rose-500'}`} />
                      {d.isLive ? 'LIVE' : 'OFFLINE'}
                    </span>
                  </div>
                  <div className="text-xs text-slate-500">Serial: {d.serialNumber} • Protocol: {d.protocol || 'ADMS_PUSH'}</div>
                  <div className="text-xs text-slate-500">
                    IP: {d.ipAddress}:{d.port} • Store: <span className="font-semibold">{d.locationCode}</span>
                  </div>
                  <div className="text-[11px] text-slate-400">
                    Heartbeat: {formatIstDateTime(d.lastHeartbeatAt)} • Sync: {formatIstDateTime(d.lastSyncAt)}
                  </div>
                  {isHrOrAdmin && (
                    <div className="flex items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={async () => {
                          try {
                            setBusyAction(`dev-test-${d.id}`);
                            const r = await api.post(`/devices/${d.id}/test-connection`);
                            if (r.data?.connected || r.data?.ok) {
                              toast.success(`${d.name} is reachable`);
                            } else {
                              toast.error(r.data?.message || `${d.name} is offline`);
                            }
                            loadTabData();
                          } catch (err: any) {
                            toast.error(err?.response?.data?.message || 'Device connection test failed');
                          } finally {
                            setBusyAction(null);
                          }
                        }}
                        className="flex-1 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
                      >
                        Test Device
                      </button>
                      <button
                        type="button"
                        disabled={busyAction !== null}
                        onClick={async () => {
                          try {
                            setBusyAction(`dev-sync-${d.id}`);
                            await api.post(`/devices/${d.id}/sync`);
                            toast.success(`Triggered sync for ${d.name}`);
                            loadTabData();
                          } catch (err: any) {
                            toast.error(err?.response?.data?.error || 'Device sync failed');
                          } finally {
                            setBusyAction(null);
                          }
                        }}
                        className="flex-1 py-1.5 rounded-lg bg-[#092b69] text-white text-[11px] font-semibold cursor-pointer"
                      >
                        Sync Now
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* TAB 12: SQL Server Connection (Super Admin / Admin) */}
        {activeTab === 'sql' && isHrOrAdmin && (
          <div className="space-y-4">
            <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5">
              <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                <div>
                  <h2 className="font-bold text-base flex items-center gap-2">
                    <Database className="w-4 h-4 text-[#092b69]" />
                    Microsoft SQL Server (eSSL) Connections
                  </h2>
                  <p className="text-xs text-slate-500">
                    Connect read-only to your eSSL SQL Server database, inspect actual tables/columns, and enable incremental sync.
                  </p>
                </div>
                {isSuperAdmin && (
                  <button
                    onClick={() => setShowSqlForm((v) => !v)}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-[#092b69] text-white text-xs font-semibold cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add SQL Server Connection
                  </button>
                )}
              </div>

              {showSqlForm && isSuperAdmin && (
                <form
                  onSubmit={handleSaveSqlConnection}
                  className="mb-6 p-4 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 grid sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs"
                >
                  <input
                    required
                    placeholder="Connection Name (e.g. eSSL Primary)"
                    value={sqlForm.name}
                    onChange={(e) => setSqlForm({ ...sqlForm, name: e.target.value })}
                    className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                  <input
                    required
                    placeholder="SQL Server Host / IP"
                    value={sqlForm.host}
                    onChange={(e) => setSqlForm({ ...sqlForm, host: e.target.value })}
                    className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                  <input
                    type="number"
                    placeholder="Port (1433)"
                    value={sqlForm.port}
                    onChange={(e) => setSqlForm({ ...sqlForm, port: Number(e.target.value) })}
                    className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                  <input
                    required
                    placeholder="Database Name (e.g. etimetracklite)"
                    value={sqlForm.databaseName}
                    onChange={(e) => setSqlForm({ ...sqlForm, databaseName: e.target.value })}
                    className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                  <input
                    required
                    placeholder="Read-Only SQL Username"
                    value={sqlForm.username}
                    onChange={(e) => setSqlForm({ ...sqlForm, username: e.target.value })}
                    className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                  <input
                    type="password"
                    required={!sqlForm.id}
                    placeholder="SQL Password (stored AES-256 encrypted)"
                    value={sqlForm.password}
                    onChange={(e) => setSqlForm({ ...sqlForm, password: e.target.value })}
                    className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                  <input
                    placeholder="Monthly Table Pattern (e.g. DeviceLogs_{M}_{YYYY})"
                    value={sqlForm.monthlyTablePattern}
                    onChange={(e) => setSqlForm({ ...sqlForm, monthlyTablePattern: e.target.value })}
                    className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                  <input
                    placeholder="Static Table Override (optional)"
                    value={sqlForm.attendanceTable}
                    onChange={(e) => setSqlForm({ ...sqlForm, attendanceTable: e.target.value })}
                    className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                  <input
                    placeholder="Employee Code Column (e.g. UserId)"
                    value={sqlForm.employeeCodeColumn}
                    onChange={(e) => setSqlForm({ ...sqlForm, employeeCodeColumn: e.target.value })}
                    className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                  <input
                    placeholder="Punch Time Column (e.g. LogDate)"
                    value={sqlForm.punchTimeColumn}
                    onChange={(e) => setSqlForm({ ...sqlForm, punchTimeColumn: e.target.value })}
                    className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                  <input
                    placeholder="Device Serial Column (e.g. DeviceId)"
                    value={sqlForm.deviceSerialColumn}
                    onChange={(e) => setSqlForm({ ...sqlForm, deviceSerialColumn: e.target.value })}
                    className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                  <input
                    type="number"
                    placeholder="Sync Interval (sec)"
                    value={sqlForm.syncIntervalSeconds}
                    onChange={(e) => setSqlForm({ ...sqlForm, syncIntervalSeconds: Number(e.target.value) })}
                    className="px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
                  />
                  <div className="sm:col-span-2 lg:col-span-3 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowSqlForm(false)}
                      className="px-3 py-2 rounded-lg border border-slate-300 text-xs"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={busyAction === 'save-sql'}
                      className="px-4 py-2 rounded-lg bg-[#092b69] text-white font-semibold text-xs"
                    >
                      Save Encrypted Connection
                    </button>
                  </div>
                </form>
              )}

              <div className="space-y-3">
                {sqlConnections.length === 0 ? (
                  <div className="text-center py-8 text-xs text-slate-400">
                    No SQL Server connection configured yet. Super Admin can add one above.
                  </div>
                ) : (
                  sqlConnections.map((c) => (
                    <div
                      key={c.id}
                      className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-sm">{c.name}</span>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                              c.lastTestStatus === 'CONNECTED'
                                ? 'bg-emerald-100 text-emerald-700'
                                : c.lastTestStatus === 'FAILED'
                                  ? 'bg-rose-100 text-rose-700'
                                  : 'bg-slate-100 text-slate-600'
                            }`}
                          >
                            {c.lastTestStatus}
                          </span>
                        </div>
                        <div className="text-xs text-slate-500">
                          {c.host}:{c.port} / {c.databaseName} • Poll: every {c.syncIntervalSeconds}s
                        </div>
                        {c.lastSyncError && (
                          <div className="text-[11px] text-rose-600">Last Error: {c.lastSyncError}</div>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          onClick={() => handleTestSql(c.id)}
                          disabled={busyAction !== null}
                          className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold hover:bg-slate-50 cursor-pointer"
                        >
                          Test Connection
                        </button>
                        {isSuperAdmin && (
                          <button
                            onClick={() => handleInspectSchema(c.id)}
                            disabled={busyAction !== null}
                            className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-semibold hover:bg-slate-50 cursor-pointer"
                          >
                            Inspect Schema
                          </button>
                        )}
                        <button
                          onClick={() => handleSyncSql(c.id)}
                          disabled={busyAction !== null}
                          className="px-3 py-1.5 rounded-lg bg-[#092b69] text-white text-xs font-semibold cursor-pointer"
                        >
                          Sync Now
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>

              {schemaInfo && (
                <div className="mt-5 p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700 space-y-2">
                  <div className="font-bold text-xs">
                    Discovered SQL Server Tables ({schemaInfo.tables.length})
                  </div>
                  <div className="max-h-60 overflow-y-auto grid sm:grid-cols-2 lg:grid-cols-3 gap-2 text-[11px]">
                    {schemaInfo.tables.slice(0, 30).map((t) => (
                      <div key={`${t.schema}.${t.name}`} className="p-2 rounded-lg bg-white dark:bg-slate-900 border">
                        <div className="font-semibold">
                          {t.schema}.{t.name}
                        </div>
                        <div className="text-slate-400 truncate">
                          {t.columns.map((col: any) => col.name).join(', ')}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 13: Synchronization History */}
        {activeTab === 'sync-logs' && isHrOrAdmin && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 dark:bg-slate-800/60 border-b text-[11px] text-slate-500 uppercase">
                    <th className="py-3 px-4">Started</th>
                    <th className="py-3 px-3">Connection</th>
                    <th className="py-3 px-3">Source Table</th>
                    <th className="py-3 px-3">Trigger</th>
                    <th className="py-3 px-3">Scanned</th>
                    <th className="py-3 px-3">Imported</th>
                    <th className="py-3 px-3">Duplicates</th>
                    <th className="py-3 px-3">Unmatched</th>
                    <th className="py-3 px-3">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {syncLogs.map((l) => (
                    <tr key={l.id}>
                      <td className="py-2.5 px-4">{formatIstDateTime(l.startedAt)}</td>
                      <td className="py-2.5 px-3 font-semibold">{l.connectionName || l.connectionId}</td>
                      <td className="py-2.5 px-3 font-mono">{l.sourceTable || '--'}</td>
                      <td className="py-2.5 px-3">{l.triggerType}</td>
                      <td className="py-2.5 px-3">{l.recordsScanned}</td>
                      <td className="py-2.5 px-3 text-emerald-600 font-semibold">{l.recordsImported}</td>
                      <td className="py-2.5 px-3 text-slate-500">{l.recordsDuplicate}</td>
                      <td className="py-2.5 px-3 text-amber-600">{l.recordsUnmatched}</td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            l.status === 'SUCCESS'
                              ? 'bg-emerald-100 text-emerald-700'
                              : 'bg-rose-100 text-rose-700'
                          }`}
                        >
                          {l.status}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* TAB 14: Unmatched Employees */}
        {activeTab === 'unmatched' && isHrOrAdmin && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="font-bold text-sm">Unmatched Biometric Employee IDs</h2>
                <p className="text-xs text-slate-500">
                  Map unrecognised eSSL biometric enrollment numbers to existing HRMS employees or create a new employee profile.
                </p>
              </div>
              <Link
                href="/employees/create"
                className="px-3 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-semibold"
              >
                + Create New Employee
              </Link>
            </div>
            {unmatchedList.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-400">
                All biometric employee numbers are currently mapped!
              </div>
            ) : (
              <div className="space-y-2">
                {unmatchedList.map((u) => (
                  <div
                    key={`${u.enrollmentNumber}_${u.serialNumber}`}
                    className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs"
                  >
                    <div>
                      <div className="font-bold">Biometric ID: {u.enrollmentNumber}</div>
                      <div className="text-slate-500">
                        Device: {u.deviceName || u.serialNumber} ({u.locationCode || 'DAV'}) • {u.punchCount} punches • Last:{' '}
                        {formatIstDateTime(u.lastPunchAt)}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <select
                        value={mappingTarget[u.enrollmentNumber] || ''}
                        onChange={(e) =>
                          setMappingTarget({ ...mappingTarget, [u.enrollmentNumber]: e.target.value })
                        }
                        className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs"
                      >
                        <option value="">Select HRMS Employee...</option>
                        {hrmsEmployees.map((emp: any) => (
                          <option key={emp.id} value={emp.id}>
                            {emp.employeeCode} — {emp.fullName}
                          </option>
                        ))}
                      </select>
                      <button
                        onClick={() => handleMapUnmatched(u)}
                        disabled={busyAction !== null}
                        className="px-3 py-1.5 rounded-lg bg-[#092b69] text-white font-semibold cursor-pointer"
                      >
                        Map &amp; Sync
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 15: Audit Trail */}
        {activeTab === 'audit' && isHrOrAdmin && (
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 dark:bg-slate-800/60 border-b text-[11px] text-slate-500 uppercase">
                    <th className="py-3 px-4">Timestamp</th>
                    <th className="py-3 px-3">Actor</th>
                    <th className="py-3 px-3">Action</th>
                    <th className="py-3 px-3">Module / Entity</th>
                    <th className="py-3 px-3">Target ID</th>
                    <th className="py-3 px-3">IP Address</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {auditLogs.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-slate-400">
                        No biometric audit trail entries recorded yet.
                      </td>
                    </tr>
                  ) : (
                    auditLogs.map((a) => (
                      <tr key={a.id}>
                        <td className="py-2.5 px-4">{formatIstDateTime(a.createdAt)}</td>
                        <td className="py-2.5 px-3 font-semibold">{a.actorName || a.actorEmail || 'System'}</td>
                        <td className="py-2.5 px-3">{a.action}</td>
                        <td className="py-2.5 px-3 font-mono text-[11px]">{a.entityType}</td>
                        <td className="py-2.5 px-3 font-mono text-[11px]">{a.entityId}</td>
                        <td className="py-2.5 px-3 text-slate-500">{a.ipAddress || '--'}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>

      {/* Employee Full Profile Drawer */}
      {selectedEmpRow && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex justify-end">
          <div className="w-full max-w-md bg-white dark:bg-slate-900 h-full overflow-y-auto p-6 shadow-2xl space-y-5">
            <div className="flex items-center justify-between border-b pb-3">
              <h3 className="font-bold text-base">Employee Biometric Profile</h3>
              <button
                onClick={() => setSelectedEmpRow(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="flex items-center gap-4">
              <EmployeeAvatar photoUrl={selectedEmpRow.photoUrl} name={selectedEmpRow.fullName} />
              <div>
                <div className="font-bold text-base">{selectedEmpRow.fullName}</div>
                <div className="text-xs text-slate-500">
                  {selectedEmpRow.designation || 'Staff'} • ID: {selectedEmpRow.employeeCode}
                </div>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3 text-xs bg-slate-50 dark:bg-slate-800/50 p-4 rounded-xl">
              <div>
                <div className="text-slate-400">Branch / Location</div>
                <div className="font-semibold">{selectedEmpRow.locationName || selectedEmpRow.locationCode || '--'}</div>
              </div>
              <div>
                <div className="text-slate-400">Department</div>
                <div className="font-semibold">{selectedEmpRow.departmentName || '--'}</div>
              </div>
              <div>
                <div className="text-slate-400">Section</div>
                <div className="font-semibold">{selectedEmpRow.sectionName || '--'}</div>
              </div>
              <div>
                <div className="text-slate-400">Assigned Shift</div>
                <div className="font-semibold">{selectedEmpRow.shiftName || '--'}</div>
              </div>
              <div>
                <div className="text-slate-400">Mobile</div>
                <div className="font-semibold">{selectedEmpRow.phone || '--'}</div>
              </div>
              <div>
                <div className="text-slate-400">Reporting Manager</div>
                <div className="font-semibold">{selectedEmpRow.reportingManager || '--'}</div>
              </div>
              <div>
                <div className="text-slate-400">Date of Joining</div>
                <div className="font-semibold">
                  {selectedEmpRow.joiningDate ? String(selectedEmpRow.joiningDate).slice(0, 10) : '--'}
                </div>
              </div>
              <div>
                <div className="text-slate-400">Employment Status</div>
                <div className="font-semibold">{selectedEmpRow.employmentStatus || 'ACTIVE'}</div>
              </div>
            </div>
            <div className="space-y-2">
              <div className="text-xs font-bold text-slate-700 dark:text-slate-200">
                Recent Biometric Punches ({empProfilePunches.length})
              </div>
              <div className="max-h-48 overflow-y-auto space-y-1.5">
                {empProfilePunches.length === 0 ? (
                  <div className="text-[11px] text-slate-400 py-2">No recent raw punches found.</div>
                ) : (
                  empProfilePunches.map((p: any) => (
                    <div
                      key={p.id}
                      className="flex items-center justify-between text-[11px] px-3 py-1.5 rounded-lg bg-slate-50 dark:bg-slate-800"
                    >
                      <span className="font-medium">{formatIstDateTime(p.punchTime)}</span>
                      <span className="text-slate-500">{p.deviceName || p.serialNumber}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
            <div className="flex items-center gap-2 pt-2">
              <Link
                href={`/employees/profile/${selectedEmpRow.employeeId}`}
                className="flex-1 text-center py-2 rounded-xl bg-[#092b69] text-white text-xs font-semibold"
              >
                View Full HRMS Profile
              </Link>
              <Link
                href="/attendance/corrections"
                className="flex-1 text-center py-2 rounded-xl border border-slate-200 text-xs font-semibold"
              >
                Request Correction
              </Link>
            </div>
          </div>
        </div>
      )}
    </DashboardLayout>
  );
}
