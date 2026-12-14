import { NextRequest, NextResponse } from 'next/server'
import { getDividends, getUniverseCalendar } from '@/lib/dividends'
import { readRateLimit } from '@/lib/server/api-guard'

export const dynamic = 'force-dynamic'

// Dividend calendar endpoints:
//   GET /api/dividends?symbolId=moex:SBER  — one symbol's payout feed
//     (history + declared future events) for the chart markers / header chip
//   GET /api/dividends?scope=universe      — whole frozen-universe calendar
//     (41 tickers, next + last payout per symbol) for the Дивы tab
//
// Source chain lives in lib/dividends.ts: T-Bank GetDividends (primary) →
// MOEX ISS dividends.json (reserve) → committed seed snapshot (degraded).
// Read-only, no DB writes, in-memory cache 12h per symbol.
export async function GET(req: NextRequest) {
  const limited = readRateLimit(req)
  if (limited) return limited
  const sp = req.nextUrl.searchParams
  if (sp.get('scope') === 'universe') {
    try {
      const cal = await getUniverseCalendar()
      return NextResponse.json(cal)
    } catch (err) {
      console.error('[dividends] universe scope failed:', err)
      return NextResponse.json({ updatedAt: Date.now(), items: [] }, { status: 200 })
    }
  }
  const symbolId = (sp.get('symbolId') ?? '').trim()
  if (!symbolId) {
    return NextResponse.json(
      { error: 'Укажите symbolId=moex:TICKER или scope=universe' },
      { status: 400 },
    )
  }
  try {
    const feed = await getDividends(symbolId)
    return NextResponse.json(feed)
  } catch (err) {
    // honest degradation message (consilium 3-b #3): the client shows it as-is
    console.error(`[dividends] ${symbolId} failed:`, err)
    return NextResponse.json(
      {
        error:
          'Дивиденды недоступны: провайдеры не ответили и снимок для этой бумаги отсутствует. Повторите позже.',
      },
      { status: 503 },
    )
  }
}
