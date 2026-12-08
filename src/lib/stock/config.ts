// Engine settings and persistent business configuration (TypeScript port of stock_engine/config.py, Phase 5).
// The JSON files in ./config are Plasgain's decisions. A stock sync only reads them; it never writes them.
import decisionsFile from './config/relationship_decisions.json';
import auditFile from './config/verified_relationship_audit.json';
import kitsetFile from './config/kitset_mappings.json';
import negativeFile from './config/negative_stock_overrides.json';
import phase1File from './config/phase1_relationships.json';

export interface Decision {
  source: string;
  destination: string;
  decision: 'APPROVED' | 'REJECTED' | 'UNVERIFIED';
  ratio?: number | null;
  stated_ratio?: number | null;
  decided_on: string;
  decided_by: string;
  [k: string]: unknown;
}
export interface StoredAudit {
  source: string;
  destination: string;
  verdict: string;
  note?: string;
  reviewed_by?: string;
  [k: string]: unknown;
}
export interface KitsetMapping {
  kitset: string;
  status: string;
  components: { code: string; role: 'PRIMARY' | 'SECONDARY'; basis?: string }[];
}
export interface NegativeOverride {
  class: string;
  note?: string;
  date?: string;
}
export interface Phase1Rel {
  c: string;
  p: string;
  n: number;
  ratio: number;
  ratio_min: number;
  ratio_max: number;
  first: string | null;
  last: string | null;
  cu: string;
  pu: string;
  rtype: string;
}

export interface EngineConfig {
  /** yyyy-mm-dd: the day the assessment is made (stale AO rule, overdue flags). */
  as_of: string;
  reserving_job_statuses: string[];
  followup_job_statuses: string[];
  active_ao_statuses: string[];
  stale_ao_days: number;
  po_statuses: string[];
  eligible_validity: string[];
  reserve_ao_components_first: boolean;
  allocation_sort: ('required_date' | 'job_created' | 'job_order' | 'line_number' | 'line_id' | 'component')[];
  undated_last: boolean;
  max_reroute_depth: number;
  ratio_tolerance: number;
  max_conversion_depth: number;
  strong_history_orders: number;
  wip_require_primary_support: boolean;
  bulk_input_share: number;
  secondary_categories: string[];
  secondary_subcategories: string[];
  secondary_desc_words: string[];
  pole_desc_words: string[];
  backfill_negative_balances: boolean;
  finishing_words: string[];
  required_tables: string[];
  max_snapshot_age_hours: number;
  decisions: Decision[];
  audit: StoredAudit[];
  kitsets: KitsetMapping[];
  negative_overrides: Record<string, NegativeOverride>;
  phase1: Phase1Rel[];
}

export function loadPhase1(): Phase1Rel[] {
  const f = phase1File as { columns: string[]; rows: unknown[][] };
  return f.rows.map((r) => Object.fromEntries(f.columns.map((c, i) => [c, r[i]])) as unknown as Phase1Rel);
}

export function defaultConfig(as_of: string): EngineConfig {
  return {
    as_of,
    reserving_job_statuses: ['Open', 'InProgress', 'OnHold'],
    followup_job_statuses: ['Open', 'InProgress'],
    active_ao_statuses: ['Open', 'InProgress'],
    stale_ao_days: 90,
    po_statuses: ['Open', 'Receipts'],
    eligible_validity: ['VERIFIED'],
    reserve_ao_components_first: true,
    // Plasgain-approved priority (Phase 5): earliest required date, oldest job creation, job no, line no, line id.
    allocation_sort: ['required_date', 'job_created', 'job_order', 'line_number', 'line_id', 'component'],
    undated_last: true,
    max_reroute_depth: 2,
    ratio_tolerance: 0.02,
    max_conversion_depth: 3,
    strong_history_orders: 10,
    wip_require_primary_support: true,
    bulk_input_share: 0.1,
    secondary_categories: ['COMPONENT', 'CONSUMABLE', 'FASTENER', ''],
    secondary_subcategories: ['PARTS', 'KITS', 'FASTENERS', 'PAINTING', 'PACKAGING', 'Rubber Rings', 'GROMMETS', 'WIRE', 'PRE WIRE', 'STEEL', 'PLASTIC', 'PAINT', 'CCTV PARTS', 'LIDS'],
    secondary_desc_words: ['washer', 'washers', 'bolt', 'bolts', 'nut', 'nuts', 'rivet', 'rivets', 'screw', 'screws', 'sealant', 'silicone', 'tag', 'tags', 'kit', 'gasket', 'grommet', 'grommets', 'label', 'labels', 'tape', 'adhesive', 'glue', 'sticker', 'stickers', 'cable tie', 'cap screw'],
    pole_desc_words: ['column', 'columns', 'pole', 'poles', 'mast', 'post'],
    backfill_negative_balances: true,
    finishing_words: ['raw', 'painted', 'galvanised', 'galvanized', 'gal', 'finished', 'igm', 'ig', 'pa', 'g', 'c', 'w', 'cw'],
    required_tables: ['ITEMMASTER', 'INVENTORY', 'JOBHEADER', 'JOBLINES', 'PURCHASEHEADER', 'PURCHASELINES', 'ASSEMBLYHEADER', 'ASSEMBLYLINES', 'ASSEMBLYRECEIPTS', 'ASSEMBLYLINEISSUES', 'BOMLINES', 'KITSETMASTER', 'KITSETCONTENTS'],
    max_snapshot_age_hours: 26,
    decisions: (decisionsFile as { decisions: Decision[] }).decisions,
    audit: (auditFile as { audit: StoredAudit[] }).audit,
    kitsets: (kitsetFile as { kitsets: KitsetMapping[] }).kitsets,
    negative_overrides: (negativeFile as { overrides: Record<string, NegativeOverride> }).overrides,
    phase1: loadPhase1(),
  };
}

/** Basic sanity check of the persistent configuration: a broken file must stop the assessment, not weaken it. */
export function configIssues(cfg: EngineConfig): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const d of cfg.decisions) {
    if (!d.source || !d.destination || !['APPROVED', 'REJECTED', 'UNVERIFIED'].includes(d.decision)) out.push(`invalid relationship decision ${JSON.stringify(d).slice(0, 80)}`);
    const k = `${d.source}>${d.destination}`;
    if (seen.has(k)) out.push(`duplicate relationship decision ${k}`);
    seen.add(k);
  }
  for (const k of cfg.kitsets) if (!k.kitset || !Array.isArray(k.components) || !k.components.length) out.push(`invalid kitset mapping ${k.kitset}`);
  if (!cfg.phase1.length) out.push('historical relationship evidence missing');
  return out;
}
