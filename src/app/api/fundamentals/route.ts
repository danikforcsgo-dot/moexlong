// Фундаментальные показатели по тикеру TQBR — T-Bank Invest API
// InstrumentsService/GetAssetFundamentals (PE/ROE/beta/freeFloat/капитализация).
// Первичного источника фундаментала у Финама нет (bars API — только OHLCV), так
// что Т-Банк здесь ЕДИНСТВЕННЫЙ живой слой: при его недоступности честный 502
// с причиной, никакой синтетики.
//
// GET /api/fundamentals?secid=SBER →
//   { ticker, fundamentals: {...} | null, source: 't-bank' | 'none', error?, fetchedAt }
// fundamentals=null — легитимный ответ «Т-Банк не заполнил эту бумагу» (source
// остаётся 't-bank'); error — сетевой/auth-сбой провайдера.

import { NextRequest, NextResponse } from 'next/server'
import { readRateLimit } from '@/lib/server/api-guard'
import { findSymbol } from '@/lib/universes'
import { fetchTinkoffFundamentals } from '@/lib/tinkoff'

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
  try {
    const fundamentals = await fetchTinkoffFundamentals(secid)
    return NextResponse.json({
      ticker: secid,
      fundamentals,
      source: 't-bank' as const,
      fetchedAt: Date.now(),
    })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[fundamentals]', secid, msg)
    return NextResponse.json(
      {
        ticker: secid,
        fundamentals: null,
        source: 'none' as const,
        error: `Фундаментал недоступен (Т-Банк): ${msg.slice(0, 200)}`,
        fetchedAt: Date.now(),
      },
      { status: 502 },
    )
  }
}
