'use client';

import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMeetingNotes } from './useMeetingNotes';
import type { FollowUpData, FollowUpRow, ListKind } from '@/lib/followup';
import type { StockCheckStatus } from '@/lib/stockSync';
import { readyForCustomer, STOCK_LABEL, stockIsFresh, stockOf, type StockOrder, type StockView } from '@/lib/stockView';
import {
  addDays,
  daysBetween,
  FOLLOW_UP_LABEL,
  inProgressColour,
  OLD_QUOTE_LABEL,
  openOrderFlag,
  quoteFlag,
  showDate,
} from '@/lib/rules';

const money = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD', maximumFractionDigits: 0 });
type View = ListKind | 'all' | 'meeting';
const TAB_LABEL: Record<View, string> = { open: 'Open', inprogress: 'In progress', all: 'All orders', quote: 'Quotes', meeting: 'Meeting' };

function byDate(get: (r: FollowUpRow) => string | null) {
  return (a: FollowUpRow, b: FollowUpRow) => (get(a) ?? '9999').localeCompare(get(b) ?? '9999');
}

function Value({ v }: { v: number | null }) {
  return <td className="num">{v === null ? '' : money.format(v)}</td>;
}

/** Some, but not all, of the order has been delivered (invoiced). Both figures are ex GST. */
function partDelivered(r: FollowUpRow): boolean {
  return !!r.delivered && r.delivered > 0 && (r.valueExGst === null || r.delivered < r.valueExGst - 0.01);
}

function Delivered({ r }: { r: FollowUpRow }) {
  return (
    <td className="num">
      {r.delivered ? money.format(r.delivered) : <span className="muted">{money.format(0)}</span>}
      {partDelivered(r) && (
        <div>
          <span className="pill blue" title="Some of this order has been delivered. The rest is still to go.">
            Part delivered
          </span>
        </div>
      )}
    </td>
  );
}

/** The date each list puts on its calendar. */
function calendarDate(r: FollowUpRow): string | null {
  return r.kind === 'quote' ? r.followUpDate : r.required;
}

type StockProp = { view: StockView | null; status: StockCheckStatus | null; problem: string | null };
type StockKey = ReturnType<typeof stockOf>['key'];
/** Sidebar stock filter. Overlapping views of the same orders, not totals that add up. */
type StockFilter = '' | 'ready' | 'held' | 'check';
const HELD: StockKey[] = ['PARTIALLY COVERED', 'INSUFFICIENT STOCK', 'AWAITING INCOMING STOCK', 'IN PRODUCTION'];

function timeText(iso: string): string {
  return new Date(iso).toLocaleString('en-AU', { timeZone: 'Australia/Melbourne', dateStyle: 'medium', timeStyle: 'short' });
}

