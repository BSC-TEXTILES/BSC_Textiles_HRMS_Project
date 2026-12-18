'use client';

/**
 * Quick Jump: press Ctrl+K (Cmd+K on Mac) anywhere in the app, type a few
 * letters, press Enter. It lists only the pages the signed-in user can already
 * see in the sidebar (it is fed `visibleNavigation`), so it never offers a
 * route that would bounce to /403.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowRight, Clock, CornerDownLeft, Zap, Search, X } from 'lucide-react';
import type { NavSectionConfig } from './navigation';

const RECENT_KEY = 'bsc_quickjump_recent';
const MAX_RECENT = 5;

/** Everyday words people type that don't appear in the page titles. */
const SYNONYMS: Record<string, string> = {
  '/employees': 'staff people worker list find employee search',
  '/employees/create': 'add new employee join hire onboard register',
  '/employees/credentials': 'login password username',
  '/employees/reset-credentials': 'forgot password reset login unlock',
  '/employees/activation': 'disable enable block deactivate',
  '/employees/former': 'resign exit left fnf settlement',
  '/employees/face-registration': 'face photo enroll biometric camera',
  '/attendance/register': 'present absent daily muster',
  '/attendance/punches': 'punch in out swipe log thumb',
  '/attendance/missed-punching': 'missing forgot punch',
  '/attendance/export': 'excel download xlsx report',
  '/attendance/corrections': 'fix edit change punch',
  '/attendance/kiosk': 'face attendance tablet kiosk',
  '/attendance/devices': 'machine essl zkteco device biometric sync',
  '/attendance/essl-biometric': 'essl sql server biometric live attendance sync unmatched',
  '/attendance/late-fines': 'late penalty fine deduction',
  '/attendance/breaks': 'lunch tea break',
  '/attendance/shifts': 'roster timing schedule',
  '/payroll/payslips': 'salary slip pay payslip monthly',
  '/payroll/salary-structure': 'ctc basic hra pf esi',
  '/payroll': 'salary pay wages',
  '/employees/salary-slips': 'salary slip payslip',
  '/leaves': 'leave holiday off approve sick casual',
  '/organization/holidays': 'festival holiday weekly off sunday',
  '/organization/locations': 'store branch showroom hub',
  '/hiring/candidates': 'applicant resume interview',
  '/admin/users': 'user account role assign',
  '/admin/settings': 'config setup preferences',
  '/admin/local-database': 'backup restore',
  '/my-desk?tab=payslip': 'download salary slip pdf',
  '/my-desk?tab=leave': 'apply leave',
  '/my-desk?action=mark-attendance': 'punch in check in face',
};

interface Entry {
  title: string;
  href: string;
  section: string;
  icon: any;
  haystack: string;
}

