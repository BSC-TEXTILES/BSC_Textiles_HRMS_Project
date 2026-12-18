'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { DragEvent, useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { CheckCircle2, FileSpreadsheet, ImagePlus, Loader2, UploadCloud, XCircle } from 'lucide-react';
import { ExcelShell, useExcel } from '@/components/excel/ExcelShell';
import { EmptyState, JobProgress, JobStatusPill, Panel, Pill, td, th, tableWrap } from '@/components/excel/parts';
import { PreviewResults, type PreviewData } from '@/components/excel/PreviewResults';
import { Button } from '@/components/ui/Button';
import api from '@/lib/api';
import { cn } from '@/lib/utils';
import {
  errorTextSync,
  fmtBytes,
  fmtRelative,
  MAX_PHOTO_UPLOAD_BYTES,
  MAX_WORKBOOK_BYTES,
  PHOTO_ACCEPT,
  uploadRaw,
  WORKBOOK_ACCEPT,
  type JobView,
} from '@/lib/excelSync';

function DropZone({
  accept,
  hint,
  disabled,
  onFile,
  multiple,
  icon: Icon,
}: {
  accept: string;
  hint: string;
  disabled?: boolean;
  onFile: (files: File[]) => void;
  multiple?: boolean;
  icon: any;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    if (disabled) return;
    const files = Array.from(e.dataTransfer.files || []);
    if (files.length) onFile(multiple ? files : [files[0]]);
  };
  return (
    <div
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
      onClick={() => !disabled && input.current?.click()}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && !disabled && input.current?.click()}
      className={cn(
        'flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-10 text-center transition-colors',
        over ? 'border-[#1346a1] bg-[#1346a1]/5' : 'border-slate-300 hover:border-[#1346a1]/60 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800/50',
        disabled && 'pointer-events-none opacity-50'
      )}
    >
      <Icon className="mb-2 h-9 w-9 text-[#1346a1] dark:text-sky-300" />
      <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">Drop a file here or click to choose</p>
      <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{hint}</p>
      <input
        ref={input}
        type="file"
        accept={accept}
        multiple={multiple}
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          e.target.value = '';
          if (files.length) onFile(files);
        }}
      />
    </div>
  );
}

interface Analysis {
  token: string;
  fileName: string;
  format: string;
  size: number;
  fingerprint: string;
  sheets: Array<{ name: string; headerRow: number | null; headers: string[]; dataRows: number; truncated: boolean }>;
}

