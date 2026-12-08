// Compact, plain-English stock result per order, as saved in Firebase and shown in the app.
// Safe to import in the browser (no server code). Internal only: never goes into customer spreadsheets.
import type { EngineRun, TableLog } from './stock/engine';
import type { LineAssessment } from './stock/assess';
import { cmp, g } from './stock/util';

export type StockStatus =
  | 'FULLY COVERED'
  | 'PARTIALLY COVERED'
  | 'INSUFFICIENT STOCK'
  | 'AWAITING INCOMING STOCK'
  | 'IN PRODUCTION'
  | 'UNVERIFIED';

export interface StockPart {
  code: string;
  desc: string;
  qty: number;
  fromStock: number;
  fromConversion: number;
  convertedFrom: string;
  wip: number;
  incoming: number;
  incomingDate: string | null;
  short: number;
  status: string;
  why: string;
  detail: string;
}

export interface StockLine {
  line: number;
  code: string;
  desc: string;
  kitset: boolean;
  qty: number;
  status: string;
  parts: StockPart[];
}

export interface StockOrder {
  status: StockStatus;
  /** Ready for routine customer delivery-date confirmation (Open/InProgress and fully covered by existing stock). */
  ready: boolean;
  jobStatus: string;
  reason: string;
  lines: StockLine[];
}

export interface StockView {
  snapshotId: string;
  retrievedAt: string;
  asOf: string;
  engine: string;
  orders: Record<string, StockOrder>;
  tables: { table: string; rows: number }[];
}

export const ENGINE_VERSION = 'phase5-1 (Phase 4 engine + Phase 5 decisions; parity-checked against Python on the 08/12/2026 snapshot)';

/** Short labels and colours for the Stock column. */
export const STOCK_LABEL: Record<StockStatus | 'NONE' | 'UNKNOWN', { label: string; cls: string; help: string }> = {
  'FULLY COVERED': { label: 'In stock', cls: 'green', help: 'Everything still to supply is covered by stock on hand (including stock that can be converted, e.g. raw to galvanised). Fine to ask the customer to confirm dates.' },
  'PARTIALLY COVERED': { label: 'Part short', cls: 'amber', help: 'Some items are covered, at least one is short of stock. Held back from customer confirmation.' },
  'INSUFFICIENT STOCK': { label: 'Short', cls: 'red', help: 'Not enough stock for the items on this order. Held back from customer confirmation.' },
  'AWAITING INCOMING STOCK': { label: 'Awaiting PO', cls: 'blue', help: 'Short now, but open purchase orders should cover it. Held back from customer confirmation.' },
  'IN PRODUCTION': { label: 'In production', cls: 'purple', help: 'Waiting on an assembly order that is underway. Held back from customer confirmation.' },
  UNVERIFIED: { label: 'Check stock', cls: 'amber', help: 'Stock figures for this order are uncertain and need a person to check. Held back from customer confirmation.' },
  NONE: { label: 'Nothing to supply', cls: 'grey', help: 'No stock items left to supply on this order (for example, only services or freight outstanding).' },
  UNKNOWN: { label: 'Unknown', cls: 'grey', help: 'No up-to-date stock check. Check stock before asking customers to confirm.' },
};

