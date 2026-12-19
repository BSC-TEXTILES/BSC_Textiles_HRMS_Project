/**
 * Mock of the HRMS /api/essl-agent endpoints with the server's contract:
 * per-record results, de-duplication by sourceKey (the real server also has
 * a DB unique key), Bearer auth, and switchable failure modes.
 */
import http from 'node:http';
import { AddressInfo } from 'node:net';

export type Mode = 'ok' | 'down' | 'reset' | 'unauthorized';

export class MockHrms {
  readonly stored = new Map<string, any>();
  mode: Mode = 'ok';
  /** Batches with more records than this get HTTP 413. */
  maxBatch = Infinity;
  /** userIds the server permanently rejects (like FUTURE_DATED). */
  rejectUsers = new Set<string>(['BAD']);
  token = 'bsa1.esa-0123456789abcdef.secret';
  latestVersion: string | null = '1.0.0';
  desiredPaused = false;
  commands: Array<{ id: string; command: string; payload: any }> = [];
  acks: Array<{ id: string; status: string; message: string }> = [];
  calls: Record<string, number> = {};
  failures = 0;
  duplicatesSeen = 0;
  heartbeats: any[] = [];
  events: any[] = [];
  runs: any[] = [];
  devicesPosted = 0;
  employeesPosted = 0;
  private server: http.Server | null = null;
  port = 0;

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}/api`;
  }

  async start(port = 0): Promise<void> {
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', resolve));
    this.port = (this.server!.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (!s) return;
    s.closeAllConnections?.();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const route = (req.url || '').replace(/^\/api/, '');
      const key = `${req.method} ${route.replace(/\/commands\/[^/]+\/ack/, '/commands/:id/ack')}`;
      this.calls[key] = (this.calls[key] || 0) + 1;
      const send = (status: number, json: any) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      if (this.mode === 'reset') {
        this.failures++;
        req.socket.destroy();
        return;
      }
      if (this.mode === 'down') {
        this.failures++;
        return send(503, { error: 'Service unavailable (simulated)' });
      }
      if (req.headers.authorization !== `Bearer ${this.token}` || this.mode === 'unauthorized') {
        return send(401, { error: 'Agent token not accepted', code: 'BAD_TOKEN' });
      }
      const data = body ? JSON.parse(body) : {};

      switch (key) {
        case 'POST /essl-agent/heartbeat': {
          this.heartbeats.push(data);
          const commands = this.commands;
          this.commands = [];
          return send(200, {
            serverTime: new Date().toISOString(),
            agentId: 'esa-0123456789abcdef',
            name: 'Test agent',
            locationCode: 'DAV',
            desired: { paused: this.desiredPaused, syncIntervalSeconds: 10 },
            commands,
            rotateToken: false,
            latestVersion: this.latestVersion,
          });
        }
        case 'POST /essl-agent/punches': {
          const records: any[] = data.records || [];
          if (records.length > this.maxBatch) return send(413, { error: 'Payload too large' });
          const summary = { inserted: 0, duplicates: 0, unmapped: 0, ambiguous: 0, rejected: 0, failed: 0 };
          const results = records.map((r) => {
            if (this.rejectUsers.has(r.userId)) {
              summary.rejected++;
              return { sourceKey: r.sourceKey, status: 'REJECTED', retryable: false, reason: 'FUTURE_DATED' };
            }
            if (this.stored.has(r.sourceKey)) {
              summary.duplicates++;
              this.duplicatesSeen++;
              return { sourceKey: r.sourceKey, status: 'DUPLICATE', retryable: false };
            }
            this.stored.set(r.sourceKey, r);
            summary.inserted++;
            return { sourceKey: r.sourceKey, status: 'INSERTED', retryable: false };
          });
          return send(200, { batchId: data.batchId, results, summary });
        }
        case 'POST /essl-agent/runs':
          this.runs.push(...(data.runs || []));
          return send(200, { ok: true });
        case 'POST /essl-agent/events':
          this.events.push(...(data.events || []));
          return send(200, { ok: true });
        case 'POST /essl-agent/devices':
          this.devicesPosted += (data.devices || []).length;
          return send(200, { ok: true });
        case 'POST /essl-agent/employees':
          this.employeesPosted += (data.employees || []).length;
          return send(200, { ok: true });
        case 'POST /essl-agent/commands/:id/ack':
          this.acks.push({ id: decodeURIComponent(route.split('/')[3]), status: data.status, message: data.message });
          return send(200, { ok: true });
        case 'POST /essl-agent/schema':
        case 'POST /essl-agent/diagnostics':
          return send(200, { ok: true });
        default:
          return send(404, { error: `No route ${key}` });
      }
    });
  }
}
