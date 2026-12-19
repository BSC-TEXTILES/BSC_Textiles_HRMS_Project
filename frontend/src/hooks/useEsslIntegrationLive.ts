'use client';

/**
 * Live eSSL sync-service events over the shared Socket.IO connection. The
 * server admits a socket to the `essl-integration` room only after checking
 * the user's role. `version` increments when a service reports (heartbeat,
 * new punches, command result), so screens refetch without polling; while
 * the socket is down the hook falls back to a 30-second refresh.
 */
import { useEffect, useRef, useState } from 'react';
import { useSocket } from '@/context/SocketContext';
import { clearApiCache } from '@/lib/api';

export interface EsslAgentEvent {
  agentId: string;
  kind: string;
  at: string;
  [key: string]: unknown;
}

export function useEsslIntegrationLive() {
  const { socket } = useSocket();
  const [connected, setConnected] = useState<boolean>(Boolean(socket?.connected));
  const [version, setVersion] = useState(0);
  const [lastEvent, setLastEvent] = useState<EsslAgentEvent | null>(null);
  const bump = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!socket) {
      setConnected(false);
      return;
    }
    const join = () => {
      setConnected(true);
      socket.emit('join:essl-integration');
    };
    const onDisconnect = () => setConnected(false);
    // Heartbeats from several services arrive in bursts: one refetch per second at most.
    const changed = () => {
      if (bump.current) return;
      bump.current = setTimeout(() => {
        bump.current = null;
        clearApiCache();
        setVersion((v) => v + 1);
      }, 1000);
    };
    const onUpdate = (e: EsslAgentEvent) => {
      setLastEvent(e);
      changed();
    };

    if (socket.connected) join();
    socket.on('connect', join);
    socket.on('disconnect', onDisconnect);
    socket.on('essl-agent:update', onUpdate);
    socket.on('essl:sync', changed);
    return () => {
      socket.off('connect', join);
      socket.off('disconnect', onDisconnect);
      socket.off('essl-agent:update', onUpdate);
      socket.off('essl:sync', changed);
      if (bump.current) clearTimeout(bump.current);
      bump.current = null;
    };
  }, [socket]);

  useEffect(() => {
    if (connected) return;
    const t = setInterval(() => {
      clearApiCache();
      setVersion((v) => v + 1);
    }, 30_000);
    return () => clearInterval(t);
  }, [connected]);

  return { connected, version, lastEvent };
}
