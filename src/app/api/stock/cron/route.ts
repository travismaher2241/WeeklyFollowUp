// Scheduled stock check (vercel.json cron, weekday mornings). Only runs when called by Vercel Cron with the
// CRON_SECRET it sends as a Bearer token; without CRON_SECRET set in Vercel this route refuses every call.
import { NextRequest, NextResponse } from 'next/server';
import { runStockCheck } from '@/lib/stockSync';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 300;

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) return NextResponse.json({ error: 'Not allowed' }, { status: 401 });
  const r = await runStockCheck();
  return NextResponse.json({ ok: r.ok, problem: r.ok ? null : r.problem }, { status: r.ok ? 200 : 502 });
}
