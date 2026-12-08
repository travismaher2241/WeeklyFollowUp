// Virtual allocation of primary stock to outstanding commitments. Port of stock_engine/allocation.py (strategy 'phase4').
// Pure computation: nothing is ever written to Ostendo. See RULES.md section 9 for the sequence.
import type { EngineConfig } from './config';
import type { AssemblyOrder, DemandLine, Item, PoLine } from './input';
import type { NegativeInfo } from './negatives';
import type { Rel } from './relationships';
import { cmp, cmpTuple, EPS, g, getOr, sortBy } from './util';
import { validateWip, type WipAssessment } from './wip';

type Path = [string, number, string[]]; // [source, total ratio, codes from source to target]

function floorUnits(x: number, unit: string | undefined): number {
  return (unit ?? '').toLowerCase() === 'each' ? Math.floor(x + 1e-9) : x;
}

export interface LedgerRow {
  seq: number;
  demand_type: string;
  ref: string;
  job: string;
  demand_item: string;
  source_item: string;
  source_type: string;
  source_ref: string;
  qty_from_source: number;
  qty_covered: number;
  ratio: number;
  pool_before: number;
  pool_after: number;
  path: string;
}
type LedgerIn = Omit<LedgerRow, 'seq'>;

class Ledger {
  rows: LedgerRow[] = [];
  seq = 0;
  pending = new Map<string, LedgerIn[]>();
  current = '';
  add(kw: LedgerIn) {
    getOr(this.pending, this.current, () => []).push(kw);
  }
  emit(kw: LedgerIn) {
    this.seq += 1;
    this.rows.push({ ...kw, seq: this.seq });
  }
  flush(cid: string) {
    for (const kw of this.pending.get(cid) ?? []) this.emit(kw);
    this.pending.delete(cid);
  }
}

export type EdgesIn = Map<string, [string, number, Rel][]>;

export function buildPaths(target: string, edgesIn: EdgesIn, maxDepth: number): Path[] {
  const out: Path[] = [];
  let frontier: [string, number, string[]][] = [[target, 1.0, [target]]];
  for (let depth = 0; depth < maxDepth; depth++) {
    const nxt: [string, number, string[]][] = [];
    for (const [node, r, path] of frontier)
      for (const [c, ratio] of edgesIn.get(node) ?? []) {
        if (path.includes(c)) continue;
        const p2 = [c, ...path];
        const r2 = r * ratio;
        out.push([c, r2, p2]);
        nxt.push([c, r2, p2]);
      }
    frontier = nxt;
  }
  const best = new Map<string, Path>();
  for (const x of sortBy(out, (x) => [x[2].length, x[0]])) if (!best.has(x[0])) best.set(x[0], x);
  return sortBy([...best.values()], (x) => [x[2].length, x[0]]);
}

const MAX_DATE = '9999-12-31';
const MIN_DATE = '0001-01-01';

export function sortKey(l: DemandLine, cfg: EngineConfig): (string | number | boolean)[] {
  const out: (string | number | boolean)[] = [];
  for (const k of cfg.allocation_sort) {
    if (k === 'required_date') {
      const d = l.required_date;
      if (d === null && cfg.undated_last) out.push(1, MAX_DATE);
      else out.push(0, d ?? MIN_DATE);
    } else if (k === 'job_created') out.push(l.job_created === null, l.job_created ?? '0001-01-01T00:00:00');
    else if (k === 'job_order') out.push(l.job);
    else if (k === 'line_number') out.push(l.line_number || 0);
    else if (k === 'line_id') out.push(l.line_id || 0);
    else out.push(l.kitset_component || '');
  }
  return out;
}

type Cand = Path;
type Order = number[];
interface MoveLog {
  cid: string;
  s: string;
  units: number;
  ratio: number;
}
export interface RerouteEvent {
  moved: string;
  from_source: string;
  to_source: string;
  units: number;
  for_claim: string;
  claimant?: string;
}

