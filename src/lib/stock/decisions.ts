// Applies Plasgain's persistent decisions to the classified relationships. Port of stock_engine/decisions.py.
// Precedence: manual decisions > stored audit verdicts > rule audit of new verified routes > automatic classification.
// Decisions are directional: the reverse pair is never implied.
import type { Decision, EngineConfig, Phase1Rel } from './config';
import type { EngineInput } from './input';
import { auditAll } from './audit';
import type { Rel } from './relationships';
import { g } from './util';

const MANUAL_VALIDITY: Record<string, string> = {
  APPROVED: 'VERIFIED (manual approval)',
  REJECTED: 'REJECTED (manual decision)',
  UNVERIFIED: 'UNVERIFIED (manual decision)',
};

export function verifyRatio(c: string, p: string, hist: Phase1Rel[], bom: Map<string, Map<string, number>>, cfg: EngineConfig): [number | null, string] {
  const h = hist.find((r) => r.c === c && r.p === p);
  const bqRaw = bom.get(p)?.get(c);
  const bq = bqRaw === undefined ? null : bqRaw;
  if (h && Math.abs(h.ratio_max - h.ratio_min) <= cfg.ratio_tolerance * Math.max(h.ratio, 1e-9) && h.cu === h.pu) {
    if (bq !== null && Math.abs(bq - h.ratio) > cfg.ratio_tolerance * Math.max(bq, 1e-9))
      return [null, `history ratio ${g(h.ratio)} conflicts with current BOM ${g(bq)}: not used until confirmed`];
    return [h.ratio, `${h.n} assembly order(s), every one at ${g(h.ratio)} source per unit` + (bq !== null ? `; matches BOM ${g(bq)}` : '; not in current BOM')];
  }
  if (h) return [null, `history inconsistent (${g(h.ratio_min)}-${g(h.ratio_max)}) or unit change: ratio not verified`];
  if (bq !== null) return [bq, `no assembly history; current BOM ${g(bq)} per unit used`];
  return [null, 'no history and no BOM: ratio cannot be verified'];
}

export interface AuditRow {
  verdict: string;
  rule_verdict: string;
  issues: string[];
  evidence: string;
  stored: boolean;
}

export function applyDecisions(rels: Rel[], D: EngineInput, cfg: EngineConfig) {
  const key = (c: string, p: string) => `${c}\u0000${p}`;
  const dec = new Map<string, Decision>(cfg.decisions.map((d) => [key(d.source, d.destination), d]));
  const stored = new Map(cfg.audit.map((a) => [key(a.source, a.destination), a]));
  const by = new Map(rels.map((r) => [key(r.c, r.p), r]));
  const rule = auditAll(rels, cfg);
  const auditRows = new Map<string, AuditRow>();
  for (const [k, a] of rule) {
    if (dec.has(k)) continue;
    const s = stored.get(k);
    const verdict = s ? s.verdict : a.verdict;
    auditRows.set(k, { verdict, rule_verdict: a.verdict, issues: a.issues, evidence: a.evidence, stored: !!s });
    const r = by.get(k)!;
    r.audit = verdict;
    if (verdict === 'SUSPENDED') {
      r.eligible = false;
      r.validity = 'UNVERIFIED (audit suspended)';
      r.validity_reason = (r.validity_reason ? r.validity_reason + '; ' : '') + 'Phase 4 audit: ' + a.issues.join('; ');
    } else if (verdict === 'CONFIRMED WITH NOTE') {
      r.validity_reason = (r.validity_reason ? r.validity_reason + '; ' : '') + 'Phase 4 audit note: ' + a.issues.join('; ');
    }
  }
  const ratioChecks = new Map<string, [number | null, string]>();
  for (const [k, d] of dec) {
    const c = d.source;
    const p = d.destination;
    let r = by.get(k);
    if (!r) {
      const bq = D.bom.get(p)?.get(c);
      r = {
        c, p, c_desc: D.items.get(c)?.desc ?? '', p_desc: D.items.get(p)?.desc ?? '', role: 'PRIMARY CONVERSION', validity: '', eligible: false, ratio: null,
        bom_qty: bq === undefined ? null : bq, hist_ratio: null, hist_min: null, hist_max: null, hist_orders: 0, first: null, last: null, desc_sim: 0, stem: false,
        evidence: '', validity_reason: '', phase1_type: 'decision only', alternatives: '', from_finished: false, manual: '', audit: '', can_flag: false,
      };
      rels.push(r);
      by.set(k, r);
    }
    r.manual = d.decision;
    r.role = d.decision !== 'REJECTED' ? 'PRIMARY CONVERSION' : 'REJECTED BY PLASGAIN';
    r.validity = MANUAL_VALIDITY[d.decision];
    if (d.decision === 'APPROVED') {
      let [ratio, why] = verifyRatio(c, p, D.hist, D.bom, cfg);
      if (d.stated_ratio !== undefined && d.stated_ratio !== null) {
        // Plasgain stated the ratio: it is used, and any disagreement with the evidence is reported, not hidden.
        const evRatio = ratio;
        const evWhy = why;
        ratio = Number(d.stated_ratio);
        const agree = evRatio !== null && Math.abs(evRatio - ratio) <= cfg.ratio_tolerance * Math.max(ratio, 1e-9);
        why = `stated by Plasgain as ${g(ratio)}; evidence: ${evWhy}` + (agree ? '' : ` (EVIDENCE DIFFERS: ${evRatio !== null ? pyFloat(evRatio) : 'none'})`);
        r.ratio_evidence_conflict = !agree;
      }
      ratioChecks.set(k, [ratio, why]);
      r.ratio = ratio;
      r.eligible = ratio !== null;
      r.validity_reason = `Approved by ${d.decided_by} ${d.decided_on}; ratio: ${why}`;
      if (ratio === null) r.validity = 'APPROVED, RATIO NOT VERIFIED (not used)';
    } else if (d.decision === 'REJECTED') {
      r.eligible = false;
      r.validity_reason = `Rejected by ${d.decided_by} ${d.decided_on}: never used, no warnings; history kept for audit`;
    } else {
      r.eligible = false;
      r.validity_reason = `Kept unverified by ${d.decided_by} ${d.decided_on}: not used; flagged only where it could change an order`;
    }
  }
  for (const r of rels) r.can_flag = r.role === 'PRIMARY CONVERSION' && !r.eligible && r.manual !== 'REJECTED';
  return { decisions: dec, audit: auditRows, ratio_checks: ratioChecks };
}

function pyFloat(x: number): string {
  return Number.isInteger(x) ? x.toFixed(1) : String(x);
}
