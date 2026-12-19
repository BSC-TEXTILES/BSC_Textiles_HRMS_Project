import dns from 'node:dns';
try {
  dns.setDefaultResultOrder('ipv4first');
} catch { }


import dotenv from 'dotenv';
dotenv.config();
dotenv.config({ path: '../.env' });
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import { runStartupChecks } from './services/startupChecks.js';
import { assertSessionSchema } from './services/sessionSchema.js';
import { createServer, type Server as HttpServer } from 'http';
import { Server } from 'socket.io';
import { prisma, pool } from './db.js';
import { mysqlPool } from './nativeDb.js';
import { bootstrapDatabaseSchema, isMissingSchemaError, isOutdatedSchemaError, CORE_TABLES } from './services/schemaBootstrap.js';
import { readBiometricHealth } from './services/biometricService.js';
import { apiV1Router } from './api/v1/index.js';
import { docsRouter } from './api/docs/index.js';
import { securityHeaders } from './middleware/securityHeaders.js';
import { csrfProtection } from './middleware/csrfProtection.js';
import { globalRateLimit, admsRateLimit, ipRuleGuard, clientIpOf } from './middleware/securityGuards.js';
import { securityConfig, auditSecurityConfig, IS_PROD } from './config/security.js';
import { ensureActiveKey, signingKeyHealth } from './services/signingKeys.js';
import { redisHealth } from './services/redisStore.js';
import { cookieNames, ACCESS_COOKIE } from './services/authCookies.js';
import { verifyAccessToken } from './services/tokenService.js';
import { runRetentionPurge } from './services/privacy.js';
import { jwksHandler } from './routes/authSession.js';
import { timingMiddleware } from './middleware/timing.js';
import { errorHandler } from './middleware/errorHandler.js';
import { setupViews } from './scripts/setupViews.js';
import { setupCustodyAssets } from './scripts/setupCustodyAssets.js';
import { setupKycSchema } from './scripts/setupKycSchema.js';
import { seedDocumentReferenceConfig, seedDocumentDossierFixtures } from './scripts/setupEmployeeDocuments.js';
import { bootFixturesAllowed } from './config/bootFixtures.js';
import { setupFormerEmployees } from './scripts/setupFormerEmployees.js';
import { removeHubballiLocation } from './scripts/removeHubballiLocation.js';
import { setupOrganizationHubs } from './scripts/setupOrganizationHubs.js';
import { setupDesignationsSchema } from './scripts/setupDesignationsTable.js';
import { ensureEmployeeImportSchema } from './scripts/setupEmployeeImportSchema.js';
import { ensureExcelSyncSchema } from './scripts/setupExcelSyncSchema.js';
import { ensureEsslAgentSchema } from './scripts/setupEsslAgentSchema.js';
import { startExcelSyncWorker, stopExcelSyncWorker } from './services/excelSync/worker.js';
import { canJoinExcelSyncRoom } from './services/excelSync/socketAccess.js';
import { canJoinEsslIntegrationRoom } from './services/esslAgent/socketAccess.js';
import { setupPayrollSchema } from './scripts/setupPayrollSchema.js';
import { setupLateFines } from './scripts/setupLateFines.js';
import { setupRetailOperations } from './scripts/setupRetailOperations.js';
import { setupBreaks } from './scripts/setupBreaks.js';
import { setupAdvancedEmployeeFacePayroll } from './scripts/setupAdvancedEmployeeFacePayroll.js';
import { registerLocationRegistryRefresh } from './services/locationRegistry.js';
import { UserUploadService } from './services/userUploadService.js';
import { EmailNotificationService } from './services/emailNotificationService.js';
import { ensureRbacReady } from './services/rbacService.js';
import { ensureBaselineAccounts } from './services/baselineAccounts.js';
import { dbIsMysql, dbIsSqlite, dbIsPostgres } from './nativeDb.js';

const app = express();
const httpServer: HttpServer = (globalThis as any).__HRMS_HTTP_SERVER || createServer(app);

