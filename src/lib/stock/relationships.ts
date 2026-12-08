// Directional relationship classification. Port of stock_engine/relationships.py.
import type { EngineConfig, Phase1Rel } from './config';
import type { Item } from './input';
import { cmpTuple, daysBetween, g, pct0, roundHalfEven } from './util';

export interface Rel {
  c: string;
  p: string;
  c_desc: string;
  p_desc: string;
  role: string;
  validity: string;
  eligible: boolean;
  ratio: number | null;
  bom_qty: number | null;
  hist_ratio: number | null;
  hist_min: number | null;
  hist_max: number | null;
  hist_orders: number;
  first: string | null;
  last: string | null;
  desc_sim: number;
  stem: boolean;
  evidence: string;
  validity_reason: string;
  phase1_type: string;
  alternatives: string;
  from_finished: boolean;
  manual: string;
  audit: string;
  can_flag: boolean;
  ratio_evidence_conflict?: boolean;
}

export function tokens(desc: string | undefined, finishing: Iterable<string>): Set<string> {
  const fin = new Set(finishing);
  const out = new Set<string>();
  for (const m of (desc ?? '').toLowerCase().match(/[a-z0-9.]+/g) ?? []) {
    const x = stripDots(m);
    if (x && !fin.has(x)) out.add(x);
  }
  return out;
}

function stripDots(s: string): string {
  return s.replace(/^\.+/, '').replace(/\.+$/, '');
}

export function descSimilarity(a: string | undefined, b: string | undefined, finishing: Iterable<string>): number {
  const ta = tokens(a, finishing);
  const tb = tokens(b, finishing);
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const x of ta) if (tb.has(x)) inter++;
  return inter / (ta.size + tb.size - inter);
}

export function codeStemMatch(c: string, p: string): boolean {
  const m1 = c.match(/^(.+?)([A-Z])$/);
  const m2 = p.match(/^(.+?)([A-Z])$/);
  return !!(m1 && m2 && m1[1] === m2[1] && m1[1].length >= 6 && m1[2] !== m2[2]);
}

