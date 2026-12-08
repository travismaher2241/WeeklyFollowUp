// Ostendo tables -> engine inputs. Port of stock_engine/snapshot.load (Phase 4/5). Pure: the caller supplies the rows.
import type { EngineConfig, KitsetMapping, Phase1Rel } from './config';
import { getOr, num, numOrNull, pdate, pdatetime, round6, str } from './util';

export type Row = Record<string, unknown>;
export type Tables = Record<string, Row[]>;

export interface InvRow {
  warehouse: string;
  location: string;
  qty: number | null;
  adjust_source: string;
  adjust_type: string;
  adjust_ref: string;
  adjust_date: string | null;
}
export interface Item {
  on_hand: number;
  on_hand_known: boolean;
  unit: string;
  desc: string;
  status: string;
  category: string;
  subcategory: string;
  sourcedby: string;
  supply: number | null;
  demand: number | null;
  available: number | null;
  free: number | null;
  data_issues: string[];
}
export interface DemandLine {
  key: string;
  job: string;
  customer: string;
  customer_name: string;
  job_status: string;
  required_date: string | null;
  job_created: string | null;
  line_number: number;
  line_id: number;
  line_type: string;
  line_code: string;
  line_order_qty: number;
  line_issued: number;
  line_remaining: number;
  site: string;
  salesperson: string;
  item: string;
  qty: number;
  kitset: string;
  kitset_component: string;
  primary: boolean;
  per_kit: number;
  kit_status: string;
  sold_directly: boolean;
}
export interface AoComp {
  code: string;
  remaining: number;
  issued: number;
  required: number;
  line_id: number;
  status: string;
  unit: string;
}
export interface AssemblyOrder {
  wo: string;
  status: string;
  item: string;
  order_qty: number;
  complete: number;
  remaining_output: number;
  required_date: string | null;
  overdue: boolean;
  stale: boolean;
  started: boolean;
  job_link: string;
  site: string;
  components: AoComp[];
}
export interface PoLine {
  po: string;
  line: number;
  item: string;
  remaining: number;
  date: string | null;
  status: string;
  supplier: string;
  allocation: string;
  allocation_ref: string;
}
export interface Txn {
  inventory: Map<string, InvRow[]>;
  po_receipts: Map<string, number>;
  po_open: Map<string, number>;
  ao_receipts: Map<string, number>;
  ao_issues: Map<string, number>;
  job_issues: Map<string, number>;
}
export interface EngineInput {
  items: Map<string, Item>;
  lines: DemandLine[];
  aos: AssemblyOrder[];
  pos: PoLine[];
  bom: Map<string, Map<string, number>>;
  hist: Phase1Rel[];
  kits: Map<string, [string, number][]>;
  kit_roles: Map<string, Map<string, boolean>>;
  kit_status: Map<string, string>;
  kit_master: Map<string, string>;
  txn: Txn;
}

function nn(v: unknown): number | null {
  return numOrNull(v);
}

