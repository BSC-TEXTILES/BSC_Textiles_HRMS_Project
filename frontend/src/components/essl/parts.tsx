'use client';

/** Pieces shared by the eSSL Biometric Integration pages. */
import { useCallback, useEffect, useRef, useState } from 'react';
import api from '@/lib/api';
import { Pill } from '@/components/excel/parts';
import { useEssl } from '@/components/essl/EsslShell';
import { CONNECTION_LABEL, SERVICE_STATE_LABEL, errorText, type SyncAgent } from '@/lib/esslIntegration';

export { EmptyState, Pagination, Panel, Pill, StatCard, TableSkeleton, inputCls, labelCls, tableWrap, td, th } from '@/components/excel/parts';

/**
 * GET an /essl-integration (or other) endpoint, refetching when the params
 * change and whenever a sync service reports (live version bump).
 */
export function useEsslData<T>(path: string | null, params: Record<string, unknown> = {}) {
  const { live } = useEssl();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const key = JSON.stringify(params);
  const seq = useRef(0);

  const load = useCallback(async () => {
    if (!path) return;
    const mine = ++seq.current;
    try {
      const res = await api.get(path, { params: JSON.parse(key) });
      if (mine !== seq.current) return;
      setData(res.data);
      setError(null);
    } catch (err: any) {
      if (mine !== seq.current) return;
      setError(errorText(err, 'Could not load data.'));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [path, key]);

  useEffect(() => {
    setLoading(true);
    void load();
  }, [load]);

  useEffect(() => {
    if (live.version) void load();
  }, [live.version, load]);

  return { data, error, loading, reload: load };
}

export function formatIstTime(val: unknown): string {
  if (!val) return '—';
  const d = new Date(String(val));
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
}

export function EmployeeAvatar({ photoUrl, name, size = 36 }: { photoUrl?: string | null; name?: string | null; size?: number }) {
  const [failed, setFailed] = useState(false);
  const initials = String(name || '?')
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('');
  const style = { width: size, height: size };
  if (!photoUrl || failed) {
    return (
      <div style={style} className="flex shrink-0 items-center justify-center rounded-full bg-[#1346a1]/10 text-xs font-bold text-[#1346a1] ring-1 ring-[#1346a1]/15 dark:bg-sky-500/10 dark:text-sky-300">
        {initials || '?'}
      </div>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={photoUrl} alt={name || 'Employee'} style={style} onError={() => setFailed(true)} className="shrink-0 rounded-full bg-slate-100 object-cover ring-1 ring-slate-200 dark:ring-slate-700" />
  );
}

export function ConnectionPill({ agent }: { agent: Pick<SyncAgent, 'connection' | 'paused' | 'serviceState'> }) {
  const c = CONNECTION_LABEL[agent.connection];
  if (agent.connection === 'ONLINE' && agent.paused) return <Pill tone="warning">Paused</Pill>;
  if (agent.connection === 'ONLINE' && (agent.serviceState === 'DEGRADED' || agent.serviceState === 'ERROR')) {
    return <Pill tone={agent.serviceState === 'ERROR' ? 'danger' : 'warning'}>{SERVICE_STATE_LABEL[agent.serviceState]}</Pill>;
  }
  return (
    <Pill tone={c.tone}>
      {agent.connection === 'ONLINE' && <span className="mr-1 h-1.5 w-1.5 animate-pulse rounded-full bg-current" />}
      {c.label}
    </Pill>
  );
}

export function SqlPill({ agent }: { agent: Pick<SyncAgent, 'connection' | 'sql'> }) {
  if (agent.connection !== 'ONLINE') return <Pill tone="gray">Unknown</Pill>;
  if (agent.sql.status === 'CONNECTED') return <Pill tone="success">Connected</Pill>;
  if (agent.sql.status === 'DISCONNECTED') return <Pill tone="danger">Disconnected</Pill>;
  return <Pill tone="gray">Unknown</Pill>;
}

export function ErrorBanner({ message }: { message: string | null | undefined }) {
  if (!message) return null;
  return (
    <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
      {message}
    </div>
  );
}
