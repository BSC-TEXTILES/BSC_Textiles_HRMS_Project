'use client';

import { useState } from 'react';
import { CheckCircle2, Download, FileWarning, ShieldCheck } from 'lucide-react';
import { EsslShell, useEssl } from '@/components/essl/EsslShell';
import { EmptyState, ErrorBanner, Panel, Pill, TableSkeleton, useEsslData } from '@/components/essl/parts';
import { Button } from '@/components/ui/Button';
import api from '@/lib/api';
import { errorText, fmtBytes, fmtDateTime } from '@/lib/esslIntegration';

interface InstallerInfo {
  available: boolean;
  canDownload: boolean;
  manifest: null | {
    productName: string;
    version: string;
    fileName: string;
    sizeBytes: number;
    sha256: string;
    builtAt: string;
    nodeRuntime: string;
    serviceWrapper: string;
    signed: boolean;
  };
}

const REQUIREMENTS = [
  'Windows 10 / 11 or Windows Server 2019 or newer, 64-bit, on the computer that runs (or can reach) the eSSL eTimeTrackLite SQL Server.',
  'Administrator rights on that computer for installation.',
  'Network access to SQL Server: TCP 1433 or the instance port; UDP 1434 when a named instance (for example SQLEXPRESS) is used without a fixed port.',
  'Outbound HTTPS (port 443) to the HRMS website. No inbound port needs to be opened.',
  'A SQL Server login with read-only access (db_datareader) to the eSSL database. Do not use "sa".',
  'A one-time enrollment code from Service Management.',
];

const STEPS: Array<[string, string]> = [
  ['Register the service', 'Service Management → Register sync service. Choose the location (BEL, DAV or SHI) and copy the enrollment code.'],
  ['Create a read-only SQL login', 'In SQL Server Management Studio on the eSSL server, create a login (for example essl_attendance_app) and give it db_datareader on the eTimeTrackLite database.'],
  ['Run the installer as administrator', 'Download it below, copy it to the eSSL computer and run it. Windows SmartScreen may warn because the file is not code-signed; check the SHA-256 checksum first.'],
  ['Enter the HRMS address and enrollment code', 'The wizard checks that the HRMS can be reached before continuing.'],
  ['Enter the SQL Server details', 'Host (for example DESKTOP-12VHNSQL), instance (SQLEXPRESS), database (etimetracklite1) and the read-only login. The wizard connects and finds the attendance tables before continuing.'],
  ['Choose location, interval and history', 'Pick the location, the polling interval (10 seconds is a good default) and how many days of past attendance to load on the first run.'],
  ['Finish', 'The Windows service "BSC HRMS Biometric Sync" is installed, starts immediately and starts with Windows. It appears as Online here within a minute.'],
];

const TROUBLESHOOTING: Array<[string, string]> = [
  ['"Cannot reach the SQL Server" or "instance not found"', 'Check the host name, that the SQL Server service and SQL Server Browser are running, and that the firewall allows TCP 1433 / UDP 1434. With a fixed port, enter the port and leave the instance empty.'],
  ['"Login failed for user"', 'SQL Server must allow SQL Server authentication (mixed mode), the login must be enabled and the password correct. For Windows authentication, enter the domain or the SQL Server computer name.'],
  ['The service shows Offline', 'On the service computer open Start → BSC HRMS Biometric Sync → Service Status. Use Start Service if it is stopped, and Collect Diagnostics to create a support file.'],
  ['IDs appear in Employee Mapping as unmapped', 'Set the biometric device ID on the employee profile, or map the ID in Employee Mapping. Held punches are recorded as soon as the ID is mapped.'],
  ['The HRMS rejects the service token', 'The service was revoked or re-registered. Issue a new enrollment code and run Configure Biometric Sync from the Start menu.'],
  ['Changing the SQL password', 'Run Configure Biometric Sync from the Start menu on the service computer. The password is stored encrypted with Windows DPAPI and never sent to the HRMS.'],
];

