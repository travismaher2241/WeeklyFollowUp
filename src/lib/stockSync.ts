// Stock check: reads Ostendo (READ-ONLY, GET /tabledata only, through src/lib/ostendo.ts), runs the stock engine
// over EVERY outstanding commitment, and saves a compact result in Firebase. SERVER-SIDE ONLY.
// Nothing is ever written to Ostendo. A failed or incomplete read never replaces the last good result.
import { createHash } from 'crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { cell, OstendoError, readOstendoTable, type OstendoRow } from './ostendo';
import { firestoreDb, notesConfigured } from './notesStore';
import { defaultConfig } from './stock/config';
import { runEngine, validateSnapshot, type TableLog } from './stock/engine';
import type { Tables } from './stock/input';
import { todayMelbourne } from './rules';
import { buildStockView, type StockView } from './stockView';

/** Only the columns the engine uses are kept, so a whole-table read stays small in memory. */
const FIELDS: Record<string, string[]> = {
  ITEMMASTER: ['ITEMCODE', 'ONHANDQTY', 'ITEMUNIT', 'ITEMDESCRIPTION', 'ITEMSTATUS', 'ITEMCATEGORY', 'ITEMSUBCATEGORY', 'SOURCEDBY', 'SUPPLYQTY', 'DEMANDQTY', 'AVAILABLEQTY', 'FREEQTY'],
  INVENTORY: ['ITEMCODE', 'INVENTORYQTY', 'WAREHOUSECODE', 'LOCATIONCODE', 'LASTADJUSTSOURCE', 'LASTADJUSTTYPE', 'LASTADJUSTREFERENCE', 'LASTADJUSTMENTDATE'],
  JOBHEADER: ['ORDERNUMBER', 'ORDERSTATUS', 'CUSTOMER', 'CUSTOMERINVOICENAME', 'REQUIREDDATE', 'SYSDATECREATED', 'SITENAME', 'SALESPERSON'],
  JOBLINES: ['ORDERNUMBER', 'LINESTATUS', 'CODETYPE', 'REMAININGQTY', 'REQUIREDDATE', 'LINENUMBER', 'SYSUNIQUEID', 'LINECODE', 'LINEDESCRIPTION', 'ORDERQTY', 'TOTALISSUEDQTY'],
  PURCHASEHEADER: ['ORDERNUMBER', 'ORDERSTATUS', 'REQUIREDDATE', 'SUPPLIER'],
  PURCHASELINES: ['ORDERNUMBER', 'PURCHASECONVERSION', 'CODETYPE', 'LINECODE', 'TOTALRECEIPTQTY', 'LINESTATUS', 'REMAININGQTY', 'LINENUMBER', 'REQUIREDDATE', 'ALLOCATIONTYPE', 'ALLOCATIONREFERENCE'],
  ASSEMBLYHEADER: ['ORDERNUMBER', 'ORDERSTATUS', 'ITEMCODE', 'ORDERQTY', 'COMPLETEQTY', 'REMAININGQTY', 'REQUIREDDATE', 'SOURCETYPE', 'SOURCEREFERENCE', 'SITENAME'],
  ASSEMBLYLINES: ['ORDERNUMBER', 'CODETYPE', 'LINECODE', 'LINESTATUS', 'REMAININGQTY', 'TOTALISSUEDQTY', 'ORDERQTY', 'SYSUNIQUEID', 'LINEUNIT'],
  ASSEMBLYRECEIPTS: ['ITEMCODE', 'RECEIPTQTY'],
  ASSEMBLYLINEISSUES: ['COMPONENTCODE', 'ISSUEQTY'],
  BOMLINES: ['ITEMCODE', 'LINECODE', 'PERQTY', 'CODETYPE'],
  KITSETMASTER: ['KITSETCODE', 'KITSETDESCRIPTION'],
  KITSETCONTENTS: ['KITSETCODE', 'COMPONENTCODE', 'COMPONENTTYPE', 'COMPONENTQUANTITY'],
};
/** Columns whose absence means Ostendo's format changed: the check stops rather than guessing. */
const MUST_HAVE: Record<string, string[]> = {
  ITEMMASTER: ['ITEMCODE', 'ONHANDQTY', 'ITEMUNIT'],
  INVENTORY: ['ITEMCODE', 'INVENTORYQTY'],
  JOBHEADER: ['ORDERNUMBER', 'ORDERSTATUS'],
  JOBLINES: ['ORDERNUMBER', 'LINESTATUS', 'CODETYPE', 'REMAININGQTY', 'LINECODE', 'LINENUMBER'],
  PURCHASEHEADER: ['ORDERNUMBER', 'ORDERSTATUS'],
  PURCHASELINES: ['ORDERNUMBER', 'LINECODE', 'LINESTATUS', 'REMAININGQTY'],
  ASSEMBLYHEADER: ['ORDERNUMBER', 'ORDERSTATUS', 'ITEMCODE', 'REMAININGQTY'],
  ASSEMBLYLINES: ['ORDERNUMBER', 'LINECODE', 'LINESTATUS', 'REMAININGQTY'],
  ASSEMBLYRECEIPTS: ['ITEMCODE', 'RECEIPTQTY'],
  ASSEMBLYLINEISSUES: ['COMPONENTCODE', 'ISSUEQTY'],
  BOMLINES: ['ITEMCODE', 'LINECODE', 'PERQTY'],
  KITSETMASTER: ['KITSETCODE'],
  KITSETCONTENTS: ['KITSETCODE', 'COMPONENTCODE', 'COMPONENTQUANTITY'],
};