class StockPool {
  on0: Map<string, number>;
  used = new Map<string, number>();
  hold = new Map<string, Map<string, number>>();
  cands = new Map<string, Cand[]>();
  unit = new Map<string, string>();
  holders = new Map<string, Set<string>>();
  order = new Map<string, Order>();
  events: RerouteEvent[] = [];
  mark: number | null = null;
  constructor(on: Map<string, number>, private cfg: EngineConfig) {
    this.on0 = new Map(on);
  }
  free(s: string): number {
    return (this.on0.get(s) ?? 0) - (this.used.get(s) ?? 0);
  }
  register(cid: string, cands: Cand[], unit: string, order: Order) {
    this.cands.set(cid, cands);
    this.unit.set(cid, unit);
    this.order.set(cid, order);
  }
  private holdOf(cid: string) {
    return getOr(this.hold, cid, () => new Map<string, number>());
  }
  private setHold(cid: string, s: string, v: number) {
    const h = this.holdOf(cid);
    const hs = getOr(this.holders, s, () => new Set<string>());
    if (v > EPS) {
      h.set(s, v);
      hs.add(cid);
    } else {
      // Python keeps the residue in the dict until popped: mirror pop() semantics.
      h.delete(s);
      hs.delete(cid);
    }
  }
  private move(cid: string, s: string, units: number, ratio: number, log: MoveLog[]) {
    const h = this.holdOf(cid);
    const nv = (h.get(s) ?? 0) + units;
    this.used.set(s, (this.used.get(s) ?? 0) + units * ratio);
    if (nv > EPS) {
      h.set(s, nv);
      getOr(this.holders, s, () => new Set()).add(cid);
    } else {
      h.delete(s);
      getOr(this.holders, s, () => new Set()).delete(cid);
    }
    log.push({ cid, s, units, ratio });
  }
  undo(log: MoveLog[]) {
    for (let i = log.length - 1; i >= 0; i--) {
      const { cid, s, units, ratio } = log[i];
      const h = this.holdOf(cid);
      const nv = (h.get(s) ?? 0) - units;
      this.used.set(s, (this.used.get(s) ?? 0) - units * ratio);
      this.setHold(cid, s, nv);
      if (nv > EPS) h.set(s, nv);
    }
    log.length = 0;
    if (this.mark !== null) this.events.splice(this.mark);
  }
  ratio(cid: string, s: string): number | null {
    for (const [c, r] of this.cands.get(cid) ?? []) if (c === s) return r;
    return null;
  }
  private freeUp(s: string, amount: number, claimant: string, seen: Set<string>, depth: number, log: MoveLog[]): number {
    let freed = 0;
    if (depth <= 0 || amount <= EPS) return 0;
    const hs = [...(this.holders.get(s) ?? [])].sort((a, b) => -cmpTuple(this.order.get(a)!, this.order.get(b)!));
    for (const h of hs) {
      if (h === claimant || freed >= amount - EPS) continue;
      const r1 = this.ratio(h, s);
      let held = this.hold.get(h)?.get(s) ?? 0;
      if (!r1 || held <= EPS) continue;
      const each = (this.unit.get(h) ?? '').toLowerCase() === 'each';
      for (const [s2, r2] of this.cands.get(h)!) {
        if (s2 === s || seen.has(s2) || freed >= amount - EPS || held <= EPS) continue;
        let wantUnits = (amount - freed) / r1;
        wantUnits = Math.min(each ? Math.ceil(wantUnits - 1e-9) : wantUnits, held);
        if (this.free(s2) < wantUnits * r2 - EPS) this.freeUp(s2, wantUnits * r2 - Math.max(this.free(s2), 0), h, new Set([...seen, s]), depth - 1, log);
        const x = Math.min(wantUnits, r2 ? floorUnits(Math.max(this.free(s2), 0) / r2, this.unit.get(h)) : 0);
        if (x <= EPS) continue;
        this.move(h, s, -x, r1, log);
        this.move(h, s2, x, r2, log);
        this.events.push({ moved: h, from_source: s, to_source: s2, units: x, for_claim: claimant });
        freed += x * r1;
        held -= x;
      }
    }
    return freed;
  }
  obtain(cid: string, want: number, allowPartial: boolean, reroute: boolean): number {
    const log: MoveLog[] = [];
    let got = 0;
    const unit = this.unit.get(cid);
    this.mark = this.events.length;
    for (const [s, r] of this.cands.get(cid)!) {
      if (got >= want - EPS) break;
      const u = Math.min(want - got, floorUnits(Math.max(this.free(s), 0) / r, unit));
      if (u > EPS) {
        this.move(cid, s, u, r, log);
        got += u;
      }
    }
    if (reroute && got < want - EPS) {
      for (const [s, r] of this.cands.get(cid)!) {
        if (got >= want - EPS) break;
        const needSrc = (want - got) * r - Math.max(this.free(s), 0);
        if (needSrc > EPS) this.freeUp(s, needSrc, cid, new Set([s]), this.cfg.max_reroute_depth, log);
        const u = Math.min(want - got, floorUnits(Math.max(this.free(s), 0) / r, unit));
        if (u > EPS) {
          this.move(cid, s, u, r, log);
          got += u;
        }
      }
    }
    if (!allowPartial && got < want - EPS) {
      this.undo(log);
      this.mark = null;
      return 0;
    }
    for (const e of this.events.slice(this.mark)) e.claimant = cid;
    this.mark = null;
    return got;
  }
}

