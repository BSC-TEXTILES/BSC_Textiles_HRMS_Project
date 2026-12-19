/** Wall-clock <-> instant conversion for an IANA zone, without extra libraries. */

function offsetMinutes(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / 60_000);
}

/** "YYYY-MM-DD HH:mm:ss[.mmm]" in `timeZone` -> ISO 8601 UTC, or null if unparseable. */
export function wallToIso(wall: string, timeZone: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(String(wall).trim());
  if (!m) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0), +(m[7] || '0').padEnd(3, '0'));
  let instant = guess - offsetMinutes(new Date(guess), timeZone) * 60_000;
  // Second pass settles DST edges.
  instant = guess - offsetMinutes(new Date(instant), timeZone) * 60_000;
  const d = new Date(instant);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
