'use client';

/** Small presentational pieces shared by the Excel Management pages. */
import { ReactNode } from 'react';
import { ChevronLeft, ChevronRight, Inbox } from 'lucide-react';
import { cn } from '@/lib/utils';
import { JOB_STATUS_LABEL, TRIGGER_LABEL, type JobEvent, type JobView } from '@/lib/excelSync';

const TONES = {
  blue: 'text-[#1346a1] bg-[#1346a1]/8 dark:text-sky-300 dark:bg-sky-500/10',
  green: 'text-emerald-700 bg-emerald-50 dark:text-emerald-300 dark:bg-emerald-500/10',
  sky: 'text-sky-700 bg-sky-50 dark:text-sky-300 dark:bg-sky-500/10',
  violet: 'text-violet-700 bg-violet-50 dark:text-violet-300 dark:bg-violet-500/10',
  amber: 'text-amber-700 bg-amber-50 dark:text-amber-300 dark:bg-amber-500/10',
  red: 'text-red-700 bg-red-50 dark:text-red-300 dark:bg-red-500/10',
  slate: 'text-slate-700 bg-slate-100 dark:text-slate-300 dark:bg-slate-800',
} as const;

export function StatCard({
  label,
  value,
  hint,
  icon: Icon,
  tone = 'blue',
  loading,
}: {
  label: string;
  value: number | string | null | undefined;
  hint?: string;
  icon: any;
  tone?: keyof typeof TONES;
  loading?: boolean;
}) {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</p>
        <span className={cn('rounded-lg p-1.5', TONES[tone])}>
          <Icon className="h-4 w-4" />
        </span>
      </div>
      {loading ? (
        <div className="mt-2 h-8 w-20 animate-pulse rounded bg-slate-200 dark:bg-slate-700" />
      ) : (
        <p className="mt-1 text-2xl font-bold tabular-nums text-[#0b1c30] dark:text-slate-100">
          {typeof value === 'number' ? value.toLocaleString('en-IN') : value ?? '—'}
        </p>
      )}
      {hint && <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{hint}</p>}
    </div>
  );
}

