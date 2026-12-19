/**
 * Excel Management & Automatic Employee Synchronisation — schema bootstrap.
 *
 * Idempotent and additive-only (safe on every boot, never drops or rewrites
 * data). Mirrors `database/migrations/057_excel_sync_automation.sql`.
 *
 *   employee (new NULLable columns)  father/husband name, district, company,
 *                                    team, resignation date (+ exitDate on
 *                                    SQLite, which MySQL already has)
 *   excel_sync_config                the one-time confirmed configuration
 *   excel_sync_job                   durable job queue + import history
 *   excel_sync_row_error             per-row errors with retry state
 *   excel_sync_pending_change        sensitive / conflicting changes awaiting approval
 *   excel_sync_row_state             per-employee source-row hash (incremental sync)
 *   excel_sync_photo                 photo synchronisation ledger
 *   employee_field_change            field-level change history (all sources)
 */
import { pool, dbIsSqlite, dbIsPostgres } from '../nativeDb.js';

export type ColType = 'id' | 'str' | 'str500' | 'code' | 'hash' | 'text' | 'mtext' | 'int' | 'bigint' | 'bool' | 'dt';
export type Column = [name: string, type: ColType, opts?: { notNull?: boolean; def?: string | number }];
export interface TableDef {
  name: string;
  columns: Column[];
  primaryKey: string;
  unique?: Array<[name: string, cols: string[]]>;
  indexes?: Array<[name: string, cols: string[]]>;
}

const MYSQL_TYPES: Record<ColType, string> = {
  id: 'varchar(64)',
  str: 'varchar(191)',
  str500: 'varchar(500)',
  code: 'varchar(64)',
  hash: 'char(64)',
  text: 'text',
  mtext: 'mediumtext',
  int: 'int',
  bigint: 'bigint',
  bool: 'tinyint(1)',
  dt: 'datetime(3)',
};

const SQLITE_TYPES: Record<ColType, string> = {
  id: 'TEXT', str: 'TEXT', str500: 'TEXT', code: 'TEXT', hash: 'TEXT', text: 'TEXT', mtext: 'TEXT',
  int: 'INTEGER', bigint: 'INTEGER', bool: 'INTEGER', dt: 'TEXT',
};