export function classifyRelationships(items: Map<string, Item>, hist: Phase1Rel[], bom: Map<string, Map<string, number>>, cfg: EngineConfig): Rel[] {
  const fin = cfg.finishing_words;
  const histBy = new Map<string, Phase1Rel>();
  for (const r of hist) histBy.set(`${r.c}\u0000${r.p}`, r);
  const pairSet = new Map<string, [string, string]>();
  for (const r of hist) pairSet.set(`${r.c}\u0000${r.p}`, [r.c, r.p]);
  for (const [p, comps] of bom) for (const c of comps.keys()) pairSet.set(`${c}\u0000${p}`, [c, p]);
  const pairs = [...pairSet.values()].sort((x, y) => cmpTuple([x[1], x[0]], [y[1], y[0]]));
  const out: Rel[] = [];
  for (const [c, p] of pairs) {
    const ic = items.get(c);
    const ip = items.get(p);
    const h = histBy.get(`${c}\u0000${p}`);
    const bq = bom.get(p)?.get(c);
    const bqv = bq === undefined ? null : bq;
    const sim = descSimilarity(ic?.desc, ip?.desc, fin);
    const stem = codeStemMatch(c, p);
    const cToks = tokens(ic?.desc, []);
    const cDescL = (ic?.desc ?? '').toLowerCase();
    const cSecondaryDesc = cfg.secondary_desc_words.some((w) => (w.includes(' ') ? cDescL.includes(w) : cToks.has(w)));
    const cCat = ic?.category ?? '';
    const cSub = ic?.subcategory ?? '';
    const cSecondary = cfg.secondary_categories.includes(cCat) || cfg.secondary_subcategories.includes(cSub) || cSecondaryDesc;
    const cIsPole = cfg.pole_desc_words.some((w) => cToks.has(w));
    const sameSub = !!ic?.subcategory && ic.subcategory === ip?.subcategory && !cSecondary;
    const colFamily = (ic?.subcategory ?? '').toUpperCase().includes('COLUMN') && (ip?.subcategory ?? '').toUpperCase().includes('COLUMN') && cIsPole;
    const unitsOk = !h || h.cu === h.pu;
    const ratio = bqv !== null ? bqv : h ? h.ratio : null;
    const evidence: string[] = [];
    if (stem) evidence.push('item code stem matches (state suffix changes)');
    if (sim >= 0.8) evidence.push(`descriptions match (${pct0(sim)})`);
    else if (sim >= 0.3) evidence.push(`descriptions partly match (${pct0(sim)})`);
    if (sameSub) evidence.push(`same subcategory (${ic?.subcategory})`);
    else if (colFamily) evidence.push('both are columns/poles');
    if (cSecondaryDesc) evidence.push('consumed item is physically a secondary part (description: ' + (ic?.desc ?? '') + ')');
    else if (cSecondary) evidence.push(`consumed item is ${ic ? ic.category : 'None'}/${ic ? ic.subcategory : 'None'}`);
    const strong =
      unitsOk &&
      ((stem && sim >= 0.5) || sim >= 0.8 || ((sameSub || colFamily) && sim >= 0.3 && !cSecondary) || (colFamily && !cSecondary && bqv !== null && Math.abs(bqv - 1) < 1e-9));
    if (colFamily && !cSecondary && bqv !== null && !(stem || sim >= 0.8)) evidence.push('pole is the column in the current BOM of this column assembly');
    const weak = unitsOk && !cSecondary && (sameSub || colFamily || sim >= 0.3);
    let role: string;
    if (strong) role = 'PRIMARY CONVERSION';
    else if (weak) role = 'POSSIBLE PRIMARY';
    else if (cSecondary) role = 'SECONDARY COMPONENT / CONSUMABLE';
    else if (!unitsOk || (ratio !== null && Math.abs(ratio - Math.round(ratio)) > 1e-6)) role = 'RAW MATERIAL INPUT (not a product conversion)';
    else role = 'SEPARATELY SOLD / OTHER COMPONENT';
    const hn = h ? h.n : 0;
    const consistent = !!h && Math.abs(h.ratio_max - h.ratio_min) <= cfg.ratio_tolerance * Math.max(Math.abs(h.ratio), 1e-9);
    const bomMatchesHist = bqv !== null && !!h && Math.abs(bqv - h.ratio) <= cfg.ratio_tolerance * Math.max(bqv, 1e-9);
    const recent = !!h && !!h.last && daysBetween(h.last, cfg.as_of) <= 730;
    const reasons: string[] = [];
    let validity: string;
    if (role === 'PRIMARY CONVERSION') {
      if (bomMatchesHist) {
        validity = 'VERIFIED';
        reasons.push(`in current BOM at ${g(bqv)} per unit, matching ${hn} historical order(s)`);
        if (!consistent) reasons.push(`history varies ${g(h!.ratio_min)}-${g(h!.ratio_max)}; BOM quantity used`);
      } else if (bqv !== null && !h) {
        validity = 'UNVERIFIED';
        reasons.push('in current BOM but never assembled');
      } else if (bqv !== null) {
        validity = 'UNVERIFIED';
        reasons.push(`current BOM ${g(bqv)} per unit conflicts with historical ${g(h!.ratio)}`);
      } else if (hn >= 3 && consistent && recent) {
        validity = 'PROBABLE';
        reasons.push(`${hn} consistent orders, not in current BOM` + (bom.has(p) ? '' : ' (product has no current BOM)'));
      } else {
        validity = 'UNVERIFIED';
        reasons.push('not in current BOM' + (bom.has(p) ? '' : ' (product has no current BOM)'));
        if (hn < 3) reasons.push(`only ${hn} historical order(s)`);
        if (h && !consistent) reasons.push(`ratio varies ${g(h.ratio_min)}-${g(h.ratio_max)}`);
        if (h && !recent) reasons.push('not assembled in 24 months');
      }
    } else validity = 'NOT A CONVERSION';
    out.push({
      c, p, c_desc: ic?.desc ?? '', p_desc: ip?.desc ?? '', role, validity, eligible: role === 'PRIMARY CONVERSION' && cfg.eligible_validity.includes(validity),
      ratio, bom_qty: bqv, hist_ratio: h ? h.ratio : null, hist_min: h ? h.ratio_min : null, hist_max: h ? h.ratio_max : null, hist_orders: hn,
      first: h ? h.first : null, last: h ? h.last : null, desc_sim: roundHalfEven(sim, 3), stem, evidence: evidence.join('; '),
      validity_reason: reasons.join('; '), phase1_type: h ? h.rtype : 'BOM only', alternatives: '', from_finished: false, manual: '', audit: '', can_flag: false,
    });
  }
  const byP = new Map<string, Rel[]>();
  for (const r of out) if (r.role === 'PRIMARY CONVERSION') (byP.get(r.p) ?? byP.set(r.p, []).get(r.p)!).push(r);
  const primaryP = new Set(out.filter((x) => x.role === 'PRIMARY CONVERSION').map((x) => x.p));
  for (const rs of byP.values())
    for (const r of rs) {
      r.alternatives = rs.filter((x) => x !== r).map((x) => `${x.c} (${x.validity})`).join(', ');
      r.from_finished = primaryP.has(r.c);
    }
  return out;
}
