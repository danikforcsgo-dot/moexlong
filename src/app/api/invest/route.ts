import { NextRequest, NextResponse } from 'next/server'
import { readRateLimit } from '@/lib/server/api-guard'
import { ensureStrategyModel } from '@/lib/ml/strategy'
import { buildInvestDataset } from '@/lib/invest/history'
import { simulatePortfolio } from '@/lib/invest/portfolio'
import type { InvestParams } from '@/lib/invest/portfolio'

export const dynamic = 'force-dynamic'

// GET /api/invest — инвест-система усреднения (партия Z).
//
// Long-only портфель на MEGA_UP-сигналах движка: вход по open следующего дня,
// ДОЛИВКИ при падении закрытия от средней входа на avgStepPct (до maxAdds),
// тейк-лимит от средней, БЕЗ стоп-лосса (философия инвестора-усреднителя),
// дивиденды на барах отсечки, комиссия с обеих сторон. Ответ содержит:
// бэктест (equity/просадка/помесячно/сделки/статистика), «портфель сейчас»
// (позиции), сигнал «где купить» (свежие MEGA_UP + P(win) ML) и сигнал
// «где усреднить» (позиции ниже порога усреднения).

function numParam(sp: URLSearchParams, name: string, def: number, min: number, max: number): number {
  const raw = sp.get(name)
  if (raw == null || raw.trim() === '') return def
  const v = Number(raw)
  if (!Number.isFinite(v)) return def
  return Math.min(max, Math.max(min, v))
}
function boolParam(sp: URLSearchParams, name: string, def: boolean): boolean {
  const raw = sp.get(name)
  if (raw == null || raw.trim() === '') return def
  return raw === '1' || raw === 'true'
}

export async function GET(req: NextRequest) {
  const limited = readRateLimit(req)
  if (limited) return limited
  try {
    const sp = req.nextUrl.searchParams
    const maxWeightPct = numParam(sp, 'maxw', 15, 5, 100)
    // транш не может превышать лимит веса одной бумаги — иначе входы никогда
    // не пройдут проверку веса (молчаливая ловушка параметров)
    const tranchePct = Math.min(numParam(sp, 'tranche', 5, 0.5, 25), maxWeightPct)
    const params: InvestParams = {
      capital: numParam(sp, 'capital', 1_000_000, 100_000, 100_000_000),
      tranchePct,
      maxPositions: Math.round(numParam(sp, 'maxpos', 8, 1, 41)),
      maxWeightPct,
      avgStepPct: numParam(sp, 'avgstep', 8, 1, 50),
      maxAdds: Math.round(numParam(sp, 'maxadds', 3, 0, 10)),
      tpPct: numParam(sp, 'tp', 15, 2, 100),
      timeStopBars: Math.round(numParam(sp, 'tstop', 0, 0, 500)),
      commBps: numParam(sp, 'comm', 5, 0, 100),
      divTaxPct: numParam(sp, 'divtax', 13, 0, 35),
      includeDividends: boolParam(sp, 'divs', true),
      filterBasket: boolParam(sp, 'fbasket', false),
      filterSymbol: boolParam(sp, 'fsym', false),
    }

    const dataset = await buildInvestDataset(params.includeDividends)
    let result = simulatePortfolio(dataset, params)

    // аннотация P(win) по ML-модели стратегии — ТОЛЬКО для свежих кандидатов
    // «где купить» (ключ symbolId|barTime сек; история не трогается — нет утечки)
    try {
      const run = await ensureStrategyModel()
      const probBySignal = new Map<string, number>()
      for (const sig of run.out.signals) {
        if (!sig.abstain && sig.prob != null && Number.isFinite(sig.prob)) {
          probBySignal.set(`${sig.symbolId}|${sig.barTime}`, sig.prob)
        }
      }
      if (result.entrySignals.length > 0) {
        result = {
          ...result,
          entrySignals: result.entrySignals.map((s) => ({
            ...s,
            probWin: probBySignal.get(`${s.symbolId}|${Math.floor(s.signalTime / 1000)}`) ?? null,
          })),
        }
      }
    } catch {
      // ML-модель недоступна — сигналы без вероятности (честный прочерк)
    }

    return NextResponse.json(result)
  } catch (e) {
    console.error('[invest]', e)
    return NextResponse.json({ error: 'Внутренняя ошибка сервера' }, { status: 500 })
  }
}