export const EXCEL_SYNC_TABLES: TableDef[] = [
  {
    name: 'excel_sync_config',
    primaryKey: 'id',
    columns: [
      ['id', 'id', { notNull: true }],
      ['status', 'code', { notNull: true, def: 'NOT_CONFIGURED' }],
      ['config_json', 'mtext'],
      ['config_hash', 'hash'],
      ['version', 'int', { notNull: true, def: 0 }],
      ['confirmed_by', 'str'],
      ['confirmed_by_name', 'str'],
      ['confirmed_at', 'dt'],
      ['next_run_at', 'dt'],
      ['last_checked_at', 'dt'],
      ['last_success_at', 'dt'],
      ['ingest_token_hash', 'hash'],
      ['ingest_token_hint', 'code'],
      ['updated_by', 'str'],
      ['updated_by_name', 'str'],
      ['created_at', 'dt'],
      ['updated_at', 'dt'],
    ],
  },
  {
    name: 'excel_sync_job',
    primaryKey: 'id',
    columns: [
      ['id', 'id', { notNull: true }],
      ['job_ref', 'code', { notNull: true }],
      ['trigger_type', 'code', { notNull: true }],
      ['source_name', 'str500'],
      ['stored_path', 'str500'],
      ['file_size', 'bigint', { def: 0 }],
      ['file_fingerprint', 'hash'],
      ['status', 'code', { notNull: true, def: 'QUEUED' }],
      ['full_resync', 'bool', { notNull: true, def: 0 }],
      ['attempts', 'int', { notNull: true, def: 0 }],
      ['max_attempts', 'int', { notNull: true, def: 3 }],
      ['locked_by', 'str'],
      ['locked_at', 'dt'],
      ['heartbeat_at', 'dt'],
      ['progress_chunk', 'int', { notNull: true, def: 0 }],
      ['total_chunks', 'int', { notNull: true, def: 0 }],
      ['total_rows', 'int', { notNull: true, def: 0 }],
      ['created_rows', 'int', { notNull: true, def: 0 }],
      ['updated_rows', 'int', { notNull: true, def: 0 }],
      ['unchanged_rows', 'int', { notNull: true, def: 0 }],
      ['failed_rows', 'int', { notNull: true, def: 0 }],
      ['pending_rows', 'int', { notNull: true, def: 0 }],
      ['conflict_rows', 'int', { notNull: true, def: 0 }],
      ['skipped_rows', 'int', { notNull: true, def: 0 }],
      ['absent_rows', 'int', { notNull: true, def: 0 }],
      ['photos_synced', 'int', { notNull: true, def: 0 }],
      ['sheets_json', 'text'],
      ['batch_refs', 'text'],
      ['summary_json', 'mtext'],
      ['payload_json', 'mtext'],
      ['error_message', 'text'],
      ['duplicate_of', 'code'],
      ['requested_by', 'str'],
      ['requested_by_name', 'str'],
      ['actor_role', 'code'],
      ['actor_location', 'str'],
      ['started_at', 'dt'],
      ['finished_at', 'dt'],
      ['duration_ms', 'int', { notNull: true, def: 0 }],
      ['created_at', 'dt'],
      ['updated_at', 'dt'],
    ],
    unique: [['excel_sync_job_ref_key', ['job_ref']]],
    indexes: [
      ['excel_sync_job_status_idx', ['status']],
      ['excel_sync_job_fingerprint_idx', ['file_fingerprint']],
      ['excel_sync_job_created_idx', ['created_at']],
    ],
  },
  {
    name: 'excel_sync_row_error',
    primaryKey: 'id',
    columns: [
      ['id', 'id', { notNull: true }],
      ['job_ref', 'code', { notNull: true }],
      ['sheet_name', 'str'],
      ['row_no', 'int', { notNull: true, def: 0 }],
      ['employee_code', 'code'],
      ['employee_name', 'str'],
      ['location_code', 'code'],
      ['field_name', 'code'],
      ['error_code', 'code', { notNull: true }],
      ['message', 'text'],
      ['suggestion', 'text'],
      ['status', 'code', { notNull: true, def: 'OPEN' }],
      ['record_json', 'mtext'],
      ['retry_job_ref', 'code'],
      ['resolved_by', 'str'],
      ['resolved_at', 'dt'],
      ['created_at', 'dt'],
      ['updated_at', 'dt'],
    ],
    indexes: [
      ['excel_sync_row_error_status_idx', ['status']],
      ['excel_sync_row_error_job_idx', ['job_ref']],
      ['excel_sync_row_error_emp_idx', ['employee_code']],
    ],
  },
  {
    name: 'excel_sync_pending_change',
    primaryKey: 'id',
    columns: [
      ['id', 'id', { notNull: true }],
      ['job_ref', 'code', { notNull: true }],
      ['employee_id', 'str'],
      ['employee_code', 'code'],
      ['employee_name', 'str'],
      ['field_name', 'code', { notNull: true }],
      ['old_value_masked', 'text'],
      ['new_value', 'text'],
      ['new_value_masked', 'text'],
      ['reason', 'code', { notNull: true }],
      ['status', 'code', { notNull: true, def: 'PENDING' }],
      ['decided_by', 'str'],
      ['decided_by_name', 'str'],
      ['decided_at', 'dt'],
      ['decision_note', 'str500'],
      ['created_at', 'dt'],
    ],
    indexes: [
      ['excel_sync_pending_status_idx', ['status']],
      ['excel_sync_pending_emp_idx', ['employee_code']],
    ],
  },
  {
    name: 'excel_sync_row_state',
    primaryKey: 'employee_code',
    columns: [
      ['employee_code', 'code', { notNull: true }],
      ['row_hash', 'hash', { notNull: true }],
      ['job_ref', 'code'],
      ['synced_at', 'dt'],
    ],
  },
  {
    name: 'excel_sync_photo',
    primaryKey: 'id',
    columns: [
      ['id', 'id', { notNull: true }],
      ['employee_id', 'str'],
      ['employee_code', 'code'],
      ['file_hash', 'hash'],
      ['original_path', 'str500'],
      ['source', 'code', { notNull: true }],
      ['source_name', 'str500'],
      ['status', 'code', { notNull: true }],
      ['message', 'str500'],
      ['width', 'int'],
      ['height', 'int'],
      ['uploaded_by', 'str'],
      ['uploaded_by_name', 'str'],
      ['created_at', 'dt'],
    ],
    indexes: [
      ['excel_sync_photo_emp_idx', ['employee_code']],
      ['excel_sync_photo_hash_idx', ['file_hash']],
    ],
  },
  {
    name: 'employee_field_change',
    primaryKey: 'id',
    columns: [
      ['id', 'id', { notNull: true }],
      ['employee_id', 'str'],
      ['employee_code', 'code'],
      ['employee_name', 'str'],
      ['field_name', 'code', { notNull: true }],
      ['old_value', 'text'],
      ['new_value', 'text'],
      ['source', 'code', { notNull: true }],
      ['source_ref', 'code'],
      ['changed_by', 'str'],
      ['changed_by_name', 'str'],
      ['changed_at', 'dt'],
    ],
    indexes: [
      ['employee_field_change_emp_idx', ['employee_code']],
      ['employee_field_change_at_idx', ['changed_at']],
      ['employee_field_change_ref_idx', ['source_ref']],
    ],
  },
];