export function buildInput(T: Tables, cfg: EngineConfig): EngineInput {
  const invSum = new Map<string, number>();
  const invRows = new Map<string, InvRow[]>();
  for (const r of T.INVENTORY) {
    const c = str(r.ITEMCODE);
    invSum.set(c, (invSum.get(c) ?? 0) + num(r.INVENTORYQTY));
    getOr(invRows, c, () => []).push({
      warehouse: str(r.WAREHOUSECODE), location: str(r.LOCATIONCODE), qty: nn(r.INVENTORYQTY), adjust_source: str(r.LASTADJUSTSOURCE),
      adjust_type: str(r.LASTADJUSTTYPE), adjust_ref: str(r.LASTADJUSTREFERENCE), adjust_date: pdate(r.LASTADJUSTMENTDATE),
    });
  }
  const items = new Map<string, Item>();
  for (const i of T.ITEMMASTER) {
    const c = str(i.ITEMCODE);
    const oh = nn(i.ONHANDQTY);
    const dq: string[] = [];
    if (oh === null) dq.push('on hand missing in Item Master');
    else if (Math.abs(oh - (invSum.get(c) ?? 0)) > 1e-6) dq.push(`Item Master on hand ${gq(oh)} differs from INVENTORY total ${gq(invSum.get(c) ?? 0)}`);
    items.set(c, {
      on_hand: oh ?? 0, on_hand_known: oh !== null, unit: str(i.ITEMUNIT), desc: str(i.ITEMDESCRIPTION), status: str(i.ITEMSTATUS),
      category: str(i.ITEMCATEGORY), subcategory: str(i.ITEMSUBCATEGORY), sourcedby: str(i.SOURCEDBY), supply: nn(i.SUPPLYQTY),
      demand: nn(i.DEMANDQTY), available: nn(i.AVAILABLEQTY), free: nn(i.FREEQTY), data_issues: dq,
    });
  }
  const jh = new Map<string, Row>();
  for (const h of T.JOBHEADER) jh.set(str(h.ORDERNUMBER), h);
  const kitMaster = new Map<string, string>();
  for (const k of T.KITSETMASTER) kitMaster.set(str(k.KITSETCODE), str(k.KITSETDESCRIPTION));
  const kc = new Map<string, Row[]>();
  for (const k of T.KITSETCONTENTS) if (str(k.COMPONENTTYPE) === 'Item Code') getOr(kc, str(k.KITSETCODE), () => []).push(k);

  // Kitset mapping: persistent configuration, checked against the live contents every run.
  const maps = new Map<string, KitsetMapping>(cfg.kitsets.map((k) => [k.kitset, k]));
  const kitRoles = new Map<string, Map<string, boolean>>();
  const kitStatus = new Map<string, string>();
  for (const [kit, comps] of kc) {
    const m = maps.get(kit);
    const live = new Set(comps.map((k) => str(k.COMPONENTCODE)));
    const mapped = m ? new Set(m.components.map((c) => c.code)) : null;
    if (m && mapped && mapped.size === live.size && [...live].every((x) => mapped.has(x))) {
      kitRoles.set(kit, new Map(m.components.map((c) => [c.code, c.role === 'PRIMARY'])));
      kitStatus.set(kit, m.status);
    } else {
      // Unknown or changed kitset: conservative, every non-consumable component restricts; manual review.
      const roles = new Map<string, boolean>();
      for (const k of comps) {
        const it = items.get(str(k.COMPONENTCODE));
        const d = (it?.desc ?? '').toLowerCase();
        const consumable = it?.category === 'CONSUMABLE' || ['lubricant', 'sealant', 'glue', 'tape'].some((w) => d.includes(w));
        roles.set(str(k.COMPONENTCODE), !consumable);
      }
      kitRoles.set(kit, roles);
      kitStatus.set(kit, m ? 'REVIEW (contents changed since mapping was verified)' : 'REVIEW (no verified mapping)');
    }
  }

  const lines: DemandLine[] = [];
  for (const l of T.JOBLINES) {
    const job = str(l.ORDERNUMBER);
    const h = jh.get(job) ?? {};
    const st = str(h.ORDERSTATUS);
    const ct = str(l.CODETYPE);
    if (!cfg.reserving_job_statuses.includes(st) || str(l.LINESTATUS) !== 'Open' || (ct !== 'Item Code' && ct !== 'Kitset Code')) continue;
    const rem = num(l.REMAININGQTY);
    if (rem <= 0) continue;
    const base = {
      job, customer: str(h.CUSTOMER), customer_name: str(h.CUSTOMERINVOICENAME) || str(h.CUSTOMER), job_status: st,
      required_date: pdate(l.REQUIREDDATE) ?? pdate(h.REQUIREDDATE), job_created: pdatetime(h.SYSDATECREATED),
      line_number: num(l.LINENUMBER), line_id: num(l.SYSUNIQUEID), line_type: ct, line_code: str(l.LINECODE), line_order_qty: num(l.ORDERQTY),
      line_issued: num(l.TOTALISSUEDQTY), line_remaining: rem, site: str(h.SITENAME), salesperson: str(h.SALESPERSON),
    };
    if (ct === 'Item Code') {
      lines.push({ ...base, key: `${job}|${lineNo(l.LINENUMBER)}`, item: str(l.LINECODE), qty: rem, kitset: '', kitset_component: '', primary: true, per_kit: 1, kit_status: '', sold_directly: true });
    } else {
      const kit = str(l.LINECODE);
      for (const k of kc.get(kit) ?? []) {
        const code = str(k.COMPONENTCODE);
        const per = num(k.COMPONENTQUANTITY);
        lines.push({
          ...base, key: `${job}|${lineNo(l.LINENUMBER)}|${code}`, item: code, qty: round6(rem * per), kitset: kit, kitset_component: code,
          primary: kitRoles.get(kit)?.get(code) ?? true, per_kit: per, kit_status: kitStatus.get(kit) ?? '', sold_directly: false,
        });
      }
    }
  }

  // Assembly Orders
  const alBy = new Map<string, Row[]>();
  for (const l of T.ASSEMBLYLINES) getOr(alBy, str(l.ORDERNUMBER), () => []).push(l);
  const aos: AssemblyOrder[] = [];
  for (const h of T.ASSEMBLYHEADER) {
    const status = str(h.ORDERSTATUS);
    const active = cfg.active_ao_statuses.includes(status);
    if (!active && status !== 'Finished') continue;
    const comps: AoComp[] = (alBy.get(str(h.ORDERNUMBER)) ?? [])
      .filter((l) => str(l.CODETYPE) === 'Item Code')
      .map((l) => ({
        code: str(l.LINECODE), remaining: str(l.LINESTATUS) === 'Open' ? num(l.REMAININGQTY) : 0, issued: num(l.TOTALISSUEDQTY), required: num(l.ORDERQTY),
        line_id: num(l.SYSUNIQUEID), status: str(l.LINESTATUS), unit: str(l.LINEUNIT),
      }));
    const req = pdate(h.REQUIREDDATE);
    const started = num(h.COMPLETEQTY) > 0 || comps.some((c) => c.issued > 0);
    const stale = active && !started && req !== null && daysFrom(req, cfg.as_of) > cfg.stale_ao_days;
    aos.push({
      wo: str(h.ORDERNUMBER), status, item: str(h.ITEMCODE), order_qty: num(h.ORDERQTY), complete: num(h.COMPLETEQTY),
      remaining_output: active ? num(h.REMAININGQTY) : 0, required_date: req, overdue: req !== null && req < cfg.as_of, stale, started,
      job_link: str(h.SOURCETYPE) === 'Job' ? str(h.SOURCEREFERENCE) : '', site: str(h.SITENAME), components: comps,
    });
  }

  // Purchase Orders
  const ph = new Map<string, Row>();
  for (const h of T.PURCHASEHEADER) ph.set(str(h.ORDERNUMBER), h);
  const pos: PoLine[] = [];
  const poReceipts = new Map<string, number>();
  const poOpen = new Map<string, number>();
  for (const l of T.PURCHASELINES) {
    const conv = num(l.PURCHASECONVERSION) || 1;
    const code = str(l.LINECODE);
    if (str(l.CODETYPE) === 'Item Code') poReceipts.set(code, (poReceipts.get(code) ?? 0) + num(l.TOTALRECEIPTQTY) * conv);
    const h = ph.get(str(l.ORDERNUMBER)) ?? {};
    if (!cfg.po_statuses.includes(str(h.ORDERSTATUS)) || str(l.LINESTATUS) !== 'Open' || str(l.CODETYPE) !== 'Item Code') continue;
    if (num(l.REMAININGQTY) <= 0) continue;
    pos.push({
      po: str(l.ORDERNUMBER), line: num(l.LINENUMBER), item: code, remaining: num(l.REMAININGQTY) * conv, date: pdate(l.REQUIREDDATE) ?? pdate(h.REQUIREDDATE),
      status: str(h.ORDERSTATUS), supplier: str(h.SUPPLIER), allocation: str(l.ALLOCATIONTYPE), allocation_ref: str(l.ALLOCATIONREFERENCE),
    });
    poOpen.set(code, (poOpen.get(code) ?? 0) + num(l.REMAININGQTY) * conv);
  }

  const bom = new Map<string, Map<string, number>>();
  for (const l of T.BOMLINES) {
    if (str(l.CODETYPE) !== 'Item Code') continue;
    const m = getOr(bom, str(l.ITEMCODE), () => new Map<string, number>());
    m.set(str(l.LINECODE), (m.get(str(l.LINECODE)) ?? 0) + num(l.PERQTY));
  }

  // Transaction evidence for the negative-stock investigation (all history), aggregated per item.
  const aoRec = new Map<string, number>();
  for (const r of T.ASSEMBLYRECEIPTS) aoRec.set(str(r.ITEMCODE), (aoRec.get(str(r.ITEMCODE)) ?? 0) + num(r.RECEIPTQTY));
  const aoIss = new Map<string, number>();
  for (const r of T.ASSEMBLYLINEISSUES) aoIss.set(str(r.COMPONENTCODE), (aoIss.get(str(r.COMPONENTCODE)) ?? 0) + num(r.ISSUEQTY));
  const jobIss = new Map<string, number>();
  for (const l of T.JOBLINES) {
    const q = num(l.TOTALISSUEDQTY);
    if (!q) continue;
    if (str(l.CODETYPE) === 'Item Code') jobIss.set(str(l.LINECODE), (jobIss.get(str(l.LINECODE)) ?? 0) + q);
    else if (str(l.CODETYPE) === 'Kitset Code')
      for (const k of kc.get(str(l.LINECODE)) ?? []) jobIss.set(str(k.COMPONENTCODE), (jobIss.get(str(k.COMPONENTCODE)) ?? 0) + q * num(k.COMPONENTQUANTITY));
  }

  const kits = new Map<string, [string, number][]>();
  for (const [k, v] of kc) kits.set(k, v.map((x) => [str(x.COMPONENTCODE), num(x.COMPONENTQUANTITY)]));
  return {
    items, lines, aos, pos, bom, hist: cfg.phase1, kits, kit_roles: kitRoles, kit_status: kitStatus, kit_master: kitMaster,
    txn: { inventory: invRows, po_receipts: poReceipts, po_open: poOpen, ao_receipts: aoRec, ao_issues: aoIss, job_issues: jobIss },
  };
}

function daysFrom(a: string, b: string): number {
  return Math.round((Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10)) - Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10))) / 86_400_000);
}

/** Python f-string of the LINENUMBER value (an int in Ostendo's JSON). */
function lineNo(v: unknown): string {
  return typeof v === 'number' ? String(v) : str(v);
}

function gq(x: number): string {
  // Python :g for the data-issue text
  return String(Number(x.toPrecision(6)));
}
