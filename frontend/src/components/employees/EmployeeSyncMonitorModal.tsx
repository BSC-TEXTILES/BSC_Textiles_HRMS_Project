'use client';

import React, { useCallback, useEffect, useState } from 'react';
import api from '@/lib/api';
import toast from 'react-hot-toast';
import {
  Activity,
  CheckCircle2,
  Database,
  Download,
  FileSpreadsheet,
  FileText,
  ImagePlus,
  Loader2,
  RefreshCw,
  Settings2,
  Upload,
  X,
  AlertTriangle,
} from 'lucide-react';

interface EmployeeSyncMonitorModalProps {
  open: boolean;
  onClose: () => void;
  onSynced?: () => void;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

export function EmployeeSyncMonitorModal({ open, onClose, onSynced }: EmployeeSyncMonitorModalProps) {
  const [loading, setLoading] = useState(false);
  const [monitor, setMonitor] = useState<any>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [mappingText, setMappingText] = useState('{\n  "Emp ID": "employee_id",\n  "Name": "full_name",\n  "Mobile": "mobile",\n  "Store": "location_code"\n}');
  const [forceResync, setForceResync] = useState(false);

  const loadMonitor = useCallback(async () => {
    try {
      setLoading(true);
      const { data } = await api.get('/employees/import/sync-monitor');
      setMonitor(data);
      if (data?.savedMapping?.columnMap) {
        setMappingText(JSON.stringify(data.savedMapping.columnMap, null, 2));
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Failed to load sync monitor');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void loadMonitor();
  }, [open, loadMonitor]);

  if (!open) return null;

  const handleAutoSyncExcel = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      setBusyAction('excel');
      const fileBase64 = await fileToBase64(file);
      const { data } = await api.post('/employees/import/auto-sync', {
        fileName: file.name,
        fileBase64,
        mode: 'upsert',
        force: forceResync,
      });
      if (data.status === 'DUPLICATE_SKIPPED') {
        toast(data.message || 'Duplicate file skipped (already synced).', { icon: 'ℹ️' });
      } else if (data.status === 'FAILED') {
        toast.error(data.message || 'Auto-sync failed');
      } else {
        toast.success(data.message || 'Excel auto-sync completed!');
        onSynced?.();
      }
      await loadMonitor();
    } catch (err: any) {
      toast.error(err?.response?.data?.message || err?.response?.data?.error || 'Excel auto-sync failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveMapping = async () => {
    try {
      const parsed = JSON.parse(mappingText);
      setBusyAction('mapping');
      await api.put('/employees/import/column-mapping', {
        mappingName: 'Default Excel Column Mapping',
        columnMap: parsed,
      });
      toast.success('One-time Excel column mapping saved!');
      await loadMonitor();
    } catch (err: any) {
      toast.error(err?.message?.includes('JSON') ? 'Invalid JSON in column mapping' : err?.response?.data?.error || 'Failed to save mapping');
    } finally {
      setBusyAction(null);
    }
  };

  const handleBulkPhotos = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    try {
      setBusyAction('photos');
      const photos = await Promise.all(
        files.slice(0, 250).map(async (f) => ({
          fileName: f.name,
          photoBase64: `data:${f.type || 'image/jpeg'};base64,${await fileToBase64(f)}`,
        }))
      );
      const { data } = await api.post('/employees/import/photos', { photos });
      toast.success(`Matched & updated ${data.matched}/${data.total} employee photos!`);
      if (data.unmatched?.length > 0) {
        toast(`${data.unmatched.length} photo(s) could not match an Employee ID`, { icon: '⚠️' });
      }
      onSynced?.();
      await loadMonitor();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Bulk photo sync failed');
    } finally {
      setBusyAction(null);
    }
  };

  const downloadExport = async (fmt: 'xlsx' | 'csv' | 'pdf') => {
    try {
      setBusyAction(`exp-${fmt}`);
      const res = await api.get(`/employees/export/${fmt}`, { responseType: 'blob' });
      const blob = new Blob([res.data]);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `BSC_Textiles_Employees_${new Date().toISOString().slice(0, 10)}.${fmt}`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast.success(`Downloaded ${fmt.toUpperCase()} export`);
    } catch {
      toast.error(`Failed to export ${fmt.toUpperCase()}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSectionExcelUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      setBusyAction('section-excel');
      const fileBase64 = await fileToBase64(file);
      const { data } = await api.post('/sections/import/excel', {
        fileName: file.name,
        fileBase64,
      });
      toast.success(`Sections synced: ${data.created} created, ${data.updated} updated`);
      if (data.failed > 0) {
        toast(`${data.failed} section row(s) had errors`, { icon: '⚠️' });
      }
      onSynced?.();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Section Excel import failed');
    } finally {
      setBusyAction(null);
    }
  };

  const downloadSectionExcel = async (kind: 'template' | 'export') => {
    try {
      setBusyAction(`sec-${kind}`);
      const endpoint = kind === 'template' ? '/sections/template/excel' : '/sections/export/xlsx';
      const res = await api.get(endpoint, { responseType: 'blob' });
      const blob = new Blob([res.data]);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download =
        kind === 'template'
          ? 'bsc_textiles_sections_template.xlsx'
          : `BSC_Textiles_Sections_${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast.success(kind === 'template' ? 'Downloaded Section Template (.xlsx)' : 'Exported Sections (.xlsx)');
    } catch {
      toast.error('Failed to download Section Excel file');
    } finally {
      setBusyAction(null);
    }
  };

  const summary = monitor?.summary;

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden">
        <div className="px-6 py-4 bg-[#092b69] text-white flex items-center justify-between">
          <div className="flex items-center gap-3">
            <Activity className="w-5 h-5 text-emerald-300" />
            <div>
              <h2 className="text-base font-bold">Employee Auto-Sync Monitor &amp; Excel Automation</h2>
              <p className="text-xs text-sky-100/80">
                One-time column mapping, SHA-256 deduplication, bulk ID-matched photos &amp; live exports
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={loadMonitor}
              className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 cursor-pointer"
              title="Refresh Monitor"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button type="button" onClick={onClose} className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        <div className="p-6 overflow-y-auto space-y-6">
          {/* KPI Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            {[
              { label: 'Total Employees', value: summary?.totalEmployees ?? '--', color: 'text-slate-900 dark:text-white' },
              { label: 'Active', value: summary?.activeEmployees ?? '--', color: 'text-emerald-600' },
              { label: 'Inactive', value: summary?.inactiveEmployees ?? '--', color: 'text-amber-600' },
              { label: 'Missing Info', value: summary?.missingInfoCount ?? '--', color: 'text-rose-600' },
              { label: 'Failed Runs', value: summary?.failedRunsCount ?? '--', color: 'text-rose-600' },
              { label: 'Database', value: summary?.dbStatus ?? 'CONNECTED', color: 'text-emerald-600' },
            ].map((k) => (
              <div key={k.label} className="p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-800/40">
                <div className="text-[11px] font-semibold text-slate-500">{k.label}</div>
                <div className={`text-lg font-bold mt-0.5 ${k.color}`}>{k.value}</div>
              </div>
            ))}
          </div>

          {/* Actions Row */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Auto-Sync Excel */}
            <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
              <div className="flex items-center gap-2 text-sm font-bold text-slate-800 dark:text-slate-100">
                <FileSpreadsheet className="w-4 h-4 text-emerald-600" />
                <span>Auto-Sync Excel / CSV</span>
              </div>
              <p className="text-xs text-slate-500">
                Automatically applies saved column mapping, skips duplicate files via SHA-256, and pushes live updates.
              </p>
              <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                <input type="checkbox" checked={forceResync} onChange={(e) => setForceResync(e.target.checked)} />
                <span>Force re-sync even if file hash matches</span>
              </label>
              <label className="inline-flex items-center justify-center gap-2 w-full py-2 px-3 rounded-lg bg-[#092b69] hover:bg-[#0d3a8a] text-white text-xs font-semibold cursor-pointer">
                {busyAction === 'excel' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Upload className="w-4 h-4" />}
                <span>Upload &amp; Auto-Sync (.xlsx/.csv)</span>
                <input type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={handleAutoSyncExcel} disabled={busyAction !== null} />
              </label>
            </div>

            {/* Bulk Photo Sync */}
            <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
              <div className="flex items-center gap-2 text-sm font-bold text-slate-800 dark:text-slate-100">
                <ImagePlus className="w-4 h-4 text-blue-600" />
                <span>Bulk Employee Photo Sync</span>
              </div>
              <p className="text-xs text-slate-500">
                Name files by Employee ID (e.g. <code>1001.jpg</code>, <code>BSC-EMP-1001.png</code>). Unverified names are never matched.
              </p>
              <label className="inline-flex items-center justify-center gap-2 w-full py-2 px-3 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold cursor-pointer mt-4">
                {busyAction === 'photos' ? <Loader2 className="w-4 h-4 animate-spin" /> : <ImagePlus className="w-4 h-4" />}
                <span>Select Photos to Sync</span>
                <input type="file" accept="image/*" multiple className="hidden" onChange={handleBulkPhotos} disabled={busyAction !== null} />
              </label>
            </div>

            {/* Master Exports */}
            <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-3">
              <div className="flex items-center gap-2 text-sm font-bold text-slate-800 dark:text-slate-100">
                <Download className="w-4 h-4 text-indigo-600" />
                <span>Employee Master Exports</span>
              </div>
              <p className="text-xs text-slate-500">
                Permission-aware exports with Employee ID, Name, Location, Department, and protected statutory columns.
              </p>
              <div className="flex gap-2 pt-2">
                <button type="button" onClick={() => downloadExport('xlsx')} disabled={busyAction !== null} className="flex-1 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer">
                  XLSX
                </button>
                <button type="button" onClick={() => downloadExport('csv')} disabled={busyAction !== null} className="flex-1 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer">
                  CSV
                </button>
                <button type="button" onClick={() => downloadExport('pdf')} disabled={busyAction !== null} className="flex-1 py-2 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer inline-flex items-center justify-center gap-1">
                  <FileText className="w-3.5 h-3.5" /> PDF
                </button>
              </div>
            </div>
          </div>

          {/* Section Excel Install / Export */}
          <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-800/30 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-sm font-bold text-slate-800 dark:text-slate-100">Section Excel Files (.xlsx / .csv)</div>
              <p className="text-xs text-slate-500">
                Install or update showroom Sections via Excel before or alongside Employee Master imports.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => downloadSectionExcel('template')}
                disabled={busyAction !== null}
                className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold hover:bg-slate-50 cursor-pointer"
              >
                Section Template
              </button>
              <button
                type="button"
                onClick={() => downloadSectionExcel('export')}
                disabled={busyAction !== null}
                className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs font-semibold hover:bg-slate-50 cursor-pointer"
              >
                Export Sections
              </button>
              <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer">
                {busyAction === 'section-excel' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
                <span>Install Section Excel</span>
                <input type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={handleSectionExcelUpload} disabled={busyAction !== null} />
              </label>
            </div>
          </div>

          {/* One-Time Column Mapping */}
          <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-bold text-slate-800 dark:text-slate-100">
                <Settings2 className="w-4 h-4 text-slate-600" />
                <span>One-Time Saved Excel Column Mapping</span>
              </div>
              <button
                type="button"
                onClick={handleSaveMapping}
                disabled={busyAction !== null}
                className="px-3 py-1.5 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-semibold cursor-pointer"
              >
                {busyAction === 'mapping' ? 'Saving...' : 'Save Mapping'}
              </button>
            </div>
            <textarea
              value={mappingText}
              onChange={(e) => setMappingText(e.target.value)}
              rows={4}
              className="w-full font-mono text-xs p-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950"
            />
          </div>

          {/* Recent Sync Runs */}
          <div className="space-y-2">
            <div className="flex items-center gap-2 text-sm font-bold text-slate-800 dark:text-slate-100">
              <Database className="w-4 h-4 text-slate-600" />
              <span>Recent Synchronisation Runs</span>
            </div>
            <div className="border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-500">
                  <tr>
                    <th className="text-left px-3 py-2">Source</th>
                    <th className="text-left px-3 py-2">File</th>
                    <th className="text-right px-3 py-2">Created</th>
                    <th className="text-right px-3 py-2">Updated</th>
                    <th className="text-right px-3 py-2">Skipped</th>
                    <th className="text-right px-3 py-2">Failed</th>
                    <th className="text-left px-3 py-2">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {(monitor?.recentRuns || []).length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-3 py-6 text-center text-slate-400">
                        No synchronisation runs recorded yet. Upload an Excel/CSV or bulk photo batch above.
                      </td>
                    </tr>
                  ) : (
                    (monitor?.recentRuns || []).map((r: any) => (
                      <tr key={r.id}>
                        <td className="px-3 py-2 font-semibold">{r.sourceType}</td>
                        <td className="px-3 py-2">{r.fileName || '--'}</td>
                        <td className="px-3 py-2 text-right">{r.createdCount ?? 0}</td>
                        <td className="px-3 py-2 text-right">{r.updatedCount ?? 0}</td>
                        <td className="px-3 py-2 text-right">{r.skippedCount ?? 0}</td>
                        <td className="px-3 py-2 text-right">{r.failedCount ?? 0}</td>
                        <td className="px-3 py-2">
                          <span className="inline-flex items-center gap-1 font-semibold">
                            {r.status === 'SUCCESS' ? (
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                            ) : (
                              <AlertTriangle className="w-3.5 h-3.5 text-amber-500" />
                            )}
                            {r.status}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
