-- ===========================================================================
-- 054: KIOSK DEVICE MANAGEMENT & MULTI-SHOWROOM TERMINAL SEEDS
-- Registers canonical showroom terminals for Davanagere, Belagavi, and Shivamogga
-- ===========================================================================

-- 1. Ensure Kiosk Device Table
CREATE TABLE IF NOT EXISTS `kiosk_device` (
  `id` VARCHAR(191) NOT NULL,
  `deviceCode` VARCHAR(191) NOT NULL,
  `name` VARCHAR(191) NOT NULL,
  `locationId` VARCHAR(191) NOT NULL,
  `pinHash` VARCHAR(191) NOT NULL,
  `status` VARCHAR(50) NOT NULL DEFAULT 'ACTIVE',
  `lastHeartbeat` DATETIME(3) NULL,
  `ipAddress` VARCHAR(191) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `KioskDevice_deviceCode_key` (`deviceCode`),
  KEY `KioskDevice_locationId_idx` (`locationId`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Multi-Angle Face Registration Samples
CREATE TABLE IF NOT EXISTS `face_registration_sample` (
  `id` VARCHAR(191) NOT NULL,
  `employeeId` VARCHAR(191) NOT NULL,
  `pose` VARCHAR(50) NOT NULL DEFAULT 'STRAIGHT',
  `embedding` LONGTEXT NOT NULL,
  `qualityScore` DECIMAL(5,2) NOT NULL DEFAULT 95.00,
  `livenessScore` DECIMAL(5,2) NOT NULL DEFAULT 99.00,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `FaceSample_employeeId_idx` (`employeeId`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Seed Canonical Kiosk Devices (DAV-KIOSK-01, BEL-KIOSK-01, SHI-KIOSK-01) with PIN 1234
-- PIN 1234 SHA256: 03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4
INSERT INTO `kiosk_device` (`id`, `deviceCode`, `name`, `locationId`, `pinHash`, `status`, `lastHeartbeat`, `createdAt`, `updatedAt`)
SELECT 
  'kiosk_dav_01', 
  'DAV-KIOSK-01', 
  'Davanagere Showroom Main Kiosk', 
  (SELECT `id` FROM `location` WHERE `code` = 'DAV' LIMIT 1), 
  '03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4', 
  'ACTIVE', 
  NOW(3), 
  NOW(3), 
  NOW(3)
WHERE NOT EXISTS (SELECT 1 FROM `kiosk_device` WHERE `deviceCode` = 'DAV-KIOSK-01');

INSERT INTO `kiosk_device` (`id`, `deviceCode`, `name`, `locationId`, `pinHash`, `status`, `lastHeartbeat`, `createdAt`, `updatedAt`)
SELECT 
  'kiosk_bel_01', 
  'BEL-KIOSK-01', 
  'Belagavi Showroom Main Kiosk', 
  (SELECT `id` FROM `location` WHERE `code` = 'BEL' LIMIT 1), 
  '03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4', 
  'ACTIVE', 
  NOW(3), 
  NOW(3), 
  NOW(3)
WHERE NOT EXISTS (SELECT 1 FROM `kiosk_device` WHERE `deviceCode` = 'BEL-KIOSK-01');

INSERT INTO `kiosk_device` (`id`, `deviceCode`, `name`, `locationId`, `pinHash`, `status`, `lastHeartbeat`, `createdAt`, `updatedAt`)
SELECT 
  'kiosk_shi_01', 
  'SHI-KIOSK-01', 
  'Shivamogga Showroom Main Kiosk', 
  (SELECT `id` FROM `location` WHERE `code` = 'SHI' LIMIT 1), 
  '03ac674216f3e15c761ee1a5e255f067953623c8b388b4459e13f978d7c846f4', 
  'ACTIVE', 
  NOW(3), 
  NOW(3), 
  NOW(3)
WHERE NOT EXISTS (SELECT 1 FROM `kiosk_device` WHERE `deviceCode` = 'SHI-KIOSK-01');
