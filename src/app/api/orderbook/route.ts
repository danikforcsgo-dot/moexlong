// Стакан L2 по инструменту TQBR — цепочка Finam Trade API → T-Bank Invest API
// (директива 2026-12-13: Финам первичен, Т-Банк резерва; введено 2026-12-13
// «стакан-резерв: если Финам падает — T-Bank depth 50 как вторичная линия»).
// Т-Банк GetOrderBook отдаёт до 50 уровней на сторону, quantity в лотах —
// fetchTinkoffOrderbook пересчитывает в акции (та же конвенция, что у свечей).
//
// Ответ: раздельные списки asks (по возрастанию цены) и bids (по убыванию),
// лучший бид/аск, спред, provider='finam'|'t-bank'. Пустой стакан — НЕ ошибка
// (рынок закрыт или заявок нет): поле empty=true и понятное примечание для UI.
// Оба провайдера пали → честный 502 с ОБОИМИ причинами.

import { NextRequest, NextResponse } from 'next/server'
import { readRateLimit } from '@/lib/server/api-guard'
import { findSymbol } from '@/lib/universes'
import { fetchFinamOrderbook, FinamOrderbookRow } from '@/lib/finam'
import { fetchTinkoffOrderbook } from '@/lib/tinkoff'

export const dynamic = 'force-dynamic'

const TOP = 10

interface UnifiedRow {
  price: number
  sellSize: number
  buySize: number
}

function decompose(rows: UnifiedRow[]): {
  asks: UnifiedRow[]
  bids: UnifiedRow[]
} {
  const asks = rows.filter((r) => r.sellSize > 0).sort((a, b) => a.price - b.price)
  const bids = rows.filter((r) => r.buySize > 0).sort((a, b) => b.price - a.price)
  return { asks: asks.slice(0, TOP), bids: bids.slice(0, TOP) }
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

  // LAYER 1 — Финам (первичный)
  let finamError: string | null = null
  try {
    const ob = await fetchFinamOrderbook(secid)
    return orderbookResponse(secid, ob.symbol, ob.rows, 'finam', ob.fetchedAt, null, null)
  } catch (e) {
    finamError = e instanceof Error ? e.message : String(e)
    console.error('[orderbook finam]', secid, finamError)
  }

  // LAYER 2 — Т-Банк (резерв, depth 50)
  let tbError: string | null = null
  try {
    const ob = await fetchTinkoffOrderbook(secid, 50)
    return orderbookResponse(secid, ob.symbol, ob.rows, 't-bank', ob.fetchedAt, finamError, null)
  } catch (e) {
    tbError = e instanceof Error ? e.message : String(e)
    console.error('[orderbook t-bank]', secid, tbError)
  }

  return NextResponse.json(
    {
      error: `Стакан недоступен — упали оба провайдера. Финам: ${(finamError ?? '').slice(0, 160)}. Т-Банк: ${(tbError ?? '').slice(0, 160)}`,
    },
    { status: 502 },
  )
}

function orderbookResponse(
  secid: string,
  symbol: string,
  rows: FinamOrderbookRow[],
  provider: 'finam' | 't-bank',
  fetchedAt: number,
  reserveReason: string | null,
  note: string | null,
) {
  const { asks, bids } = decompose(rows)
  const bestAsk = asks[0]?.price ?? null
  const bestBid = bids[0]?.price ?? null
  const spread = bestAsk != null && bestBid != null ? bestAsk - bestBid : null
  const bidVol = bids.reduce((s, r) => s + r.buySize, 0)
  const askVol = asks.reduce((s, r) => s + r.sellSize, 0)
  const imbalance = bidVol + askVol > 0 ? (bidVol - askVol) / (bidVol + askVol) : null
  return NextResponse.json({
    secid,
    symbol,
    provider,
    ts: fetchedAt,
    asks,
    bids,
    bestBid,
    bestAsk,
    spread,
    bidVol,
    askVol,
    imbalance,
    empty: rows.length === 0,
    note:
      note ??
      // причина резерва ВАЖНЕЕ «пустого стакана»: без этого пользователь видел
      // «Стакан пуст: рынок закрыт» при том, что Финам упал с ошибкой (инцидент
      // 2026-12-14: ночью Finam orderbook отвечает 504 Deadline, фоллбэк
      // Т-Банк работал, но причина переключения пряталась)
      (reserveReason
        ? rows.length === 0
          ? `Резерв Т-Банк (Финам недоступен: ${reserveReason.slice(0, 120)}) · стакан пуст: рынок закрыт или заявок нет`
          : `Резерв Т-Банк (Финам недоступен: ${reserveReason.slice(0, 120)})`
        : rows.length === 0
          ? 'Стакан пуст: рынок закрыт, торговой сессии нет или заявок нет'
          : null),
  })
}
