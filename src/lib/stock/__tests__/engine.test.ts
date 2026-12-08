// Behaviour tests for the TypeScript stock engine and the app's stock view.
// Run: npm run test:stock. Synthetic Ostendo tables only, no live data.
// The full parity test against the Python reference engine runs only when STOCK_SNAPSHOT points at a saved snapshot folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import { defaultConfig, type EngineConfig } from '../config';
import { runEngine, validateSnapshot, type SnapshotMeta } from '../engine';
import type { Row, Tables } from '../input';
import { buildStockView, readyForCustomer, stockIsFresh, stockOf } from '../../stockView';

const AS_OF = '2026-12-08';
const cfg = (): EngineConfig => defaultConfig(AS_OF);

/** Builds a minimal, valid set of Ostendo tables. Dates are m/d/yyyy, as Ostendo sends them. */
function tables(p: {
  items: [code: string, onHand: number, desc?: string][];
  jobs: [order: string, status: string, required: string | null, created?: string][];
  lines: [order: string, line: number, code: string, qty: number, type?: string][];
  pos?: [po: string, code: string, qty: number, date: string, allocType?: string, allocRef?: string][];
  aos?: [wo: string, item: string, qty: number, components: [string, number, number][], sourceJob?: string, complete?: number][];
  bom?: [item: string, component: string, per: number][];
  kits?: [kit: string, component: string, per: number][];
}): Tables {
  const us = (iso: string | null) => (iso ? `${+iso.slice(5, 7)}/${+iso.slice(8, 10)}/${iso.slice(0, 4)}` : '');
  const T: Tables = {
    ITEMMASTER: p.items.map(([c, q, d]) => ({ ITEMCODE: c, ONHANDQTY: q, ITEMUNIT: 'Each', ITEMDESCRIPTION: d ?? `Test item ${c}`, ITEMSTATUS: 'Active', ITEMCATEGORY: 'FINISHED', ITEMSUBCATEGORY: '', SOURCEDBY: 'Purchase', SUPPLYQTY: 0, DEMANDQTY: 0, AVAILABLEQTY: q, FREEQTY: q })),
    INVENTORY: p.items.map(([c, q]) => ({ ITEMCODE: c, INVENTORYQTY: q, WAREHOUSECODE: 'MAIN', LOCATIONCODE: 'A1', LASTADJUSTSOURCE: '', LASTADJUSTTYPE: '', LASTADJUSTREFERENCE: '', LASTADJUSTMENTDATE: '' })),
    JOBHEADER: p.jobs.map(([o, s, r, c]) => ({ ORDERNUMBER: o, ORDERSTATUS: s, REQUIREDDATE: us(r), SYSDATECREATED: c ?? '1/1/2026 9:00:00 AM', CUSTOMER: `Customer ${o}`, CUSTOMERINVOICENAME: '', SITENAME: 'Main', SALESPERSON: 'Rep' })),
    JOBLINES: p.lines.map(([o, n, c, q, t], i) => ({ ORDERNUMBER: o, LINENUMBER: n, SYSUNIQUEID: 1000 + i, LINECODE: c, CODETYPE: t ?? 'Item Code', LINESTATUS: 'Open', ORDERQTY: q, REMAININGQTY: q, TOTALISSUEDQTY: 0, REQUIREDDATE: '', LINEDESCRIPTION: '' })),
    PURCHASEHEADER: (p.pos ?? []).map(([po, , , d]) => ({ ORDERNUMBER: po, ORDERSTATUS: 'Open', SUPPLIER: 'Supplier', REQUIREDDATE: us(d) })),
    PURCHASELINES: (p.pos ?? []).map(([po, c, q, d, at, ar]) => ({ ORDERNUMBER: po, LINENUMBER: 1, LINECODE: c, CODETYPE: 'Item Code', LINESTATUS: 'Open', REMAININGQTY: q, TOTALRECEIPTQTY: 0, PURCHASECONVERSION: 1, REQUIREDDATE: us(d), ALLOCATIONTYPE: at ?? '', ALLOCATIONREFERENCE: ar ?? '' })),
    ASSEMBLYHEADER: (p.aos ?? []).map(([wo, it, q, , job, done]) => ({ ORDERNUMBER: wo, ORDERSTATUS: 'InProgress', ITEMCODE: it, ORDERQTY: q, COMPLETEQTY: done ?? 0, REMAININGQTY: q - (done ?? 0), REQUIREDDATE: us(AS_OF), SOURCETYPE: job ? 'Job' : '', SOURCEREFERENCE: job ?? '', SITENAME: 'Main' })),
    ASSEMBLYLINES: (p.aos ?? []).flatMap(([wo, , , comps]) => comps.map(([c, rem, issued], i) => ({ ORDERNUMBER: wo, LINECODE: c, CODETYPE: 'Item Code', LINESTATUS: rem > 0 ? 'Open' : 'Closed', REMAININGQTY: rem, TOTALISSUEDQTY: issued, ORDERQTY: rem + issued, SYSUNIQUEID: 5000 + i, LINEUNIT: 'Each' }))),
    ASSEMBLYRECEIPTS: [],
    ASSEMBLYLINEISSUES: [],
    BOMLINES: (p.bom ?? []).map(([it, c, per]) => ({ ITEMCODE: it, LINECODE: c, CODETYPE: 'Item Code', PERQTY: per })),
    KITSETMASTER: [...new Set((p.kits ?? []).map((k) => k[0]))].map((k) => ({ KITSETCODE: k, KITSETDESCRIPTION: `Kit ${k}` })),
    KITSETCONTENTS: (p.kits ?? []).map(([k, c, per]) => ({ KITSETCODE: k, COMPONENTCODE: c, COMPONENTTYPE: 'Item Code', COMPONENTQUANTITY: per })),
  };
  return T;
}

