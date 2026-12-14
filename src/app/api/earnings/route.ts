// Даты публикации отчётов эмитента (earnings) по тикеру TQBR — T-Bank Invest
// API InstrumentsService/GetAssetReports. ЕДИНСТВЕННЫЙ источник: у Финама
// аналога нет. Окно: от 1 года назад до 1 года вперёд (прошедшие отчёты —
// для истории графика, объявленные — для будущих маркеров). Кеш 12ч на тикер
// на стороне lib/tinkoff.ts; при недоступности Т-Банка честный 502.
//
// GET /api/earnings?secid=SBER →
//   { ticker, events: [{ dateISO, periodYear, periodNum, periodType }], source, fetchedAt }

import { NextRequest, NextResponse } from 'next/server'
import { readRateLimit } from '@/lib/server/api-guard'
import { findSymbol } from '@/lib/universes'
import { fetchTinkoffEarnings } from '@/lib/tinkoff'

export const dynamic = 'force-dynamic'

const DAY_MS = 86_400_000

function isoOf(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * DAY_MS).toISOString()
}

export async function GET(req: NextRequest) {
  const limited = readRateLimit(req)
  if (limited) return limited
  const secid = (req.nextUrl.searchParams.get('secid') ?? '').trim().toUpperCase()
  if (!secid) {
    return NextResponse.json({ error: 'Не задан тикер (?secid=SBER)' }, { status: 400 })
  }
  if (!findSymbol(`moex:${secid}`)) {
    return NextResponse.json({ error: `Неизвестный тикер: ${secid}` }, { status: 400 })
  }
  try {
    // окно ±1 год: прошедшие отчёты ложатся на бары истории, объявленные —
    // в будущую полосу графика (та же семантика, что у дивидендных маркеров)
    const events = await fetchTinkoffEarnings(secid, isoOf(-370), isoOf(370))
    return NextResponse.json({
      ticker: secid,
      events,
      source: 't-bank' as const,
      fetchedAt: Date.now(),
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[earnings]', secid, msg)
    return NextResponse.json(
      {
        ticker: secid,
        events: [],
        source: 'none' as const,
        error: `Отчёты эмитента недоступны (Т-Банк): ${msg.slice(0, 200)}`,
        fetchedAt: Date.now(),
      },
      { status: 502 },
    )
  }
}
