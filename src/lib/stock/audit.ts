// Rule-based audit of automatically VERIFIED conversions. Port of stock_engine/audit.py.
// Stored verdicts (config/verified_relationship_audit.json) win; this rule only judges routes found after a sync.
import type { EngineConfig } from './config';
import type { Rel } from './relationships';
import { g, pct0 } from './util';

function nums(re: RegExp, text: string): number[] {
  const out = new Set<number>();
  for (const m of text.matchAll(re)) out.add(parseFloat(m[1]));
  return [...out].sort((a, b) => a - b);
}

/** Python repr of a sorted float list, e.g. [5.5, 7.0]. */
function pyList(xs: number[]): string {
  return '[' + xs.map((x) => (Number.isInteger(x) ? x.toFixed(1) : String(x))).join(', ') + ']';
}

interface Attrs {
  mh: number[];
  ol: number[];
  outreach_len: number[];
  double: boolean;
  single: boolean;
  entry: string;
  has_outreach: boolean;
  pole_only: boolean;
  watt: number[];
  visor: string;
  mount: string;
  family: string;
}

export function attrs(desc: string): Attrs {
  const d = (desc || '').split('mtr').join('m ');
  const low = d.toLowerCase();
  const mh = [...new Set([...nums(/(\d+(?:\.\d+)?)\s*m?\s*mh\b/g, low), ...nums(/\((\d+(?:\.\d+)?)\s*m?\s*mh\)/g, low)])].sort((a, b) => a - b);
  const ol = nums(/(\d+(?:\.\d+)?)\s*m\s*ol\b/g, low);
  const outreach_len = nums(/(\d+(?:\.\d+)?)\s*m\s*(?:side entry |top entry |double |single |double side entry )*(?:single |double )?out\s?reach/g, low);
  const double = low.includes('double');
  const single = low.includes('single') || (low.includes('outreach') && !low.includes('double'));
  const entry = low.includes('top entry') ? 'top' : low.includes('side entry') || low.includes('side outreach') ? 'side' : '';
  const has_outreach = ['outreach', 'out reach', 'outr each', 'gooseneck', 'post top'].some((w) => low.includes(w));
  const pole_only = low.includes('pole only') || (low.includes('column') && !has_outreach);
  const watt = nums(/(\d+(?:\.\d+)?)\s*w(?:att)?\b/g, low);
  const visor = low.includes('aeroscreen') ? 'aeroscreen' : ` ${low} `.includes(' sco ') || low.includes('semi cut') ? 'sco' : low.includes('standard visor') ? 'standard visor' : '';
  const mount = low.includes('bpm') ? 'BPM' : low.includes('igm') || low.includes('inground') ? 'IGM' : '';
  const words = (low.match(/[a-z]+/g) ?? []).filter((w) => w.length > 2);
  const stop = new Set(['standard', 'universal', 'raw', 'material', 'painted', 'gal', 'galvanised', 'the']);
  const family = words.find((w) => !stop.has(w)) ?? '';
  return { mh, ol, outreach_len, double, single, entry, has_outreach, pole_only, watt, visor, mount, family };
}

const inter = (a: number[], b: number[]) => a.some((x) => b.includes(x));
const sameSet = (a: number[], b: number[]) => a.length === b.length && a.every((x) => b.includes(x));

