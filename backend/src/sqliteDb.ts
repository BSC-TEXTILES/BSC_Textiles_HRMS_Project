/**
 * BSC Textiles HRMS — Standalone SQLite Local Database Engine
 * Designed for 100% Offline Single-Computer Operation on Windows 10/11.
 * Provides drop-in compatibility with mysql2/promise `pool.query(sql, params)`.
 */

type DatabaseType = any;
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

let BetterSqlite3: any = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  BetterSqlite3 = require('better-sqlite3');
} catch {
  // better-sqlite3 native addon unavailable in serverless / Lambda environment
}

export interface SqliteQueryResult<T = any> {
  rows: T[];
  insertId?: number | bigint;
  affectedRows?: number;
}

class SqliteEngine {
  private db: DatabaseType | null = null;
  private dbPath: string = '';
  private dataDir: string = '';

  constructor() {
    // Lazy: do not initialize in constructor to avoid cold-start serverless crashes
  }

  public getDataDirectory(): string {
    return this.dataDir;
  }

  public getDatabasePath(): string {
    return this.dbPath;
  }

  public getRawDb(): DatabaseType {
    if (!this.db) this.initDatabase();
    return this.db!;
  }

  private initDatabase() {
    if (this.db) return;
    if (!BetterSqlite3) {
      console.warn('[SQLite Engine] better-sqlite3 native driver not available in this environment.');
      return;
    }

    try {
      if (process.env.SQLITE_PATH) {
        this.dbPath = path.resolve(process.env.SQLITE_PATH);
        this.dataDir = path.dirname(this.dbPath);
      } else if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) {
        this.dataDir = '/tmp/BSCTextiles/data';
        this.dbPath = path.join(this.dataDir, 'bsc_textiles.db');
      } else {
        const baseAppData =
          process.env.APPDATA ||
          (process.platform === 'win32'
            ? path.join(os.homedir(), 'AppData', 'Roaming')
            : path.join(os.homedir(), '.bsc_textiles'));

        this.dataDir = path.join(baseAppData, 'BSCTextiles', 'data');
        this.dbPath = path.join(this.dataDir, 'bsc_textiles.db');
      }

      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
    } catch (fsErr: any) {
      console.warn('[SQLite Engine] Could not create local directory, falling back to /tmp:', fsErr.message);
      this.dataDir = '/tmp';
      this.dbPath = '/tmp/bsc_textiles.db';
    }

    const isNewDb = !fs.existsSync(this.dbPath) || fs.statSync(this.dbPath).size === 0;

    console.log(`[SQLite Engine] Connecting to local database: ${this.dbPath}`);
    try {
      this.db = new BetterSqlite3(this.dbPath, {
        verbose: process.env.DEBUG_SQL ? console.log : undefined,
      });
    } catch (dbErr: any) {
      console.error('[SQLite Engine] Initialization error:', dbErr.message);
      return;
    }

    // 2. Set performance and integrity pragmas
    if (this.db) {
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('foreign_keys = ON');
      this.db.pragma('synchronous = NORMAL');
      this.db.pragma('temp_store = MEMORY');
    }

