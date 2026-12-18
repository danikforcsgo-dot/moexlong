// Партия Z: построение датасета инвест-системы (усреднение).
//
// Один проход по замороженной вселенной (41 бумага, только дневные
// ПОДТВЕРЖДЁННЫЕ бары из SQLite): движок прогоняется напрямую runEngine —
// БЕЗ engine-memo (41 полноразмерный результат в памяти = ~3 ГБ RSS и
// OOM-killer; урок партий Z/X: результаты должны быть сборщиком мусора
// собираемыми). Из результата движка берём ТОЛЬКО индексы баров MEGA_UP —
// уровни/профиль/маркеры симуляции не нужны.
//
// Дивиденды: getDividends (Финам → Т-Банк) → событие легально, когда его
// lastBuyDate совпал с реальным торговым днём бумаги (бар отсечки); unmatched
// события честно считаются в meta (divsTotal/divsMatched).
//
// Кеш: globalThis, TTL 10 минут, single-flight; ключ — hashParams движка +
// флаг дивидендов. Движковые параметры берутся из loadSettings() — бэктест
// считает СИГНАЛЫ ТЕРМИНАЛА, а не абстрактные.

import { db } from '@/lib/db'
import { splitConfirmedBars } from '@/lib/data'
import { runEngine } from '@/lib/engine'
import { fetchFinamSplits } from '@/lib/finam'
import { getDividends } from '@/lib/dividends'
import { loadSettings } from '@/lib/server/settings'
import { allSymbols } from '@/lib/universes'
import { hashParams } from '@/lib/params'
import type { InvestDataset, InvestDiv, InvestSeries } from '@/lib/invest/portfolio'
import { isoOfMs } from '@/lib/invest/portfolio'

const CACHE_MS = 10 * 60_000
const POOL = 4
const MIN_BARS = 60

/** Дивиденд не может превышать 60% цены акции отсечки — всё больше этого
 *  остаётся несовпадением единиц (сплит-номинал против бэкакjust-баров). */
const DIV_SANITY_RATIO = 0.6

export interface SplitRow {
  execDate: string
  factor: number // newRatio/oldRatio — во сколько раз новых акций больше
}

/** Сплиты бумаги (дедуп: Finam дублирует записи — Транснефть 1→100 двумя
 *  строками одной даты; двойное применение фактора занизило бы дивиденд
 *  в 100 раз). Фактор = newRatio/oldRatio. */
async function splitsOf(ticker: string): Promise<SplitRow[]> {
  try {
    const raw = await fetchFinamSplits(ticker)
    const seen = new Set<string>()
    const out: SplitRow[] = []
    for (const s of raw) {
      const key = `${s.execDate}|${s.oldRatio}|${s.newRatio}`
      if (seen.has(key)) continue
      seen.add(key)
      if (s.oldRatio > 0 && s.newRatio > 0 && s.oldRatio !== s.newRatio) {
        out.push({ execDate: s.execDate, factor: s.newRatio / s.oldRatio })
      }
    }
    return out
  } catch {
    return [] // календарь сплитов недоступен — события пройдут только sanity-кап
  }
}

/** Суммарный фактор сплитов ПОСЛЕ даты события: бары бэкакjustированы к
 *  СЕГОДНЯШНЕМУ номиналу, а дивиденд Финам отдаёт в номинале СВОЕГО дня
 *  (Транснефть-2023: 16 665 ₽ за старую акцию = 166.65 ₽ за новую).
 *  ВАЖНО: сам API нестабилен — в разных ответах приходят то сырые, то уже
 *  скорректированные суммы; поэтому фактор применяется НЕ вслепую, а со
 *  сверкой против доходности провайдера (см. sanitizeDividend). */
function splitFactorAfter(splits: SplitRow[], isoDate: string): number {
  let f = 1
  for (const s of splits) {
    if (s.execDate > isoDate) f *= s.factor
  }
  return f
}

/** (экспортировано для юнит-тестов scripts/test-invest-system.ts) */

/** Приводит ₽/акцию дивиденда к масштабу бэкакjust-баров. Три эшелона:
 *  1) делим на фактор сплитов после даты события (номинал старой акции);
 *  2) если доходность провайдера есть и расходится с ценой истории больше
 *     чем в 3 раза (в обе стороны — API может прийти уже скорректированным
 *     и тогда деление на фактор занизит сумму) — верим доходности против
 *     цены отсечки из БД;
 *  3) жёсткий кап: дивиденд > 60% цены отсечки не бывает — событие
 *     отвергается (счётчик в meta), позиция живёт без него. */
export function sanitizeDividend(
  value: number,
  closeAtEx: number,
  yieldPct: number | null,
  splits: SplitRow[],
  isoDate: string,
): { value: number; adjusted: boolean } | null {
  if (!(closeAtEx > 0) || !(value > 0)) return null
  const factor = splitFactorAfter(splits, isoDate)
  let adj = value / factor
  let adjusted = factor !== 1
  const ratio = adj / closeAtEx
  const y = yieldPct != null && yieldPct > 0 && yieldPct < 100 ? yieldPct / 100 : null
  if (y != null && (ratio < y / 3 || ratio > y * 3)) {
    adj = closeAtEx * y
    adjusted = true
  }
  if (!(adj > 0) || adj / closeAtEx > DIV_SANITY_RATIO) return null
  return { value: adj, adjusted }
}


