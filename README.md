# Weekly Follow-Up

A read-only viewer of Plasgain's Ostendo job orders and quotes, for weekly follow-ups. Hosted on Vercel.

## Ostendo rules (from the handover guide, 18/11/2026)

- Read-only: the app only ever calls `GET {OSTENDO_API_URL}/tabledata`. Nothing is written to Ostendo.
- Called from server code only (`src/lib/ostendo.ts`), never from the browser.
- Settings live in Vercel: `OSTENDO_API_URL` and `OSTENDO_API_KEY` (Sensitive). The key never goes in code.
- Guard: https, host `plasgain.southeastit.com.au`, port `8843`. 45s timeout, no redirects, error-page detection, key scrubbed from messages, one table at a time.

## Temporary structure check

`/diagnostic` (preview deployments only) profiles candidate tables without showing any row data:
row counts, column names, fill %, status values, date formats and customer-link match rates.
Delete `src/app/diagnostic`, `src/app/api/ostendo/diagnostic`, `src/lib/diagnostic.ts` and `src/middleware.ts`
once the job and quote tables are confirmed.

## Where the data comes from (confirmed 18/11/2026)

Everything is in Ostendo's `JOBHEADER` table (about 9,200 rows, 70 MB in total, so the app reads it with a filter on `ORDERSTATUS`, one status at a time, cached for an hour).

| What | Column |
|---|---|
| List | `ORDERSTATUS` = `Open`, `InProgress` or `Quote` (superseded quote revisions, `QUOTEREVISIONSTATUS = Non Current`, are left out) |
| Entered date / quote date | `ORDERDATE` (m/d/yyyy, US order) |
| Required date | `REQUIREDDATE` (m/d/yyyy; 1900 and 2099 are placeholders for "not set") |
| Customer | `CUSTOMER` (100% match `CUSTOMERMASTER.CUSTOMER`) |
| Value ex GST | `ORIGINALORDERAMOUNT` |
| Salesperson | `SALESPERSON` |

The rules are in `src/lib/rules.ts`. The label for quotes over 3 months old is `OLD_QUOTE_LABEL` there.

## Meeting notes (Firebase)

The Meeting tab's notes are stored in Firebase Firestore, never in Ostendo: one document,
`weeklyFollowUp/meetingNotes`, so a page load costs a single read. Vercel settings needed (server-side only):
either `FIREBASE_SERVICE_ACCOUNT` (the whole service-account JSON, marked Sensitive) or
`FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL` and `FIREBASE_PRIVATE_KEY`. Without them, notes fall back
to the browser's local storage.

## Stock check (Phase 5, simple version)

Purpose: don't ask a customer to confirm delivery dates when the order is held up by Plasgain's own stock.

- **What it shows:** a Stock column on the Open, In progress and All orders tables, a Stock filter in the sidebar,
  and a Stock box with the reason (item by item) when you open an order. Quotes are not affected.
- **Download picker:** orders that are not fully covered by stock start **unticked**. You can still tick them.
  If there is no up-to-date stock check (older than 26 hours, or failed), nothing starts ticked and a warning shows.
  The customer spreadsheet itself is unchanged and never contains stock information.
- **How it is worked out:** `src/lib/stock/` is a TypeScript port of the validated Python stock engine (Phase 4 plus
  the Phase 5 decisions). It gives identical results to the Python engine on the 08/12/2026 snapshot (every line,
  order, relationship, negative, WIP and ledger entry). Business decisions live in `src/lib/stock/config/*.json`
  (`relationship_decisions.json` holds the 20 approved/rejected/unverified conversions).
- **Ostendo:** read-only, through the existing guarded client (`src/lib/ostendo.ts`). 13 tables are read one at a time,
  with ITEMMASTER read first and last; if stock moved during the read, a table is missing or empty, or any read
  failed, the check is refused and the **last good result is kept**. Nothing is ever written to Ostendo.
- **Firebase:** the result is stored in `weeklyFollowUp/stockAssessment` (one document, about 300 KB) and the
  run status in `weeklyFollowUp/stockCheckStatus` (also stops two checks running at once).
- **When it runs:** "Check stock now" on the page (about 2 minutes), and a weekday cron at 6:30 am Melbourne
  (`/api/stock/cron`, `vercel.json`). The cron needs a `CRON_SECRET` env var in Vercel; without it the cron route
  refuses every call. Vercel only runs crons on production.
- **Tests:** `npm run test:stock` (behaviour tests on made-up data). For the full parity check, set
  `STOCK_SNAPSHOT=<snapshot folder>` and `STOCK_PY_DUMP=<Python reference dump>`; the snapshot is not in the repo
  because it holds customer data.
