'use client';

import Link from 'next/link';
import { AlertTriangle, CheckCircle2, Clock, Cpu, Database, Fingerprint, Inbox, RefreshCcw, Server, UserX } from 'lucide-react';
import { EsslShell, useEssl } from '@/components/essl/EsslShell';
import {
  ConnectionPill,
  EmptyState,
  ErrorBanner,
  Panel,
  Pill,
  SqlPill,
  StatCard,
  TableSkeleton,
  tableWrap,
  td,
  th,
  useEsslData,
} from '@/components/essl/parts';
import { Button } from '@/components/ui/Button';
import { RUN_STATUS_TONE, fmtDateTime, fmtNumber, fmtRelative, locationName, type Overview } from '@/lib/esslIntegration';

function DashboardBody() {
  const { location, can } = useEssl();
  const { data, error, loading } = useEsslData<Overview>('/essl-integration/overview', location ? { locationCode: location } : {});
  const o = data;
  const busy = loading && !o;

  if (o && o.agents.total === 0) {
    return (
      <Panel>
        <EmptyState
          icon={Server}
          title="No sync service registered yet"
          hint="Attendance from the eSSL SQL Server reaches the HRMS through the BSC HRMS Biometric Sync service installed on the computer next to the SQL Server. Register it once, install it with the enrollment code, and punches start flowing automatically."
          action={
            can('manage') ? (
              <Link href="/essl-integration/service">
                <Button size="sm">Register sync service</Button>
              </Link>
            ) : (
              <p className="text-xs text-slate-500">Ask a Super Admin or Admin to register the service.</p>
            )
          }
        />
      </Panel>
    );
  }

  return (
    <div className="space-y-5">
      <ErrorBanner message={error} />

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <StatCard
          label="Sync services"
          value={o ? `${o.agents.online} / ${o.agents.installed}` : null}
          hint={o ? (o.agents.offline ? `${o.agents.offline} offline` : o.agents.notInstalled ? `${o.agents.notInstalled} awaiting installation` : 'All reporting') : undefined}
          icon={Server}
          tone={o && o.agents.offline ? 'red' : 'blue'}
          loading={busy}
        />
        <StatCard
          label="SQL Server"
          value={o ? (o.sql.disconnected ? 'Disconnected' : o.sql.connected ? 'Connected' : 'Unknown') : null}
          hint={o ? `${o.sql.connected} connected · ${o.sql.disconnected} down` : undefined}
          icon={Database}
          tone={o && o.sql.disconnected ? 'red' : o && o.sql.connected ? 'green' : 'slate'}
          loading={busy}
        />
        <StatCard label="Last successful sync" value={o ? fmtRelative(o.lastSuccessAt) : null} hint={o?.lastSuccessAt ? fmtDateTime(o.lastSuccessAt) : 'Nothing uploaded yet'} icon={CheckCircle2} tone="green" loading={busy} />
        <StatCard label="Punches today" value={o?.totals.today ?? null} hint="Received from the sync services since midnight (IST)" icon={Fingerprint} tone="sky" loading={busy} />
        <StatCard label="Total synchronised" value={o?.totals.synchronized ?? null} hint={o ? `${fmtNumber(o.totals.inserted)} new · ${fmtNumber(o.totals.duplicates)} duplicates skipped` : undefined} icon={RefreshCcw} loading={busy} />
        <StatCard label="Waiting to upload" value={o?.pending ?? null} hint="In the services' local queues" icon={Clock} tone={o && o.pending > 5000 ? 'amber' : 'slate'} loading={busy} />
        <StatCard label="Failed records" value={o?.failedRecords ?? null} hint={o ? `${o.failedRuns24h} failed sync run(s) in 24 h` : undefined} icon={AlertTriangle} tone={o && o.failedRecords ? 'red' : 'slate'} loading={busy} />
        <StatCard label="Active terminals" value={o ? `${o.devices.active} / ${o.devices.total}` : null} hint="Reported by eTimeTrackLite in the last 15 min" icon={Cpu} tone="violet" loading={busy} />
        <StatCard label="Unmapped IDs" value={o ? o.unmappedEmployees : null} hint={o ? `${fmtNumber(o.heldPunchIds)} id(s) with held punches` : undefined} icon={UserX} tone={o && (o.unmappedEmployees || o.heldPunchIds) ? 'amber' : 'slate'} loading={busy} />
        <StatCard label="Paused services" value={o?.agents.paused ?? null} hint="Paused from Service Management" icon={Inbox} tone={o && o.agents.paused ? 'amber' : 'slate'} loading={busy} />
      </div>

      <div className="grid gap-5 xl:grid-cols-[1fr_1.4fr]">
        <Panel title="Locations" subtitle="One sync service per location reads that location's eSSL SQL Server.">
          {busy ? (
            <TableSkeleton rows={3} cols={4} />
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-slate-800">
              {o?.locations.map((l) => {
                const ok = l.agents > 0 && l.online === l.agents && l.sqlConnected === l.online;
                return (
                  <div key={l.code} className="flex items-center justify-between gap-3 py-3">
                    <div className="flex items-center gap-3">
                      <span className="flex h-9 w-12 items-center justify-center rounded-lg bg-[#1346a1]/8 text-xs font-bold text-[#1346a1] dark:bg-sky-500/10 dark:text-sky-300">{l.code}</span>
                      <div>
                        <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">{locationName(l.code)}</p>
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          {l.agents ? `${l.online}/${l.agents} service online · ${l.devices} terminal(s)` : 'No sync service'} · last sync {fmtRelative(l.lastSuccessAt)}
                        </p>
                      </div>
                    </div>
                    {l.agents === 0 ? <Pill tone="gray">Not set up</Pill> : ok ? <Pill tone="success">Healthy</Pill> : <Pill tone="danger">Attention</Pill>}
                  </div>
                );
              })}
            </div>
          )}
        </Panel>

        <Panel
          title="Sync services"
          actions={
            <Link href="/essl-integration/service" className="text-xs font-semibold text-[#1346a1] hover:underline dark:text-sky-300">
              Manage
            </Link>
          }
          bodyClassName="p-0"
        >
          {busy ? (
            <div className="p-4">
              <TableSkeleton rows={3} cols={5} />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full">
                <thead>
                  <tr className="border-b border-slate-100 dark:border-slate-800">
                    <th className={th}>Service</th>
                    <th className={th}>Status</th>
                    <th className={th}>SQL Server</th>
                    <th className={th}>Last heartbeat</th>
                    <th className={th}>Queue</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {o?.services.map((a) => (
                    <tr key={a.id}>
                      <td className={td}>
                        <p className="font-semibold">{a.name}</p>
                        <p className="text-xs text-slate-500">
                          {a.locationCode} · {a.hostname || 'not installed'} {a.agentVersion ? `· v${a.agentVersion}` : ''}
                        </p>
                      </td>
                      <td className={td}>
                        <ConnectionPill agent={a} />
                      </td>
                      <td className={td}>
                        <SqlPill agent={a} />
                      </td>
                      <td className={td + ' whitespace-nowrap text-xs'}>{fmtRelative(a.lastHeartbeatAt)}</td>
                      <td className={td + ' tabular-nums'}>{fmtNumber(a.queueDepth)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>
      </div>

      <Panel
        title="Recent synchronisation"
        subtitle="Cycles that read or uploaded attendance, or failed."
        actions={
          <Link href="/essl-integration/sync-logs" className="text-xs font-semibold text-[#1346a1] hover:underline dark:text-sky-300">
            All logs
          </Link>
        }
      >
        {busy ? (
          <TableSkeleton rows={5} cols={7} />
        ) : !o?.recentRuns.length ? (
          <EmptyState title="No synchronisation yet" hint="Runs appear here as soon as an installed service reads or uploads attendance." />
        ) : (
          <div className={tableWrap}>
            <table className="min-w-full">
              <thead className="bg-slate-50 dark:bg-slate-800/60">
                <tr>
                  <th className={th}>Started</th>
                  <th className={th}>Service</th>
                  <th className={th}>Read</th>
                  <th className={th}>New</th>
                  <th className={th}>Duplicates</th>
                  <th className={th}>Unmapped</th>
                  <th className={th}>Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {o.recentRuns.map((r) => (
                  <tr key={r.id}>
                    <td className={td + ' whitespace-nowrap text-xs'}>{fmtDateTime(r.startedAt)}</td>
                    <td className={td + ' text-xs'}>
                      {r.agentName} <span className="text-slate-400">({r.locationCode})</span>
                    </td>
                    <td className={td + ' tabular-nums'}>{fmtNumber(r.fetched)}</td>
                    <td className={td + ' tabular-nums'}>{fmtNumber(r.inserted)}</td>
                    <td className={td + ' tabular-nums'}>{fmtNumber(r.duplicates)}</td>
                    <td className={td + ' tabular-nums'}>{fmtNumber(r.unmapped)}</td>
                    <td className={td}>
                      <Pill tone={RUN_STATUS_TONE[r.status]}>{r.status}</Pill>
                      {r.errorMessage && <p className="mt-1 max-w-xs truncate text-xs text-red-600 dark:text-red-400" title={r.errorMessage}>{r.errorMessage}</p>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}

export default function EsslDashboardPage() {
  return (
    <EsslShell title="Device Dashboard" description="Health of the eSSL SQL Server synchronisation across all locations." locationFilter>
      <DashboardBody />
    </EsslShell>
  );
}
