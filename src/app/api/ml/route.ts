import { NextRequest, NextResponse } from 'next/server'
import { mutatingGuardWithLimit, readJsonBody } from '@/lib/server/api-guard'
import { findSymbol } from '@/lib/universes'
import { runMlPipeline } from '@/lib/ml/pipeline'
import { ensureStrategyModel } from '@/lib/ml/strategy'

export const dynamic = 'force-dynamic'

// POST /api/ml { symbolId: "moex:SBER" } — снимок машинного обучения
// «Vol.SML наш лад» для символа (ТФ 1D): прогнозы brain на 5 свечей, доли
// покупателей/продавцов, CVD, волны, статус split-моделей и стратегическая
// win-prob модель. Обучение персистентно (MlState) и инкрементально —
// повторные вызовы дёшевы.
// POST, а не GET (аудит, приоритет 3): маршрут мутирует состояние обучения —
// mutating-гвард + rate-limit как у остальных мутирующих роутов.
export async function POST(req: NextRequest) {
  const guarded = mutatingGuardWithLimit(req, 'ml', 30)
  if (guarded) return guarded
  try {
    const parsed = await readJsonBody(req)
    if (!parsed.ok) {
      return NextResponse.json({ error: 'Некорректный JSON: ожидался объект' }, { status: 400 })
    }
    const body = parsed.body as { symbolId?: unknown }
    const symbolId = typeof body.symbolId === 'string' ? body.symbolId.trim() : ''
    const sym = findSymbol(symbolId)
    if (!sym) {
      return NextResponse.json({ error: 'Символ не найден' }, { status: 404 })
    }
    const snap = await runMlPipeline(symbolId)
    let strategy: Awaited<ReturnType<typeof ensureStrategyModel>>['out'] | null = null
    let symbolProb: number | null = null
    let symbolAbstain = false // «нет аналога»: модель отказалась оценивать свежий сигнал
    try {
      const run = await ensureStrategyModel()
      strategy = run.out
      symbolProb = run.perSymbolProb.get(symbolId) ?? null
      symbolAbstain = run.perSymbolAbstain.get(symbolId) ?? false
    } catch (e) {
      console.error('[ml] strategy pass failed (основной снимок отдаётся)', e)
    }
    return NextResponse.json({
      ...snap,
      ticker: sym.ticker,
      strategy,
      symbolProb,
      symbolAbstain,
    })
  } catch (e) {
    console.error('[ml]', e)
    // synthetic-refused → честная деградация 503 (та же доктрина, что у
    // analysis): обучение ML по выдуманным барам отключено сознательно
    const refused = e instanceof Error && e.message.startsWith('synthetic-refused')
    return NextResponse.json(
      {
        error: refused
          ? 'Нет реальных рыночных данных: провайдеры недоступны и кеш пуст. Обучение ML по синтетическим свечам отключено.'
          : 'Внутренняя ошибка сервера',
      },
      { status: refused ? 503 : 500 },
    )
  }
}