// Defense against GHSA-v775-f652-7rv6: catch unhandled upgrade socket errors like ECONNRESET
httpServer.on('upgrade', (_req, socket) => {
  socket.on('error', () => { });
});

// 0. Strict CORS: an explicit allowlist, credentials only for listed origins.
//    The previous handler accepted any localhost/192.168 origin and everything
//    outside production, which is precisely what a credentialed cross-origin
//    request needs to be able to read.
const allowedOrigins = new Set(securityConfig.transport.corsAllowlist);

// `next dev` is reachable as both localhost:3000 and 127.0.0.1:3000 and they are
// different origins to a browser. Only the configured one is in the allowlist,
// so the other used to be refused — correctly, but noisily (see below). Adding
// the loopback twin in development keeps a developer on 127.0.0.1 from seeing
// phantom failures; production is unaffected.
if (!IS_PROD) {
  for (const entry of [...allowedOrigins]) {
    const twin = entry.replace(/^http:\/\/localhost:/, 'http://127.0.0.1:');
    if (twin !== entry) allowedOrigins.add(twin);
  }
}

const corsOriginHandler = (
  origin: string | undefined,
  callback: (err: Error | null, allow?: boolean) => void
) => {
  if (!origin) {
    // Non-browser clients (curl, service-to-service, the device connector) send
    // no Origin; the browser is the only party that enforces CORS anyway.
    return callback(null, true);
  }
  if (allowedOrigins.has(origin)) return callback(null, true);
  // Refuse by omitting the CORS headers (`allow: false`) rather than by throwing.
  // The security outcome is identical — the browser cannot read the response —
  // but throwing turned every rejected cross-origin probe into an
  // "UnhandledError" 500, which floods the error log and the security event
  // feed with what is really a routine, expected rejection.
  return callback(null, false);
};

// Behind Nginx/CDN the socket address is the proxy. `trust proxy` is set from
// TRUST_PROXY_HOPS so req.ip resolves to the real client without letting an
// arbitrary caller forge X-Forwarded-For to dodge a rate limit.
app.set('trust proxy', securityConfig.transport.trustProxyHops);

import { setSocketIO, socketIO } from './socket.js';

const io = new Server(httpServer, {
  cors: {
    origin: corsOriginHandler,
    credentials: true,
  },
});
setSocketIO(io);

export { prisma, socketIO, app, httpServer };
export default app;

// 1. High-resolution timing, latency metrics, and request correlation IDs
app.use(timingMiddleware);

// 2. Basic security headers via helmet
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

// 3. Comprehensive enterprise security headers (CSP, HSTS, X-Content-Type-Options, etc.)
app.use(securityHeaders);

app.use(cors({
  origin: corsOriginHandler,
  credentials: true,
}));

app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
  compression()(req, res, next);
});
const morganLogger = process.env.NODE_ENV === 'production' ? morgan('combined') : morgan('dev');
app.use((req: express.Request, res: express.Response, next: express.NextFunction) => {
  morganLogger(req, res, next);
});
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser());

// Resolves the real client IP once, from trusted proxy hops only, so every
// guard and log line below agrees on who is calling.
app.use((req: express.Request, _res: express.Response, next: express.NextFunction) => {
  (req as any).clientIp = clientIpOf(req as any);
  next();
});

// 4. CSRF protection on mutating cookie requests
app.use(csrfProtection);

// 5. IP allow/deny list, then the global sliding-window limiter (Redis-backed,
//    so the limit holds across processes instead of resetting on every restart).
app.use('/api/', ipRuleGuard, globalRateLimit);
app.use('/iclock', ipRuleGuard, admsRateLimit);

// Public key set for token verification by other services. Also served at
// /api/.well-known/jwks.json for clients that only speak the API prefix.
app.get('/.well-known/jwks.json', jwksHandler);
app.get('/api/.well-known/jwks.json', jwksHandler);

