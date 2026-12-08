// Small helpers that reproduce the reference Python engine's behaviour exactly (ordering, number formatting, dates).
// Pure functions: no I/O, no Next.js imports, so the engine can be reused by another Plasgain app.

export const EPS = 1e-9;

/** Python-style code-point string comparison (NOT locale-aware), so sort orders match the reference engine. */
export function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Lexicographic comparison of tuples of strings / numbers / booleans, like Python tuple ordering. */
export function cmpTuple(a: readonly (string | number | boolean)[], b: readonly (string | number | boolean)[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === y) continue;
    if (typeof x === 'string' && typeof y === 'string') return cmp(x, y);
    return Number(x) < Number(y) ? -1 : 1;
  }
  return a.length - b.length;
}

export function sortBy<T>(arr: T[], key: (x: T) => readonly (string | number | boolean)[]): T[] {
  return arr
    .map((x, i) => ({ x, k: key(x), i }))
    .sort((p, q) => cmpTuple(p.k, q.k) || p.i - q.i)
    .map((p) => p.x);
}

/** Python format(x, 'g'): 6 significant digits, trailing zeros removed. */
export function g(x: number | null | undefined): string {
  if (x === null || x === undefined || Number.isNaN(x)) return 'None';
  if (x === 0) return '0';
  const ax = Math.abs(x);
  const exp = Math.floor(Math.log10(ax));
  if (exp < -4 || exp >= 6) {
    let s = x.toExponential(5);
    let [m, e] = s.split('e');
    if (m.includes('.')) m = m.replace(/0+$/, '').replace(/\.$/, '');
    const en = Number(e);
    s = `${m}e${en < 0 ? '-' : '+'}${String(Math.abs(en)).padStart(2, '0')}`;
    return s;
  }
  let s = x.toPrecision(6);
  if (s.includes('e')) s = Number(s).toString();
  if (s.includes('.')) s = s.replace(/0+$/, '').replace(/\.$/, '');
  return s;
}

/** Python format(x, '+g'). */
export function gSigned(x: number): string {
  const s = g(x);
  return x >= 0 && !s.startsWith('-') ? `+${s}` : s;
}

/** Python format(x, '.0%'). */
export function pct0(x: number): string {
  return `${roundHalfEven(x * 100, 0)}%`;
}

/** Python round(x, n) (round half to even on the decimal value). */
export function roundHalfEven(x: number, n: number): number {
  const f = 10 ** n;
  const v = x * f;
  const r = Math.round(v);
  if (Math.abs(v - Math.trunc(v)) === 0.5) return (2 * Math.round(v / 2)) / f;
  return r / f;
}

/** round(x, 6) as used for exploded kitset quantities. */
export function round6(x: number): number {
  return Number(x.toFixed(6));
}

/** Ostendo date text (month first, m/d/yyyy[ time]) or ISO -> yyyy-mm-dd, else null. Mirrors snapshot.pdate. */
export function pdate(s: unknown): string | null {
  if (s === null || s === undefined || s === '') return null;
  const t = String(s).split(' ')[0];
  if (t.includes('-')) {
    const m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    return m && validDate(+m[1], +m[2], +m[3]) ? t : null;
  }
  const parts = t.split('/');
  if (parts.length !== 3) return null;
  const [mo, d, y] = parts.map((p) => Number(p));
  if (![mo, d, y].every(Number.isInteger) || !validDate(y, mo, d)) return null;
  return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function validDate(y: number, m: number, d: number): boolean {
  if (y < 1 || m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Ostendo SYSDATECREATED ('2/29/2024 1:37:29 PM') -> 'yyyy-mm-ddTHH:MM:SS', else the date at midnight, else null. */
export function pdatetime(s: unknown): string | null {
  if (s === null || s === undefined || s === '') return null;
  const m = String(s).trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2}) (AM|PM)$/);
  if (m) {
    let h = Number(m[4]);
    if (h < 1 || h > 12) return null;
    if (m[7] === 'PM' && h !== 12) h += 12;
    if (m[7] === 'AM' && h === 12) h = 0;
    const d = pdate(`${m[1]}/${m[2]}/${m[3]}`);
    if (!d) return null;
    return `${d}T${String(h).padStart(2, '0')}:${m[5]}:${m[6]}`;
  }
  const d = pdate(s);
  return d ? `${d}T00:00:00` : null;
}

export function daysBetween(a: string, b: string): number {
  const t = (iso: string) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10));
  return Math.round((t(b) - t(a)) / 86_400_000);
}

/** dd/mm/yyyy, as Python's %d/%m/%Y. */
export function dmy(iso: string | null): string {
  if (!iso) return '?';
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
}

export function num(v: unknown): number {
  if (v === null || v === undefined || v === '') return 0;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export function str(v: unknown): string {
  return v === null || v === undefined ? '' : String(v);
}

export function getOr<K, V>(m: Map<K, V>, k: K, make: () => V): V {
  let v = m.get(k);
  if (v === undefined) {
    v = make();
    m.set(k, v);
  }
  return v;
}
