// Stock check API. GET: the last stock result and check status (from Firebase, no Ostendo read).
// POST: run a new read-only stock check now (reads Ostendo with GET /tabledata only; never writes to Ostendo).
import { NextResponse } from 'next/server';
import { friendlyError } from '@/lib/notesStore';
import { getStockView, runStockCheck, stockConfigured } from '@/lib/stockSync';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
// Reading the 13 tables takes about two minutes.
export const maxDuration = 300;

const headers = { 'Cache-Control': 'no-store' };

export async function GET() {
  if (!stockConfigured()) return NextResponse.json({ configured: false, view: null, status: null }, { headers });
  try {
    return NextResponse.json({ configured: true, ...(await getStockView()) }, { headers });
  } catch (e) {
    return NextResponse.json({ configured: true, error: friendlyError(e) }, { status: 502, headers });
  }
}

export async function POST() {
  const r = await runStockCheck();
  return NextResponse.json(r, { status: r.ok ? 200 : r.busy ? 409 : 502, headers });
}