app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.get('/api/health', async (req, res) => {
  let biometric: any = { ok: false, reason: 'unavailable' };
  let store: any = { driver: 'unavailable' };
  try {
    [biometric, store] = await Promise.all([
      readBiometricHealth().catch((e) => ({ ok: false, reason: e?.message || 'error' })),
      redisHealth().catch((e) => ({ driver: 'error', reason: e?.message || 'error' })),
    ]);
  } catch {
    // Fallback already handled
  }
  res.json({
    status: biometric.ok ? 'ok' : 'degraded',
    timestamp: new Date().toISOString(),
    security: {
      passwordHashing: 'argon2id+pepper',
      tokenSigning: `${securityConfig.tokens.algorithm} (kid ${signingKeyHealth().kid ?? 'uninitialised'})`,
      sharedStore: store.driver,
      mfa: 'available',
      sessionTracking: 'active',
      auditIntegrity: 'active',
      rateLimitPerSecond: securityConfig.rateLimit.globalPerSecond,
      lockout: `${securityConfig.login.maxAttempts} attempts / ${securityConfig.login.lockoutSeconds}s`,
      configWarnings: auditSecurityConfig(),
    },
    biometric,
  });
});

app.get('/api/health/email', async (req, res) => {
  try {
    const emailHealth = await EmailNotificationService.verifyConnection();
    const statusCode = emailHealth.status === 'healthy' ? 200 : 503;
    res.status(statusCode).json({
      status: emailHealth.status,
      timestamp: new Date().toISOString(),
      email: emailHealth,
    });
  } catch (err: any) {
    res.status(500).json({
      status: 'error',
      timestamp: new Date().toISOString(),
      email: {
        status: 'degraded',
        configured: false,
        transport: 'error',
        message: 'Internal email health check failure',
      },
    });
  }
});

// Deep readiness probe for Kubernetes / load balancers
app.get(['/ready', '/api/ready'], async (req, res) => {
  try {
    await assertSessionSchema((sql) => pool.query(sql));
    res.json({
      status: 'ready',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      database: 'connected',
      memory: process.memoryUsage(),
    });
  } catch (err: any) {
    res.status(503).json({
      status: 'unready',
      timestamp: new Date().toISOString(),
      database: 'error',
      message: 'Database connection or required session schema is unavailable.',
    });
  }
});

import admsRouter from './routes/adms.js';
import path from 'node:path';

// Interactive OpenAPI 3.0 Documentation & Swagger Explorer
app.use('/api/docs', docsRouter);

// Hardware eSSL / ZKTeco ADMS Cloud Push Protocol listener.
// ATTPHOTO pushes carry a base64 snapshot per line, so the text body limit has
// to cover a full-size face image rather than the Express default of 100 kb.
app.use('/iclock', express.text({ type: '*/*', limit: '12mb' }), admsRouter);

// Device-pushed attendance snapshots. Mounted narrowly (attendance subtree
// only) so this cannot become a way to reach other tenants' uploaded documents.
app.use(
  '/uploads/attendance',
  express.static(path.resolve(process.env.UPLOAD_DIR || './uploads', 'attendance'), {
    index: false,
    dotfiles: 'deny',
    fallthrough: true,
    maxAge: '1h',
  })
);

// Domain & Security Routes (v1 API + backwards-compatible /api alias)
app.use('/api/v1', apiV1Router);
app.use('/api', apiV1Router);

// Centralized Enterprise Error Handler
app.use(errorHandler);

/**
 * Every socket connection is authenticated before it can join a room.
 *
 * Without this, `auth.userId` was whatever the client chose to send, so any
 * connection could subscribe to `user:<someone-else>` and receive that
 * person's notifications. The identity is now taken from a verified access
 * token — presented either as the HttpOnly session cookie or as a bearer
 * token by the mobile client — and never from the handshake payload.
 */
io.use(async (socket, next) => {
  try {
    const auth = socket.handshake.auth || {};
    const bearer = typeof auth.token === 'string' && auth.token ? auth.token : null;
    const cookieHeader = socket.handshake.headers?.cookie as string | undefined;
    let token = bearer;
    if (!token && cookieHeader) {
      const names = cookieNames();
      for (const part of cookieHeader.split(';')) {
        const [key, ...rest] = part.trim().split('=');
        if (key === names.access || key === ACCESS_COOKIE) {
          token = decodeURIComponent(rest.join('='));
          break;
        }
      }
    }
    if (!token) {
      return next(new Error('Authentication required'));
    }
    const claims = await verifyAccessToken(token);
    socket.data.userId = claims.sub;
    socket.data.sessionId = claims.sid ?? null;
    return next();
  } catch (error: any) {
    return next(new Error('Invalid or expired session'));
  }
});

