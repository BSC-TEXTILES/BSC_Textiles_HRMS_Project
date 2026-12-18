/**
 * ESSL SQL Server Integration Unit Tests
 * Verifies AES-256-GCM credential encryption, SQL identifier sanitization,
 * and automatic ESSL eTimeTrackLite / SmartOffice schema detection.
 */
import assert from 'node:assert/strict';
import {
  encryptSqlPassword,
  decryptSqlPassword,
  sanitizeSqlIdentifier,
  parseSqlServerTarget,
  instantToSqlServerWallDate,
  sqlServerValueToWallString,
  normalizeEsslSqlPunchState,
  EsslSqlServerService,
} from '../services/esslSqlServerService.js';

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  console.log(`  ✔ ${name}`);
  passed++;
}

console.log('🧪 ESSL SQL SERVER INTEGRATION TESTS');

test('AES-256-GCM password encryption round-trip', () => {
  const secret = 'eSSL_S3rv3r!2026#Prod';
  const encrypted = encryptSqlPassword(secret);
  assert.notEqual(encrypted, secret);
  assert.equal(encrypted.split(':').length, 3);
  assert.equal(decryptSqlPassword(encrypted), secret);
});

test('SQL identifier sanitizer accepts valid schema.table names and blocks injection', () => {
  assert.equal(sanitizeSqlIdentifier('dbo.DeviceLogs_12_2026', 'table'), '[dbo].[DeviceLogs_12_2026]');
  assert.equal(sanitizeSqlIdentifier('[dbo].[UserId]', 'col'), '[dbo].[UserId]');
  assert.throws(() => sanitizeSqlIdentifier('DeviceLogs; DROP TABLE Users;--', 'table'));
  assert.throws(() => sanitizeSqlIdentifier('', 'table'));
});

test('detectEsslMapping auto-detects eTimeTrackLite monthly tables, Employees, and Devices', () => {
  const mapping = EsslSqlServerService.detectEsslMapping([
    {
      schema: 'dbo',
      name: 'DeviceLogs_12_2026',
      columns: [
        { name: 'DeviceLogId', dataType: 'int' },
        { name: 'DeviceId', dataType: 'int' },
        { name: 'UserId', dataType: 'nvarchar' },
        { name: 'LogDate', dataType: 'datetime' },
        { name: 'Direction', dataType: 'nvarchar' },
        { name: 'C1', dataType: 'nvarchar' },
      ],
    },
    {
      schema: 'dbo',
      name: 'Employees',
      columns: [
        { name: 'EmployeeId', dataType: 'int' },
        { name: 'EmployeeCode', dataType: 'nvarchar' },
        { name: 'EmployeeName', dataType: 'nvarchar' },
      ],
    },
    {
      schema: 'dbo',
      name: 'Devices',
      columns: [
        { name: 'DeviceId', dataType: 'int' },
        { name: 'DeviceFName', dataType: 'nvarchar' },
        { name: 'SerialNumber', dataType: 'nvarchar' },
        { name: 'IpAddress', dataType: 'nvarchar' },
      ],
    },
  ]);

  assert.ok(mapping, 'Expected mapping to be detected');
  assert.equal(mapping!.monthlyTablePattern, 'dbo.DeviceLogs_{M}_{YYYY}');
  assert.equal(mapping!.employeeCodeColumn, 'UserId');
  assert.equal(mapping!.punchTimeColumn, 'LogDate');
  assert.equal(mapping!.deviceSerialColumn, 'DeviceId');
  assert.equal(mapping!.verifyModeColumn, undefined);
  assert.equal(mapping!.punchStateColumn, 'Direction');
  assert.equal(mapping!.employeesTable, 'dbo.Employees');
  assert.equal(mapping!.devicesTable, 'dbo.Devices');
});

test('SQL Server wall-clock DATETIME conversion preserves IST without 5:30h shift', () => {
  // 04:00:00Z is 09:30:00 IST
  const utcInstant = new Date('2026-12-18T04:00:00.000Z');
  const wallDate = instantToSqlServerWallDate(utcInstant, 'Asia/Kolkata');
  assert.equal(wallDate.toISOString(), '2026-12-18T09:30:00.000Z');
  assert.equal(sqlServerValueToWallString(wallDate), '2026-12-18 09:30:00');
});

test('normalizeEsslSqlPunchState maps Direction/C1 strings to ZK punchState codes', () => {
  assert.equal(normalizeEsslSqlPunchState('in'), 0);
  assert.equal(normalizeEsslSqlPunchState('OUT'), 1);
  assert.equal(normalizeEsslSqlPunchState('0'), 0);
  assert.equal(normalizeEsslSqlPunchState('1'), 1);
  assert.equal(normalizeEsslSqlPunchState(null), null);
});

test('parseSqlServerTarget splits HOST\\INSTANCE and omits fixed port for named instances', () => {
  const named = parseSqlServerTarget('DESKTOP-12VHNSQL\\SQLEXPRESS', 1433);
  assert.equal(named.server, 'DESKTOP-12VHNSQL');
  assert.equal(named.instanceName, 'SQLEXPRESS');
  assert.equal(named.port, undefined);

  const ip = parseSqlServerTarget('192.168.100.50', 1433);
  assert.equal(ip.server, '192.168.100.50');
  assert.equal(ip.instanceName, undefined);
  assert.equal(ip.port, 1433);
});

console.log(`🎉 All ${passed} ESSL SQL Server integration tests passed.`);