    // 3. Auto-initialize schema & master seed if newly created
    if (isNewDb) {
      this.bootstrapSchemaAndSeed();
    }
    // Verify schema integrity & apply incremental SQLite columns/tables
    this.ensureTablesExist();
  }

  private bootstrapSchemaAndSeed() {
    console.log('[SQLite Engine] Initializing database schema from schema.sql...');
    const schemaCandidates = [
      path.resolve(__dirname, '../../database/sqlite/schema.sql'),
      path.resolve(process.cwd(), 'database/sqlite/schema.sql'),
      path.resolve(process.cwd(), '../database/sqlite/schema.sql'),
    ];

    let schemaContent = '';
    for (const p of schemaCandidates) {
      if (fs.existsSync(p)) {
        schemaContent = fs.readFileSync(p, 'utf8');
        break;
      }
    }

    if (schemaContent) {
      this.db!.exec(schemaContent);
      console.log('[SQLite Engine] Schema created successfully.');
    } else {
      console.warn('[SQLite Engine] Warning: schema.sql not found at standard locations.');
    }

    console.log('[SQLite Engine] Seeding master and showroom records from seed.sql...');
    const seedCandidates = [
      path.resolve(__dirname, '../../database/sqlite/seed.sql'),
      path.resolve(process.cwd(), 'database/sqlite/seed.sql'),
      path.resolve(process.cwd(), '../database/sqlite/seed.sql'),
    ];

    let seedContent = '';
    for (const p of seedCandidates) {
      if (fs.existsSync(p)) {
        seedContent = fs.readFileSync(p, 'utf8');
        break;
      }
    }

    if (seedContent) {
      this.db!.exec(seedContent);
      console.log('[SQLite Engine] Master data seeded successfully.');
    }
  }

  private ensureTablesExist() {
    try {
      const check = this.db!.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='employee'").get();
      if (!check) {
        console.log('[SQLite Engine] Tables missing in existing DB. Bootstrapping...');
        this.bootstrapSchemaAndSeed();
      }
      // Ensure incremental security columns on `user`
      const userCols = (this.db!.prepare('PRAGMA table_info("user")').all() as Array<{ name: string }>).map((c) => c.name);
      const missingUserCols: Array<[string, string]> = [
        ['lockedUntil', 'TEXT'],
        ['failedLoginAttempts', 'INTEGER NOT NULL DEFAULT 0'],
        ['consecutiveLockouts', 'INTEGER NOT NULL DEFAULT 0'],
        ['lastFailedLoginAt', 'TEXT'],
        ['mustChangePassword', 'INTEGER NOT NULL DEFAULT 0'],
        ['passwordExpiresAt', 'TEXT'],
        ['accessStatus', "TEXT NOT NULL DEFAULT 'ACTIVE'"],
        ['status', "TEXT NOT NULL DEFAULT 'ACTIVE'"],
      ];
      for (const [col, def] of missingUserCols) {
        if (!userCols.includes(col)) {
          this.db!.exec(`ALTER TABLE "user" ADD COLUMN "${col}" ${def}`);
        }
      }
      // Ensure `employee` has `firstName` and `lastName` columns for search parity
      const empCols = (this.db!.prepare('PRAGMA table_info("employee")').all() as Array<{ name: string }>).map((c) => c.name);
      if (empCols.length > 0) {
        if (!empCols.includes('firstName')) this.db!.exec(`ALTER TABLE "employee" ADD COLUMN "firstName" TEXT`);
        if (!empCols.includes('lastName')) this.db!.exec(`ALTER TABLE "employee" ADD COLUMN "lastName" TEXT`);
        if (!empCols.includes('reportingManager')) this.db!.exec(`ALTER TABLE "employee" ADD COLUMN "reportingManager" TEXT`);
      }
      // Ensure `jwt_signing_key` has modern schema (status, activatedAt, publicKeyPem, privateKeyPem)
      const jwtCols = (this.db!.prepare('PRAGMA table_info("jwt_signing_key")').all() as Array<{ name: string }>).map((c) => c.name);
      if (jwtCols.length > 0 && jwtCols.includes('privateKey')) {
        this.db!.exec(`
          CREATE TABLE IF NOT EXISTS jwt_signing_key_new (
            kid TEXT PRIMARY KEY,
            algorithm TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active',
            activatedAt TEXT,
            privateKeyPem TEXT NOT NULL,
            publicKeyPem TEXT NOT NULL,
            isActive INTEGER NOT NULL DEFAULT 1,
            expiresAt TEXT,
            createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
          );
          INSERT OR IGNORE INTO jwt_signing_key_new (kid, algorithm, status, activatedAt, privateKeyPem, publicKeyPem, isActive, expiresAt, createdAt)
          SELECT kid, algorithm, 'active', createdAt, COALESCE(privateKeyPem, privateKey, ''), COALESCE(publicKeyPem, publicKey, ''), isActive, expiresAt, createdAt
          FROM jwt_signing_key;
          DROP TABLE jwt_signing_key;
          ALTER TABLE jwt_signing_key_new RENAME TO jwt_signing_key;
        `);
      }
      // Ensure `faceprofile`, `employeebreak`, `faceverification`, `observation`, `sellingpoint`, `employeesellingpoint` tables exist
      this.db!.exec(`
        CREATE TABLE IF NOT EXISTS faceprofile (
          id TEXT PRIMARY KEY,
          employeeId TEXT NOT NULL,
          descriptor TEXT,
          photoUrl TEXT,
          qualityScore REAL,
          livenessScore REAL,
          isActive INTEGER NOT NULL DEFAULT 1,
          enrolledAt TEXT,
          status TEXT DEFAULT 'ACTIVE',
          createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
          updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        CREATE TABLE IF NOT EXISTS employeebreak (
          id TEXT PRIMARY KEY,
          employeeId TEXT NOT NULL,
          breakDate TEXT,
          startTime TEXT,
          endTime TEXT,
          durationSeconds INTEGER DEFAULT 0,
          status TEXT DEFAULT 'COMPLETED',
          createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        CREATE TABLE IF NOT EXISTS faceverification (
          id TEXT PRIMARY KEY,
          employeeId TEXT NOT NULL,
          verifiedAt TEXT,
          confidence REAL,
          status TEXT DEFAULT 'VERIFIED',
          createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        CREATE TABLE IF NOT EXISTS observation (
          id TEXT PRIMARY KEY,
          employeeId TEXT NOT NULL,
          notes TEXT,
          createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        CREATE TABLE IF NOT EXISTS biometric_devices (
          id TEXT PRIMARY KEY,
          serialNumber TEXT UNIQUE NOT NULL,
          name TEXT NOT NULL,
          model TEXT,
          firmwareVersion TEXT,
          ipAddress TEXT,
          port INTEGER DEFAULT 4370,
          commKey INTEGER DEFAULT 0,
          timezone TEXT DEFAULT 'Asia/Kolkata',
          locationId TEXT,
          locationCode TEXT,
          floorId TEXT,
          sectionId TEXT,
          status TEXT DEFAULT 'DISCONNECTED',
          protocol TEXT DEFAULT 'TCP_SDK',
          isActive INTEGER NOT NULL DEFAULT 1,
          pollIntervalMs INTEGER DEFAULT 5000,
          heartbeatTimeoutSeconds INTEGER DEFAULT 15,
          realtimeEnabled INTEGER DEFAULT 1,
          photoPushEnabled INTEGER DEFAULT 0,
          lastConnectionAt TEXT,
          lastHeartbeatAt TEXT,
          lastSeenAt TEXT,
          lastSyncAt TEXT,
          consecutiveFailures INTEGER DEFAULT 0,
          nextRetryAt TEXT,
          createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
          updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        CREATE TABLE IF NOT EXISTS biometric_raw_punches (
          id TEXT PRIMARY KEY,
          deviceId TEXT,
          serialNumber TEXT,
          enrollmentNumber TEXT,
          punchTime TEXT,
          punchTimeUtc TEXT,
          punchType TEXT,
          verifyMode INTEGER,
          rawVerifyType INTEGER,
          syncStatus TEXT DEFAULT 'PROCESSED',
          isProcessed INTEGER NOT NULL DEFAULT 1,
          attendanceId TEXT,
          receivedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        CREATE TABLE IF NOT EXISTS biometric_employee_mappings (
          id TEXT PRIMARY KEY,
          employeeId TEXT NOT NULL,
          enrollmentNumber TEXT NOT NULL,
          showroomCode TEXT,
          serialNumber TEXT,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          mappingSource TEXT,
          createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
          updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        CREATE TABLE IF NOT EXISTS employee_weekly_off_config (
          id TEXT PRIMARY KEY,
          employeeId TEXT UNIQUE NOT NULL,
          primaryDay TEXT,
          offType TEXT DEFAULT 'FIXED',
          createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
        CREATE TABLE IF NOT EXISTS sellingpoint (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          code TEXT,
          locationId TEXT,
          sectionId TEXT,
          status INTEGER NOT NULL DEFAULT 1,
          createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
      `);
      const fpCols = (this.db!.prepare('PRAGMA table_info("faceprofile")').all() as Array<{ name: string }>).map((c) => c.name);
      if (fpCols.length > 0) {
        if (!fpCols.includes('isActive')) this.db!.exec(`ALTER TABLE "faceprofile" ADD COLUMN "isActive" INTEGER NOT NULL DEFAULT 1`);
        if (!fpCols.includes('enrolledAt')) this.db!.exec(`ALTER TABLE "faceprofile" ADD COLUMN "enrolledAt" TEXT`);
      }
      const bdCols = (this.db!.prepare('PRAGMA table_info("biometric_devices")').all() as Array<{ name: string }>).map((c) => c.name);
      if (bdCols.length > 0 && !bdCols.includes('lastSeenAt')) {
        this.db!.exec(`ALTER TABLE "biometric_devices" ADD COLUMN "lastSeenAt" TEXT`);
      }
      const brpCols = (this.db!.prepare('PRAGMA table_info("biometric_raw_punches")').all() as Array<{ name: string }>).map((c) => c.name);
      if (brpCols.length > 0) {
        if (!brpCols.includes('isProcessed')) this.db!.exec(`ALTER TABLE "biometric_raw_punches" ADD COLUMN "isProcessed" INTEGER NOT NULL DEFAULT 1`);
        if (!brpCols.includes('mappingStatus')) this.db!.exec(`ALTER TABLE "biometric_raw_punches" ADD COLUMN "mappingStatus" TEXT DEFAULT 'MAPPED'`);
        if (!brpCols.includes('source')) this.db!.exec(`ALTER TABLE "biometric_raw_punches" ADD COLUMN "source" TEXT DEFAULT 'ADMS_PUSH'`);
      }
      const attCols = (this.db!.prepare('PRAGMA table_info("attendance")').all() as Array<{ name: string }>).map((c) => c.name);
      if (attCols.length > 0) {
        const missingAttCols: Array<[string, string]> = [
          ['actualLogin', 'TEXT'],
          ['actualLogout', 'TEXT'],
          ['scheduledLogin', 'TEXT'],
          ['scheduledLogout', 'TEXT'],
          ['lateLoginSeconds', 'INTEGER NOT NULL DEFAULT 0'],
          ['earlyLogoutSeconds', 'INTEGER NOT NULL DEFAULT 0'],
          ['overtimeSeconds', 'INTEGER NOT NULL DEFAULT 0'],
          ['totalWorkingSeconds', 'INTEGER NOT NULL DEFAULT 0'],
          ['effectiveWorkingSeconds', 'INTEGER NOT NULL DEFAULT 0'],
          ['shiftId', 'TEXT'],
        ];
        for (const [col, def] of missingAttCols) {
          if (!attCols.includes(col)) this.db!.exec(`ALTER TABLE "attendance" ADD COLUMN "${col}" ${def}`);
        }
      }
      // Ensure `employeesellingpoint` table exists for employee directory joins
      this.db!.exec(`
        CREATE TABLE IF NOT EXISTS employeesellingpoint (
          id TEXT PRIMARY KEY,
          employeeId TEXT NOT NULL,
          sellingPointId TEXT NOT NULL,
          isPrimary INTEGER NOT NULL DEFAULT 0,
          assignedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
      `);
      // Ensure `revoked_token` and `notification` tables exist
      this.db!.exec(`
        CREATE TABLE IF NOT EXISTS revoked_token (
          id TEXT PRIMARY KEY,
          jti TEXT UNIQUE NOT NULL,
          userId TEXT,
          reason TEXT,
          expiresAt TEXT,
          revokedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
      `);
      this.db!.exec(`
        CREATE TABLE IF NOT EXISTS notification (
          id TEXT PRIMARY KEY,
          userId TEXT NOT NULL,
          title TEXT NOT NULL,
          message TEXT,
          type TEXT DEFAULT 'INFO',
          entityType TEXT,
          entityId TEXT,
          isRead INTEGER NOT NULL DEFAULT 0,
          createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
      `);
      // Ensure `ip_rules` table exists
      this.db!.exec(`
        CREATE TABLE IF NOT EXISTS ip_rules (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          ipAddress TEXT,
          cidr TEXT,
          label TEXT,
          reason TEXT,
          source TEXT DEFAULT 'manual',
          enabled INTEGER NOT NULL DEFAULT 1,
          hits INTEGER NOT NULL DEFAULT 0,
          expiresAt TEXT,
          createdById TEXT,
          createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
      `);
      // Ensure `login_attempt` table exists
      this.db!.exec(`
        CREATE TABLE IF NOT EXISTS login_attempt (
          id TEXT PRIMARY KEY,
          email TEXT NOT NULL,
          ipAddress TEXT,
          userAgent TEXT,
          success INTEGER NOT NULL DEFAULT 0,
          failureReason TEXT,
          userId TEXT,
          locationId TEXT,
          deviceFingerprint TEXT,
          createdAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
          updatedAt TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
        );
      `);
    } catch (err: any) {
      console.error('[SQLite Engine] Error checking tables:', err.message);
    }
  }

  /**
   * Translates MySQL dialect constructs to SQLite
   */
  private translateQuery(sql: string): string {
    let s = sql;

    // NOW(3) or NOW() -> datetime('now', 'localtime')
    s = s.replace(/\bNOW\(\d*\)/gi, "datetime('now', 'localtime')");

    // CURDATE() -> date('now', 'localtime')
    s = s.replace(/\bCURDATE\(\)/gi, "date('now', 'localtime')");

    // CURRENT_TIMESTAMP(3) -> CURRENT_TIMESTAMP
    s = s.replace(/\bON\s+UPDATE\s+CURRENT_TIMESTAMP\(\d*\)/gi, '');
    s = s.replace(/\bON\s+UPDATE\s+CURRENT_TIMESTAMP\b/gi, '');
    s = s.replace(/\bCURRENT_TIMESTAMP\(\d*\)/gi, 'CURRENT_TIMESTAMP');

    // MySQL LIMIT offset, count -> SQLite LIMIT count OFFSET offset
    s = s.replace(/\bLIMIT\s+(\d+)\s*,\s*(\d+)/gi, 'LIMIT $2 OFFSET $1');

    // MONTH(col) -> CAST(strftime('%m', col) AS INTEGER)
    s = s.replace(/\bMONTH\(([^)]+)\)/gi, "CAST(strftime('%m', $1) AS INTEGER)");

    // YEAR(col) -> CAST(strftime('%Y', col) AS INTEGER)
    s = s.replace(/\bYEAR\(([^)]+)\)/gi, "CAST(strftime('%Y', $1) AS INTEGER)");

    // IFNULL(a, b) -> COALESCE(a, b)
    s = s.replace(/\bIFNULL\(/gi, 'COALESCE(');

    // ENUM(...) -> TEXT
    s = s.replace(/\bENUM\([^)]*\)/gi, 'TEXT');

    // Remove ENGINE=...
    s = s.replace(/\)\s*ENGINE=[^;]*/gi, ')');

    return s;
  }

  /**
   * Drop-in replacement for mysql2/promise `pool.query(sql, params)`
   */
  public async query(sql: string, params: any[] = []): Promise<[any, any]> {
    if (!this.db) this.initDatabase();

    const translatedSql = this.translateQuery(sql.trim());

    // Normalize params (handle undefined, Date, Booleans)
    const normalizedParams = (params || []).map((p) => {
      if (p === undefined) return null;
      if (p instanceof Date) return p.toISOString();
      if (typeof p === 'boolean') return p ? 1 : 0;
      return p;
    });

    const isSelect = /^\s*(SELECT|PRAGMA|EXPLAIN)\b/i.test(translatedSql);

    try {
      if (isSelect) {
        const stmt = this.db!.prepare(translatedSql);
        const rows = stmt.all(...normalizedParams);
        return [rows, []];
      } else {
        // Multi-statement script
        if (translatedSql.includes(';') && normalizedParams.length === 0) {
          this.db!.exec(translatedSql);
          return [{ affectedRows: 1, insertId: 0 }, []];
        }

        const stmt = this.db!.prepare(translatedSql);
        const info = stmt.run(...normalizedParams);
        const resultHeader = {
          affectedRows: info.changes,
          insertId: typeof info.lastInsertRowid === 'bigint' ? Number(info.lastInsertRowid) : info.lastInsertRowid,
          changes: info.changes,
        };
        return [resultHeader, []];
      }
    } catch (err: any) {
      console.error(`[SQLite Error] Query: "${translatedSql.slice(0, 150)}..." Params:`, normalizedParams, `Error:`, err.message);
      throw err;
    }
  }

  /**
   * Emulate pool.getConnection() for transaction workflows
   */
  public async getConnection() {
    const self = this;
    return {
      query: (sql: string, params: any[]) => self.query(sql, params),
      beginTransaction: async () => {
        self.db!.exec('BEGIN TRANSACTION');
      },
      commit: async () => {
        self.db!.exec('COMMIT');
      },
      rollback: async () => {
        self.db!.exec('ROLLBACK');
      },
      release: () => {
        // SQLite in single-process doesn't need to release connection
      },
    };
  }

  /**
   * Online Database Backup (Safe hot backup without locks)
   */
  public async backup(destinationPath: string): Promise<{ success: boolean; path: string; sizeBytes: number }> {
    if (!this.db) this.initDatabase();

    const targetDir = path.dirname(destinationPath);
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    console.log(`[SQLite Backup] Starting hot backup to: ${destinationPath}`);
    await this.db!.backup(destinationPath);
    const stat = fs.statSync(destinationPath);
    console.log(`[SQLite Backup] Completed successfully (${stat.size} bytes).`);
    return { success: true, path: destinationPath, sizeBytes: stat.size };
  }

  /**
   * Database Restore from Backup with verification
   */
  public async restore(backupFilePath: string): Promise<{ success: boolean; message: string }> {
    if (!fs.existsSync(backupFilePath)) {
      throw new Error(`Backup file not found at: ${backupFilePath}`);
    }

    if (!BetterSqlite3) {
      throw new Error('better-sqlite3 driver is unavailable in this environment');
    }
    // Verify backup file integrity before applying
    const verifyDb = new BetterSqlite3(backupFilePath, { readonly: true });
    try {
      const integrity = verifyDb.pragma('integrity_check');
      if (!Array.isArray(integrity) || integrity[0]?.integrity_check !== 'ok') {
        throw new Error('Backup file failed SQLite integrity check');
      }
      verifyDb.close();
    } catch (err: any) {
      verifyDb.close();
      throw new Error(`Invalid or corrupt backup database: ${err.message}`);
    }

    // Close active db
    this.db?.close();
    this.db = null;

    // Create a safety copy of current db before restoring
    const safetyCopy = `${this.dbPath}.pre-restore-${Date.now()}`;
    if (fs.existsSync(this.dbPath)) {
      fs.copyFileSync(this.dbPath, safetyCopy);
    }

    // Copy backup over active db
    fs.copyFileSync(backupFilePath, this.dbPath);

    // Reopen
    this.initDatabase();

    return {
      success: true,
      message: `Database restored successfully from ${path.basename(backupFilePath)}. Safety snapshot saved at ${path.basename(safetyCopy)}`,
    };
  }

  public checkIntegrity(): string {
    if (!this.db) this.initDatabase();
    const result: any = this.db!.pragma('integrity_check');
    return result[0]?.integrity_check || 'ok';
  }

  public close() {
    if (this.db) {
      try {
        this.db.close();
      } catch { }
      this.db = null;
    }
  }
}

// Global Singleton Instance
export const sqliteEngine = new SqliteEngine();

// Export pool-compatible interface
export const sqlitePool = {
  query: (sql: string, params?: any[]) => sqliteEngine.query(sql, params),
  getConnection: () => sqliteEngine.getConnection(),
  end: async () => sqliteEngine.close(),
};

export default sqliteEngine;