io.on('connection', (socket) => {
  // Set by the handshake middleware from the verified token, never from the
  // client's own claim.
  const userId = socket.data.userId;
  if (userId) {
    socket.join(`user:${userId}`);
  }

  socket.on('join-location', (locationId: string) => {
    socket.join(`location:${locationId}`);
  });

  // Organization Management module rooms (live hierarchy updates)
  socket.on('join:organization', () => {
    socket.join('organization');
  });
  socket.on('join:location', (locationId: string) => {
    if (typeof locationId === 'string' && locationId) {
      socket.join(`location:${locationId}`);
    }
  });

  // Excel Management live progress: membership is decided server-side from the user's role.
  // eSSL Biometric Integration live updates: role checked server-side.
  socket.on('join:essl-integration', async () => {
    try {
      if (userId && (await canJoinEsslIntegrationRoom(userId))) socket.join('essl-integration');
    } catch {
      /* not joined */
    }
  });

  socket.on('join:excel-sync', async () => {
    try {
      if (userId && (await canJoinExcelSyncRoom(userId))) socket.join('excel-sync');
    } catch {
      /* not joined */
    }
  });

  socket.on('join-stream', (streamId: string) => {
    socket.join(`stream:${streamId}`);
  });

  socket.on('disconnect', () => { });
});

import { shardManager } from './core/sharding/index.js';
import { startHiringOutboxWorker, stopHiringOutboxWorker } from './services/hiring/hiringOutbox.js';
import { EsslSqlServerService } from './services/esslSqlServerService.js';

const PORT = Number(process.env.BACKEND_PORT) || (process.env.PORT && process.env.PORT !== '3000' ? Number(process.env.PORT) : 4000);

