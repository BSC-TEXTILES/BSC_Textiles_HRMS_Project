'use client';

/**
 * Frame shared by the eSSL Biometric Integration pages: title, live state,
 * section tabs filtered by role, optional location filter, and an access
 * gate. The API re-checks the role and location scope on every request.
 */
import Link from 'next/link';
import Image from 'next/image';
import { usePathname } from 'next/navigation';
import { useSession } from 'next-auth/react';
import { createContext, ReactNode, useContext, useMemo, useState } from 'react';
import { ShieldAlert, Wifi, WifiOff } from 'lucide-react';
import { DashboardLayout } from '@/components/layout/DashboardLayout';
import { Card } from '@/components/ui/Card';
import { cn } from '@/lib/utils';
import { useEsslIntegrationLive, type EsslAgentEvent } from '@/hooks/useEsslIntegrationLive';
import { ESSL_LOCATIONS, esslCapabilities, type EsslCapability } from '@/lib/esslIntegration';

interface EsslContextValue {
  role: string;
  can: (cap: EsslCapability) => boolean;
  /** Location filter chosen in the header ('' = all the user may see). */
  location: string;
  live: { connected: boolean; version: number; lastEvent: EsslAgentEvent | null };
}

const EsslContext = createContext<EsslContextValue | null>(null);

export function useEssl(): EsslContextValue {
  const ctx = useContext(EsslContext);
  if (!ctx) throw new Error('useEssl must be used inside <EsslShell>');
  return ctx;
}

const TABS: Array<{ href: string; label: string; cap: EsslCapability }> = [
  { href: '/essl-integration', label: 'Dashboard', cap: 'view' },
  { href: '/essl-integration/configuration', label: 'Configuration', cap: 'view' },
  { href: '/essl-integration/live-attendance', label: 'Live Attendance', cap: 'view' },
  { href: '/essl-integration/employee-mapping', label: 'Employee Mapping', cap: 'map' },
  { href: '/essl-integration/sync-logs', label: 'Sync Logs', cap: 'view' },
  { href: '/essl-integration/service', label: 'Service', cap: 'view' },
  { href: '/essl-integration/installer', label: 'Installer', cap: 'view' },
];

/** Roles that may look at every location (the API pins everyone else to their own). */
const ALL_LOCATION_ROLES = new Set(['SUPER_ADMIN', 'ADMIN', 'HR_AUDITOR', 'HR_MANAGER', 'HR']);

export function EsslShell({
  title,
  description,
  requires = 'view',
  actions,
  locationFilter = false,
  children,
}: {
  title: string;
  description?: string;
  requires?: EsslCapability;
  actions?: ReactNode;
  /** Show the BEL / DAV / SHI selector for roles that may see all locations. */
  locationFilter?: boolean;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const { data: session, status } = useSession();
  const role = String((session?.user as any)?.role || '');
  const caps = useMemo(() => esslCapabilities(role), [role]);
  const can = (c: EsslCapability) => caps.has(c);
  const live = useEsslIntegrationLive();
  const [location, setLocation] = useState('');
  const tabs = TABS.filter((t) => caps.has(t.cap));
  const allowed = caps.has(requires);
  const showLocation = locationFilter && ALL_LOCATION_ROLES.has(role);

  return (
    <DashboardLayout>
      <EsslContext.Provider value={{ role, can, location, live }}>
        <div className="mx-auto w-full max-w-[1500px] space-y-5 px-1 pb-10 sm:px-2">
          <header className="flex flex-col gap-4 rounded-2xl border border-slate-200 bg-white px-5 py-4 shadow-sm dark:border-slate-800 dark:bg-slate-900 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex items-center gap-4">
              <div className="hidden h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-[#1346a1]/5 ring-1 ring-[#1346a1]/15 sm:flex">
                <Image src="/images/bsc_logo.png" alt="BSC Textiles" width={36} height={36} className="object-contain" />
              </div>
              <div className="min-w-0">
                <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#1346a1] dark:text-sky-300">eSSL Biometric Integration</p>
                <h1 className="truncate text-xl font-bold text-[#0b1c30] dark:text-slate-100">{title}</h1>
                {description && <p className="mt-0.5 text-sm text-slate-500 dark:text-slate-400">{description}</p>}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {showLocation && (
                <div className="flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs font-semibold dark:border-slate-700 dark:bg-slate-800" role="group" aria-label="Location">
                  {[{ code: '', name: 'All locations' }, ...ESSL_LOCATIONS].map((l) => (
                    <button
                      key={l.code || 'all'}
                      type="button"
                      onClick={() => setLocation(l.code)}
                      title={l.name}
                      className={cn(
                        'rounded-md px-2.5 py-1 transition-colors',
                        location === l.code ? 'bg-white text-[#1346a1] shadow-sm dark:bg-slate-900 dark:text-sky-300' : 'text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-100'
                      )}
                    >
                      {l.code || 'All'}
                    </button>
                  ))}
                </div>
              )}
              <span
                title={live.connected ? 'Receiving live updates from the sync services' : 'Live connection unavailable — refreshing every 30 seconds'}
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
            <nav className="-mx-1 overflow-x-auto px-1" aria-label="eSSL Biometric Integration sections">
              <div className="flex min-w-max gap-1 rounded-xl border border-slate-200 bg-white p-1 dark:border-slate-800 dark:bg-slate-900">
                {tabs.map((t) => {
                  const active = t.href === '/essl-integration' ? pathname === t.href : pathname?.startsWith(t.href);
                  return (
                    <Link
                      key={t.href}
                      href={t.href}
                      className={cn(
                        'rounded-lg px-3 py-1.5 text-sm font-medium transition-colors',
                        active ? 'bg-[#1346a1] text-white shadow-sm' : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                      )}
                    >
                      {t.label}
                    </Link>
                  );
                })}
              </div>
            </nav>
          )}

          {status === 'loading' ? (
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
              <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">Ask a Super Admin if you need access to the eSSL biometric integration.</p>
            </Card>
          ) : (
            children
          )}
        </div>
      </EsslContext.Provider>
    </DashboardLayout>
  );
}
