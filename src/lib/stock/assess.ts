// Turns allocation results into line and order assessments. Port of the line/order part of stock_engine/assess.py.
import type { EngineConfig } from './config';
import type { EngineInput } from './input';
import { buildPaths, lineStatus, orderAction, orderStatus, type AllocationState, type LineResult, type LineStatus, type OrderStatus } from './allocation';
import { cmp, EPS, g, sortBy } from './util';

export interface LineAssessment extends LineResult {
  status: LineStatus;
  covered_existing: number;
  primary_sources: string;
  direct_available: number;
  incoming_date: string | null;
  explanation: string;
  manual_review: boolean;
}

export interface OrderAssessment {
  job: string;
  customer: string;
  customer_name: string;
  job_status: string;
  salesperson: string;
  required_date: string | null;
  priority: number;
  status: OrderStatus;
  action: string;
  ready: boolean;
  reason: string;
  manual_review: boolean;
  fully: number;
  constrained: number;
}

export function assess(D: EngineInput, res: LineResult[], st: AllocationState, cfg: EngineConfig) {
  const lines: LineAssessment[] = res.map((r) => {
    const s = lineStatus(r);
    const cov = r.direct + r.converted;
    const srcs = r.sources.filter((x) => !x.startsWith('incoming'));
    const primCodes = [...new Set(buildPaths(r.item, st.edges_in, cfg.max_conversion_depth).map((e) => e[0]))].sort(cmp);
    const expl: string[] = [];
    const q = r.qty;
    if (!r.primary) expl.push(`Secondary kitset component of ${r.kitset}; reserved ${g(r.direct)} of ${g(q)} from its own stock; does not restrict the order`);
    else {
      if (r.direct) expl.push(`${g(r.direct)} from ${r.item} on hand`);
      if (r.kitset) expl.push(`kitset ${r.kitset} component (${r.kit_status || 'mapping'})`);
      if (r.converted) expl.push(`${g(r.converted)} by converting ` + srcs.join(', '));
      if (r.wip) expl.push(`${g(r.wip)} expected from Assembly Order ` + r.wip_refs.join(', ') + ' (not yet dispatchable)');
      if (r.shortfall > EPS) expl.push(`short ${g(r.shortfall)}`);
      if (r.incoming) expl.push(`${g(r.incoming)} could come from incoming purchase orders (not received)`);
      if (!primCodes.length) expl.push('no verified conversion source for this item');
      if (r.review.length) expl.push('REVIEW: ' + r.review.join('; '));
    }
    const inc = r.incoming_dates.filter((d): d is string => !!d).sort(cmp);
    return {
      ...r, status: s, covered_existing: cov, primary_sources: primCodes.join(', '), direct_available: st.initial_on.get(r.item) ?? 0,
      incoming_date: inc[0] ?? null, explanation: expl.join('; '), manual_review: s === 'UNVERIFIED' || r.review.length > 0,
    };
  });
  const byJob = new Map<string, LineAssessment[]>();
  for (const l of lines) (byJob.get(l.job) ?? byJob.set(l.job, []).get(l.job)!).push(l);
  const orders: OrderAssessment[] = [];
  for (const [job, ls] of byJob) {
    const prim = ls.filter((l) => l.primary);
    const ost = orderStatus(prim.map((l) => l.status));
    const js = ls[0].job_status;
    const act = orderAction(ost, js, cfg);
    const reasons: string[] = [];
    for (const l of prim) if (l.status !== 'FULLY COVERED') reasons.push(`${l.item}: ${l.status.toLowerCase()} (${l.explanation})`);
    if (!cfg.followup_job_statuses.includes(js)) reasons.unshift(`Job status ${js}: still reserves stock but is excluded from routine customer follow-up`);
    if (!reasons.length) reasons.push('All outstanding primary items covered by existing stock');
    const dates = ls.map((l) => l.required_date).filter((d): d is string => !!d).sort(cmp);
    orders.push({
      job, customer: ls[0].customer, customer_name: ls[0].customer_name, job_status: js, salesperson: ls[0].salesperson, required_date: dates[0] ?? null,
      priority: Math.min(...ls.map((l) => l.priority)), status: ost, action: act, ready: act === 'Customer delivery-date confirmation', reason: reasons.join(' | '),
      manual_review: ost === 'UNVERIFIED' || prim.some((l) => l.manual_review),
      fully: prim.filter((l) => l.status === 'FULLY COVERED').length,
      constrained: prim.filter((l) => ['PARTIALLY COVERED', 'INSUFFICIENT STOCK', 'AWAITING INCOMING STOCK'].includes(l.status)).length,
    });
  }
  return { lines, orders: sortBy(orders, (o) => [o.required_date === null, o.required_date ?? '', o.job]) };
}
