-- 057: Excel Management & automatic employee synchronisation.
-- Additive only: new NULLable employee columns and new tables. No existing row is modified.
-- Generated from backend/src/scripts/setupExcelSyncSchema.ts (the boot-time bootstrap applies the same DDL).

ALTER TABLE `employee` ADD COLUMN `fatherName` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL;
ALTER TABLE `employee` ADD COLUMN `district` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL;
ALTER TABLE `employee` ADD COLUMN `company` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL;
ALTER TABLE `employee` ADD COLUMN `team` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL;
ALTER TABLE `employee` ADD COLUMN `resignationDate` datetime(3) DEFAULT NULL;
ALTER TABLE `employee` ADD COLUMN `exitDate` datetime(3) DEFAULT NULL;
CREATE INDEX `idx_emp_updated_at` ON `employee` (`updatedAt`);

CREATE TABLE IF NOT EXISTS `excel_sync_config` (
  `id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'NOT_CONFIGURED',
  `config_json` mediumtext COLLATE utf8mb4_unicode_ci,
  `config_hash` char(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `version` int NOT NULL DEFAULT 0,
  `confirmed_by` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `confirmed_by_name` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `confirmed_at` datetime(3) DEFAULT NULL,
  `next_run_at` datetime(3) DEFAULT NULL,
  `last_checked_at` datetime(3) DEFAULT NULL,
  `last_success_at` datetime(3) DEFAULT NULL,
  `ingest_token_hash` char(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `ingest_token_hint` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `updated_by` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `updated_by_name` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime(3) DEFAULT NULL,
  `updated_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `excel_sync_job` (
  `id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `job_ref` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `trigger_type` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_name` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `stored_path` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `file_size` bigint DEFAULT 0,
  `file_fingerprint` char(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `status` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'QUEUED',
  `full_resync` tinyint(1) NOT NULL DEFAULT 0,
  `attempts` int NOT NULL DEFAULT 0,
  `max_attempts` int NOT NULL DEFAULT 3,
  `locked_by` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `locked_at` datetime(3) DEFAULT NULL,
  `heartbeat_at` datetime(3) DEFAULT NULL,
  `progress_chunk` int NOT NULL DEFAULT 0,
  `total_chunks` int NOT NULL DEFAULT 0,
  `total_rows` int NOT NULL DEFAULT 0,
  `created_rows` int NOT NULL DEFAULT 0,
  `updated_rows` int NOT NULL DEFAULT 0,
  `unchanged_rows` int NOT NULL DEFAULT 0,
  `failed_rows` int NOT NULL DEFAULT 0,
  `pending_rows` int NOT NULL DEFAULT 0,
  `conflict_rows` int NOT NULL DEFAULT 0,
  `skipped_rows` int NOT NULL DEFAULT 0,
  `absent_rows` int NOT NULL DEFAULT 0,
  `photos_synced` int NOT NULL DEFAULT 0,
  `sheets_json` text COLLATE utf8mb4_unicode_ci,
  `batch_refs` text COLLATE utf8mb4_unicode_ci,
  `summary_json` mediumtext COLLATE utf8mb4_unicode_ci,
  `payload_json` mediumtext COLLATE utf8mb4_unicode_ci,
  `error_message` text COLLATE utf8mb4_unicode_ci,
  `duplicate_of` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `requested_by` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `requested_by_name` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `actor_role` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `actor_location` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `started_at` datetime(3) DEFAULT NULL,
  `finished_at` datetime(3) DEFAULT NULL,
  `duration_ms` int NOT NULL DEFAULT 0,
  `created_at` datetime(3) DEFAULT NULL,
  `updated_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `excel_sync_job_ref_key` (`job_ref`),
  KEY `excel_sync_job_status_idx` (`status`),
  KEY `excel_sync_job_fingerprint_idx` (`file_fingerprint`),
  KEY `excel_sync_job_created_idx` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `excel_sync_row_error` (
  `id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `job_ref` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `sheet_name` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `row_no` int NOT NULL DEFAULT 0,
  `employee_code` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `employee_name` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `location_code` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `field_name` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `error_code` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `message` text COLLATE utf8mb4_unicode_ci,
  `suggestion` text COLLATE utf8mb4_unicode_ci,
  `status` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'OPEN',
  `record_json` mediumtext COLLATE utf8mb4_unicode_ci,
  `retry_job_ref` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `resolved_by` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `resolved_at` datetime(3) DEFAULT NULL,
  `created_at` datetime(3) DEFAULT NULL,
  `updated_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `excel_sync_row_error_status_idx` (`status`),
  KEY `excel_sync_row_error_job_idx` (`job_ref`),
  KEY `excel_sync_row_error_emp_idx` (`employee_code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `excel_sync_pending_change` (
  `id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `job_ref` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `employee_id` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `employee_code` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `employee_name` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `field_name` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `old_value_masked` text COLLATE utf8mb4_unicode_ci,
  `new_value` text COLLATE utf8mb4_unicode_ci,
  `new_value_masked` text COLLATE utf8mb4_unicode_ci,
  `reason` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `status` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'PENDING',
  `decided_by` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `decided_by_name` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `decided_at` datetime(3) DEFAULT NULL,
  `decision_note` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `excel_sync_pending_status_idx` (`status`),
  KEY `excel_sync_pending_emp_idx` (`employee_code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `excel_sync_row_state` (
  `employee_code` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `row_hash` char(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `job_ref` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `synced_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`employee_code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `excel_sync_photo` (
  `id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `employee_id` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `employee_code` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `file_hash` char(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `original_path` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `source` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_name` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `status` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `message` varchar(500) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `width` int DEFAULT NULL,
  `height` int DEFAULT NULL,
  `uploaded_by` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `uploaded_by_name` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `excel_sync_photo_emp_idx` (`employee_code`),
  KEY `excel_sync_photo_hash_idx` (`file_hash`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `employee_field_change` (
  `id` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `employee_id` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `employee_code` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `employee_name` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `field_name` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `old_value` text COLLATE utf8mb4_unicode_ci,
  `new_value` text COLLATE utf8mb4_unicode_ci,
  `source` varchar(64) COLLATE utf8mb4_unicode_ci NOT NULL,
  `source_ref` varchar(64) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `changed_by` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `changed_by_name` varchar(191) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `changed_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `employee_field_change_emp_idx` (`employee_code`),
  KEY `employee_field_change_at_idx` (`changed_at`),
  KEY `employee_field_change_ref_idx` (`source_ref`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
