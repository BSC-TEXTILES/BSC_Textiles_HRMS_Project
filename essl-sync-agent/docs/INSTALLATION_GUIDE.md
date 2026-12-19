# BSC HRMS Biometric Sync — Installation Guide

BSC HRMS Biometric Sync is a Windows service. It reads attendance punches from the eSSL eTimeTrackLite database in Microsoft SQL Server and sends them to the BSC HRMS website over HTTPS. Once it is installed and configured, it runs by itself and starts with Windows. No Excel, CSV or manual import is needed.

```
eSSL terminals ──▶ eTimeTrackLite ──▶ SQL Server ──read──▶ Sync service ──HTTPS──▶ HRMS
```

Install **one service per location** (BEL, DAV, SHI), on the computer that runs the eSSL SQL Server or on another computer that can reach it.

---

## 1. Before you start

| Need | Details |
| --- | --- |
| Windows | Windows 10/11 or Windows Server 2019+, 64-bit. You must be an administrator. |
| SQL Server access | TCP 1433 (or the instance's port). For a named instance such as `SQLEXPRESS` without a fixed port, also UDP 1434 and the **SQL Server Browser** service. |
| Internet | Outbound HTTPS (443) to the HRMS website. No inbound port is opened. |
| SQL login | A read-only login (see 2). Do not use `sa`. |
| Enrollment code | From HRMS → eSSL Biometric Integration → **Service Management** → **Register sync service**. It is valid for one installation and 48 hours. |

This setup does **not** include Microsoft SQL Server and grants no Microsoft licence. eSSL eTimeTrackLite and SQL Server must already be installed and licensed.

## 2. Create a read-only SQL Server login

In SQL Server Management Studio on the eSSL server, connected as an administrator:

```sql
CREATE LOGIN essl_attendance_app WITH PASSWORD = '<a strong password>', CHECK_POLICY = ON;
USE etimetracklite1;   -- your eSSL database name
CREATE USER essl_attendance_app FOR LOGIN essl_attendance_app;
ALTER ROLE db_datareader ADD MEMBER essl_attendance_app;
```

SQL Server must allow **SQL Server and Windows Authentication** (server Properties → Security). The service never writes to the eSSL database.

To use Windows authentication instead, give a Windows account `db_datareader` on the database and choose *Windows authentication* in the wizard. Enter that account's domain, or the SQL Server computer name for a local account.

## 3. Run the installer

1. Download **BSC HRMS Biometric Sync Setup &lt;version&gt;.exe** from HRMS → eSSL Biometric Integration → **Device Installer**. Only Super Admin and Admin can download it.
2. Optional but recommended: verify the file against the SHA-256 shown on that page:
   `Get-FileHash ".\BSC HRMS Biometric Sync Setup 1.0.0.exe"`
3. Right-click → **Run as administrator**. The installer is not code-signed, so Windows SmartScreen may warn; choose *More info → Run anyway* once the checksum matches.
4. Work through the wizard. Each page is checked against the real servers before you can continue:

| Page | What to enter |
| --- | --- |
| HRMS connection | The HRMS address (`https://…`) and the enrollment code. |
| Microsoft SQL Server | Host (for example `DESKTOP-12VHNSQL`), instance (for example `SQLEXPRESS`; empty for the default instance), TCP port (only if fixed), database (for example `etimetracklite1`). |
| Connection security | *Encrypt* if SQL Server has a certificate; *Trust server certificate* for SQL Server's self-signed certificate. |
| Authentication / credentials | SQL login and password, or Windows account and domain. The wizard connects and finds the attendance tables. |
| Location | BEL, DAV or SHI. It must match the location the service was registered for. |
| Synchronisation | Polling interval (5–300 s, default 10) and days of past attendance to load on the first run (default 31). |

5. On the last page the wizard registers with the HRMS, saves the configuration, installs the service and starts it. In HRMS → Service Management the service shows **Online** within a minute.

The wizard deletes its temporary file containing the password as soon as it has been read.

## 4. What gets installed

| Item | Location |
| --- | --- |
| Program | `C:\Program Files\BSC HRMS\Biometric Sync` |
| Windows service | **BSC HRMS Biometric Sync** (`BSCHRMSBiometricSync`). Runs as *LocalService*, starts automatically (delayed) and restarts itself after a failure. |
| Configuration, encrypted credentials, queue, logs | `C:\ProgramData\BSC HRMS\Biometric Sync`. Only Administrators, SYSTEM and the service can read it. |
| Start menu | Configure, Test Connections, Service Status, Start/Stop/Restart Service, Collect Diagnostics, Open Logs, this guide, Uninstall. Each tool asks for administrator rights. |

The SQL password and the HRMS token are encrypted with Windows **DPAPI** (machine scope). They are never stored in plain text and never sent to the HRMS website.

## 5. How synchronisation works

- **Initial sync.** It reads past attendance from the chosen start date, newest monthly tables included.
- **Continuous sync.** It checks for new punches every polling interval, reading by the eSSL transaction ID (`DeviceLogId`), so each punch is read once. Rows that commit late are picked up through gap tracking.
- **Durable queue.** Punches are written to disk before the read position advances. A network or HRMS outage only delays uploads; it never loses them. Retries use exponential back-off (2 s up to 5 min).
- **No duplicates.** Each punch carries a stable source key, and the HRMS skips anything it has already stored. Re-reading history is therefore safe.
- **Employee matching.** On the HRMS: (1) the biometric device ID on the employee profile, (2) the HRMS employee ID, (3) a verified mapping. Punches from unknown IDs are held for HR in **Employee Mapping**, never discarded.
- **Remote control.** Admins can pause, resume, restart, re-read history, retry failed records, refresh the employee/terminal lists, collect diagnostics and rotate the token. These commands arrive with the next heartbeat (every 30 s).
- **Token rotation.** The HRMS token rotates automatically every 30 days.

## 6. Everyday administration (on the service computer)

| Task | Start menu item | Command line (admin prompt, in the program folder) |
| --- | --- | --- |
| Is it running? | Service Status | `bsc-essl-sync.exe status` |
| Check SQL Server and HRMS connections | Test Connections | `bsc-essl-sync.exe test` |
| Change SQL password / server / HRMS address | Configure Biometric Sync | `bsc-essl-sync.exe configure` |
| Start / stop / restart | Start / Stop / Restart Service | `bsc-essl-sync.exe service start` (or `stop`, `restart`) |
| Support file (no passwords) | Collect Diagnostics | `bsc-essl-sync.exe diagnostics` |
| Logs | Open Logs | `C:\ProgramData\BSC HRMS\Biometric Sync\logs` (14 days kept) |

A stopped service cannot receive commands from the website. Start it here, or restart the computer: the service starts with Windows.

## 7. Upgrading

Run the new installer as administrator and choose **Keep the current configuration**. The service is stopped, upgraded and started again. Its read position and any punches waiting to upload are kept. Service Management shows **vX.Y.Z available** when a newer installer is published.

## 8. Moving or reinstalling

- **Reconfigure on the same computer.** Issue a **New enrollment code (reinstall)** in Service Management, then run *Configure Biometric Sync*, or rerun the installer and choose *Reconfigure*.
- **Moving to another computer.** Uninstall on the old computer, issue a new enrollment code, and install on the new one. Punches already in the HRMS are recognised as duplicates.

## 9. Uninstalling

Use *Uninstall* in the Start menu, or Windows Settings → Apps. The service is stopped and removed. You are then asked whether to delete the configuration, encrypted credentials, logs and queue. If attendance is still waiting to upload, the question says so; answer **No** to keep it. To stop the HRMS accepting this computer, **Revoke** the service in Service Management (Super Admin).

## 10. Troubleshooting

| Symptom | What to check |
| --- | --- |
| `getaddrinfo ENOTFOUND` / `Failed to lookup instance` | Host name is right; SQL Server Browser is running (named instance); UDP 1434 is open; or enter the fixed TCP port and leave the instance empty. |
| `Login failed for user` | Mixed-mode authentication is enabled, the login is enabled, the password is correct, and the user is mapped to the eSSL database. |
| Timeout | TCP/IP is enabled for the instance (SQL Server Configuration Manager) and the firewall allows the port. |
| Certificate / TLS error | Tick *Trust server certificate* for the self-signed certificate, or install a trusted one. |
| HRMS address rejected | It must start with `https://`. Check the address opens in a browser on this computer and that a proxy is not blocking it. |
| `Enrollment code is not valid` | Codes are single-use and expire after 48 hours. Issue a new one in Service Management. |
| Service shows Offline in HRMS | Run *Service Status*. If stopped, *Start Service*. If running, run *Test Connections* (internet, proxy, firewall). |
| `HRMS rejected the agent token` | The service was revoked or re-enrolled elsewhere. Issue a new code and run *Configure Biometric Sync*. |
| Punches in eSSL but not in HRMS attendance | Check Employee Mapping for unmapped IDs, and Synchronization Logs for failed records. |
| Anything else | Run *Collect Diagnostics* and send the zip from `C:\ProgramData\BSC HRMS\Biometric Sync\diagnostics` to BSC IT. It contains no passwords or tokens. |
