/**
 * eSSL Biometric Sync Agent — schema bootstrap.
 *
 * Idempotent and additive only (never drops or rewrites data); safe on every
 * boot. Mirrors `database/migrations/058_essl_sync_agent.sql`.
 *
 *   essl_sync_agent      one row per installed Windows sync service: identity,
 *                        hashed credentials, last heartbeat and health
 *   essl_sync_run        one row per synchronisation cycle that moved data or
 *                        failed (empty polls are not logged)
 *   essl_sync_receipt    every source transaction id the HRMS has accepted,
 *                        so a replayed batch is reported as a duplicate
 *   essl_sync_command    admin requests (pause, resume, restart, resync …)
 *                        delivered to the agent on its next heartbeat
 *   essl_sync_event      errors and diagnostics the agent reported
 *   essl_source_employee employees read from the eSSL database, with the HRMS
 *                        employee each biometric id currently resolves to
 *   essl_source_device   terminals read from the eSSL database
 */
import { pool, dbIsSqlite, dbIsPostgres } from '../nativeDb.js';
import { mysqlCreateTable, sqliteStatements, type TableDef } from './setupExcelSyncSchema.js';

export const ESSL_AGENT_TABLES: TableDef[] = [
  {
    name: 'essl_sync_agent',
    primaryKey: 'id',
    columns: [
      ['id', 'id', { notNull: true }],
      ['name', 'str', { notNull: true }],
      ['location_code', 'code'],
      ['status', 'code', { notNull: true, def: 'PENDING_ENROLLMENT' }],
      ['enrollment_code_hash', 'hash'],
      ['enrollment_expires_at', 'dt'],
      ['token_hash', 'hash'],
      ['token_hint', 'code'],
      ['pending_token_hash', 'hash'],
      ['token_issued_at', 'dt'],
      ['hostname', 'str'],
      ['os_info', 'str'],
      ['agent_version', 'code'],
      ['service_state', 'code'],
      ['sql_status', 'code'],
      ['sql_last_error', 'text'],
      ['sql_server_label', 'str'],
      ['sql_auth_mode', 'code'],
      ['api_last_error', 'text'],
      ['sync_interval_seconds', 'int', { notNull: true, def: 10 }],
      ['desired_paused', 'bool', { notNull: true, def: 0 }],
      ['last_heartbeat_at', 'dt'],
      ['last_sync_at', 'dt'],
      ['last_success_at', 'dt'],
      ['last_punch_at', 'dt'],
      ['queue_depth', 'int', { notNull: true, def: 0 }],
      ['dead_letter_count', 'int', { notNull: true, def: 0 }],
      ['total_uploaded', 'bigint', { notNull: true, def: 0 }],
      ['total_inserted', 'bigint', { notNull: true, def: 0 }],
      ['total_duplicates', 'bigint', { notNull: true, def: 0 }],
      ['total_unmapped', 'bigint', { notNull: true, def: 0 }],
      ['total_failed', 'bigint', { notNull: true, def: 0 }],
      ['checkpoint_json', 'mtext'],
      ['schema_json', 'mtext'],
      ['diagnostics_json', 'mtext'],
      ['diagnostics_at', 'dt'],
      ['last_ip', 'code'],
      ['started_at', 'dt'],
      ['created_by', 'str'],
      ['created_by_name', 'str'],
      ['created_at', 'dt'],
      ['updated_at', 'dt'],
      ['revoked_at', 'dt'],
    ],
    unique: [['uq_essl_agent_enroll', ['enrollment_code_hash']]],
    indexes: [
      ['idx_essl_agent_location', ['location_code']],
      ['idx_essl_agent_status', ['status']],
    ],
  },
  {
    name: 'essl_sync_run',
    primaryKey: 'id',
    columns: [
      ['id', 'id', { notNull: true }],
      ['agent_id', 'id', { notNull: true }],
      ['run_ref', 'code', { notNull: true }],
      ['trigger_type', 'code', { notNull: true, def: 'POLL' }],
      ['started_at', 'dt'],
      ['completed_at', 'dt'],
      ['source_tables', 'str500'],
      ['fetched', 'int', { notNull: true, def: 0 }],
      ['queued', 'int', { notNull: true, def: 0 }],
      ['uploaded', 'int', { notNull: true, def: 0 }],
      ['inserted', 'int', { notNull: true, def: 0 }],
      ['duplicates', 'int', { notNull: true, def: 0 }],
      ['unmapped', 'int', { notNull: true, def: 0 }],
      ['failed', 'int', { notNull: true, def: 0 }],
      ['retries', 'int', { notNull: true, def: 0 }],
      ['status', 'code', { notNull: true, def: 'SUCCESS' }],
      ['error_message', 'text'],
      ['retry_history', 'text'],
      ['created_at', 'dt'],
    ],
    unique: [['uq_essl_run_ref', ['agent_id', 'run_ref']]],
    indexes: [
      ['idx_essl_run_agent_started', ['agent_id', 'started_at']],
      ['idx_essl_run_started', ['started_at']],
      ['idx_essl_run_status', ['status']],
    ],
  },
  {
    name: 'essl_sync_receipt',
    primaryKey: 'id',
    columns: [
      ['id', 'hash', { notNull: true }],
      ['agent_id', 'id', { notNull: true }],
      ['source_key', 'str', { notNull: true }],
      ['raw_punch_id', 'code'],
      ['outcome', 'code', { notNull: true }],
      ['received_at', 'dt'],
    ],
    indexes: [
      ['idx_essl_receipt_agent', ['agent_id', 'received_at']],
      ['idx_essl_receipt_outcome', ['outcome']],
    ],
  },
  {
    name: 'essl_sync_command',
    primaryKey: 'id',
    columns: [
      ['id', 'id', { notNull: true }],
      ['agent_id', 'id', { notNull: true }],
      ['command', 'code', { notNull: true }],
      ['payload_json', 'text'],
      ['status', 'code', { notNull: true, def: 'PENDING' }],
      ['requested_by', 'str'],
      ['requested_by_name', 'str'],
      ['requested_at', 'dt'],
      ['delivered_at', 'dt'],
      ['completed_at', 'dt'],
      ['result_message', 'text'],
    ],
    indexes: [['idx_essl_cmd_agent_status', ['agent_id', 'status']]],
  },
  {
    name: 'essl_sync_event',
    primaryKey: 'id',
    columns: [
      ['id', 'id', { notNull: true }],
      ['agent_id', 'id', { notNull: true }],
      ['level', 'code', { notNull: true, def: 'ERROR' }],
      ['code', 'code'],
      ['message', 'text'],
      ['detail_json', 'mtext'],
      ['occurred_at', 'dt'],
      ['created_at', 'dt'],
    ],
    indexes: [
      ['idx_essl_event_agent', ['agent_id', 'created_at']],
      ['idx_essl_event_created', ['created_at']],
    ],
  },
  {
    name: 'essl_source_employee',
    primaryKey: 'id',
    columns: [
      ['id', 'hash', { notNull: true }],
      ['agent_id', 'id', { notNull: true }],
      ['biometric_id', 'code', { notNull: true }],
      ['normalized_id', 'code'],
      ['source_name', 'str'],
      ['source_code', 'code'],
      ['source_department', 'str'],
      ['source_status', 'code'],
      ['employee_id', 'id'],
      ['match_status', 'code', { notNull: true, def: 'UNMAPPED' }],
      ['match_rule', 'code'],
      ['candidate_count', 'int', { notNull: true, def: 0 }],
      ['first_seen_at', 'dt'],
      ['last_seen_at', 'dt'],
      ['updated_at', 'dt'],
    ],
    unique: [['uq_essl_src_emp', ['agent_id', 'biometric_id']]],
    indexes: [
      ['idx_essl_src_emp_status', ['match_status']],
      ['idx_essl_src_emp_norm', ['normalized_id']],
    ],
  },
  {
    name: 'essl_source_device',
    primaryKey: 'id',
    columns: [
      ['id', 'hash', { notNull: true }],
      ['agent_id', 'id', { notNull: true }],
      ['source_device_id', 'code', { notNull: true }],
      ['serial_number', 'code'],
      ['name', 'str'],
      ['ip_address', 'code'],
      ['source_location', 'str'],
      ['source_status', 'code'],
      ['last_ping_at', 'dt'],
      ['last_log_at', 'dt'],
      ['hrms_device_id', 'id'],
      ['updated_at', 'dt'],
    ],
    unique: [['uq_essl_src_dev', ['agent_id', 'source_device_id']]],
    indexes: [['idx_essl_src_dev_serial', ['serial_number']]],
  },
];

let ready: Promise<void> | null = null;

/** Idempotent — safe to invoke on every server boot and from tests. */
export function ensureEsslAgentSchema(): Promise<void> {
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
    console.warn('[essl-agent] PostgreSQL is not a supported target for the eSSL sync agent; skipping schema setup.');
    return;
  }
  for (const t of ESSL_AGENT_TABLES) {
    if (dbIsSqlite) {
      for (const stmt of sqliteStatements(t)) await pool.query(stmt);
    } else {
      await pool.query(mysqlCreateTable(t));
    }
  }
}

if (process.argv[1]?.includes('setupEsslAgentSchema')) {
  ensureEsslAgentSchema()
    .then(() => {
      console.log('eSSL sync agent schema ready');
      process.exit(0);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