/** Stock result for the page: starts from the server's copy, and can run a fresh read-only check. */
function useStock(initial: StockProp) {
  const [view, setView] = useState<StockView | null>(initial.view);
  const [status, setStatus] = useState<StockCheckStatus | null>(initial.status);
  const [problem, setProblem] = useState<string | null>(initial.problem);
  const [checking, setChecking] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  const fresh = stockIsFresh(view, now);
  async function reload() {
    const j = await fetch('/api/stock', { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
    if (j && j.configured) {
      setView(j.view ?? null);
      setStatus(j.status ?? null);
      return j.status as StockCheckStatus | null;
    }
    return null;
  }
  async function check() {
    setChecking(true);
    setProblem(null);
    try {
      const r = await fetch('/api/stock', { method: 'POST' });
      const j = await r.json().catch(() => ({ ok: false, problem: 'The stock check did not answer.' }));
      if (j.ok) {
        setView(j.view);
        await reload();
      } else if (j.busy) {
        // Someone else's check is running: wait for it.
        for (let i = 0; i < 30; i++) {
          await new Promise((res) => setTimeout(res, 10_000));
          const st = await reload();
          if (!st?.running) break;
        }
      } else {
        setProblem(j.problem ?? 'The stock check failed.');
        await reload();
      }
    } catch {
      setProblem('Could not reach the app to check stock. Try again.');
    } finally {
      setChecking(false);
      setNow(Date.now());
    }
  }
  const lastFailed = status?.lastAttemptOk === false && (!view || (status.lastAttemptAt ?? '') > view.retrievedAt);
  const of = (number: string) => stockOf(view, fresh, number);
  return { view, status, problem: problem ?? (lastFailed ? status?.lastProblem ?? null : null), checking, fresh, check, of };
}

function StockPill({ k }: { k: StockKey }) {
  const s = STOCK_LABEL[k];
  return (
    <span className={`pill stock-${s.cls}`} title={s.help}>
      {s.label}
    </span>
  );
}

export default function FollowUpView({ data, today, stock: stockProp }: { data: FollowUpData; today: string; stock: StockProp }) {
  const stock = useStock(stockProp);
  const [stockFilter, setStockFilter] = useState<StockFilter>('');
  const [customer, setCustomer] = useState('');
  const [salesperson, setSalesperson] = useState('');
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [tab, setTab] = useState<View>('open');
  const [selected, setSelected] = useState<FollowUpRow | null>(null);
  const meeting = useMeetingNotes();
  const [confirmClear, setConfirmClear] = useState(false);
  const [picking, setPicking] = useState(false);
  const isOrder = (r: FollowUpRow) => r.kind === 'open' || r.kind === 'inprogress';
  // Which rows belong to the current tab. The Meeting tab holds the orders picked for the review meeting.
  // The All orders tab holds Open and InProgress together. Quotes are always separate.
  const inView = (r: FollowUpRow) =>
    tab === 'meeting' ? isOrder(r) && !!meeting.notes[r.number] : tab === 'all' ? isOrder(r) : r.kind === tab;

  // Only customers that appear in the current tab (and salesperson, if one is chosen).
  // The chosen customer stays in the list so switching tabs never loses the selection.
  const customers = useMemo(() => {
    const set = new Set(
      data.rows
        .filter((r) => inView(r) && (!salesperson || r.salesperson === salesperson))
        .map((r) => r.customer)
        .filter(Boolean),
    );
    if (customer) set.add(customer);
    return [...set].sort((a, b) => a.localeCompare(b));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, tab, salesperson, customer, meeting.notes]);
  const reps = useMemo(() => [...new Set(data.rows.map((r) => r.salesperson).filter(Boolean))].sort(), [data]);

  const stockMatch = (r: FollowUpRow) => {
    if (!stockFilter || r.kind === 'quote') return true;
    const { key, order } = stock.of(r.number);
    if (stockFilter === 'ready') return readyForCustomer(key, order);
    if (stockFilter === 'held') return HELD.includes(key);
    return key === 'UNVERIFIED' || key === 'UNKNOWN';
  };
  const shown = data.rows.filter(
    (r) => (!customer || r.customer === customer) && (!salesperson || r.salesperson === salesperson) && stockMatch(r),
  );

  const open = shown
    .filter((r) => r.kind === 'open')
    .map((r) => ({ r, flag: openOrderFlag(r.required, today) }))
    .filter((x) => !flaggedOnly || x.flag)
    .sort((a, b) => byDate((r) => r.required)(a.r, b.r));

  const inProgress = shown
    .filter((r) => r.kind === 'inprogress')
    .map((r) => ({ r, colour: inProgressColour(r.required, today) }))
    .filter((x) => !flaggedOnly || x.colour)
    .sort((a, b) => byDate((r) => r.required)(a.r, b.r));

  const allOrders = shown
    .filter(isOrder)
    .map((r) => ({
      r,
      flag: r.kind === 'open' ? openOrderFlag(r.required, today) : null,
      colour: r.kind === 'inprogress' ? inProgressColour(r.required, today) : null,
    }))
    .filter((x) => !flaggedOnly || x.flag || x.colour)
    .sort((a, b) => byDate((r) => r.required)(a.r, b.r));

  const quotes = shown
    .filter((r) => r.kind === 'quote')
    .map((r) => ({ r, flag: quoteFlag(r.entered, today) }))
    .filter((x) => !flaggedOnly || x.flag)
    .sort((a, b) => byDate((r) => r.entered)(a.r, b.r));

  const meetingRows = shown
    .filter((r) => isOrder(r) && meeting.notes[r.number])
    .sort(byDate((r) => r.required));
  const liveNumbers = new Set(data.rows.filter(isOrder).map((r) => r.number));
  // Picked orders that are no longer Open or InProgress in Ostendo (finished, closed, or renumbered).
  const goneNotes = Object.values(meeting.notes).filter((n) => !liveNumbers.has(n.number));
  const meetingCount = Object.keys(meeting.notes).length;

  const tabs: [View, number, number][] = [
    ['open', open.length, open.filter((x) => x.flag).length],
    ['inprogress', inProgress.length, inProgress.filter((x) => x.colour).length],
    ['all', allOrders.length, allOrders.filter((x) => x.flag || x.colour).length],
    ['quote', quotes.length, quotes.filter((x) => x.flag === 'follow-up').length],
    ['meeting', meetingCount, 0],
  ];

  // The calendar follows the customer and salesperson filters, but not the 'needs attention' tick box.
  const tabRows = shown.filter(inView);

  async function refresh() {
    setRefreshing(true);
    await fetch('/api/refresh', { method: 'POST' }).catch(() => undefined);
    window.location.reload();
  }

  const fetched = new Date(data.fetchedAt).toLocaleString('en-AU', {
    timeZone: 'Australia/Melbourne',
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  // The filters, customer list and download live in the layout's sidebar.
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => setSlot(document.getElementById('sidebar-slot')), []);

  const sidebar = (
    <div className="side-panel">
      <div className="side-section">
        <div className="side-label">Filters</div>
        <label className="side-field">
          Customer
          <select value={customer} onChange={(e) => setCustomer(e.target.value)}>
            <option value="">All customers</option>
            {customers.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="side-field">
          Salesperson
          <select value={salesperson} onChange={(e) => setSalesperson(e.target.value)}>
            <option value="">Everyone</option>
            {reps.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        {tab !== 'quote' && (
          <label className="side-field">
            Stock
            <select value={stockFilter} onChange={(e) => setStockFilter(e.target.value as StockFilter)}>
              <option value="">All orders</option>
              <option value="ready">Ready to confirm with customer</option>
              <option value="held">Held up by our stock</option>
              <option value="check">Stock needs checking</option>
            </select>
          </label>
        )}
        <label className="side-check">
          <input type="checkbox" checked={flaggedOnly} onChange={(e) => setFlaggedOnly(e.target.checked)} />
          Only show ones that need attention
        </label>
        {(customer || salesperson || flaggedOnly || stockFilter) && (
          <button
            className="side-clear"
            onClick={() => {
              setCustomer('');
              setSalesperson('');
              setFlaggedOnly(false);
              setStockFilter('');
            }}
          >
            Clear filters
          </button>
        )}
      </div>

      <CustomerList
        rows={data.rows.filter((r) => inView(r) && (!salesperson || r.salesperson === salesperson))}
        today={today}
        selected={customer}
        onPick={setCustomer}
        noun={tab === 'quote' ? 'quotes' : 'orders'}
      />

      <div className="side-section side-bottom">
        {tab === 'quote' ? (
          <a
            className="button-link"
            href={`/api/export?type=quotes${customer ? `&customer=${encodeURIComponent(customer)}` : ''}${salesperson ? `&salesperson=${encodeURIComponent(salesperson)}` : ''}`}
            title={customer ? "Download this customer's outstanding quotes" : 'Download every outstanding quote'}
          >
            {customer || salesperson ? 'Download quotes spreadsheet' : 'Download all quotes'}
          </a>
        ) : (
          <button
            className="side-download"
            onClick={() => setPicking(true)}
            title="Choose which orders go in the spreadsheet"
          >
            {tab === 'open' ? 'Download open orders' : tab === 'inprogress' ? 'Download in-progress orders' : 'Download all orders'}
          </button>
        )}
        <div className="side-hint">
          {tab === 'quote' ? 'Quotes' : tab === 'open' ? 'Open orders only' : tab === 'inprogress' ? 'In-progress orders only' : 'Open and in-progress orders'}
          {customer
            ? ` for ${customer}${salesperson ? ` (${salesperson})` : ''}.`
            : salesperson
              ? ` for ${salesperson}'s customers.`
              : ' for every customer. Choose a customer or salesperson to narrow it.'}
        </div>
      </div>
    </div>
  );

  const rowProps = (r: FollowUpRow) => ({
    onClick: () => setSelected(r),
    onKeyDown: (e: React.KeyboardEvent) => (e.key === 'Enter' || e.key === ' ') && setSelected(r),
    tabIndex: 0,
    title: 'Click for details',
  });

  return (
    <main>
      {slot && createPortal(sidebar, slot)}
      {picking && tab !== 'quote' && (
        <PickOrders
          customer={customer}
          salesperson={salesperson}
          rows={data.rows.filter(
            (r) =>
              (tab === 'open' || tab === 'inprogress' ? r.kind === tab : isOrder(r)) &&
              (!customer || r.customer === customer) &&
              (!salesperson || r.salesperson === salesperson),
          )}
          kinds={tab === 'open' || tab === 'inprogress' ? tab : 'all'}
          today={today}
          stock={stock}
          onClose={() => setPicking(false)}
        />
      )}
      <header className="top">
        <div>
          <h1>Weekly Follow-Up</h1>
          <p className="muted sub">
            From Ostendo, as of {fetched} (Melbourne time). Updates hourly.{' '}
            <button className="link" onClick={refresh} disabled={refreshing}>
              {refreshing ? 'Refreshing...' : 'Refresh now'}
            </button>
          </p>
          <StockStatusLine stock={stock} />
        </div>
        <nav className="tabs" role="tablist">
          {tabs.map(([key, count, attention]) => (
            <button
              key={key}
              role="tab"
              aria-selected={tab === key}
              className={tab === key ? 'tab active' : 'tab'}
              onClick={() => setTab(key)}
            >
              {TAB_LABEL[key]} <span className="count">{count}</span>
              {attention > 0 && (
                <span className="dot" title="Need attention">
                  {attention}
                </span>
              )}
            </button>
          ))}
        </nav>
      </header>

      <Calendar
        rows={tabRows}
        today={today}
        title={tab === 'quote' ? 'Quote follow-ups, this week and next' : 'Due out, this week and next'}
        note={tab === 'quote' ? 'By the follow-up date set on the quote in Ostendo.' : 'By required date.'}
        onPick={setSelected}
      />

      {tab === 'open' && (
        <section>
          <h2>
            Open orders <span className="muted small">{open.filter((x) => x.flag).length} need follow-up</span>
          </h2>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th className="pick" title="Tick to add to the review meeting">Meeting</th>
                  <th>Order</th>
                  <th>Customer</th>
                  <th>Purchase order</th>
                  <th>Description</th>
                  <th>Entered</th>
                  <th>Required</th>
                  <th className="num">Order Total</th>
                  <th className="num">Total Delivered</th>
                  <th>Stock</th>
                  <th>Flag</th>
                </tr>
              </thead>
              <tbody>
                {open.map(({ r, flag }) => (
                  <tr key={r.id} className={`clickable${meeting.notes[r.number] ? ' picked' : ''}`} {...rowProps(r)}>
                    <td className="pick" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`Add ${r.number} to the meeting`}
                        checked={!!meeting.notes[r.number]}
                        onChange={(e) => meeting.toggle(r.number, e.target.checked)}
                      />
                    </td>
                    <td className="ordno">{r.number}</td>
                    <td className="cust">{r.customer}</td>
                    <td className="po">{r.po}</td>
                    <td className="desc">{r.description}</td>
                    <td>{showDate(r.entered)}</td>
                    <td>{showDate(r.required) || <span className="muted">Not set</span>}</td>
                    <Value v={r.valueExGst} />
                    <Delivered r={r} />
                    <td className="stock"><StockPill k={stock.of(r.number).key} /></td>
                    <td className="flag">{flag && <span className="pill red">{FOLLOW_UP_LABEL}</span>}</td>
                  </tr>
                ))}
                {open.length === 0 && <Empty cols={11} />}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {tab === 'inprogress' && (
        <section>
          <h2>
            In-progress orders{' '}
            <span className="muted small">
              {inProgress.filter((x) => x.colour === 'red').length} overdue,{' '}
              {inProgress.filter((x) => x.colour === 'yellow').length} due within 2 weeks
            </span>
          </h2>
          <p className="legend">
            <span className="swatch red" /> Required date has passed <span className="swatch yellow" /> Due within 2
            weeks
          </p>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th className="pick" title="Tick to add to the review meeting">Meeting</th>
                  <th>Order</th>
                  <th>Customer</th>
                  <th>Purchase order</th>
                  <th>Description</th>
                  <th>Entered</th>
                  <th>Required</th>
                  <th className="num">Order Total</th>
                  <th className="num">Total Delivered</th>
                  <th>Stock</th>
                </tr>
              </thead>
              <tbody>
                {inProgress.map(({ r, colour }) => (
                  <tr key={r.id} className={`clickable${colour ? ` row-${colour}` : ''}${meeting.notes[r.number] ? ' picked' : ''}`} {...rowProps(r)}>
                    <td className="pick" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`Add ${r.number} to the meeting`}
                        checked={!!meeting.notes[r.number]}
                        onChange={(e) => meeting.toggle(r.number, e.target.checked)}
                      />
                    </td>
                    <td className="ordno">{r.number}</td>
                    <td className="cust">{r.customer}</td>
                    <td className="po">{r.po}</td>
                    <td className="desc">{r.description}</td>
                    <td>{showDate(r.entered)}</td>
                    <td>{showDate(r.required) || <span className="muted">Not set</span>}</td>
                    <Value v={r.valueExGst} />
                    <Delivered r={r} />
                    <td className="stock"><StockPill k={stock.of(r.number).key} /></td>
                  </tr>
                ))}
                {inProgress.length === 0 && <Empty cols={10} />}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {tab === 'all' && (
        <section>
          <h2>
            All orders{' '}
            <span className="muted small">
              Open and in progress together. {allOrders.filter((x) => x.flag || x.colour === 'red').length} overdue
            </span>
          </h2>
          <p className="legend">
            <span className="swatch red" /> Required date has passed <span className="swatch yellow" /> In progress, due
            within 2 weeks
          </p>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th className="pick" title="Tick to add to the review meeting">Meeting</th>
                  <th>Order</th>
                  <th>Customer</th>
                  <th>Purchase order</th>
                  <th>Description</th>
                  <th>Status</th>
                  <th>Required</th>
                  <th className="num">Order Total</th>
                  <th className="num">Total Delivered</th>
                  <th>Stock</th>
                  <th>Flag</th>
                </tr>
              </thead>
              <tbody>
                {allOrders.map(({ r, flag, colour }) => (
                  <tr key={r.id} className={`clickable${colour ? ` row-${colour}` : ''}${meeting.notes[r.number] ? ' picked' : ''}`} {...rowProps(r)}>
                    <td className="pick" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`Add ${r.number} to the meeting`}
                        checked={!!meeting.notes[r.number]}
                        onChange={(e) => meeting.toggle(r.number, e.target.checked)}
                      />
                    </td>
                    <td className="ordno">{r.number}</td>
                    <td className="cust">{r.customer}</td>
                    <td className="po">{r.po}</td>
                    <td className="desc">{r.description}</td>
                    <td>{TAB_LABEL[r.kind]}</td>
                    <td>{showDate(r.required) || <span className="muted">Not set</span>}</td>
                    <Value v={r.valueExGst} />
                    <Delivered r={r} />
                    <td className="stock"><StockPill k={stock.of(r.number).key} /></td>
                    <td className="flag">{flag && <span className="pill red">{FOLLOW_UP_LABEL}</span>}</td>
                  </tr>
                ))}
                {allOrders.length === 0 && <Empty cols={11} />}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {tab === 'quote' && (
        <section>
          <h2>
            Outstanding quotes{' '}
            <span className="muted small">
              {quotes.filter((x) => x.flag === 'follow-up').length} need follow-up,{' '}
              {quotes.filter((x) => x.flag === 'old').length} over 3 months old
            </span>
          </h2>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Quote</th>
                  <th>Customer</th>
                  <th>Description</th>
                  <th>Quote date</th>
                  <th className="num">Age</th>
                  <th className="num">Value ex GST</th>
                  <th>Flag</th>
                </tr>
              </thead>
              <tbody>
                {quotes.map(({ r, flag }) => (
                  <tr key={r.id} className="clickable" {...rowProps(r)}>
                    <td className="ordno">{r.number}</td>
                    <td className="cust">{r.customer}</td>
                    <td className="desc">{r.description}</td>
                    <td>{showDate(r.entered)}</td>
                    <td className="num">{r.entered ? `${daysBetween(r.entered, today)} days` : ''}</td>
                    <Value v={r.valueExGst} />
                    <td>
                      {flag === 'follow-up' && <span className="pill red">{FOLLOW_UP_LABEL}</span>}
                      {flag === 'old' && <span className="pill grey">{OLD_QUOTE_LABEL}</span>}
                    </td>
                  </tr>
                ))}
                {quotes.length === 0 && <Empty cols={7} />}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {tab === 'meeting' && (
        <section>
          <h2>
            Open Sales Order Review Meeting{' '}
            <span className="muted small">
              {meetingCount} order{meetingCount === 1 ? '' : 's'} picked.{' '}
              {meeting.mode === 'shared' && (meeting.saving === 'saving' ? 'Saving...' : meeting.saving === 'failed' ? `Last change did not save. ${meeting.error}` : 'All changes saved.')}
            </span>
          </h2>
          {meeting.mode === 'local' && (
            <p className="notice">Notes are being saved in this browser only until Firebase is connected.</p>
          )}
          {meeting.mode === 'error' && <p className="notice bad">Couldn&apos;t load the saved notes. {meeting.error || 'Reload the page to try again.'}</p>}
          <p className="legend">Tick orders on the Open or In progress tabs to add them here. Notes stay until you remove them or clear the list. They are never written to Ostendo.</p>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Order</th>
                  <th>Customer</th>
                  <th>Purchase order</th>
                  <th>Description</th>
                  <th>Status</th>
                  <th>Required</th>
                  <th className="num">Order Total</th>
                  <th className="num">Total Delivered</th>
                  <th className="note-col">Meeting notes</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {meetingRows.map((r) => (
                  <tr key={r.id} className={`${inProgressColour(r.required, today) === 'red' || openOrderFlag(r.required, today) ? 'row-red' : ''}`}>
                    <td className="ordno clickable-cell" onClick={() => setSelected(r)}>{r.number}</td>
                    <td className="cust">{r.customer}</td>
                    <td className="po">{r.po}</td>
                    <td className="desc">{r.description}</td>
                    <td>{TAB_LABEL[r.kind]}</td>
                    <td>{showDate(r.required) || <span className="muted">Not set</span>}</td>
                    <Value v={r.valueExGst} />
                    <Delivered r={r} />
                    <td className="note-col">
                      <textarea
                        className="note-box"
                        rows={2}
                        placeholder="What was said..."
                        value={meeting.notes[r.number]?.note ?? ''}
                        onChange={(e) => meeting.setNote(r.number, e.target.value)}
                      />
                    </td>
                    <td>
                      <button className="secondary icon-btn" onClick={() => meeting.toggle(r.number, false)} title="Remove from the meeting" aria-label={`Remove ${r.number} from the meeting`}>
                        ×
                      </button>
                    </td>
                  </tr>
                ))}
                {!customer && !salesperson && goneNotes.map((n) => (
                  <tr key={`gone-${n.number}`} className="gone">
                    <td className="ordno">{n.number}</td>
                    <td colSpan={7} className="muted">No longer on the Open or In progress lists.</td>
                    <td className="note-col">
                      <textarea className="note-box" rows={2} value={n.note} onChange={(e) => meeting.setNote(n.number, e.target.value)} />
                    </td>
                    <td>
                      <button className="secondary icon-btn" onClick={() => meeting.toggle(n.number, false)} title="Remove from the meeting" aria-label={`Remove ${n.number} from the meeting`}>
                        ×
                      </button>
                    </td>
                  </tr>
                ))}
                {meetingRows.length === 0 && (customer || salesperson || goneNotes.length === 0) && (
                  <tr>
                    <td colSpan={10} className="muted">
                      {meetingCount === 0 ? 'No orders picked yet. Tick orders on the Open or In progress tabs.' : 'No picked orders match the filters.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
          {meetingCount > 0 && (
            <div className="row" style={{ marginTop: 12 }}>
              {!confirmClear ? (
                <button className="secondary" onClick={() => setConfirmClear(true)}>
                  Clear meeting list
                </button>
              ) : (
                <>
                  <span>Remove all {meetingCount} orders and their notes?</span>
                  <button className="danger" onClick={() => { meeting.clearAll(); setConfirmClear(false); }}>
                    Yes, clear everything
                  </button>
                  <button className="secondary" onClick={() => setConfirmClear(false)}>
                    Cancel
                  </button>
                </>
              )}
            </div>
          )}
        </section>
      )}

      {selected && <Details row={selected} today={today} stock={stock} onClose={() => setSelected(null)} />}
    </main>
  );
}

function needsAttention(r: FollowUpRow, today: string): boolean {
  if (r.kind === 'open') return !!openOrderFlag(r.required, today);
  if (r.kind === 'inprogress') return !!inProgressColour(r.required, today);
  return quoteFlag(r.entered, today) === 'follow-up';
}

function CustomerList({
  rows,
  today,
  selected,
  onPick,
  noun,
}: {
  rows: FollowUpRow[];
  today: string;
  selected: string;
  onPick: (c: string) => void;
  noun: string;
}) {
  const counts = new Map<string, { total: number; attention: number }>();
  for (const r of rows) {
    if (!r.customer) continue;
    const c = counts.get(r.customer) ?? { total: 0, attention: 0 };
    c.total += 1;
    if (needsAttention(r, today)) c.attention += 1;
    counts.set(r.customer, c);
  }
  const list = [...counts.entries()].sort((a, b) => b[1].total - a[1].total || a[0].localeCompare(b[0]));
  return (
    <aside className="cust-list">
      <div className="cust-head">
        <span>Customers</span>
        <span className="muted small">{list.length}</span>
      </div>
      <button className={`cust-item${selected ? '' : ' active'}`} onClick={() => onPick('')}>
        <span className="cust-name">All customers</span>
        <span className="count">{rows.length}</span>
      </button>
      <div className="cust-scroll">
        {list.map(([name, c]) => (
          <button
            key={name}
            className={`cust-item${selected === name ? ' active' : ''}`}
            onClick={() => onPick(selected === name ? '' : name)}
            title={`${name}: ${c.total} outstanding ${noun}${c.attention ? `, ${c.attention} need attention` : ''}`}
          >
            <span className="cust-name">{name}</span>
            {c.attention > 0 && <span className="dot">{c.attention}</span>}
            <span className="count">{c.total}</span>
          </button>
        ))}
      </div>
    </aside>
  );
}

function Calendar({
  rows,
  today,
  title,
  note,
  onPick,
}: {
  rows: FollowUpRow[];
  today: string;
  title: string;
  note: string;
  onPick: (r: FollowUpRow) => void;
}) {
  // Two working weeks, Monday to Friday, starting on this week's Monday.
  const dow = new Date(today + 'T00:00:00Z').getUTCDay(); // 0 = Sun
  const monday = addDays(today, dow === 0 ? -6 : 1 - dow);
  const days = [0, 1, 2, 3, 4, 7, 8, 9, 10, 11].map((i) => addDays(monday, i));
  const lastDay = addDays(monday, 13);
  // Anything due on a weekend is shown on the Friday before it.
  const byDay = new Map<string, { r: FollowUpRow; weekend?: string }[]>();
  for (const r of rows) {
    const d = calendarDate(r);
    if (!d || d < monday || d > lastDay) continue;
    const wd = new Date(d + 'T00:00:00Z').getUTCDay();
    const slot = wd === 6 ? addDays(d, -1) : wd === 0 ? addDays(d, -2) : d;
    const weekend = wd === 6 ? 'Sat' : wd === 0 ? 'Sun' : undefined;
    byDay.set(slot, [...(byDay.get(slot) ?? []), { r, weekend }]);
  }
  const fmt = (iso: string) => {
    const [y, m, d] = iso.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return {
      weekday: dt.toLocaleDateString('en-AU', { weekday: 'short', timeZone: 'UTC' }),
      day: dt.toLocaleDateString('en-AU', { day: 'numeric', month: 'short', timeZone: 'UTC' }),
    };
  };
  return (
    <section className="calendar">
      <h2>
        {title} <span className="muted small">{note}</span>
      </h2>
      <div className="cal-grid">
        {days.map((d) => {
          const f = fmt(d);
          const items = byDay.get(d) ?? [];
          return (
            <div key={d} className={`cal-day${d === today ? ' today' : ''}${d < today ? ' past' : ''}`}>
              <div className="cal-head">
                <span>{d === today ? 'Today' : f.weekday}</span>
                <span className="muted">{f.day}</span>
              </div>
              {items.map(({ r, weekend }) => (
                <button key={r.id} className="cal-item" onClick={() => onPick(r)} title={`${r.customer}: ${r.description}`}>
                  {r.number}
                  {weekend && <span className="muted"> ({weekend})</span>}
                </button>
              ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}

type Stock = ReturnType<typeof useStock>;

/** When stock was last checked, with a warning when it is old or the last check failed. */
function StockStatusLine({ stock }: { stock: Stock }) {
  const v = stock.view;
  return (
    <p className={`muted sub stock-line${!stock.fresh || stock.problem ? ' warn' : ''}`}>
      {v ? (
        <>
          Stock checked {timeText(v.retrievedAt)}
          {!stock.fresh && ' (out of date, so stock is shown as unknown)'}.{' '}
        </>
      ) : (
        <>Stock not checked yet, so stock is shown as unknown. </>
      )}
      <button className="link" onClick={stock.check} disabled={stock.checking || !!stock.status?.running}>
        {stock.checking || stock.status?.running ? 'Checking stock (about 2 minutes)...' : 'Check stock now'}
      </button>
      {stock.problem && <span className="bad"> {stock.problem}</span>}
    </p>
  );
}

/** Why the order has its stock status, line by line. Internal only. */
function StockBox({ number, stock }: { number: string; stock: Stock }) {
  const { key, order } = stock.of(number);
  const n = (x: number) => x.toLocaleString('en-AU', { maximumFractionDigits: 3 });
  return (
    <section className="instructions stock-box">
      <h3>
        Stock <StockPill k={key} />
      </h3>
      {key === 'UNKNOWN' && <p className="muted small">No up-to-date stock check{order ? ` (the last one said: ${STOCK_LABEL[order.status].label})` : ''}. Check stock before asking the customer to confirm.</p>}
      {key === 'NONE' && <p className="muted small">{STOCK_LABEL.NONE.help}</p>}
      {order && key !== 'UNKNOWN' && <StockLines order={order} n={n} />}
      <p className="muted small stock-note">
        Stock is shared across every outstanding order and allocated earliest required date first, so a figure here is this order&apos;s share, not the total on hand. It covers the main product only (not bolts, washers, kits or paint), and is not a promise of a dispatch date.
      </p>
    </section>
  );
}

function StockLines({ order, n }: { order: StockOrder; n: (x: number) => string }) {
  return (
    <>
      <p className="small">{order.ready ? 'Fine to ask the customer to confirm dates.' : order.jobStatus !== 'Open' && order.jobStatus !== 'InProgress' ? order.reason : 'Held back from customer date confirmation: we need to sort stock first.'}</p>
      <table className="lines-table">
        <thead>
          <tr>
            <th>Item</th>
            <th className="num">To supply</th>
            <th className="num">Covered</th>
            <th className="num">Short</th>
          </tr>
        </thead>
        <tbody>
          {order.lines.map((l) =>
            l.parts.map((p, i) => (
              <tr key={`${l.line}-${p.code}`} title={p.detail}>
                <td>
                  <div className="line-code">
                    {l.kitset ? `${l.code} (kitset): ${p.code}` : p.code}
                  </div>
                  <div className="muted small">{p.why}</div>
                </td>
                <td className="num">{n(p.qty)}</td>
                <td className="num">{n(p.fromStock + p.fromConversion)}</td>
                <td className="num">{p.short > 1e-9 ? <span className="bad">{n(p.short)}</span> : ''}</td>
              </tr>
            )),
          )}
        </tbody>
      </table>
    </>
  );
}

function Details({ row, today, stock, onClose }: { row: FollowUpRow; today: string; stock: Stock; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const isQuote = row.kind === 'quote';
  const summary: [string, string][] = [
    ['Customer', row.customer],
    [isQuote ? 'Quote date' : 'Entered', showDate(row.entered)],
    ...(isQuote
      ? ([['Age', row.entered ? `${daysBetween(row.entered, today)} days` : '']] as [string, string][])
      : ([['Required', showDate(row.required) || 'Not set']] as [string, string][])),
  ];

  return (
    <div className="overlay" onClick={onClose}>
      <aside className="drawer" role="dialog" aria-label={`Details for ${row.number}`} onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div>
            <div className="muted small">{isQuote ? 'Quote' : `${TAB_LABEL[row.kind]} order`}</div>
            <h2 style={{ margin: 0 }}>{row.number}</h2>
          </div>
          <button className="secondary" onClick={onClose} aria-label="Close">
            Close
          </button>
        </div>
        {row.description && <p>{row.description}</p>}
        {!isQuote && (
          <section className="instructions">
            <h3>Job Instructions</h3>
            {row.instructions ? <p className="instructions-text">{row.instructions}</p> : <p className="muted small">No job instructions in Ostendo for this order.</p>}
          </section>
        )}
        {!isQuote && <StockBox number={row.number} stock={stock} />}
        <dl>
          {[...summary, ...row.details].filter(([, v]) => v).map(([k, v]) => (
            <div key={k} className="dl-row">
              <dt>{k}</dt>
              <dd>
                {k === 'Email' ? (
                  <a href={`mailto:${v}`}>{v}</a>
                ) : k === 'Phone' || k === 'Mobile' ? (
                  <a href={`tel:${v.replace(/\s/g, '')}`}>{v}</a>
                ) : (
                  v
                )}
              </dd>
            </div>
          ))}
        </dl>
        <OrderLines order={row.number} isQuote={isQuote} />
      </aside>
    </div>
  );
}

type Line = { line: number; code: string; description: string; qty: number | null; unit: string; remaining: number | null };

/** Items on the order. Fetched from Ostendo only when this order is opened. */
function OrderLines({ order, isQuote }: { order: string; isQuote: boolean }) {
  const [state, setState] = useState<{ lines?: Line[]; error?: string }>({});
  useEffect(() => {
    let live = true;
    setState({});
    fetch(`/api/order-lines?order=${encodeURIComponent(order)}`, { cache: 'no-store' })
      .then((r) => r.json())
      .then((j) => live && setState(j.lines ? { lines: j.lines } : { error: j.error ?? 'Could not load the items' }))
      .catch(() => live && setState({ error: 'Could not load the items' }));
    return () => {
      live = false;
    };
  }, [order]);

  const qty = (n: number | null) => (n === null ? '' : n.toLocaleString('en-AU', { maximumFractionDigits: 3 }));
  const showRemaining = !isQuote && (state.lines ?? []).some((l) => l.remaining !== null && l.remaining !== l.qty);

  return (
    <section className="lines">
      <h3>Items {isQuote ? 'quoted' : 'on this order'}</h3>
      {!state.lines && !state.error && <p className="muted small">Loading items from Ostendo...</p>}
      {state.error && <p className="bad small">{state.error}</p>}
      {state.lines && state.lines.length === 0 && <p className="muted small">No items found for this {isQuote ? 'quote' : 'order'}.</p>}
      {state.lines && state.lines.length > 0 && (
        <table className="lines-table">
          <thead>
            <tr>
              <th>Item</th>
              <th className="num">Qty</th>
              {showRemaining && <th className="num">To supply</th>}
            </tr>
          </thead>
          <tbody>
            {state.lines.map((l) => (
              <tr key={l.line}>
                <td>
                  <div className="line-code">{l.code}</div>
                  {l.description && l.description !== l.code && <div className="muted small">{l.description}</div>}
                </td>
                <td className="num">
                  {qty(l.qty)} {l.qty !== null && l.unit}
                </td>
                {showRemaining && <td className="num">{qty(l.remaining)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** Monday of the week containing a yyyy-mm-dd date. */
function mondayOf(iso: string): string {
  const wd = new Date(iso + 'T00:00:00Z').getUTCDay();
  return addDays(iso, wd === 0 ? -6 : 1 - wd);
}

/** Choose which of a customer's orders go in the spreadsheet before downloading it. */
function PickOrders({
  customer,
  salesperson,
  rows,
  today,
  kinds,
  stock,
  onClose,
}: {
  customer: string;
  salesperson: string;
  rows: FollowUpRow[];
  today: string;
  kinds: 'open' | 'inprogress' | 'all';
  stock: Stock;
  onClose: () => void;
}) {
  const all = !customer;
  const sorted = useMemo(
    () => [...rows].sort((a, b) => (all ? a.customer.localeCompare(b.customer) : 0) || (a.required ?? '9999').localeCompare(b.required ?? '9999')),
    [rows, all],
  );
  // Orders held up by our own stock start unticked: we should not ask those customers for dates.
  // With no up-to-date stock check, nothing starts ticked, so a held order is never sent by mistake.
  const ready = (r: FollowUpRow) => {
    const { key, order } = stock.of(r.number);
    return readyForCustomer(key, order);
  };
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(rows.filter(ready).map((r) => r.id)));
  const heldBack = rows.filter((r) => !ready(r)).length;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // "Next week" starts next Monday. Weekend dates count with the week before, as on the calendar.
  const nextMonday = addDays(mondayOf(today), 7);
  const weeks = (n: number) => {
    const end = addDays(nextMonday, 7 * n - 1);
    setChosen(new Set(sorted.filter((r) => r.required && r.required >= nextMonday && r.required <= end && ready(r)).map((r) => r.id)));
  };
  const range = (n: number) => `${showDate(nextMonday).slice(0, 5)} to ${showDate(addDays(nextMonday, 7 * n - 3)).slice(0, 5)}`;
  const toggle = (id: string) =>
    setChosen((c) => {
      const next = new Set(c);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const ids = sorted.filter((r) => chosen.has(r.id)).map((r) => r.id);
  // Everything ticked: send no list, so the link stays short even for the full list.
  const everything = ids.length === sorted.length;
  const href = `/api/export?status=${kinds}${customer ? `&customer=${encodeURIComponent(customer)}` : ''}${salesperson ? `&salesperson=${encodeURIComponent(salesperson)}` : ''}${everything ? '' : `&orders=${ids.map(encodeURIComponent).join(',')}`}`;

  return (
    <div className="overlay center" onClick={onClose}>
      <div className="dialog" role="dialog" aria-label="Choose orders for the spreadsheet" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div>
            <div className="muted small">{kinds === 'open' ? 'Open orders' : kinds === 'inprogress' ? 'In-progress orders' : 'Open and in-progress orders'} spreadsheet</div>
            <h2 style={{ margin: 0 }}>{customer || (salesperson ? `${salesperson}: all their customers` : 'All customers')}</h2>
          </div>
          <button className="secondary" onClick={onClose}>
            Cancel
          </button>
        </div>
        {!stock.fresh ? (
          <div className="stock-line warn pick-note">
            <span>
              <strong>Stock has not been checked recently</strong>, so no orders are ticked. Check stock first, or tick orders yourself if you are sure.
            </span>
            <button className="secondary small-btn" onClick={stock.check} disabled={stock.checking}>
              {stock.checking ? 'Checking stock…' : 'Check stock now'}
            </button>
          </div>
        ) : heldBack > 0 ? (
          <div className="stock-line pick-note">
            {heldBack} {heldBack === 1 ? 'order is' : 'orders are'} unticked because we are waiting on our own stock. Tick {heldBack === 1 ? 'it' : 'them'} if you still want to ask the customer.
          </div>
        ) : null}
        <div className="pick-quick">
          <span className="muted small">Tick:</span>
          <button className="secondary small-btn" onClick={() => weeks(1)} title={range(1)}>
            Next week ({range(1)})
          </button>
          <button className="secondary small-btn" onClick={() => weeks(2)} title={range(2)}>
            Next 2 weeks
          </button>
          <button className="secondary small-btn" onClick={() => weeks(3)} title={range(3)}>
            Next 3 weeks
          </button>
          <button className="secondary small-btn" onClick={() => setChosen(new Set(sorted.map((r) => r.id)))}>
            All
          </button>
          <button className="secondary small-btn" onClick={() => setChosen(new Set())}>
            None
          </button>
        </div>
        <div className="pick-list">
          <table className={all ? 'pick-table all' : 'pick-table'}>
            <thead>
              <tr>
                <th className="c-tick" />
                <th>Order</th>
                {all && <th>Customer</th>}
                <th>Purchase order</th>
                <th>Description</th>
                <th>Status</th>
                <th>Required</th>
                <th>Stock</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((r) => {
                const colour = r.kind === 'inprogress' ? inProgressColour(r.required, today) : null;
                const st = stock.of(r.number);
                return (
                  <tr key={r.id} className={chosen.has(r.id) ? 'picked' : ''} onClick={() => toggle(r.id)}>
                    <td>
                      <input type="checkbox" checked={chosen.has(r.id)} onChange={() => toggle(r.id)} onClick={(e) => e.stopPropagation()} aria-label={`Include ${r.number}`} />
                    </td>
                    <td>{r.number}</td>
                    {all && <td className="cust">{r.customer}</td>}
                    <td>{r.po}</td>
                    <td className="wrap">{r.description}</td>
                    <td>
                      {TAB_LABEL[r.kind]}
                      {partDelivered(r) && <div><span className="pill blue">Part delivered</span></div>}
                    </td>
                    <td>{r.required ? <span className={colour ? `pill ${colour}` : ''}>{showDate(r.required)}</span> : <span className="muted">Not set</span>}</td>
                    <td>
                      <StockPill k={st.key} />
                      {st.order && st.key !== 'FULLY COVERED' && (
                        <div className="muted small stock-reason" title={st.order.reason}>
                          {st.order.reason}
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="pick-foot">
          <span className="muted small">
            {ids.length} of {sorted.length} orders ticked
          </span>
          <a className={ids.length ? 'button-link' : 'button-link disabled'} href={ids.length ? href : undefined} aria-disabled={!ids.length} onClick={() => ids.length && setTimeout(onClose, 300)}>
            Download spreadsheet
          </a>
        </div>
      </div>
    </div>
  );
}

function Empty({ cols }: { cols: number }) {
  return (
    <tr>
      <td colSpan={cols} className="muted">
        Nothing to show.
      </td>
    </tr>
  );
}
