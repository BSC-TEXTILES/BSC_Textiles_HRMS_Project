/**
 * Locates the published BSC HRMS Biometric Sync installer and its manifest
 * (written by essl-sync-agent/scripts/build.mjs --installer).
 */
import fs from 'node:fs';
import path from 'node:path';

export interface InstallerManifest {
  productName: string;
  version: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  builtAt: string;
  nodeRuntime?: string;
  serviceWrapper?: string;
  signed?: boolean;
}

function installerDir(): string | null {
  const candidates = [
    process.env.ESSL_INSTALLER_DIR,
    path.resolve(process.cwd(), 'storage', 'installers', 'essl-sync'),
    path.resolve(process.cwd(), '..', 'storage', 'installers', 'essl-sync'),
  ].filter(Boolean) as string[];
  return candidates.find((d) => fs.existsSync(path.join(d, 'manifest.json'))) || null;
}

/** The manifest and its folder, or null when no installer file is published. */
export function readInstallerManifest(): { dir: string; manifest: InstallerManifest } | null {
  const dir = installerDir();
  if (!dir) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const file = path.join(dir, path.basename(String(manifest.fileName || '')));
    if (!manifest.fileName || !fs.existsSync(file)) return null;
    return { dir, manifest };
  } catch {
    return null;
  }
}

let cached: { at: number; version: string | null } | null = null;

/** Latest published agent version, re-read at most once a minute (used by every heartbeat). */
export function latestAgentVersion(): string | null {
  if (cached && Date.now() - cached.at < 60_000) return cached.version;
  const found = readInstallerManifest();
  cached = { at: Date.now(), version: found ? String(found.manifest.version) : null };
  return cached.version;
}
