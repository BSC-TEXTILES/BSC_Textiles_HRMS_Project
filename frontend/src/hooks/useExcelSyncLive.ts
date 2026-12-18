'use client';

/**
 * Live Excel synchronisation events over the app's shared Socket.IO
 * connection. The server only admits a socket to the `excel-sync` room after
 * checking the user's role, so joining is a request, not a grant.
 *
 * `version` increments whenever something changed server-side (a job moved,
 * photos were synced, a setting was saved), so screens can refetch without
 * polling. `jobs` keeps the latest progress event per job.
 */
import { useEffect, useRef, useState } from 'react';
import { useSocket } from '@/context/SocketContext';
import { clearApiCache } from '@/lib/api';
import type { JobEvent } from '@/lib/excelSync';

export function useExcelSyncLive() {
  const { socket } = useSocket();
  const [connected, setConnected] = useState<boolean>(Boolean(socket?.connected));
  const [version, setVersion] = useState(0);
  const [jobs, setJobs] = useState<Record<string, JobEvent>>({});
  const bump = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!socket) {
      setConnected(false);
      return;
    }
    const join = () => {
      setConnected(true);
      socket.emit('join:excel-sync');
    };
    const onDisconnect = () => setConnected(false);
    // Coalesce bursts (one event per chunk) into one refetch per 600 ms.
    const changed = () => {
      if (bump.current) return;
      bump.current = setTimeout(() => {
        bump.current = null;
        clearApiCache();
        setVersion((v) => v + 1);
      }, 600);
    };
    const onJob = (e: JobEvent) => {
      setJobs((prev) => ({ ...prev, [e.jobRef]: e }));
      changed();
    };

    if (socket.connected) join();
    socket.on('connect', join);
    socket.on('disconnect', onDisconnect);
    socket.on('excel-sync:job', onJob);
    socket.on('excel-sync:stats', changed);
    return () => {
      socket.off('connect', join);
      socket.off('disconnect', onDisconnect);
      socket.off('excel-sync:job', onJob);
      socket.off('excel-sync:stats', changed);
      if (bump.current) clearTimeout(bump.current);
      bump.current = null;
    };
  }, [socket]);

  // Fallback only while the realtime connection is down: refresh every 30 s.
  useEffect(() => {
    if (connected) return;
    const t = setInterval(() => {
      clearApiCache();
      setVersion((v) => v + 1);
    }, 30_000);
    return () => clearInterval(t);
  }, [connected]);

  return { connected, version, jobs };
}