export function auditRelationship(r: Rel, cfg: EngineConfig, strongKeys: Set<string> = new Set()): [string, string[], string] {
  const ca = attrs(r.c_desc);
  const pa = attrs(r.p_desc);
  const issues: string[] = [];
  const ratio = r.ratio || 0;
  const strong = (r.hist_orders || 0) >= cfg.strong_history_orders;
  if (Math.abs(ratio - Math.round(ratio)) > 1e-6 || ratio > 2) issues.push(`unusual ratio ${g(ratio)}`);
  if (ca.has_outreach && pa.has_outreach) {
    if (!ca.double && pa.double && Math.abs(ratio - 2) > 1e-6) issues.push(`single outreach -> double outreach at ratio ${g(ratio)} (two singles expected)`);
    if (ca.double && !pa.double) issues.push('double outreach -> single outreach');
    if (ca.double && pa.double && Math.abs(ratio - 1) > 1e-6) issues.push(`double -> double at ratio ${g(ratio)}`);
    if (ca.outreach_len.length && pa.outreach_len.length && !inter(ca.outreach_len, pa.outreach_len))
      issues.push(`outreach length ${pyList(ca.outreach_len)} -> ${pyList(pa.outreach_len)}`);
    if (ca.entry && pa.entry && ca.entry !== pa.entry) issues.push(`${ca.entry} entry -> ${pa.entry} entry`);
  }
  if (ca.mh.length && pa.mh.length && !inter(ca.mh, pa.mh)) issues.push(`mounting height ${pyList(ca.mh)} -> ${pyList(pa.mh)}`);
  const cLen = nums(/(\d+(?:\.\d+)?)\s*m\b/g, (r.c_desc || '').toLowerCase().split('mtr').join('m'));
  const pLen = nums(/(\d+(?:\.\d+)?)\s*m\b/g, (r.p_desc || '').toLowerCase().split('mtr').join('m'));
  if (!pa.mh.length && !pa.has_outreach && pLen.length && (ca.mh.length || cLen.length)) {
    const ref = [...new Set([...ca.mh, ...cLen])].sort((a, b) => a - b);
    if (!inter(ref, pLen)) issues.push(`height/length ${pyList(ref)} -> ${pyList(pLen)}`);
  }
  if (ca.mount && pa.mount && ca.mount !== pa.mount) issues.push(`${ca.mount} -> ${pa.mount}`);
  if (ca.watt.length && pa.watt.length && !sameSet(ca.watt, pa.watt)) issues.push(`wattage ${pyList(ca.watt)} -> ${pyList(pa.watt)}`);
  if (ca.visor && pa.visor && ca.visor !== pa.visor) issues.push(`visor ${ca.visor} -> ${pa.visor}`);
  const cl = (r.c_desc || '').toLowerCase();
  const poleSrc = (cl.includes('column') || cl.includes('pole')) && !ca.has_outreach;
  const poleToColumn = poleSrc && pa.has_outreach;
  if (ca.family && pa.family && ca.family !== pa.family && !poleToColumn && (r.desc_sim || 0) < 0.8) issues.push(`product range '${ca.family}' -> '${pa.family}'`);
  if ((r.desc_sim || 0) < 0.5 && !poleToColumn) issues.push(`descriptions differ (similarity ${pct0(r.desc_sim)}): source may be a component of the product, not the product`);
  if (!issues.length) return ['CONFIRMED', [], 'same physical product; ' + (r.evidence || '')];
  if (!strong && issues.every((i) => strongKeys.has(`${r.c}\u0000${i}`)))
    return ['CONFIRMED WITH NOTE', issues, `only ${r.hist_orders} assemblies, but every difference also occurs on a strongly evidenced route from the same source ${r.c} (systematic description labelling, not a different product)`];
  if (strong) return ['CONFIRMED WITH NOTE', issues, `${r.hist_orders} assemblies match the current BOM: the normal way this product is made`];
  return ['SUSPENDED', issues, `only ${r.hist_orders} historical assembly order(s): not strong enough evidence that the same physical product can be converted`];
}

export interface AuditResult {
  verdict: string;
  issues: string[];
  evidence: string;
}

export function auditAll(rels: Rel[], cfg: EngineConfig): Map<string, AuditResult> {
  const elig = rels.filter((r) => r.eligible);
  const first = new Map(elig.map((r) => [`${r.c}\u0000${r.p}`, auditRelationship(r, cfg)]));
  const strongKeys = new Set<string>();
  for (const r of elig) if ((r.hist_orders || 0) >= cfg.strong_history_orders) for (const i of first.get(`${r.c}\u0000${r.p}`)![1]) strongKeys.add(`${r.c}\u0000${i}`);
  const out = new Map<string, AuditResult>();
  for (const r of elig) {
    const [verdict, issues, evidence] = auditRelationship(r, cfg, strongKeys);
    out.set(`${r.c}\u0000${r.p}`, { verdict, issues, evidence });
  }
  return out;
}
