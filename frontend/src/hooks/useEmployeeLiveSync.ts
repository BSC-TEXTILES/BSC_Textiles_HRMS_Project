'use client';

import { useEffect, useRef } from 'react';
import { useSocket } from '@/context/SocketContext';

/**
 * Subscribe to real-time employee master & photo updates over Socket.IO.
 * Debounces rapid bursts (e.g. bulk Excel or photo sync) into a single refresh.
 */
export function useEmployeeLiveSync(onRefresh: () => void, employeeId?: string): void {
  const { socket } = useSocket();
  const cbRef = useRef(onRefresh);
  cbRef.current = onRefresh;

  useEffect(() => {
    if (!socket) return;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const trigger = (payload?: any) => {
      if (employeeId && payload?.id && String(payload.id) !== String(employeeId)) {
        return;
      }
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        cbRef.current();
      }, 250);
    };

    const onBulkSync = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        cbRef.current();
      }, 250);
    };

    socket.on('employee:created', trigger);
    socket.on('employee:updated', trigger);
    socket.on('employee:deleted', trigger);
    socket.on('face:enrolled', trigger);
    socket.on('employees:synced', onBulkSync);

    return () => {
      if (timer) clearTimeout(timer);
      socket.off('employee:created', trigger);
      socket.off('employee:updated', trigger);
      socket.off('employee:deleted', trigger);
      socket.off('face:enrolled', trigger);
      socket.off('employees:synced', onBulkSync);
    };
  }, [socket, employeeId]);
}
