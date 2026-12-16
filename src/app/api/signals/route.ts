import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { parseLimit, readRateLimit } from '@/lib/server/api-guard'
import { ensureStrategyModel } from '@/lib/ml/strategy'
import { getCandles, splitConfirmedBars } from '@/lib/data'
import { tradePlan, planOutcome } from '@/lib/flow-structure'

export const dynamic = 'force-dynamic'

// GET /api/signals?limit=50 — the auto-monitor signal feed (buyer Mega Spike
// events persisted by the background sweep in lib/signal-monitor.ts).
// Rows are ordered by the SIGNAL BAR time (newest events first) — the feed is
// "где появился mega spike", not "when did we notice it"; the client uses
// createdAt for its unseen/toast bookkeeping.
export async function GET(req: NextRequest) {
  const limited = readRateLimit(req)
  if (limited) return limited
  try {
    // unified ?limit parsing (consilium 3-b #4): absent/blank/non-numeric →
    // default 50, else clamped to [1, 200] (a blank ?limit= used to yield 1
    // via Number('')===0; the old manual clamp kept that bug)
    const limit = parseLimit(req.nextUrl.searchParams.get('limit'), 50, 200)

    // ---- P(win) annotation (улучшение цикла саморазвития) ----
    // Стратегическая ML-модель даёт вероятность УСПЕХА СИГНАЛА (тройной барьер:
    // тейк 1.5 ATR раньше стопа 1 ATR в пределах 5 баров) для КАЖДОГО сигнала
    // своей выборки. Аннотация точная, по совпадению symbolId|barTime (не
    // «свежая оценка тикера»): у строки ленты трёхдневной давности остаётся её
    // собственная вероятность, а не вероятность новейшего сигнала. FORMING-
    // строки остаются null — модель определена только на подтверждённых
    // MEGA_UP. Abstain-строки («нет аналога») тоже null — модель отказалась
    // оценивать сигнал, чип не рисуется (честный прочерк вместо цифры).
    // Отказоустойчиво: без модели лента работает, чип просто не рисуется.
    const probBySignal = new Map<string, number>()
    try {
      const run = await ensureStrategyModel()
      for (const sig of run.out.signals) {
        // prob=null = модель не валидна или отказалась (нет аналога) — нет и цифры
        if (!sig.abstain && sig.prob != null && Number.isFinite(sig.prob)) {
          probBySignal.set(`${sig.symbolId}|${sig.barTime}`, sig.prob)
        }
      }
    } catch {
      // модель недоступна — лента сигналов работает без вероятностей
    }

    const rows = await db.signalEvent.findMany({
      orderBy: { barTime: 'desc' },
      take: limit,
    })

    // ---- Партия H1: план сделки по тройному барьеру + статус исхода ----
    // Для подтверждённых MEGA_UP считаем TP (+1.5·ATR14 сигнального бара),
    // SL (−1.0·ATR) и Chandelier-стоп (максимум хаев со сигнала − 3·ATR) —
    // те же барьеры, что и в ML-метке (lib/ml/strategy.ts): карточка сигнала
    // показывает «судьбу сделки по правилам». planOutcome помечает исход:
    // первый подтверждённый бар после сигнала, коснувшийся барьера, закрывает
    // сделку (стоп/тейк) — закрытые строки клиент убирает из активной ленты.
    // Свежесть: строки старше 15 дневных баров план получают ТОЛЬКО когда
    // сделка уже разрешилась барьером — иначе старый сигнал с сработавшим
    // стопом навсегда висел бы в ленте как активный.
    // Свечи кэшируются провайдером — на ленте ≤200 строк это несколько
    // чтений кэша, пул ограничен 4 воркерами.
    type PlanWithStatus = NonNullable<ReturnType<typeof tradePlan>> & {
      status: 'open' | 'tp' | 'sl'
      exitBars: number | null
    }
    const planBySignal = new Map<string, PlanWithStatus>()
    const planSymbols = [...new Set(rows.filter((r) => r.type === 'MEGA_UP').map((r) => r.symbolId))]
    const planQueue = [...planSymbols]
    const planWorkers = Array.from({ length: Math.min(4, planQueue.length) }, async () => {
      for (;;) {
        const sid = planQueue.shift()
        if (!sid) break
        try {
          const cs = await getCandles(sid, '1D', 120)
          if (cs.source.includes('synthetic')) continue
          const { confirmed } = splitConfirmedBars(cs.bars, '1D')
          if (confirmed.length < 30) continue
          for (const r of rows) {
            if (r.symbolId !== sid || r.type !== 'MEGA_UP') continue
            const idx = confirmed.findIndex((b) => Math.floor(b.time / 1000) === r.barTime)
            if (idx < 0) continue
            const plan = tradePlan(confirmed, idx)
            if (!plan) continue
            const outcome = planOutcome(confirmed, idx, plan.tp, plan.sl)
            // старше 15 баров — план только для уже закрытых сделок (стоп/тейк):
            // без барьера старая строка остаётся без плана, как раньше
            if (confirmed.length - 1 - idx > 15 && outcome.status === 'open') continue
            planBySignal.set(`${r.symbolId}|${r.barTime}`, { ...plan, status: outcome.status, exitBars: outcome.exitBars })
          }
        } catch {
          // инструмент недоступен — строка остаётся без плана (честный прочерк)
        }
      }
    })
    await Promise.all(planWorkers)

    return NextResponse.json({
      signals: rows.map((r) => ({
        id: r.id,
        symbolId: r.symbolId,
        ticker: r.ticker,
        interval: r.interval,
        barTime: r.barTime,
        type: r.type,
        price: r.price,
        detail: r.detail,
        createdAt: Number(new Date(r.createdAt)),
        probWin: probBySignal.get(`${r.symbolId}|${r.barTime}`) ?? null,
        plan: r.type === 'MEGA_UP' ? planBySignal.get(`${r.symbolId}|${r.barTime}`) ?? null : null,
      })),
      serverNow: Date.now(),
    })
  } catch (e) {
    console.error('[signals]', e)
    return NextResponse.json({ error: 'Внутренняя ошибка сервера' }, { status: 500 })
  }
}