function WorkbookUpload() {
  const router = useRouter();
  const { me, live, can } = useExcel();
  const runnable = me?.configStatus === 'ACTIVE' || me?.configStatus === 'PAUSED';
  const [stage, setStage] = useState<'idle' | 'uploading' | 'analysed' | 'previewing' | 'previewed' | 'queueing'>('idle');
  const [progress, setProgress] = useState(0);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const [job, setJob] = useState<JobView | null>(null);
  const [notice, setNotice] = useState<{ tone: 'error' | 'info'; text: string } | null>(null);

  const reset = () => {
    setStage('idle');
    setAnalysis(null);
    setPreview(null);
    setNotice(null);
    setProgress(0);
  };

  const onFile = async ([file]: File[]) => {
    reset();
    setJob(null);
    if (!/\.(xlsx|xlsm|xls|csv)$/i.test(file.name)) {
      setNotice({ tone: 'error', text: 'Only .xlsx, .xls and .csv files are accepted.' });
      return;
    }
    if (file.size > MAX_WORKBOOK_BYTES) {
      setNotice({ tone: 'error', text: `This file is ${fmtBytes(file.size)}; the limit is 60 MB.` });
      return;
    }
    setStage('uploading');
    try {
      const res = await uploadRaw<Analysis>('/excel-sync/analyze', file, setProgress);
      setAnalysis(res);
      setStage('previewing');
      const pv = await api.post('/excel-sync/preview', { token: res.token }, { timeout: 5 * 60 * 1000 });
      setPreview(pv.data);
      setStage('previewed');
    } catch (err) {
      setNotice({ tone: 'error', text: errorTextSync(err, 'The file could not be read') });
      setStage(analysis ? 'analysed' : 'idle');
    }
  };

  const start = async () => {
    if (!analysis) return;
    setStage('queueing');
    try {
      const res = await api.post('/excel-sync/upload/from-analysis', { token: analysis.token });
      setJob(res.data.job);
      if (res.data.duplicate) {
        setNotice({ tone: 'info', text: res.data.message });
        toast(res.data.message, { icon: 'ℹ️' });
      } else {
        toast.success('Synchronisation started — it continues in the background.');
      }
      setStage('idle');
      setAnalysis(null);
      setPreview(null);
    } catch (err) {
      setNotice({ tone: 'error', text: errorTextSync(err, 'The file could not be queued') });
      setStage('previewed');
    }
  };

  // Follow the queued job live.
  useEffect(() => {
    if (!job) return;
    const ev = live.jobs[job.jobRef];
    if (ev && (ev.status !== job.status || ev.progressChunk !== job.progressChunk)) {
      setJob((j) => (j ? { ...j, ...ev } : j));
    }
  }, [live.jobs, job]);

  // REST refresh when the socket reports change (also covers the offline fallback).
  useEffect(() => {
    if (!job || !live.version) return;
    api.get(`/excel-sync/jobs/${encodeURIComponent(job.jobRef)}`).then((r) => setJob(r.data.job)).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live.version]);

  const busy = stage === 'uploading' || stage === 'previewing' || stage === 'queueing';
  const done = job && ['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED', 'DUPLICATE'].includes(job.status);

  return (
    <div className="space-y-5">
      {!runnable && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-100">
          You can check a file here, but nothing is imported until a Super Admin completes and confirms the one-time setup.
          {can('settings') && (
            <Link href="/excel-management/settings" className="ml-2 font-semibold underline">
              Open Synchronisation Settings
            </Link>
          )}
        </div>
      )}

      <Panel title="Employee workbook" subtitle="Excel (.xlsx, .xls) or CSV. Every sheet with an Employee ID column is read; the saved column mapping is applied automatically.">
        <DropZone accept={WORKBOOK_ACCEPT} hint="Up to 60 MB · .xlsx · .xls · .csv" disabled={busy} onFile={onFile} icon={FileSpreadsheet} />
        {stage === 'uploading' && (
          <div className="mt-4">
            <p className="mb-1 text-xs text-slate-500">Uploading… {progress}%</p>
            <div className="h-2 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
              <div className="h-full bg-[#1346a1] transition-all" style={{ width: `${progress}%` }} />
            </div>
          </div>
        )}
        {stage === 'previewing' && (
          <p className="mt-4 flex items-center gap-2 text-sm text-slate-600 dark:text-slate-300">
            <Loader2 className="h-4 w-4 animate-spin" /> Comparing {analysis?.fileName} with the employee database…
          </p>
        )}
        {notice && (
          <div
            className={cn(
              'mt-4 rounded-lg px-4 py-3 text-sm',
              notice.tone === 'error' ? 'border border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300' : 'border border-sky-200 bg-sky-50 text-sky-800 dark:border-sky-900 dark:bg-sky-950/40 dark:text-sky-200'
            )}
          >
            {notice.text}
          </div>
        )}
      </Panel>

      {job && (
        <Panel
          title={
            <span className="flex items-center gap-2">
              {job.sourceName} <JobStatusPill status={job.status} />
            </span>
          }
          subtitle={`Job ${job.jobRef}`}
          actions={
            <Link href={`/excel-management/history?job=${encodeURIComponent(job.jobRef)}`}>
              <Button size="xs" variant="outline">Details</Button>
            </Link>
          }
        >
          {done ? (
            <div className="space-y-3">
              <div className="flex flex-wrap gap-4 text-sm">
                <span><b className="tabular-nums">{job.created}</b> new</span>
                <span><b className="tabular-nums">{job.updated}</b> updated</span>
                <span><b className="tabular-nums">{job.unchanged}</b> unchanged</span>
                <span><b className="tabular-nums">{job.pending}</b> awaiting approval</span>
                <span className={job.failed ? 'text-red-600 dark:text-red-400' : ''}><b className="tabular-nums">{job.failed}</b> failed</span>
                {job.photos > 0 && <span><b className="tabular-nums">{job.photos}</b> photos</span>}
              </div>
              {job.status === 'DUPLICATE' && <p className="text-sm text-slate-600 dark:text-slate-300">This exact file was already processed{job.duplicateOf ? ` in ${job.duplicateOf}` : ''}. Nothing was changed.</p>}
              {job.errorMessage && <p className="text-sm text-red-600 dark:text-red-400">{job.errorMessage}</p>}
              {job.failed > 0 && (
                <Button size="sm" variant="outline" onClick={() => router.push(`/excel-management/errors?job=${encodeURIComponent(job.jobRef)}`)}>
                  Review {job.failed} failed row(s)
                </Button>
              )}
            </div>
          ) : (
            <JobProgress job={job} live={live.jobs[job.jobRef]} />
          )}
        </Panel>
      )}

      {preview && analysis && (
        <Panel
          title="Preview before import"
          subtitle={`${analysis.fileName} · ${fmtBytes(analysis.size)} · ${analysis.sheets.length} sheet(s). Nothing has been changed yet.`}
          actions={
            <>
              <Button size="sm" variant="ghost" onClick={reset} disabled={busy}>
                Discard
              </Button>
              <Button size="sm" onClick={start} loading={stage === 'queueing'} disabled={!runnable || preview.problems.length > 0}>
                <UploadCloud className="h-4 w-4" /> Start synchronisation
              </Button>
            </>
          }
        >
          {preview.problems.length > 0 && (
            <div className="mb-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
              {preview.problems.map((p) => (
                <p key={p}>{p}</p>
              ))}
            </div>
          )}
          <PreviewResults data={preview} />
          <p className="mt-3 text-xs text-slate-500 dark:text-slate-400">
            New employees get a profile without login credentials. Changes to bank, PF/ESI/UAN or PAN details, reactivations and uncertain matches are held for approval
            as configured; employees missing from the file are never deleted.
          </p>
        </Panel>
      )}
    </div>
  );
}

