import { NextRequest, NextResponse } from 'next/server'
import { fetchMoexQuotes, fetchMoexQuoteSingle } from '@/lib/market'
import { deriveQuoteFromCandles } from '@/lib/data'
import { findSymbol } from '@/lib/universes'
import { readRateLimit } from '@/lib/server/api-guard'

export const dynamic = 'force-dynamic'

// Live TQBR quotes with a full graceful-degradation chain:
//   1. Finam Trade API (PRIMARY) — per-symbol quotes for the whole universe
//      (server-cached 5s, concurrency pool inside lib/finam.ts)
//   2. T-Bank Invest API (reserve) — batch GetLastPrices
//   3. stale-while-error: last snapshot from memory / DB (survives restarts)
//   4. light single-security Finam call for ?secid= polling when the board
//      probe is paused but the per-ticker endpoint answers
//   5. derived quote: last price recomputed from cached REAL candles
//      (header keeps showing a price during full outages)
// 502 only when every layer fails (then the client keeps its last quote).
export async function GET(req: NextRequest) {
  // rate-limit (аудит): тяжёлая агрегация борда — runaway-скрипт не должен
  // гонять её без ограничений
  const limited = readRateLimit(req)
  if (limited) return limited
  const secidRaw = req.nextUrl.searchParams.get('secid')
  // нормализуем один раз и валидируем по вселенной ДО любых веток (фолбэк
  // раньше принимал произвольную строку в Finam/singleCache/derived-свечи)
  const secid = secidRaw != null ? secidRaw.trim().toUpperCase() : ''
  if (secid && !findSymbol(`moex:${secid}`)) {
    return NextResponse.json({ error: `Unknown symbol ${secid}` }, { status: 400 })
  }
  try {
    const { map, stale, ageMs, error, source } = await fetchMoexQuotes()
    const base = { ts: Date.now(), stale, ageMs, ...(source ? { source } : {}), ...(error ? { error } : {}) }
    if (secid) {
      const q = map.get(secid) ?? null
      return NextResponse.json({ ...base, quote: q && (q.last != null || q.prev != null) ? q : null })
    }
    const quotes = [...map.values()].filter((q) => q.last != null || q.prev != null)
    return NextResponse.json({ ...base, quotes })
  } catch (boardErr) {
    // board + snapshots unavailable → light single-security Finam call
    // (detail to server log only — no internal messages to the client,
    // consilium 3-b #3)
    console.error('[quotes]', boardErr)
    if (secid) {
      try {
        const q = await fetchMoexQuoteSingle(secid)
        if (q && (q.last != null || q.prev != null)) {
          return NextResponse.json({ ts: Date.now(), stale: false, ageMs: 0, quote: q })
        }
      } catch {
        // fall through to the derived layer below
      }
      // final real-data layer: recompute from cached REAL candles in SQLite
      const derived = await deriveQuoteFromCandles(`moex:${secid}`).catch(() => null)
      if (derived && derived.last != null) {
        return NextResponse.json({ ts: Date.now(), stale: true, ageMs: null, source: 'candles-derived', quote: derived })
      }
    }
    return NextResponse.json(
      {
        ts: Date.now(),
        quotes: [],
        quote: null,
        stale: true,
        ageMs: null,
        // честное сообщение деградации вместо «Внутренняя ошибка сервера» —
        // составляется в lib/market.ts с точной причиной по каждому провайдеру
        // (ключ не настроен / отклонён / сеть недоступна); наружу передаём его,
        // если это именно наше сообщение (префикс-маркер), иначе — безопасный
        // общий текст; hosts/stacks/token никогда не покидают сервер
        error:
          boardErr instanceof Error && boardErr.message.startsWith('Котировки недоступны')
            ? boardErr.message
            : 'Котировки недоступны: провайдеры (Финам, Т-Банк) не отвечают, кеш пуст',
      },
      { status: 502 },
    )
  }
}