function friendlyReview(r: string, item: string): string {
  let m = r.match(/^unverified relationship could cover the shortfall: (.*)$/);
  if (m) {
    const srcs = [...m[1].matchAll(/(\S+) -> \S+ \(/g)].map((x) => x[1]);
    return `could be made from ${srcs.join(' or ')}, but that conversion isn't confirmed`;
  }
  m = r.match(/^unexplained negative on hand \((-?[\d.]+)\)/);
  if (m) return `Ostendo shows ${item} at ${m[1]} on hand and the records don't explain it`;
  if (r.startsWith('raw stock reserved against unexplained negative')) return 'its raw stock is tied up by an unexplained negative balance';
  if (r.startsWith('stale Assembly Order')) return 'an old assembly order for it has not moved';
  if (r.startsWith('kitset ')) return "the kitset's contents have changed since they were checked";
  if (/differs from INVENTORY|missing in Item Master|not in Item Master/.test(r)) return "Ostendo's stock figures for it don't agree";
  return r;
}

function partWhy(l: LineAssessment): string {
  const bits: string[] = [];
  const q = l.qty;
  const cov = l.direct + l.converted;
  if (l.status === 'FULLY COVERED') return l.converted ? `covered (${g(l.converted)} by converting ${l.sources.filter((s) => !s.startsWith('incoming')).map((s) => s.split(' ')[0]).join(', ')})` : 'covered from stock';
  if (cov > 0) bits.push(`${g(cov)} of ${g(q)} covered`);
  if (l.wip) bits.push(`${g(l.wip)} coming from assembly ${l.wip_refs.map((w) => w.split(' ')[0]).join(', ')}`);
  const short = Math.max(q - cov - l.wip, 0);
  if (short > 1e-9) {
    bits.push(`short ${g(short)}`);
    if (l.incoming) {
      const pos = [...new Set(l.sources.filter((s) => s.startsWith('incoming')).map((s) => s.split(' ')[1]))];
      bits.push(`${g(l.incoming)} on order (${pos.join(', ')}${l.incoming_date ? `, due ${l.incoming_date.slice(8, 10)}/${l.incoming_date.slice(5, 7)}/${l.incoming_date.slice(0, 4)}` : ''})`);
    }
  }
  if (l.review.length) bits.push('needs checking: ' + [...new Set(l.review.map((r) => friendlyReview(r, l.item)))].join('; '));
  return bits.join('; ');
}

export function buildStockView(
  out: EngineRun,
  meta: { snapshotId: string; retrievedAt: string; asOf: string; lineDescriptions: Map<string, string>; tables: TableLog[] },
): StockView {
  const items = out.D.items;
  const byJob = new Map<string, LineAssessment[]>();
  for (const l of out.lines) (byJob.get(l.job) ?? byJob.set(l.job, []).get(l.job)!).push(l);
  const orders: Record<string, StockOrder> = {};
  for (const o of out.orders) {
    const ls = byJob.get(o.job) ?? [];
    const byLine = new Map<string, LineAssessment[]>();
    for (const l of ls) (byLine.get(`${l.line_number}|${l.line_id}`) ?? byLine.set(`${l.line_number}|${l.line_id}`, []).get(`${l.line_number}|${l.line_id}`)!).push(l);
    const lines: StockLine[] = [];
    for (const parts of byLine.values()) {
      const f = parts[0];
      const prim = parts.filter((p) => p.primary);
      const worst = prim.find((p) => p.status !== 'FULLY COVERED')?.status ?? (prim.length ? 'FULLY COVERED' : 'SECONDARY (non-restricting)');
      lines.push({
        line: f.line_number,
        code: f.line_code,
        desc: meta.lineDescriptions.get(`${f.job}|${f.line_number}`) || items.get(f.line_code)?.desc || '',
        kitset: !!f.kitset,
        qty: f.line_remaining,
        status: worst,
        // Only primary products are shown: secondary kitset parts (rings, lubricant) never hold an order up.
        parts: prim.map((p) => ({
          code: p.item, desc: items.get(p.item)?.desc ?? '', qty: p.qty, fromStock: p.direct, fromConversion: p.converted,
          convertedFrom: p.sources.filter((s) => !s.startsWith('incoming')).map((s) => s.split(' ')[0]).join(', '), wip: p.wip, incoming: p.incoming,
          incomingDate: p.incoming_date, short: p.shortfall, status: p.status, why: partWhy(p), detail: p.explanation,
        })),
      });
    }
    lines.sort((a, b) => a.line - b.line);
    const held = lines.flatMap((l) => l.parts.filter((p) => p.status !== 'FULLY COVERED').map((p) => `${p.code}: ${p.why}`));
    const reason =
      o.job_status !== 'Open' && o.job_status !== 'InProgress'
        ? `Job is ${o.job_status} in Ostendo, so it is not followed up.`
        : held.length
          ? held.join(' | ')
          : 'All items still to supply are covered by stock.';
    orders[o.job] = { status: o.status, ready: o.ready, jobStatus: o.job_status, reason, lines };
  }
  return {
    snapshotId: meta.snapshotId, retrievedAt: meta.retrievedAt, asOf: meta.asOf, engine: ENGINE_VERSION, orders,
    tables: meta.tables.map((t) => ({ table: t.table, rows: t.rows })).sort((a, b) => cmp(a.table, b.table)),
  };
}

/** How old a stock result may be before it is no longer trusted for picking orders (same limit as the engine). */
export const STOCK_MAX_AGE_HOURS = 26;

export function stockIsFresh(view: StockView | null, now = Date.now()): boolean {
  if (!view) return false;
  const t = Date.parse(view.retrievedAt);
  return Number.isFinite(t) && now - t <= STOCK_MAX_AGE_HOURS * 3_600_000;
}

/** Stock state of one app order. 'NONE' = no stock items outstanding; 'UNKNOWN' = no trustworthy stock result. */
export function stockOf(view: StockView | null, fresh: boolean, orderNumber: string): { key: StockStatus | 'NONE' | 'UNKNOWN'; order: StockOrder | null } {
  if (!view || !fresh) return { key: 'UNKNOWN', order: view?.orders[orderNumber] ?? null };
  const o = view.orders[orderNumber];
  if (!o) return { key: 'NONE', order: null };
  return { key: o.status, order: o };
}

/** Ticked by default for a customer delivery-date spreadsheet: only when current stock covers the whole order. */
export function readyForCustomer(key: StockStatus | 'NONE' | 'UNKNOWN', order: StockOrder | null): boolean {
  if (key === 'NONE') return true;
  return key === 'FULLY COVERED' && !!order?.ready;
}