const order = (out: ReturnType<typeof runEngine>, job: string) => {
  const o = out.orders.find((x) => x.job === job);
  assert.ok(o, `order ${job} assessed`);
  return o!;
};
const line = (out: ReturnType<typeof runEngine>, job: string, item: string) => {
  const l = out.lines.find((x) => x.job === job && x.item === item);
  assert.ok(l, `line ${job} ${item} assessed`);
  return l!;
};

test('stock on hand covers an order: ready for customer confirmation', () => {
  const out = runEngine(tables({ items: [['TST-A', 10]], jobs: [['J1', 'InProgress', '2026-12-20']], lines: [['J1', 1, 'TST-A', 4]] }), cfg());
  assert.equal(order(out, 'J1').status, 'FULLY COVERED');
  assert.equal(order(out, 'J1').ready, true);
});

test('shared stock goes to the earliest required date first', () => {
  const out = runEngine(
    tables({
      items: [['TST-A', 5]],
      jobs: [['LATE', 'InProgress', '2026-12-30'], ['EARLY', 'InProgress', '2026-12-15']],
      lines: [['LATE', 1, 'TST-A', 5], ['EARLY', 1, 'TST-A', 5]],
    }),
    cfg(),
  );
  assert.equal(order(out, 'EARLY').status, 'FULLY COVERED');
  assert.equal(order(out, 'LATE').status, 'INSUFFICIENT STOCK');
  assert.equal(order(out, 'LATE').ready, false);
});

test('same required date: older job first, then job number', () => {
  const out = runEngine(
    tables({
      items: [['TST-A', 3]],
      jobs: [['J2', 'InProgress', '2026-12-15', '3/1/2026 9:00:00 AM'], ['J3', 'InProgress', '2026-12-15', '2/1/2026 9:00:00 AM']],
      lines: [['J2', 1, 'TST-A', 3], ['J3', 1, 'TST-A', 3]],
    }),
    cfg(),
  );
  assert.equal(order(out, 'J3').status, 'FULLY COVERED');
  assert.equal(order(out, 'J2').status, 'INSUFFICIENT STOCK');
});

test('undated lines go last', () => {
  const out = runEngine(
    tables({ items: [['TST-A', 2]], jobs: [['NODATE', 'InProgress', null], ['DATED', 'InProgress', '2027-06-01']], lines: [['NODATE', 1, 'TST-A', 2], ['DATED', 1, 'TST-A', 2]] }),
    cfg(),
  );
  assert.equal(order(out, 'DATED').status, 'FULLY COVERED');
  assert.notEqual(order(out, 'NODATE').status, 'FULLY COVERED');
});

test('OnHold orders reserve stock but are never put up for customer confirmation', () => {
  const out = runEngine(
    tables({ items: [['TST-A', 4]], jobs: [['HOLD', 'OnHold', '2026-12-10'], ['J1', 'InProgress', '2026-12-20']], lines: [['HOLD', 1, 'TST-A', 4], ['J1', 1, 'TST-A', 4]] }),
    cfg(),
  );
  assert.equal(order(out, 'HOLD').ready, false);
  assert.equal(order(out, 'J1').status, 'INSUFFICIENT STOCK');
});

test('one short line holds back the whole order', () => {
  const out = runEngine(
    tables({ items: [['TST-A', 10], ['TST-B', 1]], jobs: [['J1', 'InProgress', '2026-12-20']], lines: [['J1', 1, 'TST-A', 4], ['J1', 2, 'TST-B', 3]] }),
    cfg(),
  );
  assert.equal(order(out, 'J1').status, 'PARTIALLY COVERED');
  assert.equal(order(out, 'J1').ready, false);
  assert.equal(line(out, 'J1', 'TST-B').shortfall, 2);
});

