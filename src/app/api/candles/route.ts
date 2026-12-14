import { NextRequest, NextResponse } from 'next/server'
import { getCandles } from '@/lib/data'
import { findSymbol, defaultIntervalFor } from '@/lib/universes'
import { isMoexInterval } from '@/lib/market'
import { parseLimit, readRateLimit } from '@/lib/server/api-guard'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const limited = readRateLimit(req)
  if (limited) return limited
  try {
    const symbolId = req.nextUrl.searchParams.get('symbolId') ?? ''
    const sym = findSymbol(symbolId)
    if (!sym) return NextResponse.json({ error: `Unknown symbol ${symbolId}` }, { status: 400 })
    const interval =
      req.nextUrl.searchParams.get('interval') ?? defaultIntervalFor(sym.universe)
    // strict validation (audit #11): an unknown interval used to slip into
    // getCandles as a synthetic/derived series and get cached under a bogus
    // interval key — reject it instead
    if (!isMoexInterval(interval)) {
      return NextResponse.json(
        { error: `Unsupported interval "${interval}" (allowed: 1D, 1h, 10m)` },
        { status: 400 },
      )
    }
    // unified ?limit parsing (consilium 3-b #4): absent/blank/non-numeric →
    // default 500, clamped to [1, 2000] (consilium 2-a #5 kept). 2000 is the
    // effective cap anyway: getCandles clamps reqLimit to [120, 2000]
    // internally (data.ts), so the observable range is unchanged.
    const limit = parseLimit(req.nextUrl.searchParams.get('limit'), 500, 2000)
    const set = await getCandles(symbolId, interval, limit)
    // parity with analysis/scan policy (audit F2): the raw feed must not serve
    // the synthetic offline generator as if it were market data — a client
    // that ignores the `source` field would draw fictional levels
    if (set.source.includes('synthetic')) {
      return NextResponse.json(
        { error: 'Нет реальных рыночных данных: провайдеры недоступны и кеш пуст. Синтетические свечи отключены.' },
        { status: 503 },
      )
    }
    return NextResponse.json({
      symbolId,
      interval,
      source: set.source,
      live: set.live,
      error: set.error,
      bars: set.bars,
    })
  } catch (e) {
    console.error('[candles]', e)
    return NextResponse.json({ error: 'Внутренняя ошибка сервера' }, { status: 502 })
  }
}
