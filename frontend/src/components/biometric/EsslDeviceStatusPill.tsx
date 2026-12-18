'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import Link from 'next/link';
import api from '@/lib/api';
import { useSocket } from '@/context/SocketContext';
import { Cpu, RefreshCw, Wifi, WifiOff, ChevronDown } from 'lucide-react';

interface DeviceSnapshot {
  deviceId: string;
  serialNumber: string;
  name: string;
  locationCode: string;
  connected: boolean;
  status?: string;
  lastHeartbeatAt?: string | null;
  lastSyncAt?: string | null;
  failureCode?: string | null;
}

export function EsslDeviceStatusPill() {
  const { socket } = useSocket();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [denied, setDenied] = useState(false);
  const [devices, setDevices] = useState<DeviceSnapshot[]>([]);
  const [connectedCount, setConnectedCount] = useState(0);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const fetchStatus = useCallback(async () => {
    try {
      setLoading(true);
      const res = await api.get('/devices/status');
      const list: DeviceSnapshot[] = res.data?.devices || [];
      setDevices(list);
      setConnectedCount(Number(res.data?.connected ?? list.filter((d) => d.connected).length));
      setCheckedAt(res.data?.checkedAt || new Date().toISOString());
      setDenied(false);
    } catch (err: any) {
      if (err?.response?.status === 401 || err?.response?.status === 403) {
        setDenied(true);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchStatus();
    const timer = setInterval(fetchStatus, 15_000);
    return () => clearInterval(timer);
  }, [fetchStatus]);

  useEffect(() => {
    if (!socket) return;
    const onPulse = () => fetchStatus();
    socket.on('biometric:punch', onPulse);
    socket.on('essl:sync', onPulse);
    socket.on('device:status', onPulse);
    return () => {
      socket.off('biometric:punch', onPulse);
      socket.off('essl:sync', onPulse);
      socket.off('device:status', onPulse);
    };
  }, [socket, fetchStatus]);

  useEffect(() => {
    const onClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onClickOutside);
    return () => document.removeEventListener('mousedown', onClickOutside);
  }, []);

  if (denied) return null;

  const total = devices.length;
  const isAnyLive = connectedCount > 0;

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        title="ESSL Biometric Device Live Status"
        className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border transition cursor-pointer ${
          total === 0
            ? 'bg-white/10 text-sky-100 border-white/15 hover:bg-white/15'
            : isAnyLive
              ? 'bg-emerald-500/20 text-emerald-100 border-emerald-400/40 hover:bg-emerald-500/30'
              : 'bg-rose-500/20 text-rose-100 border-rose-400/40 hover:bg-rose-500/30'
        }`}
      >
        <span
          className={`w-2 h-2 rounded-full ${
            total === 0
              ? 'bg-slate-300'
              : isAnyLive
                ? 'bg-emerald-400 animate-pulse'
                : 'bg-rose-400'
          }`}
        />
        <Cpu className="w-3.5 h-3.5 hidden sm:inline" />
        <span className="hidden sm:inline">eSSL:</span>
        <span>
          {total === 0 ? 'No Devices' : isAnyLive ? `Live (${connectedCount}/${total})` : `Offline (0/${total})`}
        </span>
        <ChevronDown className="w-3 h-3 opacity-80" />
      </button>

      {open && (
        <div className="absolute right-0 mt-2 w-80 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 rounded-xl shadow-2xl border border-slate-200 dark:border-slate-800 z-50 overflow-hidden">
          <div className="px-4 py-3 bg-slate-50 dark:bg-slate-800/70 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
            <div>
              <div className="text-xs font-bold">ESSL Device Live Status</div>
              <div className="text-[10px] text-slate-500">
                {checkedAt
                  ? `Checked ${new Date(checkedAt).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour12: true })}`
                  : 'Checking...'}
              </div>
            </div>
            <button
              type="button"
              onClick={fetchStatus}
              className="p-1.5 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-700 cursor-pointer"
              title="Refresh Device Status"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
            {devices.length === 0 ? (
              <div className="p-4 text-center text-xs text-slate-400">
                No ESSL biometric terminals registered yet.
              </div>
            ) : (
              devices.map((d) => (
                <div key={d.deviceId || d.serialNumber} className="px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <div className="font-semibold truncate">{d.name}</div>
                    <div className="text-[10px] text-slate-500 truncate">
                      {d.locationCode} • SN: {d.serialNumber}
                    </div>
                  </div>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${
                      d.connected
                        ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300'
                        : 'bg-rose-100 text-rose-700 dark:bg-rose-950/60 dark:text-rose-300'
                    }`}
                  >
                    {d.connected ? <Wifi className="w-3 h-3" /> : <WifiOff className="w-3 h-3" />}
                    {d.connected ? 'LIVE' : 'OFFLINE'}
                  </span>
                </div>
              ))
            )}
          </div>

          <div className="p-2.5 bg-slate-50 dark:bg-slate-800/50 border-t border-slate-200 dark:border-slate-800 flex items-center gap-2">
            <Link
              href="/attendance/essl-biometric?tab=devices"
              onClick={() => setOpen(false)}
              className="flex-1 text-center py-1.5 rounded-lg bg-[#092b69] text-white text-[11px] font-semibold"
            >
              ESSL Hub
            </Link>
            <Link
              href="/attendance/devices"
              onClick={() => setOpen(false)}
              className="flex-1 text-center py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-semibold"
            >
              Device Manager
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}
