/**
 * Employee photograph synchronisation.
 *
 * Safety rules — a photo is only ever attached to an employee when:
 *   1. the Employee ID is known exactly (file name such as `000123.jpg` /
 *      `000123_ravi.png`, the row of a verified sync record, or an explicit
 *      upload for that employee) — never by name similarity;
 *   2. the bytes decode as a real JPEG/PNG/WebP image of a sensible size.
 *
 * Storage (all private — nothing here is served statically):
 *   uploads/employee-photos/<code>/original-<hash>.<ext>  untouched original, kept forever
 *   uploads/employee-photos/<code>/avatar.png              optimised (≤ 600×800)
 *   uploads/employee-photos/<code>/thumb.webp              160×160 thumbnail
 *   uploads/employee-photos/<code>/archive/…               any photo this replaced
 * The optimised avatar is also written where profiles, ID cards and the face
 * kiosk already read it (`<employee folder>/photos/avatar.png` and
 * `uploads/photos/<code>_avatar.png`), so every module shows the same image.
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import JSZip from 'jszip';
import { UserUploadService } from '../userUploadService.js';
import { exec, newId, q1, sha256 } from './db.js';
import { emitEmployeesChanged } from './events.js';

export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export const MAX_ZIP_BYTES = 250 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 3000;
const MIN_DIMENSION = 80;
const IMAGE_EXT = /\.(jpe?g|png|webp)$/i;

export type PhotoSource = 'BULK_UPLOAD' | 'EXCEL_REFERENCE' | 'EXCEL_EMBEDDED' | 'SOURCE_FOLDER';
export type PhotoStatus = 'UPDATED' | 'UNCHANGED' | 'REJECTED' | 'KEPT_EXISTING';

export interface PhotoResult {
  status: PhotoStatus;
  sourceName: string;
  employeeCode: string | null;
  employeeName: string | null;
  employeeId?: string;
  message: string;
}

export interface PhotoActor {
  userId: string;
  userName: string;
}

export function photoRoot(): string {
  return path.resolve(process.env.EMPLOYEE_PHOTO_DIR || path.join(process.cwd(), 'uploads', 'employee-photos'));
}

/** `000123.jpg`, `000123_ravi.png`, `000123 - Ravi.jpeg` → `000123`. */
export function employeeCodeFromFileName(fileName: string): string | null {
  const base = path.basename(String(fileName || '')).replace(/\.[^.]+$/, '').trim();
  const m = base.match(/^(\d{1,30})(?:$|[\s_\-().])/);
  return m ? m[1] : null;
}

function safeCodeDir(code: string): string {
  if (!/^[0-9A-Za-z-]{1,30}$/.test(code)) throw new Error('Unsafe employee code for storage path');
  return path.join(photoRoot(), code);
}

async function writeFileAtomic(target: string, data: Buffer): Promise<void> {
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, data);
  await fs.promises.rename(tmp, target);
}

