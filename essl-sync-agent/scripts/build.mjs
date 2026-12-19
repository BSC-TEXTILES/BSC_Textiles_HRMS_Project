/**
 * Build the sync service.
 *
 *   node scripts/build.mjs              bundle + single executable (dist/app/bsc-essl-sync.exe)
 *   node scripts/build.mjs --installer  …then compile the Inno Setup installer and publish it
 *                                       to storage/installers/essl-sync with a manifest
 *
 * The executable is a Node.js Single Executable Application built from the
 * Node.js runtime running this script (MIT licence). WinSW (MIT) is downloaded
 * once, verified against a pinned SHA-256 and cached in build/cache.
 */
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(root, '..');
const dist = path.join(root, 'dist');
const app = path.join(dist, 'app');
const cache = path.join(root, 'build', 'cache');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

const WINSW = {
  version: '2.12.0',
  url: 'https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe',
  file: 'WinSW-x64-2.12.0.exe',
  sha256: process.env.WINSW_SHA256 || null,
  licenseUrl: 'https://raw.githubusercontent.com/winsw/winsw/v2.12.0/LICENSE.txt',
};

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function step(msg) {
  console.log(`\n▶ ${msg}`);
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Download failed ${res.status} ${url}`);
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

// Version check: the source constant must match package.json.
const pathsTs = fs.readFileSync(path.join(root, 'src', 'paths.ts'), 'utf8');
const srcVersion = /AGENT_VERSION = '([^']+)'/.exec(pathsTs)?.[1];
if (srcVersion !== pkg.version) {
  throw new Error(`Version mismatch: package.json ${pkg.version} vs src/paths.ts ${srcVersion}`);
}

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(app, { recursive: true });
fs.mkdirSync(cache, { recursive: true });

step('Bundling with esbuild');
await build({
  entryPoints: [path.join(root, 'src', 'main.ts')],
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  outfile: path.join(dist, 'agent.cjs'),
  sourcemap: false,
  minify: false,
  legalComments: 'external',
  logLevel: 'warning',
  define: { 'process.env.NODE_ENV': '"production"' },
});

step(`Building single executable with Node.js ${process.version}`);
const seaConfig = path.join(dist, 'sea-config.json');
fs.writeFileSync(
  seaConfig,
  JSON.stringify({
    main: path.join(dist, 'agent.cjs'),
    output: path.join(app, 'bsc-essl-sync.exe'),
    disableExperimentalSEAWarning: true,
    useCodeCache: false,
    useSnapshot: false,
  })
);
execFileSync(process.execPath, ['--build-sea', seaConfig], { stdio: 'inherit' });
const exe = path.join(app, 'bsc-essl-sync.exe');
if (!fs.existsSync(exe)) throw new Error('SEA build did not produce bsc-essl-sync.exe');
const v = execFileSync(exe, ['version'], { encoding: 'utf8' }).trim();
if (v !== pkg.version) throw new Error(`Built executable reports version ${v}, expected ${pkg.version}`);
console.log(`  ${exe} (${(fs.statSync(exe).size / 1048576).toFixed(1)} MB) reports ${v}`);

step(`WinSW ${WINSW.version} service wrapper`);
const winswCached = path.join(cache, WINSW.file);
if (!fs.existsSync(winswCached)) {
  console.log(`  downloading ${WINSW.url}`);
  await download(WINSW.url, winswCached);
}
const winswHash = sha256(winswCached);
const pinFile = path.join(root, 'installer', 'winsw.sha256');
const pinned = WINSW.sha256 || (fs.existsSync(pinFile) ? fs.readFileSync(pinFile, 'utf8').trim() : null);
if (pinned && pinned !== winswHash) throw new Error(`WinSW checksum mismatch: expected ${pinned}, got ${winswHash}`);
if (!pinned) {
  fs.writeFileSync(pinFile, `${winswHash}\n`);
  console.log(`  pinned SHA-256 ${winswHash} in installer/winsw.sha256 (verify against the GitHub release before shipping)`);
}
fs.copyFileSync(winswCached, path.join(app, 'BSCHRMSBiometricSync.exe'));
fs.copyFileSync(path.join(root, 'installer', 'BSCHRMSBiometricSync.xml'), path.join(app, 'BSCHRMSBiometricSync.xml'));

step('Licences and documentation');
const licDir = path.join(app, 'licenses');
fs.mkdirSync(licDir, { recursive: true });
const winswLic = path.join(cache, 'WinSW-LICENSE.txt');
if (!fs.existsSync(winswLic)) await download(WINSW.licenseUrl, winswLic);
fs.copyFileSync(winswLic, path.join(licDir, 'WinSW-LICENSE.txt'));
const nodeLicense = path.join(path.dirname(process.execPath), 'LICENSE');
if (fs.existsSync(nodeLicense)) fs.copyFileSync(nodeLicense, path.join(licDir, 'Node.js-LICENSE.txt'));
for (const mod of ['mssql', 'tedious']) {
  for (const name of ['LICENSE', 'LICENSE.md', 'LICENSE.txt']) {
    const f = path.join(repo, 'node_modules', mod, name);
    if (fs.existsSync(f)) {
      fs.copyFileSync(f, path.join(licDir, `${mod}-LICENSE.txt`));
      break;
    }
  }
}
const legal = path.join(dist, 'agent.cjs.LEGAL.txt');
if (fs.existsSync(legal)) fs.copyFileSync(legal, path.join(licDir, 'bundled-third-party-notices.txt'));
fs.copyFileSync(path.join(root, 'installer', 'THIRD-PARTY-NOTICES.txt'), path.join(app, 'THIRD-PARTY-NOTICES.txt'));
fs.copyFileSync(path.join(root, 'docs', 'INSTALLATION_GUIDE.md'), path.join(app, 'INSTALLATION_GUIDE.md'));

if (!process.argv.includes('--installer')) {
  console.log('\nDone (executable only). Use --installer to build Setup.exe.');
  process.exit(0);
}

step('Compiling the installer with Inno Setup');
const isccCandidates = [
  process.env.ISCC,
  path.join(root, 'build', 'tools', 'InnoSetup', 'ISCC.exe'),
  'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
  'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Inno Setup 6', 'ISCC.exe'),
].filter(Boolean);
const iscc = isccCandidates.find((p) => fs.existsSync(p));
if (!iscc) throw new Error(`Inno Setup 6 (ISCC.exe) not found. Looked in:\n  ${isccCandidates.join('\n  ')}`);
const outDir = path.join(dist, 'installer');
execFileSync(iscc, [`/DAppVersion=${pkg.version}`, `/DSourceDir=${app}`, `/O${outDir}`, path.join(root, 'installer', 'BSC-HRMS-Biometric-Sync.iss')], {
  stdio: 'inherit',
});
const setupName = `BSC HRMS Biometric Sync Setup ${pkg.version}.exe`;
const setup = path.join(outDir, setupName);
if (!fs.existsSync(setup)) throw new Error(`Installer not produced: ${setup}`);

step('Publishing to storage/installers/essl-sync');
const publish = path.join(repo, 'storage', 'installers', 'essl-sync');
fs.mkdirSync(publish, { recursive: true });
for (const f of fs.readdirSync(publish)) if (/\.exe$/i.test(f)) fs.rmSync(path.join(publish, f));
fs.copyFileSync(setup, path.join(publish, setupName));
const manifest = {
  productName: 'BSC HRMS Biometric Sync',
  version: pkg.version,
  fileName: setupName,
  sizeBytes: fs.statSync(setup).size,
  sha256: sha256(setup),
  builtAt: new Date().toISOString(),
  nodeRuntime: process.version,
  serviceWrapper: `WinSW ${WINSW.version}`,
  signed: false,
};
fs.writeFileSync(path.join(publish, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(`  ${setupName}  ${(manifest.sizeBytes / 1048576).toFixed(1)} MB  sha256 ${manifest.sha256}`);
