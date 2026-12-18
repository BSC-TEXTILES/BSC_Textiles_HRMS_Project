'use client';

/**
 * Frame shared by every Excel Management page: title, live-connection state,
 * module tabs filtered by the caller's capabilities, and an access gate.
 * Capabilities come from `GET /excel-sync/me`, which reads the saved
 * synchronisation settings — the backend re-checks every request anyway.
 */
import Link from 'next/link';
import Image from 'next/image';
import { usePathname } from 'next/navigation';
import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { ShieldAlert, Wifi, WifiOff } from 'lucide-react';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { Card } from '@/components/ui/Card';
import api from '@/lib/api';
import { cn } from '@/lib/utils';
import { useExcelSyncLive } from '@/hooks/useExcelSyncLive';
import type { Capability, ExcelMe, JobEvent } from '@/lib/excelSync';
import { errorTextSync } from '@/lib/excelSync';

interface ExcelContextValue {
  me: ExcelMe | null;
  can: (cap: Capability) => boolean;
  reloadMe: () => Promise<void>;
  live: { connected: boolean; version: number; jobs: Record<string, JobEvent> };
}

const ExcelContext = createContext<ExcelContextValue | null>(null);

export function useExcel(): ExcelContextValue {
  const ctx = useContext(ExcelContext);
  if (!ctx) throw new Error('useExcel must be used inside <ExcelShell>');
  return ctx;
}

const TABS: Array<{ href: string; label: string; cap: Capability }> = [
  { href: '/excel-management', label: 'Dashboard', cap: 'dashboard' },
  { href: '/excel-management/upload', label: 'Upload', cap: 'upload' },
  { href: '/excel-management/employees', label: 'Master Data', cap: 'master' },
  { href: '/excel-management/sync', label: 'Auto Sync', cap: 'dashboard' },
  { href: '/excel-management/history', label: 'Import History', cap: 'dashboard' },
  { href: '/excel-management/export', label: 'Export', cap: 'export' },
  { href: '/excel-management/errors', label: 'Errors', cap: 'errors' },
  { href: '/excel-management/settings', label: 'Settings', cap: 'settings' },
  { href: '/excel-management/audit', label: 'Audit', cap: 'audit' },
];

const STATUS_PILL: Record<string, { label: string; cls: string }> = {
  ACTIVE: { label: 'Sync active', cls: 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:ring-emerald-800' },
  PAUSED: { label: 'Sync paused', cls: 'bg-amber-50 text-amber-700 ring-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:ring-amber-800' },
  DRAFT: { label: 'Awaiting confirmation', cls: 'bg-sky-50 text-sky-700 ring-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:ring-sky-800' },
  NOT_CONFIGURED: { label: 'Not configured', cls: 'bg-slate-100 text-slate-600 ring-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:ring-slate-700' },
};

export function ExcelShell({
  title,
  description,
  requires,
  actions,
  children,
}: {
  title: string;
  description?: string;
  /** The page is shown when the user has ANY of these capabilities. */
  requires: Capability[];
  actions?: ReactNode;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const live = useExcelSyncLive();
  const [me, setMe] = useState<ExcelMe | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const reloadMe = useCallback(async () => {
    try {
      const res = await api.get('/excel-sync/me');
      setMe(res.data);
      setLoadError(null);
    } catch (err: any) {
      setLoadError(errorTextSync(err, 'Could not load your Excel Management access.'));
    }
  }, []);

  useEffect(() => {
    void reloadMe();
  }, [reloadMe]);

  // Configuration status can change from another screen (confirm / pause).
  useEffect(() => {
    if (live.version) void reloadMe();
  }, [live.version, reloadMe]);

  const can = useCallback((cap: Capability) => Boolean(me?.capabilities.includes(cap)), [me]);
  const allowed = me ? requires.some((c) => can(c)) : false;
  const tabs = useMemo(() => TABS.filter((t) => can(t.cap)), [can]);
  const pill = STATUS_PILL[me?.configStatus || 'NOT_CONFIGURED'];

  return (
    <DashboardLayout>
      <ExcelContext.Provider value={{ me, can, reloadMe, live }}>
        <div className="mx-auto w-full max-w-[1500px] space-y-5 px-1 pb-10 sm:px-2">
          <header className="flex flex-col gap-4 rounded-2xl border border-slate-200 bg-white px-5 py-4 shadow-sm dark:border-slate-800 dark:bg-slate-900 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex items-center gap-4">
              <div className="hidden h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[#1346a1]/5 ring-1 ring-[#1346a1]/15 sm:flex">
                <Image src="/images/bsc_logo.png" alt="BSC Textiles" width={36} height={36} className="object-contain" />
              </div>
              <div className="min-w-0">
                <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#1346a1] dark:text-sky-300">Excel Management</p>
                <h1 className="truncate text-xl font-bold text-[#0b1c30] dark:text-slate-100">{title}</h1>
                {description && <p className="mt-0.5 text-sm text-slate-500 dark:text-slate-400">{description}</p>}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {me && (
                <span className={cn('inline-flex items-center rounded-full px-2.5 py-1 text-xs font-semibold ring-1', pill.cls)}>{pill.label}</span>
              )}
              <span
                title={live.connected ? 'Receiving live updates' : 'Live connection unavailable — refreshing every 30 seconds'}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ring-1',
                  live.connected
                    ? 'bg-emerald-50 text-emerald-700 ring-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:ring-emerald-800'
                    : 'bg-slate-100 text-slate-500 ring-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:ring-slate-700'
                )}
              >
                {live.connected ? <Wifi className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />}
                {live.connected ? 'Live' : 'Offline'}
              </span>
              {allowed && actions}
            </div>
          </header>

          {tabs.length > 1 && (
            <nav className="-mx-1 overflow-x-auto px-1" aria-label="Excel Management sections">
              <div className="flex min-w-max gap-1 rounded-xl border border-slate-200 bg-white p-1 dark:border-slate-800 dark:bg-slate-900">
                {tabs.map((t) => {
                  const active = t.href === '/excel-management' ? pathname === t.href : pathname?.startsWith(t.href);
                  return (
                    <Link
                      key={t.href}
                      href={t.href}
                      className={cn(
                        'rounded-lg px-3 py-1.5 text-sm font-medium transition-colors',
                        active
                          ? 'bg-[#1346a1] text-white shadow-sm'
                          : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                      )}
                    >
                      {t.label}
                    </Link>
                  );
                })}
              </div>
            </nav>
          )}

          {loadError ? (
            <Card className="p-8 text-center">
              <ShieldAlert className="mx-auto mb-3 h-8 w-8 text-red-500" />
              <p className="text-sm text-slate-600 dark:text-slate-300">{loadError}</p>
            </Card>
          ) : !me ? (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
                {Array.from({ length: 6 }).map((_, i) => (
                  <div key={i} className="h-24 animate-pulse rounded-xl bg-slate-200/70 dark:bg-slate-800" />
                ))}
              </div>
              <div className="h-72 animate-pulse rounded-xl bg-slate-200/70 dark:bg-slate-800" />
            </div>
          ) : !allowed ? (
            <Card className="p-8 text-center">
              <ShieldAlert className="mx-auto mb-3 h-8 w-8 text-amber-500" />
              <h2 className="text-base font-bold text-[#0b1c30] dark:text-slate-100">This section is not available for your role</h2>
              <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">
                Ask a Super Admin if you need access. Permissions for uploads, approvals and exports are set in Synchronisation Settings.
              </p>
            </Card>
          ) : (
            children
          )}
        </div>
      </ExcelContext.Provider>
    </DashboardLayout>
  );
}
