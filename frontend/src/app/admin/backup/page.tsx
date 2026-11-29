'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Database, Download, ShieldCheck, RefreshCw, HardDrive } from 'lucide-react';
import { useSession } from 'next-auth/react';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import api from '@/lib/api';
import { formatDateTimeSafe } from '@/lib/utils';
import toast from 'react-hot-toast';

interface BackupRow {
  backupId: string;
  fileName: string;
  sizeBytes: number;
  createdAt: string;
}

const ADMIN_ROLES = ['SUPER_ADMIN', 'ADMIN'];

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function blobErrorMessage(err: any, fallback: string): Promise<string> {
  const body = err?.response?.data;
  if (body instanceof Blob) {
    try {
      const parsed = JSON.parse(await body.text());
      return parsed?.error || parsed?.message || fallback;
    } catch {
      return fallback;
    }
  }
  return err?.response?.data?.error || err?.response?.data?.message || fallback;
}

export default function BackupAdminPage() {
  const { data: session } = useSession();
  const role = String((session?.user as any)?.role || '');
  const isAdmin = ADMIN_ROLES.includes(role);

  const [backups, setBackups] = useState<BackupRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [backingUp, setBackingUp] = useState(false);
  const [downloading, setDownloading] = useState<string | null>(null);

  const fetchBackups = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await api.get('/employees/backups');
      setBackups(Array.isArray(res.data?.backups) ? res.data.backups : []);
    } catch (err: any) {
      setLoadError(err?.response?.data?.error || 'Could not load the snapshot list.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchBackups();
  }, [fetchBackups]);

  const handleCreateSnapshot = async () => {
    setBackingUp(true);
    try {
      const res = await api.post('/employees/backups');
      toast.success(
        `Snapshot ${res.data?.backupId} created: ${Number(res.data?.totalRecordsBackedUp || 0).toLocaleString('en-IN')} records saved.`
      );
      await fetchBackups();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Snapshot failed. No backup was created.');
    } finally {
      setBackingUp(false);
    }
  };

  const handleDownload = async (b: BackupRow, format: 'sql' | 'json') => {
    const key = `${b.backupId}:${format}`;
    setDownloading(key);
    try {
      const res = await api.get(`/employees/backups/${encodeURIComponent(b.backupId)}/download`, {
        params: { format },
        responseType: 'blob',
      });
      const url = window.URL.createObjectURL(new Blob([res.data]));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${b.backupId}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (err: any) {
      toast.error(await blobErrorMessage(err, 'Download failed.'));
    } finally {
      setDownloading(null);
    }
  };

  const summary = useMemo(() => {
    const latest = backups[0];
    const totalBytes = backups.reduce((sum, b) => sum + (Number(b.sizeBytes) || 0), 0);
    return { latest, totalBytes };
  }, [backups]);

  return (
    <DashboardLayout>
      <div className="space-y-6 max-w-5xl mx-auto">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold text-gray-900">Database Backup & Disaster Recovery</h1>
            <p className="text-sm text-gray-500 mt-1">
              Logical MySQL snapshots of workforce data (employees, accounts, attendance, biometrics, payroll items)
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void fetchBackups()}
              disabled={loading}
              className="border border-gray-200 bg-white hover:bg-gray-50 text-gray-700 font-medium py-2 px-3 rounded-lg shadow-sm text-sm flex items-center gap-2 transition-colors disabled:opacity-50"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
            {isAdmin && (
              <button
                type="button"
                onClick={handleCreateSnapshot}
                disabled={backingUp}
                className="bg-primary-600 hover:bg-primary-700 text-white font-medium py-2 px-4 rounded-lg shadow-sm text-sm flex items-center gap-2 transition-colors disabled:opacity-50"
              >
                <Database className={`w-4 h-4 ${backingUp ? 'animate-pulse' : ''}`} />
                {backingUp ? 'Generating Snapshot...' : 'Create Snapshot Now'}
              </button>
            )}
          </div>
        </div>

        {/* Facts derived from the stored snapshots */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <div className="bg-white p-5 rounded-xl border border-gray-200 shadow-sm flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-emerald-50 text-emerald-600 flex items-center justify-center">
              <Database className="w-5 h-5" />
            </div>
            <div>
              <div className="text-xs font-semibold text-gray-500 uppercase">Stored Snapshots</div>
              <div className="text-sm font-bold text-gray-900 mt-0.5">
                {loading ? '…' : `${backups.length} (${formatBytes(summary.totalBytes)})`}
              </div>
            </div>
          </div>

          <div className="bg-white p-5 rounded-xl border border-gray-200 shadow-sm flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center">
              <HardDrive className="w-5 h-5" />
            </div>
            <div>
              <div className="text-xs font-semibold text-gray-500 uppercase">Latest Snapshot</div>
              <div className="text-sm font-bold text-gray-900 mt-0.5">
                {loading ? '…' : summary.latest ? formatDateTimeSafe(summary.latest.createdAt) : 'None yet'}
              </div>
            </div>
          </div>

          <div className="bg-white p-5 rounded-xl border border-gray-200 shadow-sm flex items-center gap-3">
            <div className="w-10 h-10 rounded-lg bg-purple-50 text-purple-600 flex items-center justify-center">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <div className="text-xs font-semibold text-gray-500 uppercase">Integrity</div>
              <div className="text-sm font-bold text-gray-900 mt-0.5">SHA-256 recorded per snapshot</div>
            </div>
          </div>
        </div>

        <p className="text-xs text-gray-500">
          These snapshots cover the workforce tables only. Full-server backups are managed by the hosting provider and are
          not listed here.
        </p>

        {/* Backups Table */}
        <div className="bg-white rounded-xl shadow-sm border border-gray-200 overflow-hidden">
          <div className="p-5 border-b border-gray-200">
            <h3 className="font-bold text-gray-900">Stored Database Archive Snapshots</h3>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm text-gray-600">
              <thead className="bg-gray-50 text-xs uppercase font-semibold text-gray-700 border-b border-gray-200">
                <tr>
                  <th className="py-3 px-4">Snapshot ID</th>
                  <th className="py-3 px-4">Size</th>
                  <th className="py-3 px-4">Created</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {loading ? (
                  <tr>
                    <td colSpan={4} className="py-6 px-4 text-center text-xs text-gray-500">
                      Loading snapshots…
                    </td>
                  </tr>
                ) : loadError ? (
                  <tr>
                    <td colSpan={4} className="py-6 px-4 text-center text-xs text-rose-600">
                      {loadError}
                    </td>
                  </tr>
                ) : backups.length === 0 ? (
                  <tr>
                    <td colSpan={4} className="py-6 px-4 text-center text-xs text-gray-500">
                      No snapshots have been created yet.
                    </td>
                  </tr>
                ) : (
                  backups.map((b) => (
                    <tr key={b.backupId} className="hover:bg-gray-50/80 transition-colors">
                      <td className="py-3 px-4 font-mono font-semibold text-gray-900 text-xs break-all">{b.backupId}</td>
                      <td className="py-3 px-4 text-xs font-mono">{formatBytes(b.sizeBytes)}</td>
                      <td className="py-3 px-4 text-xs text-gray-500">{formatDateTimeSafe(b.createdAt)}</td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        {isAdmin ? (
                          <div className="inline-flex gap-1.5">
                            {(['sql', 'json'] as const).map((format) => (
                              <button
                                key={format}
                                type="button"
                                disabled={downloading === `${b.backupId}:${format}`}
                                onClick={() => void handleDownload(b, format)}
                                className="text-xs text-primary-600 hover:text-primary-800 font-medium bg-primary-50 px-2.5 py-1 rounded inline-flex items-center gap-1 disabled:opacity-50"
                              >
                                <Download className="w-3 h-3" />
                                {format.toUpperCase()}
                              </button>
                            ))}
                          </div>
                        ) : (
                          <span className="text-xs text-gray-400">Admin only</span>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