export interface LineResult extends DemandLine {
  direct: number;
  converted: number;
  wip: number;
  incoming: number;
  incoming_dates: (string | null)[];
  sources: string[];
  wip_refs: string[];
  notes: string[];
  review: string[];
  blocking: string[];
  priority: number;
  shortfall: number;
  existing_short: number;
}

type WipEntry = [string, number, string]; // [wo, remaining relied output, job link]
type PoEntry = [string, number, string | null, string]; // [po, remaining, date, allocated job]

export interface AllocationState {
  on: Map<string, number>;
  initial_on: Map<string, number>;
  wip: Map<string, WipEntry[]>;
  po: Map<string, PoEntry[]>;
  neg: Map<string, number>;
  stale_wip: Map<string, number>;
  unsupported_wip: Map<string, number>;
  ao_short: [string, string, number][];
  backfill: Map<string, [number, number, number]>;
  edges_in: EdgesIn;
  wip_assessment: Map<string, WipAssessment> | null;
  reserved: Map<string, number>;
  reroutes: RerouteEvent[];
}

function takeWip(res: LineResult, l: DemandLine, item: string, rest: number, wip: Map<string, WipEntry[]>, L: Ledger): number {
  const ws = sortBy(wip.get(item) ?? [], (w) => [w[2] !== l.job, w[0]]);
  for (const w of ws) {
    if (rest <= EPS) break;
    if (w[1] <= EPS || (w[2] && w[2] !== l.job)) continue; // existing Ostendo job link honoured
    const t = Math.min(rest, w[1]);
    const b = w[1];
    w[1] -= t;
    rest -= t;
    res.wip += t;
    res.wip_refs.push(`${w[0]} (${g(t)})`);
    L.add({ demand_type: 'Customer line', ref: l.key, job: l.job, demand_item: item, source_item: item, source_type: 'Assembly Order output (WIP)', source_ref: w[0],
      qty_from_source: t, qty_covered: t, ratio: 1, pool_before: b, pool_after: w[1], path: item });
  }
  return rest;
}

