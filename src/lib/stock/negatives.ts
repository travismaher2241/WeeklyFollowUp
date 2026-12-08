// Negative on-hand investigation. Port of stock_engine/negatives.py. Never corrects stock: it only classifies it.
import type { EngineConfig } from './config';
import type { EngineInput } from './input';
import type { Rel } from './relationships';
import { cmp, dmy, g, gSigned } from './util';

export interface NegativeInfo {
  item: string;
  desc: string;
  on_hand: number;
  deficit: number;
  cls: string;
  auto_cls: string;
  why: string;
  evidence: string[];
  verified_sources: string[];
  open_supply: number;
  uncertain: boolean;
}

export function investigateNegatives(D: EngineInput, rels: Rel[], cfg: EngineConfig): Map<string, NegativeInfo> {
  const ev = D.txn;
  const srcs = new Map<string, string[]>();
  for (const r of rels) if (r.eligible) (srcs.get(r.p) ?? srcs.set(r.p, []).get(r.p)!).push(r.c);
  const wipItem = new Map<string, number>();
  for (const a of D.aos) if (cfg.active_ao_statuses.includes(a.status) && a.remaining_output > 0) wipItem.set(a.item, (wipItem.get(a.item) ?? 0) + a.remaining_output);
  const out = new Map<string, NegativeInfo>();
  for (const [c, i] of D.items) {
    const oh = i.on_hand;
    if (oh >= 0) continue;
    const poRec = ev.po_receipts.get(c) ?? 0;
    const aoRec = ev.ao_receipts.get(c) ?? 0;
    const jobIss = ev.job_issues.get(c) ?? 0;
    const aoIss = ev.ao_issues.get(c) ?? 0;
    const recorded = poRec + aoRec - jobIss - aoIss;
    const unexplained = oh - recorded;
    const inv = ev.inventory.get(c) ?? [];
    const openSupply = (ev.po_open.get(c) ?? 0) + (wipItem.get(c) ?? 0);
    const last = inv.filter((x) => x.adjust_date).sort((a, b) => cmp(a.adjust_date!, b.adjust_date!));
    const lastTxt = last.map((x) => `${x.warehouse} ${g(x.qty)} (last ${x.adjust_type} ${x.adjust_ref} ${dmy(x.adjust_date)})`).join('; ');
    const posLoc = inv.filter((x) => (x.qty || 0) > 0);
    const negLoc = inv.filter((x) => (x.qty || 0) < 0);
    const evid = [
      `recorded receipts ${g(poRec + aoRec)} (PO ${g(poRec)}, Assembly ${g(aoRec)}) - issues ${g(jobIss + aoIss)} (jobs ${g(jobIss)}, Assembly ${g(aoIss)}) = ${g(recorded)}`,
      `Ostendo on hand ${g(oh)}; movement not explained by these records ${gSigned(unexplained)}`,
      'INVENTORY: ' + lastTxt,
    ];
    if (posLoc.length && negLoc.length)
      evid.push('stock is positive at ' + posLoc.map((x) => x.warehouse).join(', ') + ' but negative at ' + negLoc.map((x) => x.warehouse).join(', ') + ' (location discrepancy)');
    const verifiedSrc = srcs.get(c) ?? [];
    let cls: string;
    let why: string;
    if (i.sourcedby === 'Assembly' && verifiedSrc.length && jobIss > 0) {
      cls = 'OUTSTANDING CONVERSION';
      why = `made in-house from verified source(s) ${[...verifiedSrc].sort(cmp).join(', ')}; issued to customer jobs before the Assembly Order receipt was recorded`;
    } else if (openSupply > 0) {
      cls = 'INVENTORY TIMING';
      why = `issued before open supply of ${g(openSupply)} (PO / Assembly Order) was received`;
    } else if (aoIss > 0 && jobIss === 0 && Math.abs(unexplained) > Math.abs(oh)) {
      cls = 'INVENTORY ADJUSTMENT';
      why = 'consumed by Assembly Orders beyond recorded receipts; large unexplained movements show regular stock-take adjustments';
    } else {
      cls = 'UNEXPLAINED';
      why = 'issued more than was ever recorded as received and no open supply';
    }
    const auto = cls;
    const o = cfg.negative_overrides[c];
    if (o) {
      cls = o.class;
      why = `manual override ${o.date ?? ''}: ${o.note ?? ''}`;
    }
    out.set(c, {
      item: c, desc: i.desc, on_hand: oh, deficit: -oh, cls, auto_cls: auto, why, evidence: evid, verified_sources: [...verifiedSrc].sort(cmp),
      open_supply: openSupply, uncertain: cls === 'UNEXPLAINED' || cls === 'OTHER',
    });
  }
  return out;
}
