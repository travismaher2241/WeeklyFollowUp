// One entry point: Ostendo tables -> full stock assessment. Fails safe: if the snapshot cannot be trusted,
// no order is reported as covered. Port of stock_engine/engine.py + snapshot.validate_snapshot (Phase 5 decisions).
import { configIssues, type EngineConfig } from './config';
import { buildInput, type Row, type Tables } from './input';
import { classifyRelationships } from './relationships';
import { applyDecisions } from './decisions';
import { investigateNegatives } from './negatives';
import { runAllocation } from './allocation';
import { assess } from './assess';

export interface TableLog {
  table: string;
  start: string; // ISO time the read started
  end: string; // ISO time the read finished
  http: number;
  rows: number;
}

export interface SnapshotMeta {
  log: TableLog[];
  /** ITEMMASTER read before and after every other table: must be identical (stock did not move mid-extraction). */
  itemmasterStart: Row[] | null;
  itemmasterEnd: Row[] | null;
}

export class SnapshotIncomplete extends Error {
  constructor(public issues: string[]) {
    super(issues.join('; '));
    this.name = 'SnapshotIncomplete';
  }
}

/** Same checks as the reference engine's validate_snapshot. Any issue = the snapshot must not mark orders as covered. */
export function validateSnapshot(T: Partial<Tables>, meta: SnapshotMeta, cfg: EngineConfig, now: Date | null): { issues: string[]; retrievedAt: string | null; ageHours: number | null } {
  const issues: string[] = [...configIssues(cfg)];
  const log = new Map(meta.log.map((l) => [l.table, l]));
  if (!meta.log.length) issues.push('extraction log missing: cannot prove every table was read successfully');
  const ends: string[] = [];
  for (const t of cfg.required_tables) {
    const data = T[t];
    if (!data) {
      issues.push(`${t}: not read`);
      continue;
    }
    if (!Array.isArray(data) || !data.length) {
      issues.push(`${t}: empty or not a table`);
      continue;
    }
    const lg = log.get(t);
    if (lg) {
      if (lg.http !== 200) issues.push(`${t}: extraction returned HTTP ${lg.http}`);
      if (lg.rows !== data.length) issues.push(`${t}: ${data.length} rows in memory but ${lg.rows} logged (partial read)`);
      ends.push(lg.end);
    } else if (meta.log.length) issues.push(`${t}: not in extraction log`);
  }
  if (meta.itemmasterStart && meta.itemmasterEnd) {
    if (JSON.stringify(meta.itemmasterStart) !== JSON.stringify(meta.itemmasterEnd)) issues.push('ITEMMASTER changed during extraction: stock moved mid-snapshot, re-extract');
  } else issues.push('ITEMMASTER was not read before and after the other tables');
  let retrievedAt: string | null = null;
  let ageHours: number | null = null;
  if (ends.length) {
    retrievedAt = ends.sort()[ends.length - 1];
    if (now) {
      ageHours = (now.getTime() - new Date(retrievedAt).getTime()) / 3_600_000;
      if (!Number.isFinite(ageHours)) issues.push('retrieval time not readable');
      else if (ageHours > cfg.max_snapshot_age_hours) issues.push(`snapshot is ${ageHours.toFixed(1)} hours old (limit ${cfg.max_snapshot_age_hours})`);
    }
  }
  return { issues, retrievedAt, ageHours };
}

export function runEngine(T: Tables, cfg: EngineConfig) {
  const D = buildInput(T, cfg);
  const rels = classifyRelationships(D.items, D.hist, D.bom, cfg);
  const dec = applyDecisions(rels, D, cfg);
  const negs = investigateNegatives(D, rels, cfg);
  const aos = D.aos.map((a) => ({ ...a, components: a.components.map((c) => ({ ...c })) }));
  const { results, ledger, state } = runAllocation(D.items, D.lines, aos, D.pos, rels, cfg, negs);
  const A = assess(D, results, state, cfg);
  return { D, rels, dec, negs, results, ledger, state, ...A };
}

export type EngineRun = ReturnType<typeof runEngine>;