export function runAllocation(
  items: Map<string, Item>,
  demandLines: DemandLine[],
  aos: AssemblyOrder[],
  poLines: PoLine[],
  relationships: Rel[],
  cfg: EngineConfig,
  negatives: Map<string, NegativeInfo>,
): { results: LineResult[]; ledger: LedgerRow[]; state: AllocationState } {
  const reroute = true;
  const L = new Ledger();
  const on = new Map<string, number>();
  const neg = new Map<string, number>();
  const unknown = new Set<string>();
  for (const [c, i] of items) {
    const q = i.on_hand || 0;
    if (i.on_hand_known === false) unknown.add(c);
    on.set(c, Math.max(q, 0));
    if (q < 0) neg.set(c, q);
  }
  const initialOn = new Map(on);
  const relBy = new Map(relationships.map((r) => [`${r.c}\u0000${r.p}`, r]));
  const edgesIn: EdgesIn = new Map();
  const flagIn = new Map<string, Rel[]>();
  for (const r of relationships) {
    if (r.role === 'PRIMARY CONVERSION' && r.eligible && r.ratio) getOr(edgesIn, r.p, () => []).push([r.c, r.ratio, r]);
    else if (r.can_flag) getOr(flagIn, r.p, () => []).push(r);
  }
  for (const es of edgesIn.values()) es.sort((a, b) => cmp(a[0], b[0]));
  const pathsCache = new Map<string, Path[]>();
  const paths = (x: string) => getOr(pathsCache, x, () => buildPaths(x, edgesIn, cfg.max_conversion_depth));
  const pool = new StockPool(on, cfg);
  const claims: [string, string, { ref: string; job: string; item: string }][] = [];

  // 0. Assembly Order component reservations (direct stock only)
  const aoShort: [string, string, number][] = [];
  const reserved = new Map<string, number>();
  if (cfg.reserve_ao_components_first) {
    const sorted = sortBy(aos, (a) => [a.required_date ?? MAX_DATE, a.wo]);
    sorted.forEach((a, n) => {
      if (!cfg.active_ao_statuses.includes(a.status)) return;
      a.components.forEach((comp, k) => {
        const need = comp.remaining;
        if (need <= EPS) return;
        const cid = `AO\u0000${a.wo}\u0000${k}`;
        pool.register(cid, [[comp.code, 1.0, [comp.code]]], 'any', [0, n, k]);
        const got = pool.obtain(cid, need, true, false);
        const rk = `${a.wo}\u0000${comp.line_id}`;
        reserved.set(rk, (reserved.get(rk) ?? 0) + got);
        claims.push([cid, 'Assembly Order component', { ref: a.wo, job: '', item: comp.code }]);
        if (need - got > EPS) aoShort.push([a.wo, comp.code, need - got]);
      });
    });
  }
  // WIP pools: only supported, non-stale output is relied on
  const wipAssess = cfg.wip_require_primary_support ? validateWip(aos, items, relBy, reserved, cfg) : null;
  const wip = new Map<string, WipEntry[]>();
  const staleWip = new Map<string, number>();
  const unsupportedWip = new Map<string, number>();
  for (const a of aos) {
    if (!cfg.active_ao_statuses.includes(a.status) || a.remaining_output <= EPS) continue;
    const relied = wipAssess ? wipAssess.get(a.wo)!.relied_output : a.stale ? 0 : a.remaining_output;
    if (a.stale) staleWip.set(a.item, (staleWip.get(a.item) ?? 0) + a.remaining_output);
    else if (a.remaining_output - relied > EPS) unsupportedWip.set(a.item, (unsupportedWip.get(a.item) ?? 0) + a.remaining_output - relied);
    if (relied > EPS) getOr(wip, a.item, () => []).push([a.wo, relied, a.job_link || '']);
  }
  const po = new Map<string, PoEntry[]>();
  for (const l of sortBy(poLines, (l) => [l.date ?? MAX_DATE, l.po, l.line])) {
    if (cfg.po_statuses.includes(l.status) && l.remaining > EPS) {
      const aj = l.allocation.toLowerCase().includes('job') ? l.allocation_ref : '';
      getOr(po, l.item, () => []).push([l.po, l.remaining, l.date, aj || '']);
    }
  }

  // 1. negative balances
  const backfill = new Map<string, [number, number, number]>();
  const uncertainReserve = new Map<string, Set<string>>();
  const netOwnSupply = (item: string, need: number, label: string): number => {
    let took = 0;
    const kinds: [string, (WipEntry | PoEntry)[]][] = [
      ['Assembly Order output (WIP)', wip.get(item) ?? []],
      ['Incoming PO (not received)', po.get(item) ?? []],
    ];
    for (const [kind, pools] of kinds)
      for (const w of pools) {
        if (need - took <= EPS) break;
        if (kind.startsWith('Incoming') ? (w as PoEntry)[3] : (w as WipEntry)[2]) continue; // allocated to a job in Ostendo
        const t = Math.min(need - took, w[1]);
        if (t > EPS) {
          const b = w[1];
          w[1] -= t;
          took += t;
          L.add({ demand_type: 'Negative balance netted', ref: label, job: '', demand_item: item, source_item: item, source_type: kind, source_ref: w[0],
            qty_from_source: t, qty_covered: t, ratio: 1, pool_before: b, pool_after: w[1], path: item });
        }
      }
    return took;
  };
  if (cfg.backfill_negative_balances) {
    [...neg.keys()].sort(cmp).forEach((item, n) => {
      const info = negatives.get(item) ?? { cls: 'UNEXPLAINED', uncertain: true };
      const need = -neg.get(item)!;
      const unit = items.get(item)?.unit ?? '';
      const label = `${item} on hand ${g(neg.get(item)!)} (${info.cls})`;
      const rawFirst = ['OUTSTANDING CONVERSION', 'UNEXPLAINED', 'OTHER'].includes(info.cls);
      let netted = 0;
      L.current = `NEG\u0000${item}`;
      if (!rawFirst) netted = netOwnSupply(item, need, label);
      const cid = `NEG\u0000${item}`;
      pool.register(cid, [...paths(item)], unit, [1, n]);
      const restored = need - netted > EPS ? pool.obtain(cid, need - netted, true, reroute) : 0;
      claims.push([cid, 'Negative balance backfill', { ref: label, job: '', item }]);
      if (info.uncertain && restored > EPS) for (const s of pool.hold.get(cid)?.keys() ?? []) getOr(uncertainReserve, s, () => new Set()).add(item);
      if (rawFirst && need - restored > EPS) netted = netOwnSupply(item, need - restored, label);
      backfill.set(item, [restored, Math.max(need - restored - netted, 0), netted]);
    });
  }

  // 2. customer lines in priority order
  const results: (LineResult & { _cid: string })[] = [];
  sortBy(demandLines, (l) => sortKey(l, cfg)).forEach((l, n) => {
    const item = l.item;
    const q = l.qty;
    const unit = items.get(item)?.unit ?? '';
    const res = {
      ...l, direct: 0, converted: 0, wip: 0, incoming: 0, incoming_dates: [], sources: [], wip_refs: [], notes: [], review: [], blocking: [], priority: n + 1,
      shortfall: 0, existing_short: 0, _cid: '',
    } as LineResult & { _cid: string };
    const cid = `LINE\u0000${l.key}\u0000${n}`;
    L.current = cid;
    const cands: Cand[] = [[item, 1.0, [item]], ...(l.primary ? paths(item) : [])];
    pool.register(cid, cands, unit, [2, n]);
    claims.push([cid, 'Customer line' + (l.kitset ? ' (kitset component)' : ''), { ref: l.key, job: l.job, item }]);
    if (!items.has(item)) res.blocking.push('item not in Item Master');
    if (unknown.has(item)) res.blocking.push('on hand missing in Item Master');
    for (const dq of items.get(item)?.data_issues ?? []) if (dq.includes('differs')) res.blocking.push(dq);
    res._cid = cid;
    if (!l.primary) {
      pool.obtain(cid, q, true, false);
      res.notes.push('secondary kitset component: reserved from its own stock only and does not restrict the order');
      results.push(res);
      return;
    }
    let rest = q - pool.obtain(cid, q, false, true);
    if (rest > EPS) {
      rest = takeWip(res, l, item, rest, wip, L);
      if (rest > EPS) rest -= pool.obtain(cid, rest, true, true);
    }
    let need = rest;
    if (need > EPS) {
      const own = sortBy(po.get(item) ?? [], (x) => [x[3] !== l.job]);
      for (const p of own) {
        if (need <= EPS) break;
        if (p[1] <= EPS || (p[3] && p[3] !== l.job)) continue; // existing Ostendo job allocation honoured
        const t = Math.min(need, p[1]);
        const b = p[1];
        p[1] -= t;
        need -= t;
        res.incoming += t;
        res.incoming_dates.push(p[2]);
        res.sources.push(`incoming ${p[0]} (${g(t)})`);
        L.add({ demand_type: 'Customer line (projected)', ref: l.key, job: l.job, demand_item: item, source_item: item, source_type: 'Incoming PO (not received)',
          source_ref: p[0], qty_from_source: t, qty_covered: t, ratio: 1, pool_before: b, pool_after: p[1], path: item });
      }
      for (const [src, ratio, path] of paths(item)) {
        if (need <= EPS) break;
        for (const p of po.get(src) ?? []) {
          if (need <= EPS) break;
          if (p[3] && p[3] !== l.job) continue;
          const units = Math.min(need, floorUnits(p[1] / ratio, unit));
          if (units <= EPS) continue;
          const b = p[1];
          p[1] -= units * ratio;
          need -= units;
          res.incoming += units;
          res.incoming_dates.push(p[2]);
          res.sources.push(`incoming ${p[0]} of ${src} (${g(units * ratio)})`);
          L.add({ demand_type: 'Customer line (projected)', ref: l.key, job: l.job, demand_item: item, source_item: src, source_type: 'Incoming PO (not received), converted',
            source_ref: p[0], qty_from_source: units * ratio, qty_covered: units, ratio, pool_before: b, pool_after: p[1], path: path.join(' -> ') });
        }
      }
    }
    results.push(res);
  });

  // 3. final existing-stock holdings -> line figures and ledger (replayed in priority order)
  const replay = new Map<string, number>();
  const cidRows = new Map<string, [string, number, number][]>();
  for (const [cid, kind, ref] of claims) {
    const holds = [...(pool.hold.get(cid) ?? new Map<string, number>()).entries()].sort((a, b) => cmp(a[0], b[0]));
    for (const [s, units] of holds) {
      if (units <= EPS) continue;
      const r = pool.ratio(cid, s)!;
      const path = pool.cands.get(cid)!.find((x) => x[0] === s)![2];
      const b = (pool.on0.get(s) ?? 0) - (replay.get(s) ?? 0);
      replay.set(s, (replay.get(s) ?? 0) + units * r);
      L.emit({ demand_type: kind, ref: ref.ref, job: ref.job, demand_item: ref.item, source_item: s, source_type: s !== ref.item ? 'On hand, converted' : 'On hand',
        source_ref: '', qty_from_source: units * r, qty_covered: units, ratio: r, pool_before: b, pool_after: (pool.on0.get(s) ?? 0) - (replay.get(s) ?? 0), path: path.join(' -> ') });
      getOr(cidRows, cid, () => []).push([s, units, r]);
    }
    L.flush(cid);
  }
  const onFinal = new Map<string, number>();
  for (const s of pool.on0.keys()) onFinal.set(s, pool.free(s));
  const out: LineResult[] = [];
  for (const res0 of results) {
    const { _cid: cid, ...res } = res0;
    for (const [s, units, r] of cidRows.get(cid) ?? []) {
      if (s === res.item) res.direct += units;
      else {
        res.converted += units;
        res.sources.unshift(`${s} (${g(units * r)} -> ${g(units)})`);
      }
    }
    res.shortfall = Math.max(res.qty - res.direct - res.converted - res.wip, 0);
    res.existing_short = Math.max(res.qty - res.direct - res.converted, 0);
    out.push(res);
    if (!res.primary) continue;
    const item = res.item;
    // Material review flags: only where they could change this line's coverage.
    if (res.existing_short > EPS) {
      const nodes = [item, ...paths(item).map((p) => p[0])];
      const pot: [string, string, string, number][] = [];
      for (const node of nodes)
        for (const r of flagIn.get(node) ?? [])
          if ((onFinal.get(r.c) ?? 0) > EPS && !pot.some((x) => x[0] === r.c && x[1] === node)) pot.push([r.c, node, r.validity, onFinal.get(r.c) ?? 0]);
      if (pot.length) res.review.push('unverified relationship could cover the shortfall: ' + pot.map(([c, nd, v, f]) => `${c} -> ${nd} (${v.toLowerCase()}, ${g(f)} free)`).join(', '));
      const info = negatives.get(item);
      if (info && info.uncertain) res.review.push(`unexplained negative on hand (${g(neg.get(item) ?? 0)}) for this item: stock records unreliable`);
      const rs = [...new Set(paths(item).flatMap(([s]) => [...(uncertainReserve.get(s) ?? [])]))].sort(cmp);
      if (rs.length) res.review.push('raw stock reserved against unexplained negative balance of ' + rs.join(', '));
      for (const node of nodes) if (staleWip.get(node)) res.review.push(`stale Assembly Order output of ${g(staleWip.get(node)!)} ${node} not relied on`);
      if ((res.kit_status || '').startsWith('REVIEW')) res.review.push(`kitset ${res.kitset}: ${res.kit_status}`);
    }
    res.review.push(...res.blocking);
  }
  return {
    results: out,
    ledger: L.rows,
    state: { on: onFinal, initial_on: initialOn, wip, po, neg, stale_wip: staleWip, unsupported_wip: unsupportedWip, ao_short: aoShort, backfill, edges_in: edgesIn,
      wip_assessment: wipAssess, reserved, reroutes: pool.events },
  };
}