test('incoming purchase orders are not physical stock', () => {
  const out = runEngine(
    tables({ items: [['TST-A', 0]], jobs: [['J1', 'InProgress', '2026-12-20']], lines: [['J1', 1, 'TST-A', 5]], pos: [['PO1', 'TST-A', 5, '2026-12-18']] }),
    cfg(),
  );
  assert.equal(order(out, 'J1').status, 'AWAITING INCOMING STOCK');
  assert.equal(order(out, 'J1').ready, false);
  assert.equal(line(out, 'J1', 'TST-A').direct, 0);
});

test('a purchase order allocated to another job is not used for this one', () => {
  const out = runEngine(
    tables({
      items: [['TST-A', 0]],
      jobs: [['J1', 'InProgress', '2026-12-15'], ['J2', 'InProgress', '2026-12-20']],
      lines: [['J1', 1, 'TST-A', 5], ['J2', 1, 'TST-A', 5]],
      pos: [['PO1', 'TST-A', 5, '2026-12-18', 'Job', 'J2']],
    }),
    cfg(),
  );
  assert.equal(line(out, 'J1', 'TST-A').incoming, 0);
  assert.equal(line(out, 'J2', 'TST-A').incoming, 5);
});

test('negative on hand never counts as stock, and an unexplained negative needs manual review', () => {
  const out = runEngine(tables({ items: [['TST-A', -2]], jobs: [['J1', 'InProgress', '2026-12-20']], lines: [['J1', 1, 'TST-A', 1]] }), cfg());
  const o = order(out, 'J1');
  assert.notEqual(o.status, 'FULLY COVERED');
  assert.equal(o.ready, false);
});

test('approved conversion (raw to galvanised) covers the order from raw stock', () => {
  const out = runEngine(
    tables({ items: [['F18200010R', 6, 'Pole raw'], ['F18200012F', 0, 'Pole galvanised']], jobs: [['J1', 'InProgress', '2026-12-20']], lines: [['J1', 1, 'F18200012F', 4]] }),
    cfg(),
  );
  const l = line(out, 'J1', 'F18200012F');
  assert.equal(l.converted, 4);
  assert.equal(order(out, 'J1').status, 'FULLY COVERED');
});

test('approved conversion is one direction only', () => {
  const out = runEngine(
    tables({ items: [['F18200010R', 0], ['F18200012F', 6]], jobs: [['J1', 'InProgress', '2026-12-20']], lines: [['J1', 1, 'F18200010R', 4]] }),
    cfg(),
  );
  assert.equal(line(out, 'J1', 'F18200010R').converted, 0);
  assert.notEqual(order(out, 'J1').status, 'FULLY COVERED');
});

test('rejected relationship is never used', () => {
  const out = runEngine(
    tables({ items: [['F18505215R', 10], ['F18505257F', 0]], jobs: [['J1', 'InProgress', '2026-12-20']], lines: [['J1', 1, 'F18505257F', 1]], bom: [['F18505257F', 'F18505215R', 1]] }),
    cfg(),
  );
  assert.equal(line(out, 'J1', 'F18505257F').converted, 0);
  assert.equal(order(out, 'J1').status, 'INSUFFICIENT STOCK');
});

test('unverified relationship is not used for cover and flags the order for a check', () => {
  const out = runEngine(
    tables({ items: [['F18200124R', 10], ['F18200122F', 0]], jobs: [['J1', 'InProgress', '2026-12-20']], lines: [['J1', 1, 'F18200122F', 2]] }),
    cfg(),
  );
  assert.equal(line(out, 'J1', 'F18200122F').converted, 0);
  assert.equal(order(out, 'J1').status, 'UNVERIFIED');
  assert.equal(order(out, 'J1').ready, false);
});

test('stock is never double counted across conversions', () => {
  const out = runEngine(
    tables({
      items: [['F18200010R', 3], ['F18200012F', 0]],
      jobs: [['J1', 'InProgress', '2026-12-15'], ['J2', 'InProgress', '2026-12-20']],
      lines: [['J1', 1, 'F18200012F', 2], ['J2', 1, 'F18200010R', 2]],
    }),
    cfg(),
  );
  const used = line(out, 'J1', 'F18200012F').converted + line(out, 'J2', 'F18200010R').direct;
  assert.ok(used <= 3 + 1e-9, `used ${used} of 3`);
});

