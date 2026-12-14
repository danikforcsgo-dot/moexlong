// Корпоративные события по инструменту — Finam Trade API CorporateActions:
//   splits  — история сплитов/конвертаций (past; future — объявленные)
//   bonds   — календарь облигаций: купоны, амортизация, оферы
//   options — цепочка опционов на базовый актив (strike/call/put/expiry)
// Внутри вселенной (41 акция TQBR) сплиты редки, облигационные события у
// акций пустые, опционная цепочка есть у крупных имён (SBER/GAZP/...).
// Каждая секция — отдельный allSettled: сбой одной не топит остальные.

import { NextRequest, NextResponse } from 'next/server'
import { readRateLimit } from '@/lib/server/api-guard'
import { findSymbol } from '@/lib/universes'
import { fetchFinamBondEvents, fetchFinamOptions, fetchFinamSplits } from '@/lib/finam'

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
  const [splitsRes, bondsPastRes, bondsFutureRes, optionsRes] = await Promise.allSettled([
    fetchFinamSplits(secid),
    fetchFinamBondEvents(secid, 'past'),
    fetchFinamBondEvents(secid, 'future'),
    fetchFinamOptions(secid),
  ])
  const val = <T>(r: PromiseSettledResult<T>): T | null => (r.status === 'fulfilled' ? r.value : null)
  const err = <T>(r: PromiseSettledResult<T>): string | null => (r.status === 'rejected' ? String(r.reason).slice(0, 200) : null)
  const splits = val(splitsRes)
  const bondsPast = val(bondsPastRes)
  const bondsFuture = val(bondsFutureRes)
  const options = val(optionsRes)
  if (!splits && !bondsPast && !bondsFuture && !options) {
    return NextResponse.json({ error: `Корпоративные события недоступны (Финам): ${err(splitsRes) ?? 'нет ответа'}` }, { status: 502 })
  }
  return NextResponse.json({
    secid,
    ts: Date.now(),
    splits,
    bonds: { past: bondsPast, future: bondsFuture },
    options,
    errors: {
      splits: err(splitsRes),
      bonds: err(bondsPastRes) ?? err(bondsFutureRes),
      options: err(optionsRes),
    },
  })
}