export type LineStatus =
  | 'FULLY COVERED' | 'IN PRODUCTION' | 'AWAITING INCOMING STOCK' | 'PARTIALLY COVERED' | 'INSUFFICIENT STOCK' | 'UNVERIFIED' | 'SECONDARY (non-restricting)';

export function lineStatus(r: LineResult): LineStatus {
  const q = r.qty;
  if (!r.primary) return 'SECONDARY (non-restricting)';
  const cov = r.direct + r.converted;
  if (r.blocking.length) return 'UNVERIFIED';
  if (r.review.length && cov < q - EPS) return 'UNVERIFIED';
  if (cov >= q - EPS) return 'FULLY COVERED';
  if (cov + r.wip >= q - EPS) return 'IN PRODUCTION';
  if (cov + r.wip + r.incoming >= q - EPS) return 'AWAITING INCOMING STOCK';
  if (cov + r.wip > EPS) return 'PARTIALLY COVERED';
  return 'INSUFFICIENT STOCK';
}

export type OrderStatus = Exclude<LineStatus, 'SECONDARY (non-restricting)'>;

export function orderStatus(lineStatuses: LineStatus[]): OrderStatus {
  const s = lineStatuses.filter((x) => x !== 'SECONDARY (non-restricting)') as OrderStatus[];
  if (!s.length) return 'FULLY COVERED';
  if (s.includes('UNVERIFIED')) return 'UNVERIFIED';
  if (s.every((x) => x === 'FULLY COVERED')) return 'FULLY COVERED';
  const short = s.filter((x) => x === 'PARTIALLY COVERED' || x === 'INSUFFICIENT STOCK');
  if (!short.length) return s.includes('AWAITING INCOMING STOCK') ? 'AWAITING INCOMING STOCK' : 'IN PRODUCTION';
  if (s.some((x) => x === 'FULLY COVERED' || x === 'IN PRODUCTION' || x === 'PARTIALLY COVERED')) return 'PARTIALLY COVERED';
  return 'INSUFFICIENT STOCK';
}

export const ACTIONS: Record<OrderStatus, string> = {
  'FULLY COVERED': 'Customer delivery-date confirmation',
  'PARTIALLY COVERED': 'Internal stock follow-up',
  'INSUFFICIENT STOCK': 'Internal stock follow-up',
  'AWAITING INCOMING STOCK': 'Incoming stock follow-up',
  'IN PRODUCTION': 'Internal manufacturing follow-up',
  UNVERIFIED: 'Manual review',
};
export const EXCLUDED = 'Excluded because of order status';

export function orderAction(status: OrderStatus, jobStatus: string, cfg: EngineConfig): string {
  if (!cfg.followup_job_statuses.includes(jobStatus)) return EXCLUDED;
  return ACTIONS[status];
}
