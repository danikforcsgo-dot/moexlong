// Лента последних сделок по инструменту TQBR — Finam Trade API
// /instruments/{symbol}/trades/latest с направлением каждой сделки
// (SIDE_BUY/SIDE_SELL). Порядок ответа Финама — от свежих к старым; UI
// рисует сверху новые. Вне сессии Финам отдаёт последний срез сделок
// (is_data_snapshot) — это честные данные последней сессии, помечаем их.

import { NextRequest, NextResponse } from 'next/server'
import { parseLimit, readRateLimit } from '@/lib/server/api-guard'
import { findSymbol } from '@/lib/universes'
import { fetchFinamTrades } from '@/lib/finam'

export const dynamic = 'force-dynamic'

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
  const limit = parseLimit(req.nextUrl.searchParams.get('limit'), 40, 100)
  try {
    const res = await fetchFinamTrades(secid, limit)
    const buyVol = res.trades.filter((t) => t.side === 'BUY').reduce((s, t) => s + t.size, 0)
    const sellVol = res.trades.filter((t) => t.side === 'SELL').reduce((s, t) => s + t.size, 0)
    return NextResponse.json({
      secid,
      symbol: res.symbol,
      ts: res.fetchedAt,
      trades: res.trades,
      snapshot: res.snapshot,
      buyVol,
      sellVol,
      note: res.snapshot ? 'Рынок закрыт — показан срез последних сделок прошедшей сессии' : null,
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[trades]', msg)
    return NextResponse.json(
      { error: `Лента сделок недоступна (Финам): ${msg.slice(0, 200)}` },
      { status: 502 },
    )
  }
}