if (!process.env.VERCEL) {
  httpServer.on('error', (err: any) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`[Backend API] Port ${PORT} is already hosted by an active instance. Exiting gracefully.`);
      process.exit(0);
    } else {
      console.error('[Backend API] HTTP server fatal error:', err);
    }
  });

  const initializeServices = () => {
    const address = httpServer.address();
    const listeningPort = address && typeof address === 'object' ? address.port : PORT;
    console.log(`[Backend API] HTTP listener active on port ${listeningPort}`);
    console.log(`📡 WebSocket server ready`);

    const fixtureDecision = bootFixturesAllowed();
    const schemaOnly = !fixtureDecision.allowed;
    console.log(`[bootFixtures] ${fixtureDecision.allowed ? 'ENABLED' : 'DISABLED'} — ${fixtureDecision.reason}`);

    // Schema migrations run during deployment; startup verifies the baseline
    // before applying module-specific schema/reference initialization.
    // Keep this pipeline sequential to avoid connection bursts and races.
    (async () => {
      // Skip MySQL-specific tasks when using SQLite for local development
      const isSqliteDev = dbIsSqlite;

      const tasks: Array<{ name: string; run: () => Promise<any> }> = [
        // Shard registry only for MySQL/Postgres multi-tenant setups
        ...(isSqliteDev ? [] : [{ name: 'shardRegistry', run: () => shardManager.initialize() }]),
        // setupViews uses MySQL-specific SHOW TABLES - skip for SQLite
        ...(isSqliteDev ? [] : [{ name: 'setupViews', run: () => setupViews() }]),
        // setupOrganizationHubs uses MySQL-specific ON DUPLICATE KEY UPDATE - skip for SQLite (seed data already loaded)
        ...(isSqliteDev ? [] : [{ name: 'setupOrganizationHubs', run: () => setupOrganizationHubs() }]),
        // MySQL-specific schema setup scripts - skip for SQLite
        ...(isSqliteDev ? [] : [{ name: 'setupDesignationsSchema', run: () => setupDesignationsSchema() }]),
        ...(isSqliteDev ? [] : [{ name: 'setupKycSchema', run: () => setupKycSchema() }]),
        ...(isSqliteDev ? [] : [{ name: 'ensureEmployeeImportSchema', run: () => ensureEmployeeImportSchema() }]),
        // Excel Management: additive schema for MySQL and SQLite alike.
        { name: 'ensureExcelSyncSchema', run: () => ensureExcelSyncSchema() },
        // eSSL Windows sync service tables: additive, MySQL and SQLite alike.
        { name: 'ensureEsslAgentSchema', run: () => ensureEsslAgentSchema() },
        ...(isSqliteDev ? [] : [{ name: 'setupPayrollSchema', run: () => setupPayrollSchema() }]),
        ...(isSqliteDev ? [] : [{ name: 'setupLateFines', run: () => setupLateFines({ schemaOnly }) }]),
        ...(isSqliteDev ? [] : [{ name: 'setupRetailOperations', run: () => setupRetailOperations({ schemaOnly }) }]),
        ...(isSqliteDev ? [] : [{ name: 'setupBreaks', run: () => setupBreaks({ schemaOnly }) }]),
        ...(isSqliteDev ? [] : [{ name: 'setupCustodyAssets', run: () => setupCustodyAssets({ schemaOnly }) }]),
        ...(isSqliteDev ? [] : [{ name: 'setupAdvancedEmployeeFacePayroll', run: () => setupAdvancedEmployeeFacePayroll({ schemaOnly }) }]),
        ...(isSqliteDev ? [] : [{ name: 'setupFormerEmployees', run: () => setupFormerEmployees({ schemaOnly }) }]),
        { name: 'removeHubballiLocation', run: () => removeHubballiLocation() },
        ...(isSqliteDev ? [] : [{ name: 'seedDocumentReferenceConfig', run: () => seedDocumentReferenceConfig() }]),
        ...(isSqliteDev ? [] : (schemaOnly ? [] : [{ name: 'seedDocumentDossierFixtures', run: () => seedDocumentDossierFixtures() }])),
        { name: 'ensureRbacReady', run: () => ensureRbacReady() },
        { name: 'baselineAccounts', run: () => ensureBaselineAccounts() },
        { name: 'locationRegistry', run: () => registerLocationRegistryRefresh() },
        // signingKeys uses MySQL-specific syntax and schema - skip for SQLite (dev key seeded)
        ...(isSqliteDev ? [] : [{ name: 'signingKeys', run: () => ensureActiveKey().then((key) => console.log(`🔑 Signing key active: ${key.kid} (${key.algorithm})`)) }]),
        { name: 'userUploadService', run: () => UserUploadService.syncAllUserFolders() },
      ];

      const checkCoreTables = async () => {
        await pool.query('SELECT 1');
        for (const table of CORE_TABLES) {
          await pool.query(`SELECT 1 FROM \`${table}\` LIMIT 0`);
        }
        // Core tables can exist while later migrations (session/token tables,
        // user.tokenVersion) are still pending — login needs those too.
        await assertSessionSchema((sql) => pool.query(sql));
      };
      const failed = await runStartupChecks(async () => {
        try {
          await checkCoreTables();
        } catch (err: any) {
          // A freshly created hosting database has no tables; install the schema
          // instead of waiting for someone to run db:schema/db:migrate by hand.
          if (!isOutdatedSchemaError(err) || !mysqlPool || process.env.DB_AUTO_MIGRATE === 'false') throw err;
          console.log(`[schema] Required schema incomplete (${err?.code}: ${err?.sqlMessage || err?.message}); applying pending schema/migrations...`);
          const outcome = await bootstrapDatabaseSchema(() => mysqlPool.getConnection()).catch((installErr: any) => {
            console.error(`[schema] Automatic schema install failed: ${installErr?.message || installErr?.code || installErr}`);
            throw installErr;
          });
          if (outcome.status === 'skipped') {
            console.warn(`[schema] Automatic schema install skipped: ${outcome.reason}.`);
            throw err;
          }
          console.log(`[schema] Schema installed (${outcome.applied} migration(s) applied, ${outcome.skipped} already recorded).`);
          await checkCoreTables();
        }
      }, tasks);
      // A registry failure must not start a worker against an unusable control pool.
      // For SQLite dev, shardRegistry is not in the task list, but we also disable hiring outbox worker for SQLite
      const shardRegistryFailed = failed.includes('shardRegistry');
      if (!shardRegistryFailed && !dbIsSqlite) {
        if (process.env.HIRING_OUTBOX_DISABLED !== 'true') startHiringOutboxWorker();
        EsslSqlServerService.startAutoSyncWorker();
      } else if (dbIsSqlite) {
        console.log('[startup] Hiring outbox worker disabled for SQLite development mode.');
      } else {
        console.warn('[startup] Hiring outbox was not started. Check DATABASE_URL_HQ (or DATABASE_URL when HQ is unset).');
      }
      if (!failed.includes('ensureExcelSyncSchema') && process.env.EXCEL_SYNC_WORKER_DISABLED !== 'true') {
        startExcelSyncWorker().catch((err) => console.warn('[startup] Excel sync worker not started:', err?.message));
      }
      if (failed.length) {
        console.warn('[startup] Initialization incomplete: ' + failed.join(', '));
      } else {
        console.log('[startup] Schema/reference initialization tasks completed.');
      }
    })().catch((err: any) => {
      const code = err?.code || 'DATABASE_UNAVAILABLE';
      const nextStep = isMissingSchemaError(err)
        ? 'Run npm run db:schema and npm run db:migrate against the configured database.'
        : 'Verify DATABASE_URL credentials and grants.';
      console.error(`[startup] Database preflight failed (${code}). Database initialization and hiring outbox were not started. ${nextStep}`);
    });

    for (const warning of auditSecurityConfig()) console.warn(`[security posture] ${warning}`);

    // Retention purge: an in-process scheduler is enough for a single node; the
    // Docker Compose setup runs it from the worker so it happens once.
    const purge = setInterval(
      () => {
        runRetentionPurge()
          .then((results) => {
            const purged = results.filter((r) => r.deleted > 0);
            if (purged.length) console.log('[retention] purged', purged.map((p) => `${p.name}=${p.deleted}`).join(' '));
          })
          .catch((err) => console.warn('[retention] purge failed:', err?.message || err));
      },
      Math.max(securityConfig.privacy.purgeIntervalHours, 1) * 3600_000
    );
    if (typeof purge.unref === 'function') purge.unref();
  };
  if ((globalThis as any).__HRMS_HTTP_SERVER) initializeServices();
  else httpServer.listen(PORT, '0.0.0.0', initializeServices);

  let isShuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`[Backend API] Received ${signal}. Closing HTTP listener and shutting down cleanly...`);

    // 1. Release listening socket immediately so port is freed
    await new Promise<void>((resolve) => {
      httpServer.close((err) => {
        if (err) console.warn('[Backend API] Error closing HTTP server:', err.message);
        resolve();
      });
    });

    // 2. Shut down background workers & shard manager
    try {
      stopHiringOutboxWorker();
      stopExcelSyncWorker();
      EsslSqlServerService.stopAutoSyncWorker();
    } catch { }
    try {
      await shardManager.shutdown();
    } catch (err: any) {
      console.warn('[Backend API] ShardManager shutdown warning:', err?.message || err);
    }

    try {
      if (typeof prisma.$disconnect === 'function') {
        await prisma.$disconnect();
      }
    } catch (err: any) {
      console.warn('[Backend API] Database disconnect warning:', err?.message || err);
    }

    console.log('[Backend API] Clean exit complete.');
    process.exit(0);
  };

  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
}

// Universal module export for Vercel Serverless / Express framework
if (typeof module !== 'undefined' && module.exports) {
  module.exports = Object.assign(app, {
    default: app,
    app,
    httpServer,
    prisma,
    socketIO,
  });
}
