/**
 * eSSL Biometric Sync Agent API — called only by the Windows sync service.
 *
 *   POST /essl-agent/enroll               one-time code -> agent token (no auth; tightly rate limited)
 *   POST /essl-agent/heartbeat            health + checkpoint; returns desired state and pending commands
 *   POST /essl-agent/punches              attendance batch, idempotent per source transaction id
 *   POST /essl-agent/runs                 synchronisation run log entries
 *   POST /essl-agent/events               error / warning reports
 *   POST /essl-agent/employees            employee master read from the eSSL database
 *   POST /essl-agent/devices              terminal master read from the eSSL database
 *   POST /essl-agent/schema               discovered SQL Server table / column mapping
 *   POST /essl-agent/diagnostics          diagnostics snapshot
 *   POST /essl-agent/commands/:id/ack     command result
 *   POST /essl-agent/token/rotate         issue a replacement token (old one valid until the new one is used)
 *   GET  /essl-agent/status               the agent's own record, for "Test connection"
 *
 * Authentication is `Authorization: Bearer bsa1.<agentId>.<secret>`; only the
 * secret's SHA-256 is stored. No route here accepts a user session, and no
 * route returns another agent's data. In production plain HTTP is refused.
 */
import { Router, Request, Response, NextFunction } from 'express';
import { esslAgentRateLimit, esslEnrollRateLimit } from '../middleware/securityGuards.js';
import {
  AgentRow,
  HttpError,
  MAX_PUNCHES_PER_BATCH,
  acknowledgeCommand,
  authenticateAgent,
  enrollAgent,
  ingestAgentPunches,
  presentAgent,
  recordEvents,
  recordHeartbeat,
  recordRuns,
  rotateAgentToken,
  saveDiagnostics,
  saveSchema,
  saveSourceDevices,
  saveSourceEmployees,
} from '../services/esslAgent/esslAgentService.js';

type AgentRequest = Request & { agent?: AgentRow };

const router = Router();

function clientIp(req: Request): string | undefined {
  return (req.ip || req.socket?.remoteAddress || undefined) as string | undefined;
}

/** Credentials and attendance must not cross the internet in clear text. */
function requireHttps(req: Request, res: Response, next: NextFunction) {
  if (process.env.NODE_ENV !== 'production' || process.env.ESSL_AGENT_ALLOW_HTTP === 'true') return next();
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  if (req.secure || proto === 'https') return next();
  return res.status(426).json({ error: 'HTTPS is required for the eSSL sync agent API.', code: 'HTTPS_REQUIRED' });
}

function sendError(res: Response, err: any, fallback: string) {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  console.error(`[essl-agent] ${fallback}:`, err?.message || err);
  return res.status(500).json({ error: fallback, code: 'SERVER_ERROR' });
}

async function requireAgent(req: AgentRequest, res: Response, next: NextFunction) {
  try {
    const header = String(req.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) return res.status(401).json({ error: 'Agent token required.', code: 'NO_TOKEN' });
    const agent = await authenticateAgent(token);
    if (!agent) return res.status(401).json({ error: 'Agent token is not valid or the agent was revoked.', code: 'BAD_TOKEN' });
    req.agent = agent;
    return next();
  } catch (err) {
    return sendError(res, err, 'Agent authentication failed');
  }
}

function arrayField(body: any, key: string, max: number): any[] {
  const value = body?.[key];
  if (!Array.isArray(value)) throw new HttpError(400, `"${key}" must be an array.`);
  if (value.length > max) throw new HttpError(413, `"${key}" may contain at most ${max} items per request.`);
  return value;
}

router.use(requireHttps);

router.post('/enroll', esslEnrollRateLimit, async (req: Request, res: Response) => {
  try {
    const result = await enrollAgent(req.body || {}, clientIp(req));
    res.status(201).json(result);
  } catch (err) {
    sendError(res, err, 'Enrollment failed');
  }
});

router.use(esslAgentRateLimit, requireAgent);

router.get('/status', (req: AgentRequest, res: Response) => {
  const view = presentAgent(req.agent!);
  res.json({
    agentId: view.id,
    name: view.name,
    locationCode: view.locationCode,
    syncIntervalSeconds: view.syncIntervalSeconds,
    paused: view.paused,
    serverTime: new Date().toISOString(),
  });
});

router.post('/heartbeat', async (req: AgentRequest, res: Response) => {
  try {
    res.json(await recordHeartbeat(req.agent!, req.body || {}, clientIp(req)));
  } catch (err) {
    sendError(res, err, 'Heartbeat failed');
  }
});

router.post('/punches', async (req: AgentRequest, res: Response) => {
  try {
    const records = arrayField(req.body, 'records', MAX_PUNCHES_PER_BATCH);
    const batchId = req.body?.batchId ? String(req.body.batchId).slice(0, 64) : null;
    const result = await ingestAgentPunches(req.agent!, records, batchId);
    res.json({ batchId, ...result });
  } catch (err) {
    sendError(res, err, 'Attendance batch could not be processed');
  }
});

router.post('/runs', async (req: AgentRequest, res: Response) => {
  try {
    res.json({ saved: await recordRuns(req.agent!, arrayField(req.body, 'runs', 100)) });
  } catch (err) {
    sendError(res, err, 'Run log could not be saved');
  }
});

router.post('/events', async (req: AgentRequest, res: Response) => {
  try {
    res.json({ saved: await recordEvents(req.agent!.id, arrayField(req.body, 'events', 100)) });
  } catch (err) {
    sendError(res, err, 'Events could not be saved');
  }
});

router.post('/employees', async (req: AgentRequest, res: Response) => {
  try {
    res.json(await saveSourceEmployees(req.agent!, arrayField(req.body, 'employees', 5000)));
  } catch (err) {
    sendError(res, err, 'Employee master could not be saved');
  }
});

router.post('/devices', async (req: AgentRequest, res: Response) => {
  try {
    res.json({ saved: await saveSourceDevices(req.agent!, arrayField(req.body, 'devices', 500)) });
  } catch (err) {
    sendError(res, err, 'Device master could not be saved');
  }
});

router.post('/schema', async (req: AgentRequest, res: Response) => {
  try {
    await saveSchema(req.agent!, req.body?.schema ?? req.body);
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err, 'Schema could not be saved');
  }
});

router.post('/diagnostics', async (req: AgentRequest, res: Response) => {
  try {
    await saveDiagnostics(req.agent!, req.body?.snapshot ?? req.body);
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err, 'Diagnostics could not be saved');
  }
});

router.post('/commands/:id/ack', async (req: AgentRequest, res: Response) => {
  try {
    await acknowledgeCommand(req.agent!, String(req.params.id), req.body || {});
    res.json({ ok: true });
  } catch (err) {
    sendError(res, err, 'Command acknowledgement failed');
  }
});

router.post('/token/rotate', async (req: AgentRequest, res: Response) => {
  try {
    res.json(await rotateAgentToken(req.agent!));
  } catch (err) {
    sendError(res, err, 'Token rotation failed');
  }
});

export default router;