export function Panel({
  title,
  subtitle,
  actions,
  children,
  className,
  bodyClassName,
}: {
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <section className={cn('rounded-xl border border-slate-200 bg-white shadow-sm dark:border-slate-800 dark:bg-slate-900', className)}>
      {(title || actions) && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-4 py-3 dark:border-slate-800">
          <div className="min-w-0">
            {title && <h2 className="text-sm font-bold text-[#0b1c30] dark:text-slate-100">{title}</h2>}
            {subtitle && <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">{subtitle}</p>}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
      <div className={cn('p-4', bodyClassName)}>{children}</div>
    </section>
  );
}

const STATUS_CLS: Record<string, string> = {
  success: 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:ring-emerald-800',
  warning: 'bg-amber-50 text-amber-700 ring-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:ring-amber-800',
  danger: 'bg-red-50 text-red-700 ring-red-200 dark:bg-red-950/40 dark:text-red-300 dark:ring-red-800',
  info: 'bg-sky-50 text-sky-700 ring-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:ring-sky-800',
  gray: 'bg-slate-100 text-slate-600 ring-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:ring-slate-700',
};

export function Pill({ tone = 'gray', children, className }: { tone?: string; children: ReactNode; className?: string }) {
  return (
    <span className={cn('inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1', STATUS_CLS[tone] || STATUS_CLS.gray, className)}>
      {children}
    </span>
  );
}

export function JobStatusPill({ status }: { status: string }) {
  const tone =
    status === 'COMPLETED' ? 'success'
      : status === 'COMPLETED_WITH_ERRORS' ? 'warning'
        : status === 'FAILED' ? 'danger'
          : status === 'RUNNING' || status === 'QUEUED' ? 'info'
            : 'gray';
  return (
    <Pill tone={tone}>
      {status === 'RUNNING' && <span className="mr-1 h-1.5 w-1.5 animate-pulse rounded-full bg-current" />}
      {JOB_STATUS_LABEL[status] || status}
    </Pill>
  );
}

export function TriggerLabel({ trigger }: { trigger: string }) {
  return <span className="text-xs text-slate-500 dark:text-slate-400">{TRIGGER_LABEL[trigger] || trigger}</span>;
}

/** Progress for a queued/running job, preferring the live socket event over the REST snapshot. */
export function JobProgress({ job, live }: { job: Pick<JobView, 'jobRef' | 'status' | 'progressChunk' | 'totalChunks' | 'totalRows' | 'created' | 'updated' | 'failed'>; live?: JobEvent }) {
  const j = live && live.jobRef === job.jobRef ? { ...job, ...live } : job;
  const pct = j.totalChunks ? Math.min(100, Math.round((j.progressChunk / j.totalChunks) * 100)) : j.status === 'QUEUED' ? 0 : 5;
  return (
    <div>
      <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
        <span>
          {j.status === 'QUEUED' ? 'Waiting for the background worker…' : `Batch ${j.progressChunk} of ${j.totalChunks || '…'} · ${j.totalRows.toLocaleString('en-IN')} rows`}
        </span>
        <span className="tabular-nums">{pct}%</span>
      </div>
      <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-slate-100 dark:bg-slate-800">
        <div className="h-full rounded-full bg-[#1346a1] transition-all duration-500" style={{ width: `${pct}%` }} />
      </div>
      <div className="mt-1.5 flex gap-3 text-xs tabular-nums text-slate-600 dark:text-slate-300">
        <span>{j.created} created</span>
        <span>{j.updated} updated</span>
        <span className={j.failed ? 'text-red-600 dark:text-red-400' : ''}>{j.failed} failed</span>
      </div>
    </div>
  );
}

export function EmptyState({ title, hint, icon: Icon = Inbox, action }: { title: string; hint?: string; icon?: any; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
      <Icon className="mb-2 h-8 w-8 text-slate-300 dark:text-slate-600" />
      <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">{title}</p>
      {hint && <p className="mt-1 max-w-md text-xs text-slate-500 dark:text-slate-400">{hint}</p>}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

export function TableSkeleton({ rows = 6, cols = 6 }: { rows?: number; cols?: number }) {
  return (
    <div className="space-y-2 p-1">
      {Array.from({ length: rows }).map((_, r) => (
        <div key={r} className="grid gap-3" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
          {Array.from({ length: cols }).map((__, c) => (
            <div key={c} className="h-5 animate-pulse rounded bg-slate-200/80 dark:bg-slate-800" />
          ))}
        </div>
      ))}
    </div>
  );
}

export function Pagination({ page, limit, total, onPage }: { page: number; limit: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / limit));
  const from = total ? (page - 1) * limit + 1 : 0;
  const to = Math.min(total, page * limit);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 px-1 pt-3 text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
      <span className="tabular-nums">
        {from.toLocaleString('en-IN')}–{to.toLocaleString('en-IN')} of {total.toLocaleString('en-IN')}
      </span>
      <div className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => onPage(page - 1)}
          disabled={page <= 1}
          className="rounded-md p-1.5 hover:bg-slate-100 disabled:opacity-40 dark:hover:bg-slate-800"
          aria-label="Previous page"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
        <span className="px-2 tabular-nums">
          Page {page} of {pages}
        </span>
        <button
          type="button"
          onClick={() => onPage(page + 1)}
          disabled={page >= pages}
          className="rounded-md p-1.5 hover:bg-slate-100 disabled:opacity-40 dark:hover:bg-slate-800"
          aria-label="Next page"
        >
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

export const th = 'whitespace-nowrap px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400';
export const td = 'px-3 py-2 align-top text-sm text-slate-700 dark:text-slate-200';
export const tableWrap = 'overflow-x-auto rounded-lg border border-slate-100 dark:border-slate-800';
export const inputCls =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-800 placeholder:text-slate-400 focus:border-[#1346a1] focus:outline-none focus:ring-2 focus:ring-[#1346a1]/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100';
export const labelCls = 'mb-1 block text-xs font-semibold text-slate-600 dark:text-slate-300';
