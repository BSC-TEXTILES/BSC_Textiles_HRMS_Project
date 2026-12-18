'use client';

/** Dry-run result of `POST /excel-sync/preview`: counts plus row-level actions. */
import { useMemo, useState } from 'react';
import { Pill, td, th, tableWrap } from '@/components/excel/parts';
import { cn } from '@/lib/utils';

export interface PreviewRow {
  sheet?: string;
  rowNo?: number;
  employeeId: string;
  name: string;
  action: 'CREATE' | 'UPDATE' | 'UNCHANGED' | 'CONFLICT' | 'ERROR' | string;
  errors: string[];
  warnings: string[];
  changes: Array<{ field: string; from: any; to: any }>;
}

export interface PreviewData {
  summary: {
    totalRows: number;
    newEmployees: number;
    existingUnchanged: number;
    existingModified: number;
    duplicates: number;
    missingId: number;
    invalid: number;
    uncertainMatches: number;
  };
  sheets: Array<{ name: string; headerRow: number | null; dataRows: number; mappedColumns: number; included: boolean; reason?: string; unmappedHeaders: string[]; refusedHeaders: Array<{ header: string; reason: string }> }>;
  rows: PreviewRow[];
  previewedRows: number;
  problems: string[];
}

const ACTION: Record<string, { label: string; tone: string }> = {
  CREATE: { label: 'New', tone: 'success' },
  UPDATE: { label: 'Modified', tone: 'info' },
  UNCHANGED: { label: 'Unchanged', tone: 'gray' },
  CONFLICT: { label: 'Uncertain match', tone: 'warning' },
  ERROR: { label: 'Error', tone: 'danger' },
};

export function PreviewResults({ data }: { data: PreviewData }) {
  const [filter, setFilter] = useState<string>('ALL');
  const s = data.summary;
  const rows = useMemo(() => (filter === 'ALL' ? data.rows : data.rows.filter((r) => r.action === filter)), [data.rows, filter]);
  const tiles: Array<{ key: string; label: string; value: number; cls: string }> = [
    { key: 'ALL', label: 'Rows read', value: s.totalRows, cls: 'text-slate-800 dark:text-slate-100' },
    { key: 'CREATE', label: 'New employees', value: s.newEmployees, cls: 'text-emerald-700 dark:text-emerald-300' },
    { key: 'UPDATE', label: 'Modified', value: s.existingModified, cls: 'text-sky-700 dark:text-sky-300' },
    { key: 'UNCHANGED', label: 'Unchanged', value: s.existingUnchanged, cls: 'text-slate-600 dark:text-slate-300' },
    { key: 'CONFLICT', label: 'Uncertain matches', value: s.uncertainMatches, cls: 'text-amber-700 dark:text-amber-300' },
    { key: 'ERROR', label: 'Errors', value: s.missingId + s.duplicates + s.invalid, cls: 'text-red-700 dark:text-red-300' },
  ];

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
        {tiles.map((t) => (
          <button
            type="button"
            key={t.key}
            onClick={() => setFilter(t.key)}
            className={cn(
              'rounded-lg border px-3 py-2 text-left transition-colors',
              filter === t.key ? 'border-[#1346a1] bg-[#1346a1]/5 dark:border-sky-500 dark:bg-sky-500/10' : 'border-slate-200 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800'
            )}
          >
            <p className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{t.label}</p>
            <p className={cn('text-xl font-bold tabular-nums', t.cls)}>{t.value.toLocaleString('en-IN')}</p>
          </button>
        ))}
      </div>

      {(s.missingId > 0 || s.duplicates > 0) && (
        <p className="text-xs text-red-700 dark:text-red-300">
          {s.missingId > 0 && `${s.missingId} row(s) have no Employee ID. `}
          {s.duplicates > 0 && `${s.duplicates} row(s) share an Employee ID with another row — all copies are rejected until the file is corrected.`}
        </p>
      )}
      {data.previewedRows < s.totalRows - s.missingId - s.duplicates - s.invalid && (
        <p className="text-xs text-slate-500">The detailed comparison covers the first {data.previewedRows.toLocaleString('en-IN')} valid rows; the synchronisation itself processes every row.</p>
      )}

      <div className="space-y-1">
        {data.sheets.map((sh) => (
          <div key={sh.name} className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
            <Pill tone={sh.included ? 'success' : 'gray'}>{sh.included ? 'Included' : 'Skipped'}</Pill>
            <span className="font-semibold">{sh.name}</span>
            <span>
              {sh.dataRows.toLocaleString('en-IN')} rows · {sh.mappedColumns} mapped columns{sh.headerRow ? ` · header on row ${sh.headerRow}` : ''}
            </span>
            {sh.reason && <span className="text-slate-500">— {sh.reason}</span>}
            {sh.refusedHeaders.length > 0 && (
              <span className="text-amber-700 dark:text-amber-300" title={sh.refusedHeaders.map((r) => `${r.header}: ${r.reason}`).join('\n')}>
                {sh.refusedHeaders.length} column(s) deliberately not imported
              </span>
            )}
          </div>
        ))}
      </div>

      <div className={cn(tableWrap, 'max-h-[460px] overflow-y-auto')}>
        <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
          <thead className="sticky top-0 bg-white dark:bg-slate-900">
            <tr>
              <th className={th}>Sheet / row</th>
              <th className={th}>Employee ID</th>
              <th className={th}>Name</th>
              <th className={th}>Result</th>
              <th className={th}>Details</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-50 dark:divide-slate-800/60">
            {rows.length === 0 && (
              <tr>
                <td colSpan={5} className={`${td} py-6 text-center text-slate-500`}>
                  No rows in this category.
                </td>
              </tr>
            )}
            {rows.slice(0, 500).map((r, i) => {
              const a = ACTION[r.action] || { label: r.action, tone: 'gray' };
              return (
                <tr key={`${r.sheet}-${r.rowNo}-${i}`}>
                  <td className={`${td} whitespace-nowrap text-xs text-slate-500`}>
                    {r.sheet} · {r.rowNo}
                  </td>
                  <td className={`${td} font-mono text-xs`}>{r.employeeId || '—'}</td>
                  <td className={td}>{r.name || '—'}</td>
                  <td className={td}>
                    <Pill tone={a.tone}>{a.label}</Pill>
                  </td>
                  <td className={`${td} text-xs`}>
                    {r.errors.map((e, k) => (
                      <p key={`e${k}`} className="text-red-700 dark:text-red-300">{e}</p>
                    ))}
                    {r.action === 'CONFLICT' && <p className="text-amber-700 dark:text-amber-300">Matched by something other than the Employee ID — it will be held for review, never overwritten automatically.</p>}
                    {r.changes.slice(0, 6).map((c, k) => (
                      <p key={`c${k}`} className="text-slate-600 dark:text-slate-300">
                        {c.field}: <span className="line-through opacity-60">{String(c.from ?? '') || 'empty'}</span> → <span className="font-medium">{String(c.to ?? '') || 'empty'}</span>
                      </p>
                    ))}
                    {r.changes.length > 6 && <p className="text-slate-400">+{r.changes.length - 6} more changes</p>}
                    {r.warnings.slice(0, 2).map((w, k) => (
                      <p key={`w${k}`} className="text-amber-700 dark:text-amber-300">{w}</p>
                    ))}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {rows.length > 500 && <p className="text-xs text-slate-500">Showing the first 500 rows of this category.</p>}
    </div>
  );
}
