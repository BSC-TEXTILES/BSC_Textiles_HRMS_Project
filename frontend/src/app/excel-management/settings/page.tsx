'use client';

/**
 * One-time setup of automatic Excel synchronisation.
 *
 * A Super Admin walks through the steps once, previews the effect on a real
 * file, and confirms. After that every upload / scheduled run / folder pickup
 * is applied automatically under these rules. Admins may adjust the schedule,
 * value mappings and notifications; changing the mapping, source, policies or
 * authorised roles needs a Super Admin and a fresh confirmation.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { Check, Copy, KeyRound, Loader2, Plus, ShieldCheck, Trash2, Wand2 } from 'lucide-react';
import { ExcelShell, useExcel } from '@/components/excel/ExcelShell';
import { Panel, Pill, inputCls, labelCls, td, th, tableWrap } from '@/components/excel/parts';
import { PreviewResults, type PreviewData } from '@/components/excel/PreviewResults';
import { Button } from '@/components/ui/Button';
import api from '@/lib/api';
import { cn } from '@/lib/utils';
import { compactHeader, errorTextSync, fmtBytes, fmtDateTime, MAX_WORKBOOK_BYTES, uploadRaw, WORKBOOK_ACCEPT } from '@/lib/excelSync';

type Settings = any;

interface Field {
  key: string;
  label: string;
  group: 'personal' | 'employment' | 'statutory' | 'additional';
  required: 'id' | 'new' | false;
  sensitive: boolean;
  examples: string[];
}

interface Suggestion {
  header: string;
  column: number;
  target: string | null;
  confidence: number;
  refusedReason?: string;
}

interface SheetAnalysis {
  name: string;
  headerRow: number | null;
  headers: string[];
  suggestions: Suggestion[];
  sampleRows: string[][];
  dataRows: number;
  truncated: boolean;
}

interface Analysis {
  token: string;
  fileName: string;
  format: string;
  size: number;
  sheets: SheetAnalysis[];
}

const STEPS = [
  { key: 'sample', title: 'Sample file', material: true },
  { key: 'sheets', title: 'Sheets & headers', material: true },
  { key: 'mapping', title: 'Column mapping', material: true },
  { key: 'values', title: 'Value matching', material: false },
  { key: 'photos', title: 'Photographs', material: true },
  { key: 'schedule', title: 'Source & schedule', material: false },
  { key: 'rules', title: 'Matching & approvals', material: true },
  { key: 'roles', title: 'Roles & notifications', material: false },
  { key: 'preview', title: 'Preview', material: false },
  { key: 'confirm', title: 'Review & confirm', material: false },
] as const;

const GROUP_LABEL: Record<string, string> = { personal: 'Personal', employment: 'Employment', statutory: 'Statutory & bank', additional: 'Additional' };
const HR_ROLES = ['HR', 'HR_MANAGER', 'HR_EXECUTIVE'];
const ROLE_LABEL: Record<string, string> = { HR: 'HR', HR_MANAGER: 'HR Manager', HR_EXECUTIVE: 'HR Executive', PAYROLL_MANAGER: 'Payroll Manager' };
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const STATUS_TARGETS = ['ACTIVE', 'INACTIVE', 'ON_LEAVE', 'SUSPENDED', 'TERMINATED'];

function Toggle({ checked, onChange, disabled, label, hint }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string; hint?: string }) {
  return (
    <label className={cn('flex items-start gap-3 rounded-lg border border-slate-200 p-3 dark:border-slate-700', disabled ? 'opacity-60' : 'cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50')}>
      <input type="checkbox" className="mt-0.5" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>
        <span className="block text-sm font-medium text-slate-800 dark:text-slate-100">{label}</span>
        {hint && <span className="block text-xs text-slate-500 dark:text-slate-400">{hint}</span>}
      </span>
    </label>
  );
}

function Choice<T extends string>({ value, options, onChange, disabled }: { value: T; options: Array<{ key: T; label: string; hint?: string }>; onChange: (v: T) => void; disabled?: boolean }) {
  return (
    <div className="grid gap-2 sm:grid-cols-3">
      {options.map((o) => (
        <button
          key={o.key}
          type="button"
          disabled={disabled}
          onClick={() => onChange(o.key)}
          className={cn(
            'rounded-lg border p-3 text-left text-sm transition-colors disabled:cursor-not-allowed',
            value === o.key ? 'border-[#1346a1] bg-[#1346a1]/5 ring-1 ring-[#1346a1] dark:border-sky-500 dark:bg-sky-500/10' : 'border-slate-200 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800',
            disabled && value !== o.key && 'opacity-50'
          )}
        >
          <span className="block font-semibold text-slate-800 dark:text-slate-100">{o.label}</span>
          {o.hint && <span className="mt-0.5 block text-xs text-slate-500 dark:text-slate-400">{o.hint}</span>}
        </button>
      ))}
    </div>
  );
}

/** alias → value editor used for location / department / designation / status matching. */
function AliasEditor({
  map,
  onChange,
  disabled,
  valuePlaceholder,
  options,
  suggestions = [],
}: {
  map: Record<string, string>;
  onChange: (m: Record<string, string>) => void;
  disabled?: boolean;
  valuePlaceholder: string;
  options?: Array<{ value: string; label: string }>;
  suggestions?: string[];
}) {
  const [rows, setRows] = useState<Array<{ from: string; to: string }>>(() => Object.entries(map).map(([from, to]) => ({ from, to })));
  const emit = (next: Array<{ from: string; to: string }>) => {
    setRows(next);
    const out: Record<string, string> = {};
    for (const r of next) if (r.from.trim() && r.to.trim()) out[compactHeader(r.from) || r.from.trim()] = r.to.trim();
    onChange(out);
  };
  const unused = suggestions.filter((s) => !rows.some((r) => compactHeader(r.from) === compactHeader(s)));
  return (
    <div className="space-y-2">
      {rows.map((r, i) => (
        <div key={i} className="flex items-center gap-2">
          <input className={inputCls} placeholder="Value in the file" value={r.from} disabled={disabled} maxLength={120} onChange={(e) => emit(rows.map((x, k) => (k === i ? { ...x, from: e.target.value } : x)))} />
          <span className="text-slate-400">→</span>
          {options ? (
            <select className={inputCls} value={r.to} disabled={disabled} onChange={(e) => emit(rows.map((x, k) => (k === i ? { ...x, to: e.target.value } : x)))}>
              <option value="">Choose…</option>
              {options.map((o) => (
                <option key={o.value} value={o.value}>{o.label}</option>
              ))}
            </select>
          ) : (
            <input className={inputCls} placeholder={valuePlaceholder} value={r.to} disabled={disabled} maxLength={191} onChange={(e) => emit(rows.map((x, k) => (k === i ? { ...x, to: e.target.value } : x)))} />
          )}
          {!disabled && (
            <button type="button" className="rounded p-2 text-slate-400 hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40" aria-label="Remove" onClick={() => emit(rows.filter((_, k) => k !== i))}>
              <Trash2 className="h-4 w-4" />
            </button>
          )}
        </div>
      ))}
      {!disabled && (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="xs" variant="outline" onClick={() => setRows([...rows, { from: '', to: '' }])}>
            <Plus className="h-3.5 w-3.5" /> Add
          </Button>
          {unused.slice(0, 12).map((s) => (
            <button key={s} type="button" onClick={() => setRows([...rows, { from: s, to: '' }])} className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-300">
              + {s}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function SettingsBody() {
  const { can, reloadMe } = useExcel();
  const isSuper = can('configure');
  const [config, setConfig] = useState<any>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [fields, setFields] = useState<Field[]>([]);
  const [locations, setLocations] = useState<any[]>([]);
  const [step, setStep] = useState(0);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [analysing, setAnalysing] = useState(false);
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);

  const load = useCallback(async () => {
    try {
      const [c, f] = await Promise.all([api.get('/excel-sync/config'), api.get('/excel-sync/fields')]);
      setConfig(c.data);
      setSettings(c.data.settings);
      setFields(f.data.fields || []);
      setDirty(false);
    } catch (err) {
      toast.error(errorTextSync(err, 'Could not load the settings'));
    }
  }, []);

  useEffect(() => {
    void load();
    api.get('/locations/all').then((r) => setLocations(Array.isArray(r.data) ? r.data : r.data?.locations || [])).catch(() => setLocations([]));
  }, [load]);

  const update = (fn: (s: Settings) => Settings) => {
    setSettings((s: Settings) => fn(structuredClone(s)));
    setDirty(true);
    setPreview(null);
  };

  const lockedMaterial = !isSuper;

  // ── Column mapping view: one row per distinct header across the included sheets.
  const includedSheets = useMemo(() => {
    if (!analysis || !settings) return [];
    return analysis.sheets.filter((s) => settings.sheets.mode === 'ALL' || settings.sheets.selected.includes(s.name));
  }, [analysis, settings]);

  const headerRows = useMemo(() => {
    const out = new Map<string, { header: string; compact: string; suggestion: Suggestion; sheets: string[]; samples: string[] }>();
    for (const sh of includedSheets) {
      for (const sg of sh.suggestions) {
        const compact = compactHeader(sg.header);
        if (!compact) continue;
        const existing = out.get(compact);
        const samples = sh.sampleRows.map((r) => String(r[sg.column] ?? '').trim()).filter(Boolean).slice(0, 3);
        if (existing) {
          existing.sheets.push(sh.name);
          if (existing.samples.length < 3) existing.samples.push(...samples.slice(0, 3 - existing.samples.length));
        } else out.set(compact, { header: sg.header, compact, suggestion: sg, sheets: [sh.name], samples });
      }
    }
    // Saved mappings for headers that are not in the sample file stay visible too.
    if (settings) {
      for (const [compact, target] of Object.entries(settings.columnMapping as Record<string, string>)) {
        if (!out.has(compact)) out.set(compact, { header: compact, compact, suggestion: { header: compact, column: -1, target, confidence: 1 }, sheets: [], samples: [] });
      }
    }
    return [...out.values()];
  }, [includedSheets, settings]);

  const targetOf = (compact: string, sg: Suggestion): string => {
    const saved = settings?.columnMapping?.[compact];
    if (saved !== undefined) return saved;
    return sg.target || '';
  };

  const applySuggestions = () => {
    update((s) => {
      for (const h of headerRows) if (!h.suggestion.refusedReason && s.columnMapping[h.compact] === undefined) s.columnMapping[h.compact] = h.suggestion.target || '';
      return s;
    });
  };

  const mappedTargets = useMemo(() => {
    const t = new Map<string, number>();
    for (const h of headerRows) {
      const v = targetOf(h.compact, h.suggestion);
      if (v) t.set(v, (t.get(v) || 0) + 1);
    }
    return t;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [headerRows, settings]);

  /** Settings as they will be saved: unsaved suggestions become explicit mappings. */
  const effectiveSettings = useCallback((): Settings => {
    const s = structuredClone(settings);
    for (const h of headerRows) {
      if (h.suggestion.refusedReason) continue;
      if (s.columnMapping[h.compact] === undefined && h.suggestion.target) s.columnMapping[h.compact] = h.suggestion.target;
    }
    return s;
  }, [settings, headerRows]);

  const localProblems = useMemo(() => {
    if (!settings) return [];
    const p: string[] = [];
    const targets = [...mappedTargets.keys()];
    if (!targets.includes('employee_id')) p.push('Map one column to Employee ID.');
    if (!targets.includes('full_name') && !targets.includes('first_name')) p.push('Map the employee name.');
    if (!targets.includes('location_code')) p.push('Map the Location / Branch column.');
    for (const [t, n] of mappedTargets) if (n > 1) p.push(`"${fields.find((f) => f.key === t)?.label || t}" is mapped from ${n} columns.`);
    if (settings.source.type === 'FOLDER' && !settings.source.folderPath.trim()) p.push('Enter the source folder path.');
    if (settings.schedule.mode !== 'MANUAL' && settings.source.type !== 'FOLDER') p.push('A schedule needs a source folder.');
    if (settings.schedule.watchFolder && settings.source.type !== 'FOLDER') p.push('Folder watching needs a source folder.');
    return p;
  }, [settings, mappedTargets, fields]);

  const analyse = async (file: File) => {
    if (file.size > MAX_WORKBOOK_BYTES) {
      toast.error('Workbooks up to 60 MB are accepted');
      return;
    }
    setAnalysing(true);
    try {
      const res = await uploadRaw<Analysis>('/excel-sync/analyze', file);
      setAnalysis(res);
      setPreview(null);
      toast.success(`${res.sheets.length} sheet(s) read from ${res.fileName}`);
    } catch (err) {
      toast.error(errorTextSync(err, 'The file could not be read'));
    } finally {
      setAnalysing(false);
    }
  };

  const runPreview = async () => {
    if (!analysis) return;
    setPreviewing(true);
    try {
      const res = await api.post('/excel-sync/preview', { token: analysis.token, settings: effectiveSettings() }, { timeout: 5 * 60 * 1000 });
      setPreview(res.data);
    } catch (err) {
      toast.error(errorTextSync(err, 'The preview could not be generated'));
    } finally {
      setPreviewing(false);
    }
  };

  const save = async (): Promise<any | null> => {
    setSaving('save');
    try {
      const res = await api.put('/excel-sync/config', { settings: effectiveSettings() });
      setConfig(res.data);
      setSettings(res.data.settings);
      setDirty(false);
      await reloadMe();
      toast.success(res.data.requiresConfirmation ? 'Saved — review and confirm to activate' : 'Settings saved');
      return res.data;
    } catch (err) {
      toast.error(errorTextSync(err, 'Failed to save the configuration'));
      return null;
    } finally {
      setSaving(null);
    }
  };

  const confirm = async () => {
    if (dirty) {
      const saved = await save();
      if (!saved) return;
    }
    setSaving('confirm');
    try {
      const res = await api.post('/excel-sync/config/confirm');
      setConfig(res.data);
      setSettings(res.data.settings);
      await reloadMe();
      toast.success('Automatic synchronisation is active');
    } catch (err) {
      toast.error(errorTextSync(err, 'The configuration could not be confirmed'));
    } finally {
      setSaving(null);
    }
  };

  const issueToken = async () => {
    if (config?.ingestTokenHint && !window.confirm('Issue a new token? The current token stops working immediately.')) return;
    try {
      const res = await api.post('/excel-sync/config/ingest-token');
      setToken(res.data.token);
      await load();
    } catch (err) {
      toast.error(errorTextSync(err, 'Could not issue a token'));
    }
  };

  const revokeToken = async () => {
    if (!window.confirm('Revoke the connector token? Systems using it will stop sending files.')) return;
    try {
      await api.delete('/excel-sync/config/ingest-token');
      setToken(null);
      await load();
      toast.success('Token revoked');
    } catch (err) {
      toast.error(errorTextSync(err, 'Could not revoke the token'));
    }
  };

  if (!settings || !config) {
    return (
      <div className="flex items-center gap-2 p-6 text-sm text-slate-500">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading settings…
      </div>
    );
  }

  const s = settings;
  const current = STEPS[step];
  const stepLocked = current.material && lockedMaterial;
  const locationOptions = locations.map((l) => ({ value: l.code, label: `${l.code} — ${l.name}` }));
  const columnOf = (target: string) => {
    for (const sh of includedSheets) {
      const sg = sh.suggestions.find((x) => targetOf(compactHeader(x.header), x) === target);
      if (sg) return { sheet: sh, column: sg.column };
    }
    return null;
  };
  const distinct = (target: string) => {
    const c = columnOf(target);
    if (!c) return [];
    const vals = new Set<string>();
    for (const sh of includedSheets) {
      const sg = sh.suggestions.find((x) => targetOf(compactHeader(x.header), x) === target);
      if (!sg) continue;
      for (const r of sh.sampleRows) {
        const v = String(r[sg.column] ?? '').trim();
        if (v) vals.add(v);
      }
    }
    return [...vals];
  };
  const unknownLocations = distinct('location_code').filter((v) => {
    const c = compactHeader(v);
    return !locations.some((l) => compactHeader(l.code) === c || compactHeader(l.name) === c) && locations.filter((l) => c.length >= 4 && compactHeader(l.name).includes(c)).length !== 1;
  });

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900 md:flex-row md:items-center md:justify-between">
        <div className="text-sm">
          <p className="font-semibold text-slate-800 dark:text-slate-100">
            Configuration version {config.version || 0}{' '}
            <Pill tone={config.status === 'ACTIVE' ? 'success' : config.status === 'PAUSED' ? 'warning' : 'info'} className="ml-1">
              {config.status === 'NOT_CONFIGURED' ? 'Not configured' : config.status === 'DRAFT' ? 'Awaiting confirmation' : config.status === 'ACTIVE' ? 'Active' : 'Paused'}
            </Pill>
          </p>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            {config.confirmedByName ? `Confirmed by ${config.confirmedByName} on ${fmtDateTime(config.confirmedAt)}. ` : ''}
            {config.updatedByName ? `Last saved by ${config.updatedByName}.` : ''}
          </p>
        </div>
        {!isSuper && (
          <p className="max-w-md text-xs text-slate-500 dark:text-slate-400">
            You can change value matching, the schedule and notifications. Column mapping, sources, approval rules and roles can only be changed by a Super Admin.
          </p>
        )}
      </div>

      <div className="grid gap-5 lg:grid-cols-[220px_1fr]">
        <nav className="flex gap-1 overflow-x-auto lg:flex-col" aria-label="Setup steps">
          {STEPS.map((st, i) => (
            <button
              key={st.key}
              type="button"
              onClick={() => setStep(i)}
              className={cn(
                'flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-left text-sm transition-colors',
                i === step ? 'bg-[#1346a1] text-white' : 'text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
              )}
            >
              <span className={cn('flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold', i === step ? 'bg-white text-[#1346a1]' : i < step ? 'bg-emerald-500 text-white' : 'bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300')}>
                {i < step ? <Check className="h-3 w-3" /> : i + 1}
              </span>
              {st.title}
            </button>
          ))}
        </nav>

        <Panel
          title={`${step + 1}. ${current.title}`}
          subtitle={stepLocked ? 'Read-only for your role.' : undefined}
          actions={
            <>
              {dirty && <span className="text-xs text-amber-600 dark:text-amber-400">Unsaved changes</span>}
              {can('settings') && (
                <Button size="xs" variant="outline" onClick={save} loading={saving === 'save'} disabled={!dirty}>
                  Save
                </Button>
              )}
            </>
          }
        >
          <div className="min-h-[320px] space-y-4">
            {current.key === 'sample' && (
              <>
                <p className="text-sm text-slate-600 dark:text-slate-300">
                  Upload a representative employee file. It is used to detect sheets, header rows and columns and to preview the result. Nothing is imported in this step.
                </p>
                <label className={cn('flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-slate-300 px-6 py-10 text-center hover:border-[#1346a1]/60 dark:border-slate-700', (analysing || lockedMaterial) && 'pointer-events-none opacity-50')}>
                  {analysing ? <Loader2 className="mb-2 h-8 w-8 animate-spin text-[#1346a1]" /> : <Wand2 className="mb-2 h-8 w-8 text-[#1346a1]" />}
                  <span className="text-sm font-semibold">{analysing ? 'Reading the file…' : 'Choose a sample Excel or CSV file'}</span>
                  <span className="mt-1 text-xs text-slate-500">.xlsx · .xls · .csv up to 60 MB</span>
                  <input type="file" accept={WORKBOOK_ACCEPT} className="hidden" onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) void analyse(f);
                  }} />
                </label>
                {analysis && (
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-100">
                    <b>{analysis.fileName}</b> · {fmtBytes(analysis.size)} · {analysis.format.toUpperCase()} · {analysis.sheets.length} sheet(s), {analysis.sheets.reduce((n, x) => n + x.dataRows, 0).toLocaleString('en-IN')} data rows
                  </div>
                )}
                {!analysis && Object.keys(s.columnMapping).length > 0 && (
                  <p className="text-xs text-slate-500">A mapping is already saved. You can review the other steps without a sample file; a sample is needed only for the preview.</p>
                )}
              </>
            )}

            {current.key === 'sheets' && (
              <>
                <Choice
                  value={s.sheets.mode}
                  disabled={stepLocked}
                  onChange={(v) => update((x) => ((x.sheets.mode = v), x))}
                  options={[
                    { key: 'ALL', label: 'All sheets', hint: 'Every sheet that has an Employee ID column (location sheets, departments…)' },
                    { key: 'SELECTED', label: 'Selected sheets only', hint: 'Only the sheets ticked below' },
                  ]}
                />
                {!analysis ? (
                  <p className="text-sm text-slate-500">Upload a sample file in step 1 to see its sheets.</p>
                ) : (
                  <div className={tableWrap}>
                    <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
                      <thead>
                        <tr>
                          {s.sheets.mode === 'SELECTED' && <th className={th}>Use</th>}
                          <th className={th}>Sheet</th>
                          <th className={th}>Detected header row</th>
                          <th className={th}>Header row override</th>
                          <th className={th}>Data rows</th>
                          <th className={th}>Headers</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-50 dark:divide-slate-800/60">
                        {analysis.sheets.map((sh) => (
                          <tr key={sh.name}>
                            {s.sheets.mode === 'SELECTED' && (
                              <td className={td}>
                                <input
                                  type="checkbox"
                                  disabled={stepLocked}
                                  checked={s.sheets.selected.includes(sh.name)}
                                  onChange={(e) => update((x) => {
                                    x.sheets.selected = e.target.checked ? [...x.sheets.selected, sh.name] : x.sheets.selected.filter((n: string) => n !== sh.name);
                                    return x;
                                  })}
                                />
                              </td>
                            )}
                            <td className={`${td} font-semibold`}>{sh.name}</td>
                            <td className={td}>{sh.headerRow ?? <span className="text-amber-600">not found</span>}</td>
                            <td className={td}>
                              <input
                                type="number"
                                min={1}
                                max={50}
                                className={`${inputCls} w-20`}
                                disabled={stepLocked}
                                value={s.headerRows[sh.name] ?? ''}
                                placeholder="auto"
                                onChange={(e) => update((x) => {
                                  const n = parseInt(e.target.value, 10);
                                  if (Number.isFinite(n) && n >= 1 && n <= 50) x.headerRows[sh.name] = n;
                                  else delete x.headerRows[sh.name];
                                  return x;
                                })}
                              />
                            </td>
                            <td className={`${td} tabular-nums`}>{sh.dataRows.toLocaleString('en-IN')}{sh.truncated ? ' (truncated)' : ''}</td>
                            <td className={`${td} max-w-md truncate text-xs text-slate-500`} title={sh.headers.join(', ')}>{sh.headers.filter(Boolean).join(', ')}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <p className="text-xs text-slate-500">A header-row override takes effect in the preview and every synchronisation; the detected headers above are from automatic detection.</p>
              </>
            )}

            {current.key === 'mapping' && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm text-slate-600 dark:text-slate-300">
                    Match each column of your file to an HRMS field. The mapping is saved and reused for every future file with the same headings.
                  </p>
                  {!stepLocked && analysis && (
                    <Button size="xs" variant="outline" onClick={applySuggestions}>
                      <Wand2 className="h-3.5 w-3.5" /> Accept all suggestions
                    </Button>
                  )}
                </div>
                {headerRows.length === 0 ? (
                  <p className="text-sm text-slate-500">Upload a sample file in step 1 to map its columns.</p>
                ) : (
                  <div className={cn(tableWrap, 'max-h-[520px] overflow-y-auto')}>
                    <table className="min-w-full divide-y divide-slate-100 dark:divide-slate-800">
                      <thead className="sticky top-0 bg-white dark:bg-slate-900">
                        <tr>
                          <th className={th}>Column in file</th>
                          <th className={th}>Sample values</th>
                          <th className={th}>HRMS field</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-50 dark:divide-slate-800/60">
                        {headerRows.map((h) => {
                          const value = targetOf(h.compact, h.suggestion);
                          const dup = value && (mappedTargets.get(value) || 0) > 1;
                          const auto = settings.columnMapping[h.compact] === undefined && h.suggestion.target;
                          return (
                            <tr key={h.compact}>
                              <td className={td}>
                                <span className="font-medium">{h.header}</span>
                                {h.sheets.length > 0 && <span className="block text-[11px] text-slate-400">{h.sheets.join(', ')}</span>}
                              </td>
                              <td className={`${td} max-w-[220px] truncate text-xs text-slate-500`}>{h.samples.join(' · ') || '—'}</td>
                              <td className={td}>
                                {h.suggestion.refusedReason ? (
                                  <span className="text-xs text-amber-700 dark:text-amber-300">Not imported — {h.suggestion.refusedReason}</span>
                                ) : (
                                  <div className="flex items-center gap-2">
                                    <select
                                      className={cn(inputCls, dup && 'border-red-400 ring-1 ring-red-200')}
                                      disabled={stepLocked}
                                      value={value}
                                      onChange={(e) => update((x) => ((x.columnMapping[h.compact] = e.target.value), x))}
                                    >
                                      <option value="">— Do not import —</option>
                                      {Object.keys(GROUP_LABEL).map((g) => (
                                        <optgroup key={g} label={GROUP_LABEL[g]}>
                                          {fields.filter((f) => f.group === g).map((f) => (
                                            <option key={f.key} value={f.key}>
                                              {f.label}{f.required === 'id' ? ' (unique ID)' : f.required === 'new' ? ' *' : ''}
                                            </option>
                                          ))}
                                        </optgroup>
                                      ))}
                                    </select>
                                    {auto && <Pill tone="info">{h.suggestion.confidence >= 1 ? 'Auto' : 'Suggested'}</Pill>}
                                  </div>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
                <p className="text-xs text-slate-500">
                  Aadhaar numbers, salary figures, loans and passwords are never imported from Excel. Statutory and bank fields are stored but changes to them follow the approval rule in step 7.
                </p>
              </>
            )}

            {current.key === 'values' && (
              <div className="space-y-6">
                <div>
                  <h3 className="text-sm font-semibold">Locations</h3>
                  <p className="mb-2 text-xs text-slate-500">
                    Location codes and store names are recognised automatically. Add a rule for any other spelling used in your files.
                    {unknownLocations.length > 0 && <span className="text-amber-700 dark:text-amber-300"> Unrecognised in the sample: {unknownLocations.join(', ')}.</span>}
                  </p>
                  <AliasEditor map={s.valueMappings.location} options={locationOptions} valuePlaceholder="Location code" suggestions={unknownLocations} onChange={(m) => update((x) => ((x.valueMappings.location = m), x))} />
                </div>
                <div>
                  <h3 className="text-sm font-semibold">Departments</h3>
                  <p className="mb-2 text-xs text-slate-500">Map names used in the file to the department name in the HRMS (for example “Sarees Section” → “SAREES”).</p>
                  <AliasEditor map={s.valueMappings.department} valuePlaceholder="HRMS department name" suggestions={distinct('department')} onChange={(m) => update((x) => ((x.valueMappings.department = m), x))} />
                </div>
                <div>
                  <h3 className="text-sm font-semibold">Designations</h3>
                  <AliasEditor map={s.valueMappings.designation} valuePlaceholder="Designation" suggestions={distinct('designation')} onChange={(m) => update((x) => ((x.valueMappings.designation = m), x))} />
                </div>
                <div>
                  <h3 className="text-sm font-semibold">Employee status</h3>
                  <p className="mb-2 text-xs text-slate-500">Common words such as Working, Left, Resigned and On Leave are understood already.</p>
                  <AliasEditor map={s.valueMappings.status} options={STATUS_TARGETS.map((v) => ({ value: v, label: v }))} valuePlaceholder="Status" suggestions={distinct('employment_status')} onChange={(m) => update((x) => ((x.valueMappings.status = m), x))} />
                </div>
              </div>
            )}

            {current.key === 'photos' && (
              <div className="space-y-3">
                <Toggle checked={s.photo.enabled} disabled={stepLocked} onChange={(v) => update((x) => ((x.photo.enabled = v), x))} label="Synchronise employee photographs" hint="Photos are matched to employees only by Employee ID." />
                {s.photo.enabled && (
                  <>
                    <Toggle checked={s.photo.useEmbeddedImages} disabled={stepLocked} onChange={(v) => update((x) => ((x.photo.useEmbeddedImages = v), x))} label="Use pictures embedded in the Excel rows" hint="A picture placed on an employee's row is attached to that employee. Rows with more than one picture are skipped." />
                    <div>
                      <label className={labelCls} htmlFor="photoFolder">Photo folder on the server (optional)</label>
                      <input id="photoFolder" className={inputCls} disabled={stepLocked} placeholder="e.g. D:\HR\EmployeePhotos" value={s.photo.folderPath} maxLength={500} onChange={(e) => update((x) => ((x.photo.folderPath = e.target.value), x))} />
                      <p className="mt-1 text-xs text-slate-500">Used when a “Photo” column names a file, e.g. 000123.jpg. Only files inside this folder are read.</p>
                    </div>
                    <div>
                      <p className={labelCls}>When an employee already has a photo</p>
                      <Choice
                        value={s.photo.replaceExisting}
                        disabled={stepLocked}
                        onChange={(v) => update((x) => ((x.photo.replaceExisting = v), x))}
                        options={[
                          { key: 'REPLACE', label: 'Replace with the new photo', hint: 'The previous photo is archived, not deleted' },
                          { key: 'KEEP_EXISTING', label: 'Keep the existing photo', hint: 'Only employees without a photo get one' },
                        ]}
                      />
                    </div>
                  </>
                )}
                <p className="text-xs text-slate-500">Bulk photo uploads (single images or a ZIP) are available on the Upload page at any time.</p>
              </div>
            )}

            {current.key === 'schedule' && (
              <div className="space-y-5">
                <div>
                  <p className={labelCls}>Where files come from</p>
                  <Choice
                    value={s.source.type}
                    disabled={lockedMaterial}
                    onChange={(v) => update((x) => ((x.source.type = v), x))}
                    options={[
                      { key: 'UPLOAD', label: 'Uploaded files', hint: 'HR uploads the file; it is synchronised immediately' },
                      { key: 'FOLDER', label: 'Shared folder', hint: 'The server picks up new files from a folder automatically' },
                    ]}
                  />
                </div>
                {s.source.type === 'FOLDER' && (
                  <div className="grid gap-3 sm:grid-cols-[1fr_200px]">
                    <div>
                      <label className={labelCls} htmlFor="folder">Folder path on the HRMS server</label>
                      <input id="folder" className={inputCls} disabled={lockedMaterial} placeholder={'e.g. \\\\fileserver\\HR\\EmployeeMaster'} value={s.source.folderPath} maxLength={500} onChange={(e) => update((x) => ((x.source.folderPath = e.target.value), x))} />
                    </div>
                    <div>
                      <label className={labelCls} htmlFor="pattern">File name pattern</label>
                      <input id="pattern" className={inputCls} disabled={lockedMaterial} value={s.source.filePattern} maxLength={120} onChange={(e) => update((x) => ((x.source.filePattern = e.target.value), x))} />
                    </div>
                  </div>
                )}
                <div>
                  <p className={labelCls}>Schedule</p>
                  <div className="grid gap-2 sm:grid-cols-4">
                    {(['MANUAL', 'INTERVAL', 'DAILY', 'CUSTOM'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => update((x) => ((x.schedule.mode = m), x))}
                        className={cn('rounded-lg border px-3 py-2 text-sm font-medium', s.schedule.mode === m ? 'border-[#1346a1] bg-[#1346a1] text-white' : 'border-slate-200 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800')}
                      >
                        {m === 'MANUAL' ? 'Manual' : m === 'INTERVAL' ? 'Every few minutes' : m === 'DAILY' ? 'Daily' : 'Custom'}
                      </button>
                    ))}
                  </div>
                </div>
                {s.schedule.mode === 'INTERVAL' && (
                  <div className="flex flex-wrap gap-2">
                    {[5, 15, 30, 60].map((n) => (
                      <button key={n} type="button" onClick={() => update((x) => ((x.schedule.intervalMinutes = n), x))} className={cn('rounded-full px-3 py-1 text-sm ring-1', s.schedule.intervalMinutes === n ? 'bg-[#1346a1] text-white ring-[#1346a1]' : 'ring-slate-300 dark:ring-slate-700')}>
                        Every {n === 60 ? 'hour' : `${n} minutes`}
                      </button>
                    ))}
                  </div>
                )}
                {s.schedule.mode === 'DAILY' && (
                  <div className="w-40">
                    <label className={labelCls} htmlFor="daily">Time (IST)</label>
                    <input id="daily" type="time" className={inputCls} value={s.schedule.dailyTime} onChange={(e) => update((x) => ((x.schedule.dailyTime = e.target.value), x))} />
                  </div>
                )}
                {s.schedule.mode === 'CUSTOM' && (
                  <div className="grid gap-3 sm:grid-cols-3">
                    <div>
                      <label className={labelCls} htmlFor="cint">Every (minutes)</label>
                      <input id="cint" type="number" min={5} max={1440} className={inputCls} value={s.schedule.customIntervalMinutes} onChange={(e) => update((x) => ((x.schedule.customIntervalMinutes = Math.max(5, Math.min(1440, parseInt(e.target.value, 10) || 5))), x))} />
                    </div>
                    <div>
                      <label className={labelCls} htmlFor="cstart">From (IST)</label>
                      <input id="cstart" type="time" className={inputCls} value={s.schedule.customWindowStart} onChange={(e) => update((x) => ((x.schedule.customWindowStart = e.target.value), x))} />
                    </div>
                    <div>
                      <label className={labelCls} htmlFor="cend">Until (IST)</label>
                      <input id="cend" type="time" className={inputCls} value={s.schedule.customWindowEnd} onChange={(e) => update((x) => ((x.schedule.customWindowEnd = e.target.value), x))} />
                    </div>
                    <div className="sm:col-span-3">
                      <p className={labelCls}>Days</p>
                      <div className="flex flex-wrap gap-1">
                        {DAYS.map((d, i) => (
                          <button
                            key={d}
                            type="button"
                            onClick={() => update((x) => {
                              const set = new Set<number>(x.schedule.customDays);
                              if (set.has(i)) set.delete(i);
                              else set.add(i);
                              x.schedule.customDays = [...set].sort();
                              return x;
                            })}
                            className={cn('rounded-md px-2.5 py-1 text-xs font-semibold ring-1', s.schedule.customDays.includes(i) ? 'bg-[#1346a1] text-white ring-[#1346a1]' : 'ring-slate-300 dark:ring-slate-700')}
                          >
                            {d}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
                <Toggle
                  checked={s.schedule.watchFolder}
                  onChange={(v) => update((x) => ((x.schedule.watchFolder = v), x))}
                  label="Detect new files automatically"
                  hint="When a new or changed file appears in the source folder it is synchronised within about a minute. The same file is never processed twice."
                />
                <p className="text-xs text-slate-500">
                  For SQL Server or other systems, use the connector token below: the system sends the exported file to the HRMS over HTTPS. Database passwords are never stored in this screen.
                </p>
              </div>
            )}

            {current.key === 'rules' && (
              <div className="space-y-4">
                <Toggle checked={s.policies.requireEmployeeId} disabled={stepLocked} onChange={(v) => update((x) => ((x.policies.requireEmployeeId = v), x))} label="Rows without an Employee ID are rejected" hint="They are listed in Error Management with their row number." />
                <Toggle checked={s.policies.requireIdMatchForUpdate} disabled={stepLocked} onChange={(v) => update((x) => ((x.policies.requireIdMatchForUpdate = v), x))} label="Update an employee only when the Employee ID matches" hint="A row that would match only by email or phone is held as an uncertain match instead of overwriting a record." />
                <Toggle checked={s.policies.allowSingleName} disabled={stepLocked} onChange={(v) => update((x) => ((x.policies.allowSingleName = v), x))} label="Accept single-word names" hint="Many employee records have only one name; the surname is then left empty." />
                <div>
                  <p className={labelCls}>Changes to bank, PF, ESI, UAN and PAN details</p>
                  <Choice
                    value={s.policies.sensitiveChanges}
                    disabled={stepLocked}
                    onChange={(v) => update((x) => ((x.policies.sensitiveChanges = v), x))}
                    options={[
                      { key: 'APPROVAL', label: 'Hold for approval', hint: 'Recommended' },
                      { key: 'AUTO', label: 'Apply automatically' },
                      { key: 'IGNORE', label: 'Ignore changes', hint: 'Only fill empty fields' },
                    ]}
                  />
                </div>
                <div>
                  <p className={labelCls}>Status changes (for example Working → Left)</p>
                  <Choice
                    value={s.policies.statusChanges}
                    disabled={stepLocked}
                    onChange={(v) => update((x) => ((x.policies.statusChanges = v), x))}
                    options={[
                      { key: 'AUTO', label: 'Apply automatically' },
                      { key: 'APPROVAL', label: 'Hold for approval' },
                    ]}
                  />
                  <p className="mt-1 text-xs text-slate-500">Reactivating a former employee always needs approval. Employees missing from a file are never deleted or deactivated.</p>
                </div>
              </div>
            )}

            {current.key === 'roles' && (
              <div className="space-y-5">
                {(['upload', 'approve', 'export'] as const).map((k) => {
                  const options = k === 'export' ? [...HR_ROLES, 'PAYROLL_MANAGER'] : HR_ROLES;
                  return (
                    <div key={k}>
                      <p className={labelCls}>{k === 'upload' ? 'May upload files and run synchronisation' : k === 'approve' ? 'May approve held changes' : 'May export employee data'}</p>
                      <div className="flex flex-wrap gap-2">
                        <Pill tone="gray">Super Admin</Pill>
                        <Pill tone="gray">Admin</Pill>
                        {options.map((r) => (
                          <label key={r} className={cn('inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs ring-1 ring-slate-300 dark:ring-slate-700', lockedMaterial ? 'opacity-60' : 'cursor-pointer')}>
                            <input
                              type="checkbox"
                              disabled={lockedMaterial}
                              checked={s.roles[k].includes(r)}
                              onChange={(e) => update((x) => {
                                x.roles[k] = e.target.checked ? [...x.roles[k], r] : x.roles[k].filter((y: string) => y !== r);
                                return x;
                              })}
                            />
                            {ROLE_LABEL[r]}
                          </label>
                        ))}
                      </div>
                    </div>
                  );
                })}
                <p className="text-xs text-slate-500">Location and floor managers always have read-only access to master data of their own location. Employees have no access to this module.</p>
                <div className="space-y-2">
                  <p className={labelCls}>Notify HR and Admin users</p>
                  <Toggle checked={s.notifications.onNewEmployees} onChange={(v) => update((x) => ((x.notifications.onNewEmployees = v), x))} label="When new employee profiles are created" hint="New profiles are created without login credentials; HR issues them separately." />
                  <Toggle checked={s.notifications.onErrors} onChange={(v) => update((x) => ((x.notifications.onErrors = v), x))} label="When a synchronisation has failed rows" />
                  <Toggle checked={s.notifications.onPendingApprovals} onChange={(v) => update((x) => ((x.notifications.onPendingApprovals = v), x))} label="When changes are waiting for approval" />
                </div>
              </div>
            )}

            {current.key === 'preview' && (
              <div className="space-y-4">
                {!analysis ? (
                  <p className="text-sm text-slate-500">Upload a sample file in step 1 to preview exactly what the synchronisation will do with these settings.</p>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm text-slate-600 dark:text-slate-300">A dry run of <b>{analysis.fileName}</b> against the live employee database. Nothing is changed.</p>
                      <Button size="sm" onClick={runPreview} loading={previewing}>
                        {preview ? 'Run preview again' : 'Run preview'}
                      </Button>
                    </div>
                    {preview && <PreviewResults data={preview} />}
                  </>
                )}
              </div>
            )}

            {current.key === 'confirm' && (
              <div className="space-y-4">
                {localProblems.length > 0 ? (
                  <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
                    <p className="mb-1 font-semibold">Resolve these before confirming:</p>
                    {localProblems.map((p) => (
                      <p key={p}>• {p}</p>
                    ))}
                  </div>
                ) : (
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-100">The configuration is complete.</div>
                )}
                <ul className="grid gap-2 text-sm sm:grid-cols-2">
                  <li><span className="text-slate-500">Mapped columns:</span> <b>{[...mappedTargets.keys()].length}</b></li>
                  <li><span className="text-slate-500">Sheets:</span> <b>{s.sheets.mode === 'ALL' ? 'All with an Employee ID column' : s.sheets.selected.join(', ') || 'none selected'}</b></li>
                  <li><span className="text-slate-500">Source:</span> <b>{s.source.type === 'FOLDER' ? s.source.folderPath || 'folder not set' : 'Uploads'}</b></li>
                  <li><span className="text-slate-500">Schedule:</span> <b>{s.schedule.mode}{s.schedule.watchFolder ? ' + folder watch' : ''}</b></li>
                  <li><span className="text-slate-500">Bank & statutory changes:</span> <b>{s.policies.sensitiveChanges === 'APPROVAL' ? 'Held for approval' : s.policies.sensitiveChanges === 'AUTO' ? 'Automatic' : 'Ignored'}</b></li>
                  <li><span className="text-slate-500">Photos:</span> <b>{s.photo.enabled ? (s.photo.replaceExisting === 'REPLACE' ? 'Synchronised, replace existing' : 'Synchronised, keep existing') : 'Off'}</b></li>
                </ul>
                {preview && (
                  <p className="text-sm text-slate-600 dark:text-slate-300">
                    Last preview: {preview.summary.newEmployees} new, {preview.summary.existingModified} modified, {preview.summary.existingUnchanged} unchanged, {preview.summary.missingId + preview.summary.duplicates + preview.summary.invalid} errors.
                  </p>
                )}
                {isSuper ? (
                  <div className="rounded-xl border border-[#1346a1]/20 bg-[#1346a1]/5 p-4 dark:border-sky-800 dark:bg-sky-950/30">
                    <p className="text-sm text-slate-700 dark:text-slate-200">
                      By confirming, every future upload, scheduled run and folder pickup is applied automatically under these rules, without asking for confirmation per employee.
                      Changes to the mapping, source, rules or roles will require confirmation again.
                    </p>
                    <Button className="mt-3" onClick={confirm} loading={saving === 'confirm'} disabled={localProblems.length > 0 || (config.status === 'ACTIVE' && !dirty)}>
                      <ShieldCheck className="h-4 w-4" /> {config.status === 'ACTIVE' && !dirty ? 'Confirmed and active' : 'Confirm and activate automatic synchronisation'}
                    </Button>
                  </div>
                ) : (
                  <p className="text-sm text-slate-500">A Super Admin confirms the configuration.</p>
                )}
              </div>
            )}
          </div>

          <div className="mt-6 flex items-center justify-between border-t border-slate-100 pt-4 dark:border-slate-800">
            <Button variant="ghost" onClick={() => setStep(Math.max(0, step - 1))} disabled={step === 0}>
              Back
            </Button>
            {step < STEPS.length - 1 && <Button onClick={() => setStep(step + 1)}>Next: {STEPS[step + 1].title}</Button>}
          </div>
        </Panel>
      </div>

      {isSuper && (
        <Panel title="Connector access (SQL Server and other systems)" subtitle="Lets an on-premise connector send exported employee files to the HRMS. Only a hash of the token is stored.">
          <div className="space-y-3 text-sm">
            {token ? (
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 dark:border-amber-900 dark:bg-amber-950/30">
                <p className="mb-2 font-semibold text-amber-900 dark:text-amber-100">Copy this token now — it will not be shown again.</p>
                <div className="flex items-center gap-2">
                  <code className="flex-1 break-all rounded bg-white px-2 py-1 font-mono text-xs dark:bg-slate-900">{token}</code>
                  <Button size="xs" variant="outline" onClick={() => navigator.clipboard.writeText(token).then(() => toast.success('Copied'))}>
                    <Copy className="h-3.5 w-3.5" /> Copy
                  </Button>
                </div>
              </div>
            ) : (
              <p className="text-slate-600 dark:text-slate-300">
                {config.ingestTokenHint ? (
                  <>An active token ends in <code className="font-mono">…{config.ingestTokenHint}</code>.</>
                ) : (
                  'No connector token has been issued.'
                )}
              </p>
            )}
            <p className="text-xs text-slate-500">
              The connector sends <code className="font-mono">POST /api/excel-sync/ingest</code> with the header <code className="font-mono">Authorization: Bearer &lt;token&gt;</code>, the file name in{' '}
              <code className="font-mono">X-File-Name</code> and the .xlsx/.csv file as the request body. Files are processed with the confirmed settings, like any other source.
            </p>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" onClick={issueToken} disabled={config.status === 'NOT_CONFIGURED'}>
                <KeyRound className="h-4 w-4" /> {config.ingestTokenHint ? 'Issue a new token' : 'Issue token'}
              </Button>
              {config.ingestTokenHint && (
                <Button size="sm" variant="ghost" onClick={revokeToken}>
                  Revoke
                </Button>
              )}
            </div>
          </div>
        </Panel>
      )}
    </div>
  );
}

export default function ExcelSettingsPage() {
  return (
    <ExcelShell title="Synchronisation Settings" description="One-time setup for automatic employee synchronisation" requires={['settings']}>
      <SettingsBody />
    </ExcelShell>
  );
}