/** New NULLable employee columns. `exitDate` already exists in the MySQL schema. */
export const EMPLOYEE_SYNC_COLUMNS: Array<{ name: string; mysql: string; sqlite: string }> = [
  { name: 'fatherName', mysql: 'varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL', sqlite: 'TEXT' },
  { name: 'district', mysql: 'varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL', sqlite: 'TEXT' },
  { name: 'company', mysql: 'varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL', sqlite: 'TEXT' },
  { name: 'team', mysql: 'varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL', sqlite: 'TEXT' },
  { name: 'resignationDate', mysql: 'datetime(3) DEFAULT NULL', sqlite: 'TEXT' },
  { name: 'exitDate', mysql: 'datetime(3) DEFAULT NULL', sqlite: 'TEXT' },
];

function defaultClause(def: string | number | undefined): string {
  if (def === undefined) return '';
  return typeof def === 'number' ? ` DEFAULT ${def}` : ` DEFAULT '${def}'`;
}

export function mysqlCreateTable(t: TableDef): string {
  const lines = t.columns.map(([name, type, opts]) => {
    const collate = ['id', 'str', 'str500', 'code', 'hash', 'text', 'mtext'].includes(type) ? ' COLLATE utf8mb4_unicode_ci' : '';
    const nullity = opts?.notNull ? ' NOT NULL' : (opts?.def === undefined && !['text', 'mtext'].includes(type) ? ' DEFAULT NULL' : '');
    return `  \`${name}\` ${MYSQL_TYPES[type]}${collate}${nullity}${defaultClause(opts?.def)}`;
  });
  lines.push(`  PRIMARY KEY (\`${t.primaryKey}\`)`);
  for (const [n, cols] of t.unique || []) lines.push(`  UNIQUE KEY \`${n}\` (${cols.map((c) => `\`${c}\``).join(', ')})`);
  for (const [n, cols] of t.indexes || []) lines.push(`  KEY \`${n}\` (${cols.map((c) => `\`${c}\``).join(', ')})`);
  return `CREATE TABLE IF NOT EXISTS \`${t.name}\` (\n${lines.join(',\n')}\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
}

export function sqliteStatements(t: TableDef): string[] {
  const cols = t.columns.map(([name, type, opts]) => {
    const pk = name === t.primaryKey ? ' PRIMARY KEY' : '';
    const nn = opts?.notNull ? ' NOT NULL' : '';
    return `"${name}" ${SQLITE_TYPES[type]}${pk}${nn}${defaultClause(opts?.def)}`;
  });
  const out = [`CREATE TABLE IF NOT EXISTS "${t.name}" (${cols.join(', ')})`];
  for (const [n, c] of t.unique || []) out.push(`CREATE UNIQUE INDEX IF NOT EXISTS "${n}" ON "${t.name}" (${c.map((x) => `"${x}"`).join(', ')})`);
  for (const [n, c] of t.indexes || []) out.push(`CREATE INDEX IF NOT EXISTS "${n}" ON "${t.name}" (${c.map((x) => `"${x}"`).join(', ')})`);
  return out;
}

let ready: Promise<void> | null = null;

/** Idempotent — safe to invoke on every server boot and from tests. */
export function ensureExcelSyncSchema(): Promise<void> {
  if (!ready) {
    ready = initialize().catch((err) => {
      ready = null;
      throw err;
    });
  }
  return ready;
}

async function initialize(): Promise<void> {
  if (dbIsPostgres) {
    console.warn('[ExcelSync] PostgreSQL is not a supported target for Excel synchronisation; skipping schema setup.');
    return;
  }

  if (dbIsSqlite) {
    for (const col of EMPLOYEE_SYNC_COLUMNS) {
      try {
        await pool.query(`ALTER TABLE "employee" ADD COLUMN "${col.name}" ${col.sqlite}`);
      } catch (err: any) {
        if (!/duplicate column/i.test(err?.message || '')) console.warn('[ExcelSync] sqlite column warning:', err.message);
      }
    }
    for (const t of EXCEL_SYNC_TABLES) {
      for (const stmt of sqliteStatements(t)) await pool.query(stmt);
    }
    return;
  }

  const [cols]: any = await pool.query('SHOW COLUMNS FROM employee');
  const existing = new Set((cols || []).map((c: any) => c.Field));
  for (const col of EMPLOYEE_SYNC_COLUMNS) {
    if (existing.has(col.name)) continue;
    try {
      await pool.query(`ALTER TABLE employee ADD COLUMN \`${col.name}\` ${col.mysql}`);
      console.log(`[ExcelSync] + employee.${col.name}`);
    } catch (err: any) {
      if (err?.code !== 'ER_DUP_FIELDNAME') throw err;
    }
  }
  // Incremental "updated since" queries on the directory and exports.
  try {
    await pool.query('CREATE INDEX idx_emp_updated_at ON employee (updatedAt)');
  } catch {
    /* already present */
  }
  for (const t of EXCEL_SYNC_TABLES) {
    await pool.query(mysqlCreateTable(t));
  }
}

if (process.argv[1]?.includes('setupExcelSyncSchema')) {
  ensureExcelSyncSchema()
    .then(() => {
      console.log('Excel sync schema ready');
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
