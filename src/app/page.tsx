import { getFollowUpData } from '@/lib/followup';
import { OstendoError } from '@/lib/ostendo';
import { todayMelbourne } from '@/lib/rules';
import { getStockView, stockConfigured, type StockCheckStatus } from '@/lib/stockSync';
import type { StockView } from '@/lib/stockView';
import FollowUpView from './FollowUpView';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export default async function Home() {
  try {
    const data = await getFollowUpData();
    // The stock result is read from Firebase (no Ostendo read). If it can't be read, the lists still work
    // and every order shows stock as unknown.
    let stock: { view: StockView | null; status: StockCheckStatus | null; problem: string | null } = { view: null, status: null, problem: null };
    if (!stockConfigured()) stock.problem = 'Stock checking needs Firebase, which is not set up.';
    else
      try {
        stock = { ...(await getStockView()), problem: null };
      } catch {
        stock.problem = 'Could not read the last stock check from Firebase.';
      }
    return <FollowUpView data={data} today={todayMelbourne()} stock={stock} />;
  } catch (e) {
    const msg = e instanceof OstendoError ? e.message : 'Something went wrong reading Ostendo.';
    return (
      <main>
        <h1>Weekly Follow-Up</h1>
        <div className="card">
          <p className="bad"><strong>Couldn&apos;t load the lists from Ostendo.</strong></p>
          <p>{msg}</p>
          <p className="muted">If it says the connection failed or timed out, try again in a few minutes.</p>
        </div>
      </main>
    );
  }
}
