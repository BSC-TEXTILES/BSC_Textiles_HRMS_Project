-- ===========================================================================
-- 055: ESSL BIOMETRIC SQL SERVER INTEGRATION & SYNC AUDIT TABLES
-- Stores encrypted Microsoft SQL Server connection configurations,
-- schema/column mappings, incremental watermarks, and sync execution logs.
-- ===========================================================================

SET FOREIGN_KEY_CHECKS = 0;

CREATE TABLE IF NOT EXISTS `essl_sql_connections` (
  `id` VARCHAR(36) COLLATE utf8mb4_unicode_ci NOT NULL PRIMARY KEY,
  `name` VARCHAR(120) COLLATE utf8mb4_unicode_ci NOT NULL,
  `host` VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `port` INT NOT NULL DEFAULT 1433,
  `databaseName` VARCHAR(120) COLLATE utf8mb4_unicode_ci NOT NULL,
  `username` VARCHAR(120) COLLATE utf8mb4_unicode_ci NOT NULL,
  `encryptedPassword` TEXT COLLATE utf8mb4_unicode_ci NOT NULL,
  `encryptConnection` TINYINT(1) NOT NULL DEFAULT 0,
  `trustServerCertificate` TINYINT(1) NOT NULL DEFAULT 1,
  `readOnlyMode` TINYINT(1) NOT NULL DEFAULT 1,
  `locationCode` VARCHAR(10) COLLATE utf8mb4_unicode_ci NULL,
  `syncIntervalSeconds` INT NOT NULL DEFAULT 60,
  `autoSyncEnabled` TINYINT(1) NOT NULL DEFAULT 1,
  `tableMappingJson` JSON NULL,
  `lastWatermarkTime` DATETIME(3) NULL,
  `lastWatermarkId` VARCHAR(120) COLLATE utf8mb4_unicode_ci NULL,
  `lastTestStatus` ENUM('UNTESTED','CONNECTED','FAILED') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'UNTESTED',
  `lastTestAt` DATETIME(3) NULL,
  `lastTestMessage` TEXT COLLATE utf8mb4_unicode_ci NULL,
  `lastSyncAt` DATETIME(3) NULL,
  `lastSyncStatus` ENUM('IDLE','SUCCESS','PARTIAL','FAILED') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'IDLE',
  `lastSyncError` TEXT COLLATE utf8mb4_unicode_ci NULL,
  `isActive` TINYINT(1) NOT NULL DEFAULT 1,
  `createdBy` VARCHAR(36) COLLATE utf8mb4_unicode_ci NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY `idx_essl_sql_active` (`isActive`, `autoSyncEnabled`),
  KEY `idx_essl_sql_loc` (`locationCode`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `essl_sql_sync_logs` (
  `id` VARCHAR(36) COLLATE utf8mb4_unicode_ci NOT NULL PRIMARY KEY,
  `connectionId` VARCHAR(36) COLLATE utf8mb4_unicode_ci NOT NULL,
  `triggerType` ENUM('AUTO_POLL','MANUAL','RETRY','INITIAL_BACKFILL') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'AUTO_POLL',
  `sourceTable` VARCHAR(191) COLLATE utf8mb4_unicode_ci NULL,
  `recordsScanned` INT NOT NULL DEFAULT 0,
  `recordsImported` INT NOT NULL DEFAULT 0,
  `recordsDuplicate` INT NOT NULL DEFAULT 0,
  `recordsUnmatched` INT NOT NULL DEFAULT 0,
  `recordsFailed` INT NOT NULL DEFAULT 0,
  `watermarkBefore` VARCHAR(120) COLLATE utf8mb4_unicode_ci NULL,
  `watermarkAfter` VARCHAR(120) COLLATE utf8mb4_unicode_ci NULL,
  `status` ENUM('SUCCESS','PARTIAL','FAILED') COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'SUCCESS',
  `errorMessage` TEXT COLLATE utf8mb4_unicode_ci NULL,
  `durationMs` INT NOT NULL DEFAULT 0,
  `triggeredBy` VARCHAR(36) COLLATE utf8mb4_unicode_ci NULL,
  `startedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `completedAt` DATETIME(3) NULL,
  KEY `idx_essl_sync_conn_time` (`connectionId`, `startedAt`),
  KEY `idx_essl_sync_status` (`status`, `startedAt`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

SET FOREIGN_KEY_CHECKS = 1;