function InstallerBody() {
  const { can } = useEssl();
  const { data, error, loading } = useEsslData<InstallerInfo>('/essl-integration/installer');
  const [downloading, setDownloading] = useState(false);
  const [dlError, setDlError] = useState<string | null>(null);
  const m = data?.manifest;

  const download = async () => {
    if (!m) return;
    setDownloading(true);
    setDlError(null);
    try {
      const res = await api.get('/essl-integration/installer/download', { responseType: 'blob', timeout: 10 * 60_000 });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = m.fileName;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setDlError(errorText(err, 'The download failed.'));
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="space-y-5">
      <ErrorBanner message={error || dlError} />
      <Panel title="BSC HRMS Biometric Sync Setup">
        {loading && !data ? (
          <TableSkeleton rows={4} cols={3} />
        ) : !m ? (
          <EmptyState
            icon={FileWarning}
            title="The installer is not published on this server"
            hint="Build it with `npm run build:installer` in essl-sync-agent/ and copy storage/installers/essl-sync to the server (or set ESSL_INSTALLER_DIR)."
          />
        ) : (
          <div className="flex flex-col gap-5 lg:flex-row lg:items-start lg:justify-between">
            <dl className="grid flex-1 grid-cols-2 gap-x-6 gap-y-3 text-sm md:grid-cols-3">
              <div>
                <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Version</dt>
                <dd className="mt-0.5 font-semibold">{m.version}</dd>
              </div>
              <div>
                <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Size</dt>
                <dd className="mt-0.5">{fmtBytes(m.sizeBytes)}</dd>
              </div>
              <div>
                <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Built</dt>
                <dd className="mt-0.5">{fmtDateTime(m.builtAt)}</dd>
              </div>
              <div className="col-span-2 md:col-span-3">
                <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">SHA-256 checksum</dt>
                <dd className="mt-0.5 break-all font-mono text-xs">{m.sha256}</dd>
                <p className="mt-1 text-xs text-slate-500">
                  Check on the service computer with PowerShell: <code className="rounded bg-slate-100 px-1 dark:bg-slate-800">Get-FileHash &quot;{m.fileName}&quot;</code>
                </p>
              </div>
              <div>
                <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Includes</dt>
                <dd className="mt-0.5 text-xs">Node.js {m.nodeRuntime} runtime · {m.serviceWrapper}</dd>
              </div>
              <div>
                <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Code signing</dt>
                <dd className="mt-0.5">{m.signed ? <Pill tone="success">Signed</Pill> : <Pill tone="warning">Not signed</Pill>}</dd>
              </div>
            </dl>
            <div className="shrink-0 space-y-2 lg:w-64">
              {data?.canDownload && can('manage') ? (
                <Button className="w-full" onClick={download} loading={downloading}>
                  <Download className="mr-1.5 h-4 w-4" /> Download installer
                </Button>
              ) : (
                <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">Only Super Admin or Admin can download the installer.</p>
              )}
              <p className="text-xs text-slate-500">Downloads are recorded in the audit log. The installer contains no passwords, keys or tokens.</p>
            </div>
          </div>
        )}
      </Panel>

      <div className="grid gap-5 xl:grid-cols-2">
        <Panel title="Installation steps">
          <ol className="space-y-3">
            {STEPS.map(([title, text], i) => (
              <li key={title} className="flex gap-3">
                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#1346a1] text-xs font-bold text-white">{i + 1}</span>
                <div>
                  <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">{title}</p>
                  <p className="text-xs text-slate-600 dark:text-slate-300">{text}</p>
                </div>
              </li>
            ))}
          </ol>
        </Panel>
        <div className="space-y-5">
          <Panel title="System requirements">
            <ul className="space-y-2">
              {REQUIREMENTS.map((r) => (
                <li key={r} className="flex gap-2 text-xs text-slate-600 dark:text-slate-300">
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" /> {r}
                </li>
              ))}
            </ul>
          </Panel>
          <Panel title="Security">
            <ul className="space-y-2 text-xs text-slate-600 dark:text-slate-300">
              {[
                'The service only reads from SQL Server and never connects to the HRMS database; it sends attendance to the HRMS API over HTTPS.',
                'The SQL password and the HRMS token are encrypted with Windows DPAPI on that computer, in a folder only administrators and the service can read.',
                'The service runs as the low-privilege LocalService account.',
                'Each service has its own token, which rotates every 30 days and can be revoked here at any time.',
                'This installer does not include Microsoft SQL Server or grant any Microsoft licence.',
              ].map((t) => (
                <li key={t} className="flex gap-2">
                  <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#1346a1] dark:text-sky-300" /> {t}
                </li>
              ))}
            </ul>
          </Panel>
        </div>
      </div>

      <Panel title="Troubleshooting">
        <dl className="grid gap-4 md:grid-cols-2">
          {TROUBLESHOOTING.map(([q, a]) => (
            <div key={q}>
              <dt className="text-sm font-semibold text-slate-800 dark:text-slate-100">{q}</dt>
              <dd className="mt-0.5 text-xs text-slate-600 dark:text-slate-300">{a}</dd>
            </div>
          ))}
        </dl>
      </Panel>
    </div>
  );
}

export default function EsslInstallerPage() {
  return (
    <EsslShell title="Device Installer" description="Install the sync service once per location; it then runs on its own.">
      <InstallerBody />
    </EsslShell>
  );
}