async function record(
  result: PhotoResult,
  extra: { source: PhotoSource; hash?: string; originalPath?: string; width?: number; height?: number; actor: PhotoActor }
): Promise<void> {
  try {
    await exec(
      `INSERT INTO excel_sync_photo (id, employee_id, employee_code, file_hash, original_path, source, source_name, status, message, width, height, uploaded_by, uploaded_by_name, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newId(), result.employeeId || null, result.employeeCode, extra.hash || null, extra.originalPath || null, extra.source,
        result.sourceName.slice(0, 500), result.status, result.message.slice(0, 500), extra.width ?? null, extra.height ?? null,
        extra.actor.userId, extra.actor.userName, new Date(),
      ]
    );
  } catch (err: any) {
    console.warn('[PhotoSync] ledger write failed:', err?.message);
  }
}

export interface SyncPhotoInput {
  buffer: Buffer;
  sourceName: string;
  source: PhotoSource;
  actor: PhotoActor;
  /** Known only when the photo belongs to an already verified record. */
  employeeCode?: string;
  replacePolicy?: 'REPLACE' | 'KEEP_EXISTING';
  /** Callers that batch many photos emit one live event themselves. */
  silent?: boolean;
  jobRef?: string;
}

export async function syncEmployeePhoto(input: SyncPhotoInput): Promise<PhotoResult> {
  const sourceName = path.basename(input.sourceName || 'photo');
  const code = (input.employeeCode || employeeCodeFromFileName(sourceName) || '').trim();
  const base: PhotoResult = { status: 'REJECTED', sourceName, employeeCode: code || null, employeeName: null, message: '' };

  if (!code) {
    base.message = 'File name must start with the Employee ID (for example 000123.jpg)';
    await record(base, { source: input.source, actor: input.actor });
    return base;
  }

  const emp: any = await q1('SELECT id, employeeCode, fullName, photoUrl FROM employee WHERE employeeCode = ? LIMIT 1', [code]);
  if (!emp) {
    base.message = `No employee has the ID ${code}; the photo was not attached to anyone`;
    await record(base, { source: input.source, actor: input.actor });
    return base;
  }
  base.employeeId = emp.id;
  base.employeeName = emp.fullName;

  if (!input.buffer?.length || input.buffer.length > MAX_PHOTO_BYTES) {
    base.message = `Photo must be between 1 byte and ${MAX_PHOTO_BYTES / 1024 / 1024} MB`;
    await record(base, { source: input.source, actor: input.actor });
    return base;
  }

  let meta: sharp.Metadata;
  try {
    meta = await sharp(input.buffer, { failOn: 'error', limitInputPixels: 60_000_000 }).metadata();
  } catch {
    base.message = 'The file is not a readable image';
    await record(base, { source: input.source, actor: input.actor });
    return base;
  }
  if (!meta.format || !['jpeg', 'png', 'webp'].includes(meta.format)) {
    base.message = `Unsupported image type "${meta.format || 'unknown'}" — use JPG, PNG or WebP`;
    await record(base, { source: input.source, actor: input.actor });
    return base;
  }
  if ((meta.width || 0) < MIN_DIMENSION || (meta.height || 0) < MIN_DIMENSION) {
    base.message = `Image is too small (${meta.width}×${meta.height}); at least ${MIN_DIMENSION}×${MIN_DIMENSION} pixels is required`;
    await record(base, { source: input.source, actor: input.actor });
    return base;
  }
  if ((meta.pages || 1) > 1) {
    base.message = 'Animated or multi-page images are not accepted as employee photos';
    await record(base, { source: input.source, actor: input.actor });
    return base;
  }

  const hash = sha256(input.buffer);
  const last: any = await q1(
    `SELECT file_hash FROM excel_sync_photo WHERE employee_code = ? AND status = 'UPDATED' ORDER BY created_at DESC LIMIT 1`,
    [code]
  );
  if (last?.file_hash === hash) {
    base.status = 'UNCHANGED';
    base.message = 'This photo is already the employee\'s current photo';
    return base;
  }

  const dir = safeCodeDir(code);
  const avatarPath = path.join(dir, 'avatar.png');
  const hasExisting = Boolean(emp.photoUrl) || fs.existsSync(avatarPath);
  if (hasExisting && input.replacePolicy === 'KEEP_EXISTING') {
    base.status = 'KEPT_EXISTING';
    base.message = 'The employee already has a photo; the configuration keeps existing photos';
    await record(base, { source: input.source, hash, actor: input.actor, width: meta.width, height: meta.height });
    return base;
  }

  const avatar = await sharp(input.buffer)
    .rotate()
    .resize(600, 800, { fit: 'inside', withoutEnlargement: true })
    .png({ compressionLevel: 9 })
    .toBuffer();
  const thumb = await sharp(input.buffer)
    .rotate()
    .resize(160, 160, { fit: 'cover', position: 'attention' })
    .webp({ quality: 80 })
    .toBuffer();

  const ext = meta.format === 'jpeg' ? 'jpg' : meta.format;
  const originalPath = path.join(dir, `original-${hash.slice(0, 16)}.${ext}`);
  await fs.promises.mkdir(path.join(dir, 'archive'), { recursive: true });

  // Archive the photo being replaced (including one set by face enrolment).
  const userFolders = UserUploadService.ensureUserFolder(emp.fullName || 'Employee', emp.employeeCode);
  const previous = [avatarPath, ...userFolders.map((f) => path.join(f, 'photos', 'avatar.png'))].find((p) => fs.existsSync(p));
  if (previous) {
    await fs.promises.copyFile(previous, path.join(dir, 'archive', `avatar-${Date.now()}.png`)).catch(() => {});
  }

  if (!fs.existsSync(originalPath)) await writeFileAtomic(originalPath, input.buffer);
  await writeFileAtomic(avatarPath, avatar);
  await writeFileAtomic(path.join(dir, 'thumb.webp'), thumb);
  for (const folder of userFolders) {
    await writeFileAtomic(path.join(folder, 'photos', 'avatar.png'), avatar).catch(() => {});
  }
  const globalDir = path.resolve(process.cwd(), 'uploads', 'photos');
  await writeFileAtomic(path.join(globalDir, `${emp.employeeCode}_avatar.png`), avatar).catch(() => {});

  // The version suffix makes browsers and the ID-card renderer fetch the new image.
  const photoUrl = `/api/employees/${emp.id}/photo?v=${hash.slice(0, 12)}`;
  await exec('UPDATE employee SET photoUrl = ?, updatedAt = ? WHERE id = ?', [photoUrl, new Date(), emp.id]);
  await exec(
    `INSERT INTO employee_field_change (id, employee_id, employee_code, employee_name, field_name, old_value, new_value, source, source_ref, changed_by, changed_by_name, changed_at)
     VALUES (?, ?, ?, ?, 'photo', ?, ?, 'PHOTO_SYNC', ?, ?, ?, ?)`,
    [
      newId(), emp.id, emp.employeeCode, emp.fullName, hasExisting ? 'previous photo (archived)' : '(none)',
      `${input.source.toLowerCase().replace(/_/g, ' ')}: ${sourceName}`.slice(0, 500), input.jobRef || null,
      input.actor.userId, input.actor.userName, new Date(),
    ]
  );

  base.status = 'UPDATED';
  base.message = hasExisting ? 'Photo replaced (previous photo archived)' : 'Photo added';
  await record(base, { source: input.source, hash, originalPath, actor: input.actor, width: meta.width, height: meta.height });
  if (!input.silent) emitEmployeesChanged({ jobRef: input.jobRef || 'PHOTO', created: 0, updated: 1, employeeIds: [emp.id] });
  return base;
}

/** A single image, or a ZIP of images named by Employee ID. */
export async function syncPhotoUpload(
  buffer: Buffer,
  fileName: string,
  actor: PhotoActor,
  replacePolicy: 'REPLACE' | 'KEEP_EXISTING'
): Promise<PhotoResult[]> {
  const isZip = buffer.length > 4 && buffer[0] === 0x50 && buffer[1] === 0x4b;
  if (!isZip) {
    if (!IMAGE_EXT.test(fileName)) {
      return [{ status: 'REJECTED', sourceName: path.basename(fileName), employeeCode: null, employeeName: null, message: 'Only JPG, PNG, WebP images or a ZIP of images are accepted' }];
    }
    return [await syncEmployeePhoto({ buffer, sourceName: fileName, source: 'BULK_UPLOAD', actor, replacePolicy })];
  }
  if (buffer.length > MAX_ZIP_BYTES) throw Object.assign(new Error('The ZIP file is larger than 250 MB'), { status: 413 });

  const zip = await JSZip.loadAsync(buffer);
  const entries = Object.values(zip.files).filter((f) => !f.dir && IMAGE_EXT.test(f.name) && !/(^|\/)(__MACOSX|\.)/.test(f.name));
  if (entries.length > MAX_ZIP_ENTRIES) throw Object.assign(new Error(`The ZIP contains more than ${MAX_ZIP_ENTRIES} images`), { status: 413 });

  const results: PhotoResult[] = [];
  const updatedIds: string[] = [];
  let uncompressedTotal = 0;
  for (const entry of entries) {
    // Guard against decompression bombs using the size declared in the archive.
    const declared = Number((entry as any)._data?.uncompressedSize ?? 0);
    if (declared > MAX_PHOTO_BYTES) {
      results.push({ status: 'REJECTED', sourceName: path.basename(entry.name), employeeCode: employeeCodeFromFileName(entry.name), employeeName: null, message: 'Image larger than 10 MB' });
      continue;
    }
    uncompressedTotal += declared;
    if (uncompressedTotal > MAX_ZIP_BYTES * 2) throw Object.assign(new Error('The ZIP expands to more than 500 MB'), { status: 413 });
    const data = await entry.async('nodebuffer');
    const res = await syncEmployeePhoto({ buffer: data, sourceName: entry.name, source: 'BULK_UPLOAD', actor, replacePolicy, silent: true });
    if (res.status === 'UPDATED' && res.employeeId) updatedIds.push(res.employeeId);
    results.push(res);
  }
  if (updatedIds.length) emitEmployeesChanged({ jobRef: 'PHOTO', created: 0, updated: updatedIds.length, employeeIds: updatedIds });
  return results;
}

/**
 * Resolve an `employee_photo_reference` cell against the configured photo
 * folder. Only the base name is used, so a cell can never point outside it.
 */
export function resolveReferencedPhoto(reference: string, photoFolder: string): string | null {
  const ref = String(reference || '').trim();
  if (!ref || !photoFolder.trim() || /^[a-z]+:\/\//i.test(ref)) return null;
  const root = path.resolve(photoFolder);
  const candidate = path.resolve(root, path.basename(ref.replace(/\\/g, '/')));
  if (!candidate.startsWith(root + path.sep)) return null;
  try {
    const st = fs.statSync(candidate);
    return st.isFile() && st.size <= MAX_PHOTO_BYTES ? candidate : null;
  } catch {
    return null;
  }
}

/** File on disk for GET /employees/:id/photo (`size=thumb` → thumbnail). */
export function storedPhotoPath(employeeCode: string, size: 'avatar' | 'thumb'): string | null {
  try {
    const p = path.join(safeCodeDir(employeeCode), size === 'thumb' ? 'thumb.webp' : 'avatar.png');
    return fs.existsSync(p) ? p : null;
  } catch {
    return null;
  }
}