function reduce(table: string, rows: OstendoRow[]): OstendoRow[] {
  const f = FIELDS[table];
  return rows.map((r) => Object.fromEntries(f.map((k) => [k, r[k] ?? null])));
}

const COLLECTION = 'weeklyFollowUp';
const RESULT_DOC = 'stockAssessment';
const STATUS_DOC = 'stockCheckStatus';
const LEASE_MS = 6 * 60_000;

export interface StockCheckStatus {
  lastAttemptAt: string | null;
  lastAttemptOk: boolean | null;
  lastProblem: string | null;
  running: boolean;
}

export function stockConfigured(): boolean {
  return notesConfigured();
}

/** Last good result (or null) plus the status of the most recent attempt. One Firestore read each. */
export async function getStockView(): Promise<{ view: StockView | null; status: StockCheckStatus }> {
  const db = firestoreDb();
  const [a, s] = await Promise.all([db.collection(COLLECTION).doc(RESULT_DOC).get(), db.collection(COLLECTION).doc(STATUS_DOC).get()]);
  const st = s.exists ? s.data()! : {};
  return {
    view: a.exists ? (JSON.parse(a.get('json')) as StockView) : null,
    status: {
      lastAttemptAt: st.lastAttemptAt ?? null,
      lastAttemptOk: st.lastAttemptOk ?? null,
      lastProblem: st.lastProblem ?? null,
      running: !!st.leaseUntil && st.leaseUntil > Date.now(),
    },
  };
}

async function takeLease(): Promise<boolean> {
  const db = firestoreDb();
  const ref = db.collection(COLLECTION).doc(STATUS_DOC);
  return db.runTransaction(async (tx) => {
    const d = await tx.get(ref);
    if (d.exists && (d.get('leaseUntil') ?? 0) > Date.now()) return false;
    tx.set(ref, { leaseUntil: Date.now() + LEASE_MS }, { merge: true });
    return true;
  });
}

async function finish(ok: boolean, problem: string | null) {
  await firestoreDb()
    .collection(COLLECTION)
    .doc(STATUS_DOC)
    .set({ leaseUntil: FieldValue.delete(), lastAttemptAt: new Date().toISOString(), lastAttemptOk: ok, lastProblem: problem }, { merge: true });
}

