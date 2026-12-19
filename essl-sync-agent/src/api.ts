/**
 * HRMS API client. HTTPS only (plain HTTP only when the configuration
 * explicitly allows it for a LAN test server). The token goes in the
 * Authorization header and nowhere else.
 */
import { AGENT_VERSION } from './paths.js';

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code: string | null,
    /** Worth retrying later (network, 5xx, 429). */
    public readonly retryable: boolean,
    public readonly retryAfterMs: number | null = null
  ) {
    super(message);
  }
}

export class HrmsApi {
  constructor(private baseUrl: string, private token: string | null, private readonly allowInsecureHttp = false) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    if (/^http:\/\//i.test(this.baseUrl) && !allowInsecureHttp) {
      throw new Error('The HRMS API URL must use HTTPS.');
    }
  }

  setToken(token: string) {
    this.token = token;
  }

  async request<T = any>(method: 'GET' | 'POST', route: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${route}`, {
        method,
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': `BSC-HRMS-Biometric-Sync/${AGENT_VERSION}`,
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err: any) {
      const reason = err?.name === 'AbortError' ? `timed out after ${Math.round(timeoutMs / 1000)}s` : describeNetworkError(err);
      throw new ApiError(`HRMS API unreachable (${this.baseUrl}): ${reason}`, 0, 'NETWORK', true);
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.ok) {
      if (json === null && text) throw new ApiError(`HRMS API returned a non-JSON response for ${route} — is the URL correct?`, res.status, 'NOT_JSON', false);
      return json as T;
    }
    const message = json?.error || json?.message || `HTTP ${res.status}`;
    const retryAfter = Number(res.headers.get('retry-after'));
    const retryable = res.status >= 500 || res.status === 429 || res.status === 408;
    throw new ApiError(
      `${message} (HTTP ${res.status} on ${route})`,
      res.status,
      json?.code || null,
      retryable,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : null
    );
  }

  enroll(body: Record<string, unknown>) {
    return this.request<{ agentId: string; token: string; name: string; locationCode: string | null; syncIntervalSeconds: number }>(
      'POST',
      '/essl-agent/enroll',
      body
    );
  }

  status() {
    return this.request<{ agentId: string; name: string; locationCode: string; syncIntervalSeconds: number; paused: boolean; serverTime: string }>(
      'GET',
      '/essl-agent/status'
    );
  }

  heartbeat(body: Record<string, unknown>) {
    return this.request<HeartbeatResponse>('POST', '/essl-agent/heartbeat', body);
  }

  punches(batchId: string, records: unknown[]) {
    return this.request<PunchResponse>('POST', '/essl-agent/punches', { batchId, records }, 120_000);
  }

  runs(runs: unknown[]) {
    return this.request('POST', '/essl-agent/runs', { runs });
  }

  events(events: unknown[]) {
    return this.request('POST', '/essl-agent/events', { events });
  }

  employees(employees: unknown[]) {
    return this.request('POST', '/essl-agent/employees', { employees }, 300_000);
  }

  devices(devices: unknown[]) {
    return this.request('POST', '/essl-agent/devices', { devices }, 60_000);
  }

  schema(schema: unknown) {
    return this.request('POST', '/essl-agent/schema', { schema });
  }

  diagnostics(snapshot: unknown) {
    return this.request('POST', '/essl-agent/diagnostics', { snapshot }, 60_000);
  }

  ack(commandId: string, status: 'DONE' | 'FAILED', message: string) {
    return this.request('POST', `/essl-agent/commands/${encodeURIComponent(commandId)}/ack`, { status, message });
  }

  rotateToken() {
    return this.request<{ token: string }>('POST', '/essl-agent/token/rotate', {});
  }
}

export interface HeartbeatResponse {
  serverTime: string;
  agentId: string;
  name: string;
  locationCode: string | null;
  desired: { paused: boolean; syncIntervalSeconds: number };
  commands: Array<{ id: string; command: string; payload: any }>;
  rotateToken: boolean;
  latestVersion?: string | null;
}

export interface PunchResponse {
  batchId: string | null;
  results: Array<{ sourceKey: string; status: string; retryable: boolean; reason?: string }>;
  summary: { received: number; inserted: number; duplicates: number; unmapped: number; ambiguous: number; rejected: number; failed: number };
}

function describeNetworkError(err: any): string {
  const cause = err?.cause;
  const code = cause?.code || err?.code;
  if (code === 'ENOTFOUND') return 'host name not found (check the URL and DNS)';
  if (code === 'ECONNREFUSED') return 'connection refused';
  if (code === 'ECONNRESET') return 'connection reset';
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'connection timed out';
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(String(code || cause?.message || ''))) {
    return `TLS certificate problem: ${cause?.message || code}`;
  }
  return cause?.message || err?.message || String(err);
}