interface InvestCache {
  at: number
  key: string
  dataset: InvestDataset
}
interface InvestGlobal {
  investCache?: InvestCache | null
  investFlight?: Map<string, Promise<InvestDataset>>
}
const g = globalThis as unknown as InvestGlobal
g.investFlight ??= new Map()

/** lastBuyDate 'YYYY-MM-DD' → unix ms 00:00 MSK того дня (формат bar.time). */
function mskMidnightMs(iso: string): number {
  const ms = Date.parse(`${iso}T00:00:00+03:00`)
  return Number.isFinite(ms) ? ms : NaN
}

export async function buildInvestDataset(includeDividends = true): Promise<InvestDataset> {
  const settings = await loadSettings()
  const paramsHash = hashParams(settings.engine)
  const key = paramsHash + (includeDividends ? '' : '|nodivs')
  const cached = g.investCache
  if (cached && cached.key === key && Date.now() - cached.at < CACHE_MS) return cached.dataset
  const flightKey = key
  const running = g.investFlight!.get(flightKey)
  if (running) return running
  const p = buildOnce(settings.engine, paramsHash, includeDividends)
    .then((dataset) => {
      g.investCache = { at: Date.now(), key, dataset }
      return dataset
    })
    .finally(() => {
      g.investFlight!.delete(flightKey)
    })
  g.investFlight!.set(flightKey, p)
  return p
}

async function buildOnce(
  engineParams: Parameters<typeof runEngine>[0]['params'],
  paramsHash: string,
  includeDividends: boolean,
): Promise<InvestDataset> {
  const symbols = allSymbols().sort((a, b) => a.ticker.localeCompare(b.ticker))
  const out: InvestSeries[] = []
  const divs: InvestDiv[] = []
  let divsTotal = 0
  let divsMatched = 0
  let divsAdjusted = 0
  let divsDropped = 0
  let fromMs = Number.POSITIVE_INFINITY
  let toMs = 0

  const queue = [...symbols]
  const workers = Array.from({ length: Math.min(POOL, queue.length) }, async () => {
    for (;;) {
      const sym = queue.shift()
      if (!sym) break
      try {
        const rows = await db.candle.findMany({
          where: { symbolId: `${sym.symbolId}@1D` },
          orderBy: { time: 'asc' },
          select: { time: true, open: true, high: true, low: true, close: true, volume: true },
        })
        const bars = rows.map((r) => ({
          time: r.time * 1000,
          open: r.open,
          high: r.high,
          low: r.low,
          close: r.close,
          volume: r.volume,
        }))
        const { confirmed } = splitConfirmedBars(bars, '1D')
        if (confirmed.length < MIN_BARS) continue // слишком короткая история — честно не участвует
        // ПРЯМОЙ прогон движка (без memo!) — результат умирает вместе с локальной
        // переменной, GC забирает уровни/профиль. Нужны только MEGA_UP-индексы.
        const engine = runEngine({
          bars: confirmed,
          params: engineParams,
          priceStep: sym.priceStep,
          eventCap: 2000,
        })
        const megaIdx = new Map<number, number>()
        for (const e of engine.events) {
          if (e.type === 'MEGA_UP') megaIdx.set(e.bar, e.score)
        }
        out.push({ symbolId: sym.symbolId, ticker: sym.ticker, name: sym.name, bars: confirmed, megaIdx })
        fromMs = Math.min(fromMs, confirmed[0].time)
        toMs = Math.max(toMs, confirmed[confirmed.length - 1].time)
        // дивиденды: событие легально, только если lastBuyDate — торговый день;
        // сумму приводим к масштабу бэкакjust-баров (сплиты Финама)
        if (includeDividends) {
          try {
            const feed = await getDividends(sym.symbolId)
            divsTotal += feed.events.length
            const splits = await splitsOf(sym.ticker)
            for (const ev of feed.events) {
              if (!(ev.value > 0)) continue
              const ms = mskMidnightMs(ev.lastBuyDate)
              if (!Number.isFinite(ms)) continue
              const hit = confirmed.find((b) => b.time === ms)
              if (!hit) continue
              const sane = sanitizeDividend(ev.value, hit.close, ev.yieldPct, splits, ev.lastBuyDate)
              if (!sane) {
                divsDropped++
                continue
              }
              if (sane.adjusted) divsAdjusted++
              divs.push({ symbolId: sym.symbolId, barTime: ms, value: sane.value, lastBuyDate: ev.lastBuyDate })
              divsMatched++
            }
          } catch {
            // дивидендный фид недоступен — позиция живёт без дивидендов (честно)
          }
        }
      } catch {
        // бумага недоступна — не рушит сборку остальных
      }
    }
  })
  await Promise.all(workers)

  out.sort((a, b) => a.ticker.localeCompare(b.ticker))
  return {
    symbols: out,
    divs,
    paramsHash,
    builtAt: Date.now(),
    fromMs: Number.isFinite(fromMs) ? fromMs : 0,
    toMs,
    divsTotal,
    divsMatched,
    divsAdjusted,
    divsDropped,
  }
}

export { isoOfMs }
