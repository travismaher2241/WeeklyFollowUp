// Parity dump: runs the TypeScript engine on a snapshot folder (same files the Python reference engine reads)
// and writes a normalised JSON result for comparison. Usage: node .stock-build/__tests__/dump.js <snapshot folder> <out.json> [as_of]
import * as fs from 'fs';
import * as path from 'path';
import { defaultConfig } from '../config';
import { runEngine } from '../engine';
import type { Tables } from '../input';

export function loadFolder(folder: string, tables: string[]): Tables {
  const T: Tables = {};
  for (const t of tables) T[t] = JSON.parse(fs.readFileSync(path.join(folder, `${t}.json`), 'utf8'));
  return T;
}

export function normalise(out: ReturnType<typeof runEngine>) {
  const r6 = (x: number) => Math.round(x * 1e6) / 1e6;
  return {
    lines: out.lines.map((l) => ({ key: l.key, status: l.status, direct: r6(l.direct), converted: r6(l.converted), wip: r6(l.wip), incoming: r6(l.incoming),
      shortfall: r6(l.shortfall), priority: l.priority, review: l.review, sources: l.sources, explanation: l.explanation })).sort((a, b) => (a.key < b.key ? -1 : 1)),
    orders: out.orders.map((o) => ({ job: o.job, status: o.status, action: o.action, reason: o.reason })),
    rels: out.rels.map((r) => ({ c: r.c, p: r.p, role: r.role, validity: r.validity, eligible: r.eligible, ratio: r.ratio, can_flag: r.can_flag, reason: r.validity_reason }))
      .sort((a, b) => (a.c + '|' + a.p < b.c + '|' + b.p ? -1 : 1)),
    negatives: [...out.negs.values()].map((n) => ({ item: n.item, cls: n.cls, uncertain: n.uncertain, why: n.why })),
    wip: [...(out.state.wip_assessment?.values() ?? [])].map((w) => ({ wo: w.wo, relied: r6(w.relied_output), basis: w.basis })),
    ledger: out.ledger.map((e) => ({ seq: e.seq, demand_type: e.demand_type, ref: e.ref, source_item: e.source_item, source_type: e.source_type, source_ref: e.source_ref,
      qty_from_source: r6(e.qty_from_source), qty_covered: r6(e.qty_covered), pool_before: r6(e.pool_before), pool_after: r6(e.pool_after), path: e.path })),
  };
}

if (require.main === module) {
  const [folder, outFile, asOf] = process.argv.slice(2);
  const cfg = defaultConfig(asOf ?? '2026-12-08');
  const dir = process.env.STOCK_CONFIG_DIR; // optional: another set of decision files (e.g. the Phase 4 decisions)
  if (dir) {
    const rd = (f: string) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    cfg.decisions = rd('relationship_decisions.json').decisions;
    cfg.audit = rd('verified_relationship_audit.json').audit;
    cfg.kitsets = rd('kitset_mappings.json').kitsets;
    cfg.negative_overrides = rd('negative_stock_overrides.json').overrides;
  }
  const t0 = Date.now();
  const out = runEngine(loadFolder(folder, cfg.required_tables), cfg);
  fs.writeFileSync(outFile, JSON.stringify(normalise(out), null, 1));
  console.log(`TypeScript engine: ${out.orders.length} orders, ${out.lines.length} lines in ${Date.now() - t0} ms`);
}
