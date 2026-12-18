-- Migration 056: Employee Auto-Sync Runs & Saved One-Time Excel Column Mappings
-- Supports SHA-256 file deduplication, one-time column mapping persistence,
-- and automatic synchronisation monitoring across Excel, CSV, SQL Server, and Bulk Photos.

CREATE TABLE IF NOT EXISTS `employee_excel_mappings` (
  `id` VARCHAR(36) NOT NULL PRIMARY KEY,
  `mappingName` VARCHAR(120) NOT NULL,
  `sourceType` VARCHAR(32) NOT NULL DEFAULT 'EXCEL',
  `columnMapJson` JSON NOT NULL,
  `defaultLocationCode` VARCHAR(16) NULL,
  `isDefault` TINYINT(1) NOT NULL DEFAULT 1,
  `createdBy` VARCHAR(36) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
);

CREATE TABLE IF NOT EXISTS `employee_sync_runs` (
  `id` VARCHAR(36) NOT NULL PRIMARY KEY,
  `sourceType` VARCHAR(32) NOT NULL,
  `fileName` VARCHAR(255) NULL,
  `fileSha256` VARCHAR(64) NULL,
  `batchRef` VARCHAR(64) NULL,
  `totalScanned` INT NOT NULL DEFAULT 0,
  `createdCount` INT NOT NULL DEFAULT 0,
  `updatedCount` INT NOT NULL DEFAULT 0,
  `skippedCount` INT NOT NULL DEFAULT 0,
  `failedCount` INT NOT NULL DEFAULT 0,
  `missingFieldsCount` INT NOT NULL DEFAULT 0,
  `status` VARCHAR(32) NOT NULL DEFAULT 'SUCCESS',
  `errorMessage` TEXT NULL,
  `detailsJson` JSON NULL,
  `triggeredBy` VARCHAR(36) NULL,
  `startedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `completedAt` DATETIME(3) NULL,
  INDEX `idx_emp_sync_hash` (`fileSha256`),
  INDEX `idx_emp_sync_started` (`startedAt`)
);
