import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { findSymbol } from '@/lib/universes'
import { isMoexInterval } from '@/lib/market'
import { parseLimit, readRateLimit } from '@/lib/server/api-guard'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const limited = readRateLimit(req)
  if (limited) return limited
  try {
    const symbolIdParam = req.nextUrl.searchParams.get('symbolId')
    // пустая строка symbolId (например «?symbolId=&interval=1D») раньше молча
    // расширяла выборку на всю вселенную — явный 400, как в candles (аудит 2-c)
    if (symbolIdParam === '') {
      return NextResponse.json({ error: 'Empty symbolId' }, { status: 400 })
    }
    const symbolId = symbolIdParam
    // validation (audit F7): a bogus interval used to return 200 {events:[]}
    // from a table scan, and a bogus symbolId hit a full table scan too
    if (symbolId && !findSymbol(symbolId)) {
      return NextResponse.json({ error: `Unknown symbol ${symbolId}` }, { status: 400 })
    }
    const interval = req.nextUrl.searchParams.get('interval') ?? '1D'
    if (!isMoexInterval(interval)) {
      return NextResponse.json(
        { error: `Unsupported interval "${interval}" (allowed: 1D, 1h, 10m)` },
        { status: 400 },
      )
    }
    // unified ?limit parsing (consilium 3-b #4): absent/blank/non-numeric
    // still fall back to the default 60 (consilium 2-a #4 kept — Number(null)
    // can no longer sneak 0 through), clamped to [1, 400] — 400 covers the
    // chart's persistent EngineEvent history feed
    const limit = parseLimit(req.nextUrl.searchParams.get('limit'), 60, 400)
    const where = symbolId ? { symbolId, interval } : { interval }
    // fetch the WHOLE accumulated set (the writer caps it at 500 per
    // symbol+interval) BEFORE deduping: dedupe over a bare `take: limit`
    // window was unstable — newly upserted duplicate-id rows shifted the
    // barTime window and silently rotated which events the caller saw
    const rows = await db.engineEvent.findMany({
      where,
      orderBy: [{ barTime: 'desc' }, { createdAt: 'desc' }],
      take: 500,
    })
    // dedupe by (symbolId, barTime, type) keeping the NEWEST row: the
    // accumulating history can hold the same bar+type twice after a params
    // change re-detected it with a different level price (deterministic ids
    // differ, the event is the same) — the chart must not ghost double flags
    const seen = new Set<string>()
    const events: unknown[] = []
    for (const r of rows) {
      if (events.length >= limit) break
      const key = `${r.symbolId}|${r.barTime}|${r.type}`
      if (seen.has(key)) continue
      seen.add(key)
      events.push({
        symbolId: r.symbolId,
        time: r.barTime * 1000,
        type: r.type,
        side: r.side,
        price: r.price,
        levelPrice: r.levelPrice,
        score: r.score,
        detail: r.detail,
      })
    }
    return NextResponse.json({ events })
  } catch (e) {
    console.error('[events]', e)
    return NextResponse.json({ error: 'Внутренняя ошибка сервера' }, { status: 500 })
  }
}