async function readTable(table: string, log: TableLog[], condition?: string): Promise<OstendoRow[]> {
  const start = new Date().toISOString();
  try {
    const { rows } = await readOstendoTable(table, condition);
    const keep = reduce(table, rows);
    log.push({ table, start, end: new Date().toISOString(), http: 200, rows: keep.length });
    return keep;
  } catch (e) {
    log.push({ table, start, end: new Date().toISOString(), http: 0, rows: 0 });
    throw e;
  }
}

export type CheckResult = { ok: true; view: StockView } | { ok: false; problem: string; busy?: boolean };

/**
 * Reads a fresh, complete snapshot and recalculates stock for every outstanding order.
 * Read order: ITEMMASTER first, every other table, ITEMMASTER again (stock must not move in between).
 */
export async function runStockCheck(): Promise<CheckResult> {
  if (!stockConfigured()) return { ok: false, problem: 'Firebase is not set up, so the stock check has nowhere to keep its result.' };
  if (!(await takeLease())) return { ok: false, busy: true, problem: 'A stock check is already running. Try again in a few minutes.' };
  const cfg = defaultConfig(todayMelbourne());
  const log: TableLog[] = [];
  const T: Tables = {};
  try {
    const first: TableLog[] = [];
    const imStart = await readTable('ITEMMASTER', first);
    log.push({ ...first[0], table: 'ITEMMASTER (start)' });
    for (const t of cfg.required_tables) {
      if (t === 'ITEMMASTER') continue;
      if (t === 'JOBHEADER') {
        // Only outstanding jobs matter to the engine; one status at a time, like the order lists.
        const rows: OstendoRow[] = [];
        const sub: TableLog[] = [];
        for (const s of cfg.reserving_job_statuses) {
          const part = await readTable('JOBHEADER', sub, `ORDERSTATUS='${s}'`);
          rows.push(...part.filter((r) => cell(r.ORDERSTATUS) === s));
        }
        log.push({ table: 'JOBHEADER', start: sub[0].start, end: sub[sub.length - 1].end, http: 200, rows: rows.length });
        T.JOBHEADER = rows;
      } else T[t] = await readTable(t, log);
    }
    const imEnd = await readTable('ITEMMASTER', log);
    T.ITEMMASTER = imEnd;
    const problems: string[] = [];
    for (const [t, cols] of Object.entries(MUST_HAVE)) {
      // reduce() fills a column Ostendo did not send with null, so a column that is null on every row is missing.
      if ((T[t] ?? []).length) for (const c of cols) if (T[t].every((r) => r[c] === null)) problems.push(`${t}.${c} missing`);
    }
    const v = validateSnapshot(T, { log, itemmasterStart: imStart, itemmasterEnd: imEnd }, cfg, new Date());
    problems.push(...v.issues);
    if (problems.length) {
      const msg = 'Stock check stopped, previous result kept: ' + problems.slice(0, 6).join('; ');
      await finish(false, msg);
      return { ok: false, problem: msg };
    }
    const out = runEngine(T, cfg);
    const descs = new Map<string, string>();
    for (const l of T.JOBLINES) descs.set(`${cell(l.ORDERNUMBER)}|${cell(l.LINENUMBER)}`, cell(l.LINEDESCRIPTION));
    const snapshotId = createHash('sha256').update(JSON.stringify(log.map((l) => [l.table, l.rows])) + JSON.stringify(imEnd)).digest('hex').slice(0, 12);
    const view = buildStockView(out, { snapshotId, retrievedAt: v.retrievedAt ?? new Date().toISOString(), asOf: cfg.as_of, lineDescriptions: descs, tables: log });
    const json = JSON.stringify(view);
    if (json.length > 950_000) throw new Error(`stock result too large to save (${json.length} bytes)`);
    await firestoreDb().collection(COLLECTION).doc(RESULT_DOC).set({ json, retrievedAt: view.retrievedAt, snapshotId });
    await finish(true, null);
    return { ok: true, view };
  } catch (e) {
    const msg = e instanceof OstendoError ? e.message : (e as Error)?.message ?? 'unknown error';
    const out = `Stock check failed, previous result kept: ${msg}`.slice(0, 500);
    await finish(false, out).catch(() => undefined);
    return { ok: false, problem: out };
  }
}