function loadRecent(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveRecent(href: string) {
  try {
    const next = [href, ...loadRecent().filter((h) => h !== href)].slice(0, MAX_RECENT);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Storage blocked (private mode): recents are a convenience only.
  }
}

/** Every typed word must appear somewhere; title hits rank above synonym hits. */
function score(entry: Entry, words: string[]): number {
  const title = entry.title.toLowerCase();
  let total = 0;
  for (const w of words) {
    if (title.startsWith(w)) total += 30;
    else if (title.split(/\s+/).some((t) => t.startsWith(w))) total += 20;
    else if (title.includes(w)) total += 10;
    else if (entry.haystack.includes(w)) total += 4;
    else return -1;
  }
  return total;
}

export function QuickJump({ navigation }: { navigation: NavSectionConfig[] }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const [recent, setRecent] = useState<string[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  const entries = useMemo<Entry[]>(() => {
    const seen = new Set<string>();
    const out: Entry[] = [];
    for (const section of navigation) {
      for (const item of section.items) {
        if (seen.has(item.href)) continue;
        seen.add(item.href);
        out.push({
          title: item.title,
          href: item.href,
          section: section.title,
          icon: item.icon,
          haystack: `${item.title} ${section.title} ${SYNONYMS[item.href] || ''}`.toLowerCase(),
        });
      }
    }
    return out;
  }, [navigation]);

  const results = useMemo<Entry[]>(() => {
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      const byHref = new Map(entries.map((e) => [e.href, e]));
      const recents = recent.map((h) => byHref.get(h)).filter(Boolean) as Entry[];
      const rest = entries.filter((e) => !recent.includes(e.href));
      return [...recents, ...rest];
    }
    return entries
      .map((e) => ({ e, s: score(e, words) }))
      .filter((x) => x.s >= 0)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.e);
  }, [entries, query, recent]);

  const close = useCallback(() => {
    setOpen(false);
    setQuery('');
    setCursor(0);
  }, []);

  const go = useCallback(
    (entry: Entry | undefined) => {
      if (!entry) return;
      saveRecent(entry.href);
      close();
      router.push(entry.href);
    },
    [close, router]
  );

  // Global shortcut: Ctrl+K / Cmd+K toggles; also opens from the header button.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('bsc:quickjump', onOpen);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('bsc:quickjump', onOpen);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setRecent(loadRecent());
    const t = setTimeout(() => inputRef.current?.focus(), 10);
    return () => clearTimeout(t);
  }, [open]);

  useEffect(() => setCursor(0), [query]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${cursor}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [cursor]);

  if (!open) return null;

  const onInputKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor((c) => Math.min(c + 1, results.length - 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor((c) => Math.max(c - 1, 0));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      go(results[cursor]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };

  const recentCount = query.trim() ? 0 : results.filter((r) => recent.includes(r.href)).length;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-start justify-center bg-slate-900/50 backdrop-blur-sm px-4 pt-[12vh]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Quick Jump"
    >
      <div className="w-full max-w-xl overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl dark:border-[#1e2d4d] dark:bg-[#0d1526]">
        <div className="flex items-center gap-3 border-b border-slate-200 px-4 dark:border-[#1e2d4d]">
          <Search className="h-5 w-5 shrink-0 text-slate-400" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onInputKey}
            placeholder="Where do you want to go? e.g. payslip, add employee, leave"
            className="h-14 w-full bg-transparent text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none dark:text-slate-100"
            aria-label="Search pages"
            aria-controls="quickjump-list"
            aria-activedescendant={results[cursor] ? `quickjump-${cursor}` : undefined}
          />
          <button
            onClick={close}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-white/10"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <ul ref={listRef} id="quickjump-list" role="listbox" className="max-h-[55vh] overflow-y-auto p-2">
          {results.length === 0 && (
            <li className="px-3 py-8 text-center text-sm text-slate-500">
              No page matches &ldquo;{query}&rdquo;. Try a shorter word.
            </li>
          )}
          {results.map((entry, i) => {
            const Icon = entry.icon;
            const active = i === cursor;
            const showHeader = i === 0 || i === recentCount;
            return (
              <React.Fragment key={entry.href}>
                {showHeader && !query.trim() && (
                  <li className="px-3 pb-1 pt-2 text-[10px] font-bold uppercase tracking-wider text-slate-400">
                    {i < recentCount ? 'Recently opened' : 'All pages'}
                  </li>
                )}
                <li
                  id={`quickjump-${i}`}
                  data-index={i}
                  role="option"
                  aria-selected={active}
                  onMouseMove={() => setCursor(i)}
                  onClick={() => go(entry)}
                  className={`flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2.5 ${
                    active ? 'bg-[#0058be] text-white' : 'text-slate-700 dark:text-slate-200'
                  }`}
                >
                  {i < recentCount ? (
                    <Clock className={`h-4 w-4 shrink-0 ${active ? 'text-white' : 'text-slate-400'}`} />
                  ) : (
                    <Icon className={`h-4 w-4 shrink-0 ${active ? 'text-white' : 'text-[#0058be] dark:text-sky-400'}`} />
                  )}
                  <span className="flex-1 truncate text-sm font-semibold">{entry.title}</span>
                  <span className={`hidden truncate text-[11px] sm:block ${active ? 'text-white/80' : 'text-slate-400'}`}>
                    {entry.section}
                  </span>
                  {active && <ArrowRight className="h-4 w-4 shrink-0" />}
                </li>
              </React.Fragment>
            );
          })}
        </ul>

        <div className="flex items-center gap-4 border-t border-slate-200 px-4 py-2 text-[11px] text-slate-500 dark:border-[#1e2d4d]">
          <span className="flex items-center gap-1">
            <kbd className="rounded border border-slate-300 px-1 dark:border-slate-600">↑</kbd>
            <kbd className="rounded border border-slate-300 px-1 dark:border-slate-600">↓</kbd> move
          </span>
          <span className="flex items-center gap-1">
            <CornerDownLeft className="h-3 w-3" /> open
          </span>
          <span className="flex items-center gap-1">
            <kbd className="rounded border border-slate-300 px-1 dark:border-slate-600">Esc</kbd> close
          </span>
          <span className="ml-auto flex items-center gap-1">
            <Zap className="h-3 w-3 text-amber-500" /> {entries.length} pages available to you
          </span>
        </div>
      </div>
    </div>
  );
}

/** Header button that opens Quick Jump (for people who don't use shortcuts). */
export function QuickJumpButton() {
  return (
    <button
      type="button"
      onClick={() => window.dispatchEvent(new Event('bsc:quickjump'))}
      className="hidden items-center gap-2 rounded-lg border border-white/25 bg-white/15 px-2.5 py-1 text-xs font-semibold text-white transition-colors hover:bg-white/25 md:flex"
      title="Quick Jump to any page (Ctrl+K)"
    >
      <Zap className="h-3.5 w-3.5 text-amber-300" />
      <span>Quick Jump</span>
      <kbd className="rounded bg-white/20 px-1 font-mono text-[10px]">Ctrl K</kbd>
    </button>
  );
}

export default QuickJump;
