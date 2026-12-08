// Assembly Order (WIP) supply validation. Port of stock_engine/wip.py.
// Expected AO output is relied on only to the extent its primary inputs are issued to the AO or reserved for it.
import type { EngineConfig } from './config';
import type { AoComp, AssemblyOrder, Item } from './input';
import type { Rel } from './relationships';
import { dmy, g } from './util';

const BULK_UNITS = ['kg', 'm', 'l', 'lt', 'ltr', 'litre', 'metre'];

interface PrimComp extends AoComp {
  reason: string;
}

export function primaryInputs(a: AssemblyOrder, items: Map<string, Item>, relBy: Map<string, Rel>, cfg: EngineConfig): [PrimComp[], PrimComp[]] {
  const outDesc = (items.get(a.item)?.desc ?? '').toLowerCase();
  const outIsPole = cfg.pole_desc_words.some((w) => outDesc.includes(w));
  const comps = a.components;
  const bulk = comps.filter((c) => BULK_UNITS.includes((items.get(c.code)?.unit ?? '').toLowerCase()) && !['PAINT', 'PAINTING'].includes(items.get(c.code)?.subcategory ?? '\u0000'));
  const bulkTotal = bulk.reduce((s, c) => s + c.required, 0) || 0;
  const prim: PrimComp[] = [];
  const sec: PrimComp[] = [];
  for (const c of comps) {
    const r = relBy.get(`${c.code}\u0000${a.item}`);
    const it = items.get(c.code);
    const d = (it?.desc ?? '').toLowerCase();
    let reason: string | null = null;
    if (r && r.role === 'PRIMARY CONVERSION' && r.eligible) reason = 'verified primary conversion source';
    else if (outIsPole && (d.match(/[a-z]+/g) ?? []).some((w) => w === 'pole' || w === 'column') && !['machining', 'cap', 'door'].some((w) => d.includes(w)))
      reason = 'the pole/column itself';
    else if (r && r.role === 'SEPARATELY SOLD / OTHER COMPONENT') reason = 'independently significant component';
    else if (
      bulk.includes(c) && bulkTotal > 0 && c.required / bulkTotal >= cfg.bulk_input_share && !d.includes('additive') &&
      !['PAINT', 'PAINTING'].includes(it?.subcategory ?? '\u0000') && !['paint', 'etch', 'reducer', 'thinner', 'primer', 'lxthane', 'mtshd'].some((w) => d.includes(w))
    )
      reason = `bulk raw material (${pyRound0((100 * c.required) / bulkTotal)}% of bulk input)`;
    (reason ? prim : sec).push({ ...c, reason: reason ?? 'secondary (information only)' });
  }
  return [prim, sec];
}

function pyRound0(x: number): string {
  // Python format(x, '.0f'): round half to even
  const f = Math.floor(x);
  const diff = x - f;
  if (diff === 0.5) return String(f % 2 === 0 ? f : f + 1);
  return String(Math.round(x));
}

export interface WipAssessment {
  wo: string;
  item: string;
  desc: string;
  status: string;
  remaining_output: number;
  supported_output: number;
  relied_output: number;
  unsupported_output: number;
  stale: boolean;
  required_date: string | null;
  job_link: string;
  basis: string;
}

export function validateWip(aos: AssemblyOrder[], items: Map<string, Item>, relBy: Map<string, Rel>, reserved: Map<string, number>, cfg: EngineConfig): Map<string, WipAssessment> {
  const out = new Map<string, WipAssessment>();
  for (const a of aos) {
    const [prim] = primaryInputs(a, items, relBy, cfg);
    const rem = a.remaining_output;
    let supportedTotal = Infinity;
    for (const c of prim) {
      const res = reserved.get(`${a.wo}\u0000${c.line_id}`) ?? 0;
      const per = a.order_qty ? c.required / a.order_qty : 0;
      const units = per <= 0 ? (c.issued + res > 0 ? c.issued + res : 0) : (c.issued + res) / per;
      supportedTotal = Math.min(supportedTotal, units);
    }
    let supported: number;
    let basis: string;
    if (!cfg.active_ao_statuses.includes(a.status) || rem <= 0) {
      supported = 0;
      basis = cfg.active_ao_statuses.includes(a.status) ? 'no remaining output' : `status ${a.status}: no WIP`;
    } else if (!prim.length && a.components.length && a.components.every((c) => c.remaining <= 0 && c.issued > 0)) {
      supported = rem;
      basis = 'no primary input identified, but every recorded component is already issued to the AO: supported (low evidence)';
    } else if (!prim.length) {
      supported = 0;
      basis = 'no primary input recorded on the AO: expected output cannot be evidenced, not relied on';
    } else {
      const st = Math.max(Math.min(supportedTotal - a.complete, rem), 0);
      const unit = (items.get(a.item)?.unit ?? '').toLowerCase();
      supported = unit === 'each' ? Math.floor(st + 1e-9) : st;
      basis = supported >= rem - 1e-9 ? 'fully supported by issued + reserved primary input' : `only ${g(supported)} of ${g(rem)} supported by issued + reserved primary input`;
    }
    const relied = a.stale ? 0 : supported;
    if (a.stale && rem > 0) basis += '; STALE (no progress, required ' + dmy(a.required_date) + '): not relied on';
    out.set(a.wo, {
      wo: a.wo, item: a.item, desc: items.get(a.item)?.desc ?? '', status: a.status, remaining_output: rem, supported_output: supported, relied_output: relied,
      unsupported_output: Math.max(rem - relied, 0), stale: a.stale, required_date: a.required_date, job_link: a.job_link, basis,
    });
  }
  return out;
}