test('fail safe: missing, empty, partial or moving snapshots are refused', () => {
  const T = tables({ items: [['TST-A', 1]], jobs: [['J1', 'InProgress', '2026-12-20']], lines: [['J1', 1, 'TST-A', 1]], pos: [['PO1', 'TST-A', 1, '2026-12-20']], aos: [['WO1', 'TST-A', 1, [['TST-A', 1, 0]]]], bom: [['TST-A', 'TST-A', 1]], kits: [['K1', 'TST-A', 1]] });
  T.ASSEMBLYRECEIPTS = [{ ITEMCODE: 'TST-A', RECEIPTQTY: 0 }];
  T.ASSEMBLYLINEISSUES = [{ COMPONENTCODE: 'TST-A', ISSUEQTY: 0 }];
  const now = new Date('2026-12-08T08:00:00Z');
  const log = (rows: (t: string) => number, http = 200) =>
    cfg().required_tables.map((t) => ({ table: t, start: '2026-12-08T07:00:00Z', end: '2026-12-08T07:01:00Z', http, rows: rows(t) }));
  const good: SnapshotMeta = { log: log((t) => T[t].length), itemmasterStart: T.ITEMMASTER, itemmasterEnd: T.ITEMMASTER };
  assert.deepEqual(validateSnapshot(T, good, cfg(), now).issues, []);

  const missing = { ...T } as Partial<Tables>;
  delete missing.PURCHASELINES;
  assert.ok(validateSnapshot(missing, good, cfg(), now).issues.some((i) => i.includes('PURCHASELINES')));
  assert.ok(validateSnapshot({ ...T, JOBLINES: [] }, good, cfg(), now).issues.some((i) => i.includes('JOBLINES')));
  assert.ok(validateSnapshot(T, { ...good, log: log((t) => T[t].length + (t === 'INVENTORY' ? 5 : 0)) }, cfg(), now).issues.some((i) => i.includes('partial read')));
  assert.ok(validateSnapshot(T, { ...good, log: log((t) => T[t].length, 500) }, cfg(), now).issues.some((i) => i.includes('HTTP 500')));
  const moved: Row[] = [{ ...T.ITEMMASTER[0], ONHANDQTY: 0 }];
  assert.ok(validateSnapshot(T, { ...good, itemmasterEnd: moved }, cfg(), now).issues.some((i) => i.includes('changed during extraction')));
  assert.ok(validateSnapshot(T, good, cfg(), new Date('2026-12-09T12:00:00Z')).issues.some((i) => i.includes('hours old')));
});

test('app view: only fully covered orders are ticked for customers; unknown when out of date', () => {
  const out = runEngine(
    tables({ items: [['TST-A', 4], ['TST-B', 0]], jobs: [['OK', 'InProgress', '2026-12-15'], ['SHORT', 'InProgress', '2026-12-20']], lines: [['OK', 1, 'TST-A', 4], ['SHORT', 1, 'TST-B', 1]] }),
    cfg(),
  );
  const retrievedAt = '2026-12-08T07:00:00.000Z';
  const view = buildStockView(out, { snapshotId: 's1', retrievedAt, asOf: AS_OF, lineDescriptions: new Map(), tables: [] });
  const now = Date.parse(retrievedAt) + 3_600_000;
  const fresh = stockIsFresh(view, now);
  assert.equal(fresh, true);
  const ok = stockOf(view, fresh, 'OK');
  const short = stockOf(view, fresh, 'SHORT');
  assert.equal(readyForCustomer(ok.key, ok.order), true);
  assert.equal(readyForCustomer(short.key, short.order), false);
  // An order with nothing left to supply from stock is fine to ask about.
  const none = stockOf(view, fresh, 'NOT-IN-VIEW');
  assert.equal(none.key, 'NONE');
  assert.equal(readyForCustomer(none.key, none.order), true);
  // Out of date: everything unknown, nothing ready.
  const stale = stockIsFresh(view, Date.parse(retrievedAt) + 27 * 3_600_000);
  assert.equal(stale, false);
  const okStale = stockOf(view, stale, 'OK');
  assert.equal(okStale.key, 'UNKNOWN');
  assert.equal(readyForCustomer(okStale.key, okStale.order), false);
  assert.equal(stockOf(null, false, 'OK').key, 'UNKNOWN');
});

test('parity with the Python reference engine (needs STOCK_SNAPSHOT and STOCK_PY_DUMP)', { skip: !process.env.STOCK_SNAPSHOT || !process.env.STOCK_PY_DUMP }, async () => {
  const { loadFolder, normalise } = await import('./dump');
  const c = cfg();
  const snap = process.env.STOCK_SNAPSHOT!;
  const T = loadFolder(snap, c.required_tables);
  const ts = normalise(runEngine(T, defaultConfig(process.env.STOCK_AS_OF ?? AS_OF)));
  const py = JSON.parse(fs.readFileSync(process.env.STOCK_PY_DUMP!, 'utf8'));
  for (const k of ['lines', 'orders', 'rels', 'negatives', 'wip', 'ledger'] as const) assert.deepEqual(ts[k], py[k], `${k} differ`);
});
