/**
 * Structured log: one JSON object per line in logs\agent-YYYY-MM-DD.log,
 * 14 days retained, files capped at 20 MB (then .1, .2 …). Secrets never reach
 * the log: every field passes through `redact`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.js';

type Level = 'debug' | 'info' | 'warn' | 'error';
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const RETAIN_DAYS = 14;

let minLevel: Level = (process.env.BSC_SYNC_LOG_LEVEL as Level) || 'info';
let toConsole = false;
let currentDay = '';
let currentFile = '';
let lastPrune = 0;

const SECRET_KEYS = /pass(word)?|token|secret|authorization|enrollmentcode|apikey/i;

export function redact(value: any, depth = 0): any {
  if (value === null || value === undefined || depth > 5) return value;
  if (typeof value === 'string') return value.replace(/bsa1\.[\w-]+\.[\w-]+/g, 'bsa1.***');
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (typeof value === 'object') {
    if (value instanceof Error) return { message: redact(value.message), code: (value as any).code };
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEYS.test(k) ? (v ? '***' : v) : redact(v, depth + 1);
    return out;
  }
  return value;
}

export function configureLogger(opts: { console?: boolean; level?: Level }) {
  if (opts.console !== undefined) toConsole = opts.console;
  if (opts.level) minLevel = opts.level;
}

function fileFor(day: string): string {
  return path.join(paths.logs, `agent-${day}.log`);
}

function rotateIfNeeded(): void {
  const day = new Date().toISOString().slice(0, 10);
  if (day !== currentDay) {
    currentDay = day;
    currentFile = fileFor(day);
  }
  try {
    const st = fs.statSync(currentFile);
    if (st.size > MAX_FILE_BYTES) {
      let n = 1;
      while (fs.existsSync(`${currentFile}.${n}`)) n++;
      fs.renameSync(currentFile, `${currentFile}.${n}`);
    }
  } catch {
    /* no file yet */
  }
  if (Date.now() - lastPrune > 6 * 60 * 60 * 1000) {
    lastPrune = Date.now();
    pruneOldLogs();
  }
}

function pruneOldLogs(): void {
  try {
    const cutoff = Date.now() - RETAIN_DAYS * 24 * 60 * 60 * 1000;
    for (const f of fs.readdirSync(paths.logs)) {
      const full = path.join(paths.logs, f);
      if (fs.statSync(full).mtimeMs < cutoff) fs.unlinkSync(full);
    }
  } catch {
    /* best effort */
  }
}

function write(level: Level, msg: string, fields?: Record<string, any>): void {
  if (ORDER[level] < ORDER[minLevel]) return;
  const entry = { t: new Date().toISOString(), level, msg, ...(fields ? redact(fields) : {}) };
  const line = JSON.stringify(entry);
  if (toConsole) {
    const extra = fields ? ` ${JSON.stringify(redact(fields))}` : '';
    (level === 'error' ? console.error : console.log)(`${entry.t} ${level.toUpperCase().padEnd(5)} ${msg}${extra}`);
  }
  try {
    rotateIfNeeded();
    fs.appendFileSync(currentFile, line + '\n');
  } catch {
    // The log directory may be unavailable before setup; console still works.
  }
}

export const log = {
  debug: (msg: string, f?: Record<string, any>) => write('debug', msg, f),
  info: (msg: string, f?: Record<string, any>) => write('info', msg, f),
  warn: (msg: string, f?: Record<string, any>) => write('warn', msg, f),
  error: (msg: string, f?: Record<string, any>) => write('error', msg, f),
};

export function recentLogLines(maxLines = 400): string[] {
  try {
    const files = fs
      .readdirSync(paths.logs)
      .filter((f) => f.startsWith('agent-'))
      .sort()
      .slice(-2)
      .map((f) => path.join(paths.logs, f));
    const lines: string[] = [];
    for (const f of files) lines.push(...fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(Boolean));
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}