interface PhotoResult {
  status: 'UPDATED' | 'UNCHANGED' | 'REJECTED' | 'KEPT_EXISTING';
  sourceName: string;
  employeeCode: string | null;
  employeeName: string | null;
  message: string;
}

const PHOTO_TONE: Record<string, string> = { UPDATED: 'success', UNCHANGED: 'gray', REJECTED: 'danger', KEPT_EXISTING: 'warning' };
const PHOTO_LABEL: Record<string, string> = { UPDATED: 'Updated', UNCHANGED: 'Unchanged', REJECTED: 'Rejected', KEPT_EXISTING: 'Kept existing' };

function PhotoUpload() {
  const { live } = useExcel();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [results, setResults] = useState<PhotoResult[]>([]);
  const [recent, setRecent] = useState<any[] | null>(null);

  const loadRecent = useCallback(async () => {
    try {
      const res = await api.get('/excel-sync/photos/recent');
      setRecent(res.data.photos || []);
    } catch {
      setRecent([]);
    }
  }, []);

  useEffect(() => {
    void loadRecent();
  }, [loadRecent, live.version]);

  const onFiles = async (files: File[]) => {
    setBusy(true);
    const all: PhotoResult[] = [];
    try {
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        if (f.size > MAX_PHOTO_UPLOAD_BYTES) {
          all.push({ status: 'REJECTED', sourceName: f.name, employeeCode: null, employeeName: null, message: 'Larger than 250 MB' });
          continue;
        }
        setProgress(0);
        try {
          const res = await uploadRaw<{ results: PhotoResult[] }>('/excel-sync/photos', f, (p) => setProgress(Math.round(((i + p / 100) / files.length) * 100)));
          all.push(...res.results);
        } catch (err) {
          all.push({ status: 'REJECTED', sourceName: f.name, employeeCode: null, employeeName: null, message: errorTextSync(err, 'Upload failed') });
        }
        setResults([...all]);
      }
      const updated = all.filter((r) => r.status === 'UPDATED').length;
      const rejected = all.filter((r) => r.status === 'REJECTED').length;
      if (updated) toast.success(`${updated} photo(s) updated`);
      if (rejected) toast.error(`${rejected} file(s) were not attached — see the list below`);
    } finally {
      setBusy(false);
      setProgress(0);
    }
  };

  const counts = results.reduce((acc: Record<string, number>, r) => ((acc[r.status] = (acc[r.status] || 0) + 1), acc), {});

  return (
    <div className="space-y-5">
      <Panel
        title="Employee photographs"
        subtitle="Name each file with the Employee ID (for example 000123.jpg or 000123_Ravi.png), or upload a ZIP of such files. A photo is attached only when the ID matches exactly one employee."
      >
        <DropZone accept={PHOTO_ACCEPT} hint="JPG, PNG or WEBP up to 10 MB each, or a ZIP up to 250 MB" disabled={busy} onFile={onFiles} multiple icon={ImagePlus} />
        {busy && (
          <div className="mt-4">
            <p className="mb-1 text-xs text-slate-500">Processing… {progress}%</p>
            <div className="h-2 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
              <div className="h-full bg-[#1346a1] transition-all" style={{ width: `${progress}%` }} />
            </div>
          </div>
        )}
        {results.length > 0 && (
          <div className="mt-4 space-y-2">
            <div className="flex flex-wrap gap-2 text-xs">
              {Object.entries(counts).map(([k, v]) => (
                <Pill key={k} tone={PHOTO_TONE[k]}>
                  {PHOTO_LABEL[k] || k}: {v}
                </Pill>
              ))}
            </div>
            <div className={cn(tableWrap, 'max-h-80 overflow-y-auto')}>
              <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
                <thead className="sticky top-0 bg-white dark:bg-slate-900">
                  <tr>
                    <th className={th}>File</th>
                    <th className={th}>Employee</th>
                    <th className={th}>Result</th>
                    <th className={th}>Note</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50 dark:divide-slate-800/60">
                  {results.map((r, i) => (
                    <tr key={`${r.sourceName}-${i}`}>
                      <td className={`${td} max-w-[220px] truncate text-xs`}>{r.sourceName}</td>
                      <td className={td}>
                        <span className="font-mono text-xs">{r.employeeCode || '—'}</span> {r.employeeName}
                      </td>
                      <td className={td}>
                        <Pill tone={PHOTO_TONE[r.status]}>{PHOTO_LABEL[r.status]}</Pill>
                      </td>
                      <td className={`${td} text-xs text-slate-500`}>{r.message}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </Panel>

      <Panel title="Recent photo activity" bodyClassName="p-0">
        {recent === null ? (
          <p className="p-4 text-sm text-slate-500">Loading…</p>
        ) : recent.length === 0 ? (
          <EmptyState icon={ImagePlus} title="No photos synchronised yet" />
        ) : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {recent.map((p, i) => (
              <li key={i} className="flex items-center justify-between gap-3 px-4 py-2 text-sm">
                <div className="flex min-w-0 items-center gap-2">
                  {p.status === 'UPDATED' ? <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-500" /> : <XCircle className="h-4 w-4 shrink-0 text-slate-400" />}
                  <span className="font-mono text-xs">{p.employee_code || '—'}</span>
                  <span className="truncate text-slate-500">{p.source_name}</span>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Pill tone={PHOTO_TONE[p.status]}>{PHOTO_LABEL[p.status] || p.status}</Pill>
                  <span className="text-xs text-slate-400">{fmtRelative(p.created_at)}</span>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

function UploadBody() {
  const [tab, setTab] = useState<'workbook' | 'photos'>('workbook');
  return (
    <div className="space-y-4">
      <div className="inline-flex rounded-lg border border-slate-200 bg-white p-1 dark:border-slate-800 dark:bg-slate-900">
        {(['workbook', 'photos'] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={cn('rounded-md px-3 py-1.5 text-sm font-medium', tab === t ? 'bg-[#1346a1] text-white' : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800')}
          >
            {t === 'workbook' ? 'Excel / CSV file' : 'Photographs'}
          </button>
        ))}
      </div>
      {tab === 'workbook' ? <WorkbookUpload /> : <PhotoUpload />}
    </div>
  );
}

export default function ExcelUploadPage() {
  return (
    <ExcelShell title="Upload Excel" description="Preview a file, then synchronise it in the background" requires={['upload']}>
      <UploadBody />
    </ExcelShell>
  );
}
