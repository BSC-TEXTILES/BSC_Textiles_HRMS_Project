'use client';

import { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { Download, FileSpreadsheet, FileText, Lock, Sheet } from 'lucide-react';
import { ExcelShell, useExcel } from '@/components/excel/ExcelShell';
import { Panel, inputCls, labelCls } from '@/components/excel/parts';
import { Button } from '@/components/ui/Button';
import api from '@/lib/api';
import { cn } from '@/lib/utils';
import { downloadExport, errorText } from '@/lib/excelSync';

const REPORTS = [
  { key: 'master', label: 'Employee master records', hint: 'Personal, employment and statutory details for each employee' },
  { key: 'missing', label: 'Missing information', hint: 'Employees with empty mobile, date of birth, address, department, photo or bank details' },
  { key: 'attendance', label: 'Attendance summary', hint: 'Days present, absent, late and on leave for a month, per employee' },
] as const;

const SCOPES = [
  { key: 'all', label: 'All employees' },
  { key: 'active', label: 'Active employees' },
  { key: 'inactive', label: 'Inactive employees' },
  { key: 'new', label: 'New employees' },
  { key: 'updated', label: 'Updated employees' },
] as const;

const FORMATS = [
  { key: 'xlsx', label: 'Excel', icon: FileSpreadsheet },
  { key: 'csv', label: 'CSV', icon: Sheet },
  { key: 'pdf', label: 'PDF', icon: FileText },
] as const;

function ExportBody() {
  const { me, can } = useExcel();
  const [report, setReport] = useState<'master' | 'missing' | 'attendance'>('master');
  const [scope, setScope] = useState('active');
  const [format, setFormat] = useState<'xlsx' | 'csv' | 'pdf'>('xlsx');
  const [locationId, setLocationId] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [designation, setDesignation] = useState('');
  const [since, setSince] = useState(() => new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10));
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7));
  const [photos, setPhotos] = useState(false);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<string | null>(null);
  const [locations, setLocations] = useState<any[]>([]);
  const [departments, setDepartments] = useState<any[]>([]);

  useEffect(() => {
    api.get('/locations/all').then((r) => setLocations(Array.isArray(r.data) ? r.data : r.data?.locations || [])).catch(() => setLocations([]));
    api.get('/departments?limit=100').then((r) => setDepartments(r.data?.departments || (Array.isArray(r.data) ? r.data : []))).catch(() => setDepartments([]));
  }, []);

  const deptOptions = useMemo(() => {
    const list = locationId ? departments.filter((d) => !d.locationId || d.locationId === locationId) : departments;
    return [...list].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }, [departments, locationId]);

  const run = async () => {
    setBusy(true);
    try {
      const out = await downloadExport({
        report,
        format,
        scope: report === 'missing' ? 'all' : scope,
        locationId: me?.locationId ? undefined : locationId || undefined,
        departmentId: departmentId || undefined,
        designation: designation.trim() || undefined,
        since: scope === 'new' || scope === 'updated' ? since : undefined,
        month: report === 'attendance' ? month : undefined,
        photos: photos && report === 'master' && format !== 'csv' ? 'true' : undefined,
      });
      setLast(`${out.fileName} — ${out.count.toLocaleString('en-IN')} employees${out.truncated ? ' (limited to the first 50,000)' : ''}`);
      toast.success(`Exported ${out.count.toLocaleString('en-IN')} employees`);
    } catch (err) {
      toast.error(await errorText(err, 'The export could not be generated'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-5 lg:grid-cols-3">
      <Panel title="What to export" className="lg:col-span-2">
        <div className="space-y-5">
          <div className="grid gap-2 sm:grid-cols-3">
            {REPORTS.map((r) => (
              <button
                key={r.key}
                type="button"
                onClick={() => setReport(r.key)}
                className={cn(
                  'rounded-xl border p-3 text-left transition-colors',
                  report === r.key ? 'border-[#1346a1] bg-[#1346a1]/5 ring-1 ring-[#1346a1] dark:border-sky-500 dark:bg-sky-500/10' : 'border-slate-200 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800'
                )}
              >
                <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">{r.label}</p>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{r.hint}</p>
              </button>
            ))}
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            {report !== 'missing' && (
              <div>
                <label className={labelCls} htmlFor="scope">Employees</label>
                <select id="scope" className={inputCls} value={scope} onChange={(e) => setScope(e.target.value)}>
                  {SCOPES.map((s) => (
                    <option key={s.key} value={s.key}>{s.label}</option>
                  ))}
                </select>
              </div>
            )}
            {(scope === 'new' || scope === 'updated') && report !== 'missing' && (
              <div>
                <label className={labelCls} htmlFor="since">{scope === 'new' ? 'Created since' : 'Changed since'}</label>
                <input id="since" type="date" className={inputCls} value={since} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setSince(e.target.value)} />
              </div>
            )}
            {report === 'attendance' && (
              <div>
                <label className={labelCls} htmlFor="month">Month</label>
                <input id="month" type="month" className={inputCls} value={month} onChange={(e) => setMonth(e.target.value)} />
              </div>
            )}
            {!me?.locationId && (
              <div>
                <label className={labelCls} htmlFor="loc">Location</label>
                <select id="loc" className={inputCls} value={locationId} onChange={(e) => setLocationId(e.target.value)}>
                  <option value="">All locations</option>
                  {locations.map((l) => (
                    <option key={l.id} value={l.id}>{l.code} — {l.name}</option>
                  ))}
                </select>
              </div>
            )}
            <div>
              <label className={labelCls} htmlFor="dept">Department</label>
              <select id="dept" className={inputCls} value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
                <option value="">All departments</option>
                {deptOptions.map((d) => (
                  <option key={d.id} value={d.id}>{d.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="desig">Designation</label>
              <input id="desig" className={inputCls} placeholder="Any designation" value={designation} onChange={(e) => setDesignation(e.target.value)} maxLength={120} />
            </div>
          </div>

          <div>
            <p className={labelCls}>Format</p>
            <div className="flex flex-wrap gap-2">
              {FORMATS.map((f) => (
                <button
                  key={f.key}
                  type="button"
                  onClick={() => setFormat(f.key)}
                  className={cn(
                    'inline-flex items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium',
                    format === f.key ? 'border-[#1346a1] bg-[#1346a1] text-white' : 'border-slate-300 text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800'
                  )}
                >
                  <f.icon className="h-4 w-4" /> {f.label}
                </button>
              ))}
            </div>
          </div>

          {report === 'master' && format !== 'csv' && (
            <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-200">
              <input type="checkbox" checked={photos} onChange={(e) => setPhotos(e.target.checked)} />
              Include employee photographs (up to 1,000 employees)
            </label>
          )}

          <div className="flex items-center gap-3 border-t border-slate-100 pt-4 dark:border-slate-800">
            <Button onClick={run} loading={busy}>
              <Download className="h-4 w-4" /> Generate {format.toUpperCase()}
            </Button>
            {last && <span className="text-xs text-slate-500">{last}</span>}
          </div>
        </div>
      </Panel>

      <Panel title="About exports">
        <ul className="space-y-3 text-sm text-slate-600 dark:text-slate-300">
          <li>Every export includes the Employee ID and Employee Name, and is recorded in the audit log with your name and filters.</li>
          {me?.locationId && <li>Your exports are limited to employees of your location.</li>}
          <li className="flex gap-2">
            <Lock className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
            {can('exportSensitive')
              ? 'Your role can export bank, PF, ESI, UAN and PAN details in full. Handle these files securely.'
              : 'Bank, PF, ESI, UAN and PAN numbers are masked (only the last four characters are shown) for your role.'}
          </li>
          <li>Aadhaar numbers, salaries and passwords are never exported from this module.</li>
          <li>Very large exports are limited to 50,000 employees per file; use filters to split them.</li>
        </ul>
      </Panel>
    </div>
  );
}

export default function ExcelExportPage() {
  return (
    <ExcelShell title="Export Employee Data" description="Download employee information in Excel, CSV or PDF" requires={['export']}>
      <ExportBody />
    </ExcelShell>
  );
}
