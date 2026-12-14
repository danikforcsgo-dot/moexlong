// ---------------------------------------------------------------------------
// Партии E–G (язык потока и структура рынка) — пост-обработка ПОДТВЕРЖДЁННЫХ
// баров поверх движка 4C. Здесь нет Pine-параметров и нет состояния движка:
// чистые функции от свечей, всё на закрытых барах (barstate.isconfirmed
// паритет), ничего не перерисовывается задним числом.
//
//   E1  VSA-классификатор баров (Wyckoff VSA [FibAlgo]): усилие vs результат —
//       объём (усилие) против спреда (результата) и позиции закрытия.
//       Пороги: объём Low <0.7×средн / High >1.5× / Ultra >2.5×; спред
//       Narrow <0.7× / Wide >1.5×; close near high >0.7 / near low <0.3;
//       up-бар — по закрытию относительно ПРЕДЫДУЩЕГО закрытия (гэпы читаются).
//   E2  Свинги (фракталы k=2) → BOS / CHoCH + dealing range → premium/discount.
//   E3  EQH/EQL — пулы ликвидности: два+ пивота на почти одной цене
//       (допуск 0.25×ATR14), активны пока цена не пройдёт сквозь.
//   G1  Пивот-дивергенции (Divergence for Many Indicators v4, LonesomeTheBlue):
//       цена HH против скользящего CVD LH (медвежья) и зеркально; CVD —
//       окно 120 баров из deltaProxy (прокси! без тиков честно называем это
//       «дельта-прокси»); RSI(14) Уайлдера в детали события.
//   F1  Незакрытые POC (naked POC, магниты аукциона): одно-барный профиль
//       каждого дневного бара, POC, который цена позже ни разу не коснулась.
//       Статистика возвратов — «магнитность» уровня пер-символьно.
//   F2  Якоря: недельные/месячные уровни + anchored VWAP (от старта недели и
//       от последнего MEGA_UP) с объёмно-взвешенными σ-бандами.
//   H1  План сделки по тройному барьеру: TP = entry + 1.5·ATR(14) сигнального
//       бара, SL = entry − 1.0·ATR, Chandelier-стоп = максимум хаев со сигнала
//       − 3·ATR(текущий). Параметры зеркалят метку ML (lib/ml/strategy.ts).
//   H2  MFE/MAE пути исхода (в ATR) — сырьё статистики сделок на ML-вкладке.
//   I1  NR7/внутренний бар + режим волатильности (перцентиль ATR14 в окне
//       250 баров): сжатие диапазона — классика (Bulkowski) подготовки
//       расширения; пробой границ узкого бара — триггер.
//   I2  Гэпы на открытии vs закрытие предыдущего дня с адаптивным порогом
//       (max 0.5%, 0.25×ATR14) и пер-символьной статистикой закрытий
//       (gap fill rate) за 250 баров — честно, только по подтверждённым барам.
//   K1  Якорь 52 недель (George & Hwang 2004, «The 52-Week High and Momentum
//       Investing»): N = close / максимум года × 100 — близость к экстремумам
//       года (окно 250 баров) якорит «справедливую цену»; события новых
//       экстремумов года — только при ПОЛНОМ окне 250 баров (без «52 недель»
//       на короткой истории).
//   K2  Психологические (круглые) уровни («bank levels»): адаптивная сетка —
//       крупный шаг 10^mag, мелкий — его десятая часть; уровни в радиусе
//       3×ATR14 от цены с пер-символьной статистикой касаний (окно 250 баров,
//       допуск 0.15×ATR14 — тот же смысл, что touchTolAtr движка).
//   N1  Конфлюенс уровней: кластер цен, где в радиусе 0.5×ATR14 сходятся
//       НЕСКОЛЬКО независимых источников (движок S/R, naked POC, круглые,
//       пулы EQH/EQL, AVWAP, уровни недели/месяца, экстремум года);
//       score = число РАЗНЫХ источников в кластере.
//   N2  Классические floor trader pivots от ЗАВЕРШЁННОЙ недели:
//       PP = (H+L+C)/3, R1/S1 = 2·PP−L/2·PP−H, R2/S2 = PP±(H−L).
//   N3  Дивидендные гэпы: гэп ВНИЗ на открытии в первые 10 календарных дней
//       после отсечки (lastBuyDate из календаря T-Bank/ISS/снимка) с
//       пер-символьной статистикой закрытий (fill = касание prevClose).
//   O1  Zweig Breadth Thrust (рыночный уровень): 10-дневная EMA дневной доли
//       бумаг выше SMA50; сигнал — подъём с <40% до ≥61.5% за ≤10 баров.
//   O2  Авто-Фибо: уровни ретрейсмента последней подтверждённой свинг-ноги
//       (0.382/0.5/0.618/0.786) с пер-уровневой статистикой касаний;
//       0.382/0.5/0.618 участвуют как источник 'fib' в конфлюенсе N1.
// ---------------------------------------------------------------------------

import { buildProfile } from '@/lib/engine'
import type { Bar, ConfluenceKind, ConfluenceOut, ConfluenceZone, DivCutoff, DivGapOut, EngineParams, EventOut, FibOut, FlowContext, IntegrityOut, PeriodLevels } from '@/lib/types'

// ---------------------------------------------------------------------------
// общие примитивы
// ---------------------------------------------------------------------------

export function atr14At(bars: Bar[], i: number): number {
  if (i < 14) return NaN
  let atr = 0
  for (let j = i - 13; j <= i; j++) {
    const b = bars[j]
    const pc = bars[j - 1].close
    atr += Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc))
  }
  return atr / 14
}

function sma(values: number[], i: number, len: number): number {
  if (i + 1 < len) return NaN
  let s = 0
  for (let j = i - len + 1; j <= i; j++) s += values[j]
  return s / len
}

/** MSK weekday (0=Sun..6=Sat) — паритет с mskWeekday движка. */
function mskWeekday(tMs: number): number {
  return new Date(tMs + 3 * 3600 * 1000).getUTCDay()
}

const WD_LABEL = ['Вс', 'Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб'] as const

// ---------------------------------------------------------------------------
// E1: VSA-классификатор бара
// ---------------------------------------------------------------------------

export type VsaKind =
  | 'COC_BULL'
  | 'COC_BEAR'
  | 'DEMAND'
  | 'SUPPLY'
  | 'STOPPING_BUY'
  | 'STOPPING_SELL'
  | 'ABSORPTION_BULL'
  | 'ABSORPTION_BEAR'
  | 'NO_DEMAND'
  | 'NO_SUPPLY'

export interface VsaLabel {
  kind: VsaKind
  label: string
  side: 1 | -1
  detail: string
}

const VSA_LABELS: Record<VsaKind, string> = {
  COC_BULL: 'Change of Character ↑',
  COC_BEAR: 'Change of Character ↓',
  DEMAND: 'Demand (сила)',
  SUPPLY: 'Supply (слабость)',
  STOPPING_BUY: 'Stopping Volume (покупки)',
  STOPPING_SELL: 'Stopping Volume (продажи)',
  ABSORPTION_BULL: 'Absorption (поглощение продаж)',
  ABSORPTION_BEAR: 'Absorption (поглощение покупок)',
  NO_DEMAND: 'No Demand',
  NO_SUPPLY: 'No Supply',
}

/** VSA-тип бара i по порогам FibAlgo. null — не хватает истории/данных. */
export function vsaAtBar(bars: Bar[], i: number): VsaLabel | null {
  if (i < 21) return null
  const b = bars[i]
  if (!(b.volume > 0)) return null
  const pc = bars[i - 1].close
  const up = b.close > pc // VSA: бар определяется закрытием vs предыдущим закрытием
  const dn = b.close < pc
  if (!up && !dn) return null

  const vols: number[] = bars.map((x) => x.volume)
  const spreads: number[] = bars.map((x) => x.high - x.low)
  const closes: number[] = bars.map((x) => x.close)
  const volAvg = sma(vols, i - 1, 20)
  const spreadAvg = sma(spreads, i - 1, 20)
  if (!(volAvg > 0) || !(spreadAvg > 0)) return null

  const vr = b.volume / volAvg
  const spread = b.high - b.low
  const sr = spread / spreadAvg
  const clv = b.high > b.low ? (b.close - b.low) / (b.high - b.low) : 0.5
  const nearHi = clv > 0.7
  const nearLo = clv < 0.3
  const vLow = vr < 0.7
  const vHigh = vr > 1.5
  const vUltra = vr > 2.5
  const sNarrow = sr < 0.7
  const sWide = sr > 1.5
  const sma20 = sma(closes, i, 20)
  const trendUp = Number.isFinite(sma20) ? b.close > sma20 : up

  const volTxt = `объём ${vr.toFixed(2)}x ср.`
  const spreadTxt = `спред ${sr.toFixed(2)}x ср.`

  // CoC: самый широкий спред за 20 баров + почти максимальный объём +
  // направление ПРОТИВ тренда + закрытие у экстремума (смена характера)
  let maxSpread = 0
  let maxVol = 0
  for (let j = i - 19; j <= i; j++) {
    if (spreads[j] > maxSpread) maxSpread = spreads[j]
    if (bars[j].volume > maxVol) maxVol = bars[j].volume
  }
  const cocVol = maxVol > 0 ? b.volume / maxVol : 0
  if (spread >= maxSpread * 0.999 && cocVol > 0.85) {
    if (!trendUp && up && nearHi) {
      return { kind: 'COC_BULL', label: VSA_LABELS.COC_BULL, side: 1, detail: `Смена характера: рост с ${spreadTxt} (${volTxt}) после понижения — возможен разворот вверх.` }
    }
    if (trendUp && dn && nearLo) {
      return { kind: 'COC_BEAR', label: VSA_LABELS.COC_BEAR, side: -1, detail: `Смена характера: падение с ${spreadTxt} (${volTxt}) после повышения — возможен разворот вниз.` }
    }
  }
  // Demand / Supply: широкий спред + высокий объём + закрытие у экстремума
  if (up && sWide && (vHigh || vUltra) && nearHi) {
    return { kind: 'DEMAND', label: VSA_LABELS.DEMAND, side: 1, detail: `Широкий рост на объёме (${volTxt}, ${spreadTxt}), закрытие у верха — институциональный спрос.` }
  }
  if (dn && sWide && (vHigh || vUltra) && nearLo) {
    return { kind: 'SUPPLY', label: VSA_LABELS.SUPPLY, side: -1, detail: `Широкое падение на объёме (${volTxt}, ${spreadTxt}), закрытие у низа — институциональное предложение.` }
  }
  // Stopping Volume: высокий объём против тренда, закрытие против хода тренда
  if ((vHigh || vUltra) && !trendUp && up && nearHi) {
    return { kind: 'STOPPING_BUY', label: VSA_LABELS.STOPPING_BUY, side: 1, detail: `Высокий объём (${volTxt}) на понижении, закрытие у верха — покупатели останавливают ход.` }
  }
  if ((vHigh || vUltra) && trendUp && dn && nearLo) {
    return { kind: 'STOPPING_SELL', label: VSA_LABELS.STOPPING_SELL, side: -1, detail: `Высокий объём (${volTxt}) на повышении, закрытие у низа — продавцы останавливают ход.` }
  }
  // Absorption: большое усилие (объём) без результата (узкий спред)
  if ((vHigh || vUltra) && sNarrow) {
    if (dn) return { kind: 'ABSORPTION_BULL', label: VSA_LABELS.ABSORPTION_BULL, side: 1, detail: `Объём ${vr.toFixed(2)}x при узком спреде на падении — продажи поглощаются пассивным спросом.` }
    return { kind: 'ABSORPTION_BEAR', label: VSA_LABELS.ABSORPTION_BEAR, side: -1, detail: `Объём ${vr.toFixed(2)}x при узком спреде на росте — покупки поглощаются пассивным предложением.` }
  }
  // No Demand / No Supply: попытка хода на низком объёме и узком спреде,
  // объём ниже каждого из двух предыдущих баров (порог FibAlgo)
  if (up && sNarrow && vLow && bars[i].volume < bars[i - 1].volume && bars[i].volume < bars[i - 2].volume) {
    return { kind: 'NO_DEMAND', label: VSA_LABELS.NO_DEMAND, side: -1, detail: `Узкий рост на низком объёме (${volTxt}) — попытка подняться без покупателей.` }
  }
  if (dn && sNarrow && vLow && bars[i].volume < bars[i - 1].volume && bars[i].volume < bars[i - 2].volume) {
    return { kind: 'NO_SUPPLY', label: VSA_LABELS.NO_SUPPLY, side: 1, detail: `Узкое падение на низком объёме (${volTxt}) — попытка уронить без продавцов.` }
  }
  return null
}

// ---------------------------------------------------------------------------
// E2: свинги, BOS / CHoCH, dealing range (premium / discount)
// ---------------------------------------------------------------------------

export interface Pivot {
  i: number
  t: number
  p: number
  kind: 'H' | 'L'
}

/** Фрактальные пивоты k=2 (строго выше/ниже двух соседей с каждой стороны). */
export function findPivots(bars: Bar[], fromAbs: number, toAbs: number): Pivot[] {
  const out: Pivot[] = []
  for (let i = Math.max(2, fromAbs); i <= toAbs - 2; i++) {
    const h = bars[i].high
    const l = bars[i].low
    let isH = true
    let isL = true
    for (let d = 1; d <= 2; d++) {
      if (bars[i - d].high >= h || bars[i + d].high >= h) isH = false
      if (bars[i - d].low <= l || bars[i + d].low <= l) isL = false
      if (!isH && !isL) break
    }
    if (isH) out.push({ i, t: bars[i].time, p: h, kind: 'H' })
    else if (isL) out.push({ i, t: bars[i].time, p: l, kind: 'L' })
  }
  return out
}

export interface StructureInfo {
  trend: 'up' | 'down' | 'flat'
  lastEvent: { type: 'BOS' | 'CHOCH'; side: 1 | -1; time: number; price: number; detail: string } | null
  rangeTop: number | null
  rangeBot: number | null
  rangePosPct: number | null // (close−bot)/(top−bot)·100: >50 премиум, <50 дисконт
}

/** Структура по свингам: тренд (HH+HL / LH+LL), последний BOS/CHoCH,
 *  действующий диапазон и позиция цены в нём (premium/discount). */
export function swingStructure(bars: Bar[]): { info: StructureInfo; events: EventOut[] } {
  const events: EventOut[] = []
  const n = bars.length
  if (n < 30) {
    return { info: { trend: 'flat', lastEvent: null, rangeTop: null, rangeBot: null, rangePosPct: null }, events }
  }
  const pivots = findPivots(bars, Math.max(2, n - 220), n - 3)
  let lastHigh: Pivot | null = null
  let prevHigh: Pivot | null = null
  let lastLow: Pivot | null = null
  let prevLow: Pivot | null = null
  let trend: 'up' | 'down' | 'flat' = 'flat'
  let lastEvent: StructureInfo['lastEvent'] = null
  // «ожидающие» свинги: последний подтверждённый свинг, чей уровень цена ещё
  // не брала ЗАКРЫТИЕМ (пивот считается подтверждённым через 2 бара — fractal)
  let pendHigh: Pivot | null = null
  let pendLow: Pivot | null = null
  let cursor = 0
  const start = Math.max(3, n - 120)
  for (let i = Math.max(2, start - 3); i < n; i++) {
    // сьедаем пивоты, подтвердившиеся к бару i (свинговый бар + 2)
    while (cursor < pivots.length && pivots[cursor].i + 2 <= i) {
      const pv = pivots[cursor++]
      if (pv.kind === 'H') {
        prevHigh = lastHigh
        lastHigh = pv
        pendHigh = pv
      } else {
        prevLow = lastLow
        lastLow = pv
        pendLow = pv
      }
      if (lastHigh && prevHigh && lastLow && prevLow) {
        const hh = lastHigh.p > prevHigh.p
        const hl = lastLow.p > prevLow.p
        const lh = lastHigh.p < prevHigh.p
        const ll = lastLow.p < prevLow.p
        if (hh && hl) trend = 'up'
        else if (lh && ll) trend = 'down'
      }
    }
    if (i < start) continue
    const c = bars[i].close
    if (pendHigh && c > pendHigh.p) {
      const choch = trend === 'down'
      lastEvent = {
        type: choch ? 'CHOCH' : 'BOS',
        side: 1,
        time: bars[i].time,
        price: pendHigh.p,
        detail: `${choch ? 'CHoCH' : 'BOS'} вверх: закрытие ${c.toFixed(2)} выше свинг-хаи ${pendHigh.p.toFixed(2)}${choch ? ' — смена характера против нисходящего тренда' : ' — продолжение структуры'}`,
      }
      events.push({ bar: i, time: bars[i].time, type: lastEvent.type, side: 1, price: c, levelPrice: pendHigh.p, score: 0, detail: lastEvent.detail })
      pendHigh = null
    }
    if (pendLow && c < pendLow.p) {
      const choch = trend === 'up'
      lastEvent = {
        type: choch ? 'CHOCH' : 'BOS',
        side: -1,
        time: bars[i].time,
        price: pendLow.p,
        detail: `${choch ? 'CHoCH' : 'BOS'} вниз: закрытие ${c.toFixed(2)} ниже свинг-лоу ${pendLow.p.toFixed(2)}${choch ? ' — смена характера против восходящего тренда' : ' — продолжение структуры'}`,
      }
      events.push({ bar: i, time: bars[i].time, type: lastEvent.type, side: -1, price: c, levelPrice: pendLow.p, score: 0, detail: lastEvent.detail })
      pendLow = null
    }
  }
  // dealing range: самый высокий пивот-хаи и самый низкий пивот-лоу окна
  let rangeTop: number | null = null
  let rangeBot: number | null = null
  const win = n - 90
  for (const pv of pivots) {
    if (pv.i < win) continue
    if (pv.kind === 'H') rangeTop = rangeTop === null ? pv.p : Math.max(rangeTop, pv.p)
    else rangeBot = rangeBot === null ? pv.p : Math.min(rangeBot, pv.p)
  }
  const close = bars[n - 1].close
  const rangePosPct = rangeTop !== null && rangeBot !== null && rangeTop > rangeBot ? ((close - rangeBot) / (rangeTop - rangeBot)) * 100 : null
  return { info: { trend, lastEvent, rangeTop, rangeBot, rangePosPct }, events }
}

// ---------------------------------------------------------------------------
// E3: EQH / EQL — пулы равных хаёв/лоёв (покой ликвидности)
// ---------------------------------------------------------------------------

export interface LiqPool {
  p: number
  kind: 'EQH' | 'EQL'
  times: number[]
  swept: boolean
}

export function eqhEql(bars: Bar[]): { pools: LiqPool[]; events: EventOut[] } {
  const events: EventOut[] = []
  const n = bars.length
  if (n < 30) return { pools: [], events }
  const pivots = findPivots(bars, Math.max(2, n - 120), n - 3)
  const atrRef = atr14At(bars, n - 1)
  if (!Number.isFinite(atrRef) || atrRef <= 0) return { pools: [], events }
  const tol = 0.25 * atrRef
  const pools: LiqPool[] = []
  for (const target of ['H', 'L'] as const) {
    const list = pivots.filter((p) => p.kind === target)
    for (let a = 0; a < list.length; a++) {
      const members = [list[a]]
      for (let bIdx = a + 1; bIdx < list.length; bIdx++) {
        if (Math.abs(list[bIdx].p - list[a].p) <= tol && list[bIdx].i - list[a].i <= 60) members.push(list[bIdx])
      }
      if (members.length < 2) continue
      const mean = members.reduce((s, m) => s + m.p, 0) / members.length
      const lastI = members[members.length - 1].i
      // пул активен, пока цена не прошла сквозь него с запасом допуска
      let swept = false
      for (let j = lastI + 1; j < n; j++) {
        if (target === 'H' ? bars[j].high > mean + tol : bars[j].low < mean - tol) {
          swept = true
          break
        }
      }
      const pool: LiqPool = { p: mean, kind: target === 'H' ? 'EQH' : 'EQL', times: members.map((m) => m.t), swept }
      if (pools.some((x) => Math.abs(x.p - mean) <= tol && x.kind === pool.kind)) continue // уже есть такой пул
      pools.push(pool)
      if (!swept && members.length >= 2 && n - lastI <= 30) {
        const label = target === 'H' ? 'EQH (равные хаи)' : 'EQL (равные лои)'
        events.push({
          bar: lastI,
          time: members[members.length - 1].t,
          type: 'LIQ_POOL',
          side: 0,
          price: mean,
          levelPrice: mean,
          score: members.length,
          detail: `${label}: ${members.length} свинга в пределах ${(tol / atrRef).toFixed(2)} ATR (уровень ${mean.toFixed(2)}) — за ним покоится ликвидность, вероятен прокол.`,
        })
      }
    }
  }
  return { pools: pools.sort((x, y) => y.times[y.times.length - 1] - x.times[x.times.length - 1]).slice(0, 6), events }
}

// ---------------------------------------------------------------------------
// G1: пивот-дивергенции (цена против CVD-прокси и RSI)
// ---------------------------------------------------------------------------

/** Окно-сумма deltaProxy (120 баров) — локально переустановленный CVD.
 *  Формула дельты идентична стратегической (lib/ml/strategy.ts). */
function windowedCvd(bars: Bar[]): number[] {
  const n = bars.length
  const raw = new Array<number>(n).fill(0)
  for (let i = 0; i < n; i++) {
    const b = bars[i]
    const clv = b.high > b.low ? (b.close - b.low) / (b.high - b.low) : 0.5
    let volSum = 0
    let cnt = 0
    for (let j = Math.max(0, i - 50); j < i; j++) {
      if (bars[j].volume > 0) {
        volSum += bars[j].volume
        cnt += 1
      }
    }
    const meanVol = cnt > 0 ? volSum / cnt : 0
    raw[i] = meanVol > 0 ? Math.max(-8, Math.min(8, (b.volume * (2 * clv - 1)) / meanVol)) : 0
  }
  const out = new Array<number>(n).fill(0)
  for (let i = 0; i < n; i++) {
    const start = Math.max(0, i - 119)
    let s = 0
    for (let j = start; j <= i; j++) s += raw[j]
    out[i] = s
  }
  return out
}

/** RSI(14) Уайлдера. */
export function rsi14(bars: Bar[]): number[] {
  const n = bars.length
  const out = new Array<number>(n).fill(NaN)
  if (n < 16) return out
  let gain = 0
  let loss = 0
  for (let i = 1; i <= 14; i++) {
    const d = bars[i].close - bars[i - 1].close
    if (d >= 0) gain += d
    else loss -= d
  }
  gain /= 14
  loss /= 14
  out[14] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss)
  for (let i = 15; i < n; i++) {
    const d = bars[i].close - bars[i - 1].close
    gain = (gain * 13 + (d > 0 ? d : 0)) / 14
    loss = (loss * 13 + (d < 0 ? -d : 0)) / 14
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss)
  }
  return out
}

export interface DivergenceInfo {
  type: 'DIV_BULL' | 'DIV_BEAR'
  time: number
  bar: number
  detail: string
}

/** Дивергенции по последним парам пивотов цены (k=2): медвежья — цена HH,
 *  CVD LH; бычья — цена LL, CVD HL. RSI(14) в обеих точках — в деталях. */
export function detectDivergences(bars: Bar[], maxEvents = 6): { events: EventOut[]; infos: DivergenceInfo[] } {
  const events: EventOut[] = []
  const infos: DivergenceInfo[] = []
  const n = bars.length
  if (n < 60) return { events, infos }
  const cvd = windowedCvd(bars)
  const rsi = rsi14(bars)
  const pivots = findPivots(bars, Math.max(2, n - 180), n - 3)
  // аудит 2-b (3 MAJOR): кандидаты обеих сторон собираются БЕЗ общего капа,
  // затем берутся maxEvents НОВЕЙШИХ суммарно и отдаются в хронологическом
  // порядке (старые → новые, как у движка). Прежний обход ломал всё сразу:
  // H-пары шли первыми и при заполненном капе голодала бычья сторона, обход
  // шёл от свежих к старым (лента рендерила их не в хронологии), а .slice(-4)
  // на «новейшими-вперёд» массиве отбрасывал две самые свежие дивергенции.
  const cand: { info: DivergenceInfo; ev: EventOut }[] = []
  for (const target of ['H', 'L'] as const) {
    const list = pivots.filter((p) => p.kind === target)
    for (let k = 1; k < list.length; k++) {
      const p1 = list[k - 1]
      const p2 = list[k]
      if (p2.i - p1.i > 40) continue // пара слишком далеко — не читается
      const v1 = cvd[p1.i]
      const v2 = cvd[p2.i]
      if (!Number.isFinite(v1) || !Number.isFinite(v2)) continue
      const r1 = rsi[p1.i]
      const r2 = rsi[p2.i]
      const rsiTxt = Number.isFinite(r1) && Number.isFinite(r2) ? ` · RSI ${r1.toFixed(0)}→${r2.toFixed(0)}` : ''
      if (target === 'H' && p2.p > p1.p && v2 < v1) {
        const d: DivergenceInfo = { type: 'DIV_BEAR', time: p2.t, bar: p2.i, detail: `Медвежья дивергенция: цена HH (${p1.p.toFixed(2)}→${p2.p.toFixed(2)}), дельта-прокси LH${rsiTxt} — рост без агрессивных покупателей.` }
        cand.push({ info: d, ev: { bar: p2.i, time: p2.t, type: 'DIV_BEAR', side: -1, price: p2.p, levelPrice: 0, score: 0, detail: d.detail } })
      } else if (target === 'L' && p2.p < p1.p && v2 > v1) {
        const d: DivergenceInfo = { type: 'DIV_BULL', time: p2.t, bar: p2.i, detail: `Бычья дивергенция: цена LL (${p1.p.toFixed(2)}→${p2.p.toFixed(2)}), дельта-прокси HL${rsiTxt} — падение без агрессивных продавцов.` }
        cand.push({ info: d, ev: { bar: p2.i, time: p2.t, type: 'DIV_BULL', side: 1, price: p2.p, levelPrice: 0, score: 0, detail: d.detail } })
      }
    }
  }
  cand.sort((a, b) => a.info.bar - b.info.bar)
  for (const c of cand.slice(-maxEvents)) {
    infos.push(c.info)
    events.push(c.ev)
  }
  return { events, infos }
}

// ---------------------------------------------------------------------------
// F1: незакрытые POC (naked POC) + статистика возвратов
// ---------------------------------------------------------------------------

export interface NakedPocStats {
  total: number
  naked: number
  touchedRate: number | null // доля POC, до которых цена вернулась
  avgBarsToTouch: number | null // среднее число баров до касания
}

export interface NakedPocOut {
  list: { t: number; p: number; ageBars: number }[] // активные магниты, новейшие сначала
  stats: NakedPocStats | null
}

/** POC одно-барного профиля (раскладка объёма бара по уровням pRs): цена, где
 *  внутри дня прошёл самый толстый объём. Retest = поздний бар, чей [low,high]
 *  накрывает уровень. naked = не тронут ни одним следующим баром. */
export function nakedPocs(bars: Bar[], params: EngineParams, priceStep: number, depth = 120): NakedPocOut {
  const n = bars.length
  if (n < 30) return { list: [], stats: null }
  const from = Math.max(15, n - depth)
  let total = 0
  let touched = 0
  let barsSum = 0
  let barsN = 0
  const list: { t: number; p: number; ageBars: number }[] = []
  for (let i = from; i < n; i++) {
    const b = bars[i]
    if (!(b.volume > 0) || !(b.high > b.low)) continue
    let poc: number | null = null
    try {
      const prof = buildProfile(bars, i, i, Math.max(24, params.pRs), params, priceStep)
      let best = -1
      let bestIdx = -1
      for (let r = 0; r < prof.tot.length; r++) {
        if (prof.tot[r] > best) {
          best = prof.tot[r]
          bestIdx = r
        }
      }
      if (bestIdx >= 0) poc = prof.bot + (bestIdx + 0.5) * prof.step
    } catch {
      poc = null
    }
    if (poc === null || !Number.isFinite(poc)) continue
    total += 1
    let touchedAt = -1
    for (let j = i + 1; j < n; j++) {
      if (bars[j].low <= poc && poc <= bars[j].high) {
        touchedAt = j - i
        break
      }
    }
    if (touchedAt >= 0) {
      touched += 1
      barsSum += touchedAt
      barsN += 1
    } else {
      list.push({ t: b.time, p: poc, ageBars: n - 1 - i })
    }
  }
  list.sort((a, b) => b.t - a.t)
  return {
    list: list.slice(0, 8),
    stats: total > 0 ? { total, naked: list.length, touchedRate: touched / total, avgBarsToTouch: barsN > 0 ? barsSum / barsN : null } : null,
  }
}

// ---------------------------------------------------------------------------
// F2: якоря — недельные/месячные уровни + anchored VWAP
// ---------------------------------------------------------------------------

const weekKey = (tMs: number): string => {
  const d = new Date(tMs + 3 * 3600 * 1000)
  const day = d.getUTCDay() // 0=Sun..6=Sat
  const monday = new Date(d)
  monday.setUTCDate(d.getUTCDate() - ((day + 6) % 7))
  return `${monday.getUTCFullYear()}-${monday.getUTCMonth() + 1}-${monday.getUTCDate()}`
}
const monthKey = (tMs: number): string => {
  const d = new Date(tMs + 3 * 3600 * 1000)
  return `${d.getUTCFullYear()}-${d.getUTCMonth()}`
}

export function periodLevels(bars: Bar[]): PeriodLevels {
  const out: PeriodLevels = { weekOpen: null, prevWeekOpen: null, prevWeekHigh: null, prevWeekLow: null, prevWeekClose: null, monthOpen: null, prevMonthOpen: null, prevMonthHigh: null, prevMonthLow: null }
  const n = bars.length
  if (n === 0) return out
  const curWeek = weekKey(bars[n - 1].time)
  const curMonth = monthKey(bars[n - 1].time)
  const weeks = new Map<string, { open: number; high: number; low: number; close: number; t: number }>()
  const months = new Map<string, { open: number; high: number; low: number; t: number }>()
  for (const b of bars) {
    const wk = weekKey(b.time)
    const mk = monthKey(b.time)
    const w = weeks.get(wk)
    if (w) {
      w.high = Math.max(w.high, b.high)
      w.low = Math.min(w.low, b.low)
      w.close = b.close // последний бар недели — его закрытие и есть C недели
    } else weeks.set(wk, { open: b.open, high: b.high, low: b.low, close: b.close, t: b.time })
    const m = months.get(mk)
    if (m) {
      m.high = Math.max(m.high, b.high)
      m.low = Math.min(m.low, b.low)
    } else months.set(mk, { open: b.open, high: b.high, low: b.low, t: b.time })
  }
  const curW = weeks.get(curWeek)
  if (curW) out.weekOpen = curW.open
  const wkKeys = [...weeks.keys()].sort((a, b) => weeks.get(a)!.t - weeks.get(b)!.t)
  const curWIdx = wkKeys.indexOf(curWeek)
  if (curWIdx > 0) {
    const pw = weeks.get(wkKeys[curWIdx - 1])!
    out.prevWeekOpen = pw.open
    out.prevWeekHigh = pw.high
    out.prevWeekLow = pw.low
    out.prevWeekClose = pw.close
  }
  const curM = months.get(curMonth)
  if (curM) out.monthOpen = curM.open
  const mkKeys = [...months.keys()].sort((a, b) => months.get(a)!.t - months.get(b)!.t)
  const curMIdx = mkKeys.indexOf(curMonth)
  if (curMIdx > 0) {
    const pm = months.get(mkKeys[curMIdx - 1])!
    out.prevMonthOpen = pm.open
    out.prevMonthHigh = pm.high
    out.prevMonthLow = pm.low
  }
  return out
}

export interface AnchorVwap {
  vwap: number
  sd: number // объёмно-взвешенное σ типичных цен от якоря
  n: number
}

/** Anchored VWAP от абсолютного индекса fromAbs (включительно) по
 *  подтверждённым барам; σ — объёмно-взвешенное стандартное отклонение
 *  типичных цен (тот же вес, что в VWAP — конвенция «anchored dispersion»). */
export function anchorVwap(bars: Bar[], fromAbs: number): AnchorVwap | null {
  let sv = 0
  let svp = 0
  let svp2 = 0
  let n = 0
  for (let i = fromAbs; i < bars.length; i++) {
    const b = bars[i]
    if (!(b.volume > 0)) continue
    const tp = (b.high + b.low + b.close) / 3
    sv += b.volume
    svp += b.volume * tp
    svp2 += b.volume * tp * tp
    n += 1
  }
  if (sv <= 0 || n < 2) return null
  const vwap = svp / sv
  const varr = Math.max(0, svp2 / sv - vwap * vwap)
  return { vwap, sd: Math.sqrt(varr), n }
}

// ---------------------------------------------------------------------------
// H1/H2: план сделки и путь исхода (зеркало тройного барьера ML)
// ---------------------------------------------------------------------------

export interface TradePlan {
  entry: number
  tp: number // entry + 1.5·ATR(14) сигнального бара
  sl: number // entry − 1.0·ATR(14)
  chand: number // Chandelier: максимум хаев со сигнала − 3·ATR(последний бар)
  atr: number
  barsHeld: number // подтверждённых баров со сигнала
}

/** План по тройному барьеру для сигнала на баре i (паритет lib/ml/strategy.ts:
 *  TP +1.5·ATR, SL −1.0·ATR; вертикаль 5 баров — в метке ML, здесь показываем
 *  и Chandelier-стоп для ведения позиции). */
export function tradePlan(bars: Bar[], i: number): TradePlan | null {
  const n = bars.length
  if (i < 14 || i >= n) return null
  const atr = atr14At(bars, i)
  if (!Number.isFinite(atr) || atr <= 0) return null
  const entry = bars[i].close
  let hh = bars[i].high
  for (let j = i; j < n; j++) hh = Math.max(hh, bars[j].high)
  const atrNow = atr14At(bars, n - 1)
  const chand = Number.isFinite(atrNow) && atrNow > 0 ? hh - 3 * atrNow : hh - 3 * atr
  return { entry, tp: entry + 1.5 * atr, sl: entry - 1.0 * atr, chand, atr, barsHeld: n - 1 - i }
}

export interface MfeMae {
  mfe: number // максимум (high−entry)/ATR — лучший путь в нашу сторону
  mae: number // минимум (low−entry)/ATR — худший путь против
  barsToBarrier: number | null // до первого барьера (PT/SL), null — вертикаль
}

/** MFE/MAE исхода сигнала на баре i за horizon баров (в ATR сигнального бара). */
export function mfeMaeAt(bars: Bar[], i: number, horizon: number): MfeMae | null {
  const atr = atr14At(bars, i)
  if (!Number.isFinite(atr) || atr <= 0) return null
  const entry = bars[i].close
  let mfe = -Infinity
  let mae = Infinity
  let barrier: number | null = null
  const end = Math.min(i + horizon, bars.length - 1)
  for (let j = i + 1; j <= end; j++) {
    const f = (bars[j].high - entry) / atr
    const a = (bars[j].low - entry) / atr
    if (f > mfe) mfe = f
    if (a < mae) mae = a
    if (barrier === null && (bars[j].high >= entry + 1.5 * atr || bars[j].low <= entry - 1.0 * atr)) barrier = j - i
  }
  if (!Number.isFinite(mfe) || !Number.isFinite(mae)) return null
  return { mfe, mae, barsToBarrier: barrier }
}

// ---------------------------------------------------------------------------
// Партия I1: NR7 / внутренний бар + режим волатильности (ATR-перцентиль)
// (Narrow Range 7 / Inside Bar — классика сжатия волатильности, Bulkowski;
// перцентиль ATR — рыночный режим по реальной волатильности)
// ---------------------------------------------------------------------------

export interface RangeState {
  nr7: boolean // последний подтверждённый бар — самый узкий из 7
  insideBar: boolean // хай и лоу последнего бара целиком внутри предыдущего
  atrPct: number | null // ATR14 в % цены
  atrPctile: number | null // перцентиль текущего ATR14 среди последних 250
}

/** NR7/внутренний бар на баре i (строго по барам ≤ i, детерминировано). */
export function rangeStateAtBar(bars: Bar[], i: number): { nr7: boolean; insideBar: boolean } {
  if (i < 7) return { nr7: false, insideBar: false }
  const range = bars[i].high - bars[i].low
  let minPrev = Infinity
  for (let j = i - 6; j <= i - 1; j++) minPrev = Math.min(minPrev, bars[j].high - bars[j].low)
  // классический NR7 допускает равенство: узкий или равный минимальному
  const nr7 = range <= minPrev
  const insideBar = bars[i].high < bars[i - 1].high && bars[i].low > bars[i - 1].low
  return { nr7, insideBar }
}

/** Текущий режим волатильности по последнему подтверждённому бару. */
export function rangeState(bars: Bar[]): RangeState {
  const n = bars.length
  const empty: RangeState = { nr7: false, insideBar: false, atrPct: null, atrPctile: null }
  if (n < 8) return empty
  const flags = rangeStateAtBar(bars, n - 1)
  const curAtr = atr14At(bars, n - 1)
  const close = bars[n - 1].close
  const atrPct = Number.isFinite(curAtr) && close > 0 ? (curAtr / close) * 100 : null
  // перцентиль текущего ATR14 среди ATR14 последних 250 баров (нужно ≥30 значений)
  let atrPctile: number | null = null
  if (Number.isFinite(curAtr) && n >= 45) {
    const atrs: number[] = []
    for (let i = Math.max(14, n - 250); i < n; i++) {
      const a = atr14At(bars, i)
      if (Number.isFinite(a)) atrs.push(a)
    }
    if (atrs.length >= 30) {
      let below = 0
      for (const a of atrs) if (a <= curAtr) below += 1
      atrPctile = (below / atrs.length) * 100
    }
  }
  return { ...flags, atrPct, atrPctile }
}

/** NR7/внутренний бар события последних `depth` подтверждённых баров.
 *  Каждый факт привязан к своему бару — повторные прогоны пишут то же. */
export function rangeEvents(bars: Bar[], depth = 20): EventOut[] {
  const events: EventOut[] = []
  const n = bars.length
  for (let i = Math.max(7, n - depth); i < n; i++) {
    const f = rangeStateAtBar(bars, i)
    const b = bars[i]
    const pctTxt = b.close > 0 ? ` (${(((b.high - b.low) / b.close) * 100).toFixed(2)}% цены)` : ''
    if (f.nr7) {
      events.push({
        bar: i,
        time: b.time,
        type: 'NR7',
        side: 0,
        price: b.close,
        levelPrice: 0,
        score: 0,
        detail: `NR7: диапазон бара — самый узкий из 7 последних${pctTxt}. Сжатие волатильности: рынок «копит энергию», направление задаёт пробой границ узкого бара.`,
      })
    }
    if (f.insideBar) {
      events.push({
        bar: i,
        time: b.time,
        type: 'INSIDE_BAR',
        side: 0,
        price: b.close,
        levelPrice: 0,
        score: 0,
        detail: `Внутренний бар: хай и лоу целиком внутри предыдущего бара${pctTxt}. Консолидация; пробой его границ — триггер направления.`,
      })
    }
  }
  return events
}

// ---------------------------------------------------------------------------
// Партия I2: гэпы на открытии + статистика закрытий (gap fill statistics)
// ---------------------------------------------------------------------------

export interface GapLast {
  time: number
  dir: 'up' | 'down'
  pct: number // размер гэпа, % (со знаком)
  filled: boolean
  barsToFill: number | null
  barsAgo: number
}

export interface GapStats {
  n: number // гэпов в окне
  fillRate: number // доля закрывшихся
  avgPct: number // средний модуль гэпа, %
  avgBarsToFill: number | null
}

export interface GapOut {
  last: GapLast | null
  stats: GapStats | null
  thresholdPct: number
}

/** Адаптивный порог гэпа: не меньше 0.5% и не меньше 0.25×ATR14 —
 *  для низковолатильных бумаг мелкие открытые «гэпики» не шумят событиями. */
export function gapThreshold(bars: Bar[]): number {
  const n = bars.length
  if (n < 15) return 0.5
  const atr = atr14At(bars, n - 1)
  const close = bars[n - 1].close
  const atrPct = Number.isFinite(atr) && close > 0 ? (atr / close) * 100 : 0
  return Math.max(0.5, atrPct * 0.25)
}

/** Гэпы по подтверждённым барам: открытие против закрытия предыдущего дня.
 *  Закрытие (fill) = касание цены закрытия предыдущего дня за fillWindow
 *  баров (включая сам день открытия). */
export function gapStats(bars: Bar[], window = 250, fillWindow = 10): GapOut {
  const n = bars.length
  if (n < 30) return { last: null, stats: null, thresholdPct: 0.5 }
  const thresholdPct = gapThreshold(bars)
  const from = Math.max(1, n - window)
  let nGaps = 0
  let filledN = 0
  let pctSum = 0
  let barsSum = 0
  let barsN = 0
  let last: GapLast | null = null
  for (let i = from; i < n; i++) {
    const prevClose = bars[i - 1].close
    if (!(prevClose > 0)) continue
    const gapPct = ((bars[i].open - prevClose) / prevClose) * 100
    if (Math.abs(gapPct) < thresholdPct) continue
    nGaps += 1
    pctSum += Math.abs(gapPct)
    const up = gapPct > 0
    let btf: number | null = null
    for (let j = i; j < Math.min(i + fillWindow, n); j++) {
      const hit = up ? bars[j].low <= prevClose : bars[j].high >= prevClose
      if (hit) {
        btf = j - i
        break
      }
    }
    if (btf !== null) {
      filledN += 1
      barsSum += btf
      barsN += 1
    }
    last = { time: bars[i].time, dir: up ? 'up' : 'down', pct: gapPct, filled: btf !== null, barsToFill: btf, barsAgo: n - 1 - i }
  }
  return {
    last,
    stats: nGaps > 0 ? { n: nGaps, fillRate: filledN / nGaps, avgPct: pctSum / nGaps, avgBarsToFill: barsN > 0 ? barsSum / barsN : null } : null,
    thresholdPct,
  }
}

/** Гэп-события последних `depth` баров: факт разрыва на открытии + исход.
 *  Порог на событии — адаптивный (тот же, что в gapStats). Исход («закрыт
 *  через k баров») — фактическая история, событие детерминировано барами. */
export function gapEvents(bars: Bar[], depth = 10): EventOut[] {
  const events: EventOut[] = []
  const n = bars.length
  if (n < 30) return events
  const thresholdPct = gapThreshold(bars)
  for (let i = Math.max(1, n - depth); i < n; i++) {
    const prevClose = bars[i - 1].close
    if (!(prevClose > 0)) continue
    const gapPct = ((bars[i].open - prevClose) / prevClose) * 100
    if (Math.abs(gapPct) < thresholdPct) continue
    const up = gapPct > 0
    let btf: number | null = null
    for (let j = i; j < Math.min(i + 10, n); j++) {
      const hit = up ? bars[j].low <= prevClose : bars[j].high >= prevClose
      if (hit) {
        btf = j - i
        break
      }
    }
    const outcome = btf !== null ? (btf === 0 ? ' Закрыт касанием предыдущего закрытия в день открытия.' : ` Закрыт касанием предыдущего закрытия через ${btf} бар(ов).`) : ` Не закрыт ${n - i} бар(ов) — цена открытия работает магнитом.`
    events.push({
      bar: i,
      time: bars[i].time,
      type: up ? 'GAP_UP' : 'GAP_DOWN',
      side: up ? 1 : -1,
      price: bars[i].open,
      levelPrice: prevClose,
      score: 0,
      detail: `Гэп ${up ? 'вверх' : 'вниз'} ${gapPct > 0 ? '+' : ''}${gapPct.toFixed(2)}% на открытии (порог ${thresholdPct.toFixed(2)}%).${outcome} Историческая доля закрытий гэпов — в карточке «Сжатие и разрывы».`,
    })
  }
  return events
}

// ---------------------------------------------------------------------------
// Партия K1: якорь 52 недель (George & Hwang 2004) — N = close/максимум года
// ---------------------------------------------------------------------------

export interface W52Out {
  high: number | null
  low: number | null
  proxHighPct: number | null // N = close / high × 100
  proxLowPct: number | null
  barsAgoHigh: number | null
  barsAgoLow: number | null
  newHigh: boolean
  newLow: boolean
  windowBars: number | null // фактическая глубина окна (< 250 — короткая история)
}

/** Экстремумы года и близость к ним по ПОСЛЕДНЕМУ подтверждённому бару.
 *  Окно 250 баров ≈ 52 торговые недели; для коротких историй (< 120 баров)
 *  возвращается пусто — «52 недели» на месяце истории не заявляем. */
export function w52State(bars: Bar[], window = 250): W52Out {
  const n = bars.length
  const empty: W52Out = { high: null, low: null, proxHighPct: null, proxLowPct: null, barsAgoHigh: null, barsAgoLow: null, newHigh: false, newLow: false, windowBars: null }
  if (n < 120) return empty
  const from = Math.max(0, n - window)
  let hi = -Infinity
  let lo = Infinity
  let hiIdx = -1
  let loIdx = -1
  for (let i = from; i < n; i++) {
    if (bars[i].high > hi) {
      hi = bars[i].high
      hiIdx = i
    }
    if (bars[i].low < lo) {
      lo = bars[i].low
      loIdx = i
    }
  }
  if (hiIdx < 0 || loIdx < 0) return empty
  const close = bars[n - 1].close
  return {
    high: hi,
    low: lo,
    proxHighPct: hi > 0 ? (close / hi) * 100 : null,
    proxLowPct: lo > 0 ? (close / lo) * 100 : null,
    barsAgoHigh: n - 1 - hiIdx,
    barsAgoLow: n - 1 - loIdx,
    newHigh: hiIdx === n - 1,
    newLow: loIdx === n - 1,
    windowBars: n - from,
  }
}

/** События новых экстремумов года: только при ПОЛНОМ 250-барном окне перед
 *  баром (честный «52-недельный максимум», не «максимум десяти месяцев»).
 *  Каждое событие привязано к своему бару — детерминировано и идемпотентно. */
export function w52Events(bars: Bar[], depth = 10): EventOut[] {
  const events: EventOut[] = []
  const n = bars.length
  if (n < 251) return events
  for (let i = Math.max(250, n - depth); i < n; i++) {
    let prevHi = -Infinity
    let prevLo = Infinity
    for (let j = i - 250; j < i; j++) {
      if (bars[j].high > prevHi) prevHi = bars[j].high
      if (bars[j].low < prevLo) prevLo = bars[j].low
    }
    const b = bars[i]
    if (b.high > prevHi) {
      events.push({
        bar: i,
        time: b.time,
        type: 'W52_HIGH',
        side: 1,
        price: b.close,
        levelPrice: prevHi,
        score: 0,
        detail: `Новый 52-недельный максимум: хай выше прежнего максимума года ${prevHi.toFixed(prevHi < 10 ? 4 : 2)}. Якорение (George & Hwang, 2004): у годового максимума держится «справедливая цена» — близость к нему (N > 90%) статистически сопровождается продолжением импульса.`,
      })
    }
    if (b.low < prevLo) {
      events.push({
        bar: i,
        time: b.time,
        type: 'W52_LOW',
        side: -1,
        price: b.close,
        levelPrice: prevLo,
        score: 0,
        detail: `Новый 52-недельный минимум: лоу ниже прежнего минимума года ${prevLo.toFixed(prevLo < 10 ? 4 : 2)}. Зеркальный якорь: у годового минимума держатся продавцы; возврат вверх от него — смена годового характера.`,
      })
    }
  }
  return events
}

// ---------------------------------------------------------------------------
// Партия K2: психологические (круглые) уровни с пер-символьной статистикой
// ---------------------------------------------------------------------------

export interface RoundLevel {
  p: number
  major: boolean // крупная сетка (10^mag): 100/200/300 для цены ~250
  touches: number | null // баров окна, коснувшихся уровня (±0.15×ATR14)
  lastTouchAgo: number | null
}

export interface RoundOut {
  stepMinor: number
  stepMajor: number
  levels: RoundLevel[]
}

/** Круглые уровни в радиусе 3×ATR14 от последнего закрытия. Шаг масштабируется
 *  от величины цены: крупная сетка = 10^floor(log10(close)) (для 250 ₽ — сотни,
 *  для 0.03 ₽ — сотые), мелкая — её десятая часть (~4% цены). Касание = бар,
 *  чей диапазон с допуском 0.15×ATR14 пересекает уровень (тот же смысл, что
 *  touchTolAtr движка). Всё детерминировано по подтверждённым барам. */
export function roundLevels(bars: Bar[], window = 250): RoundOut {
  const n = bars.length
  const empty: RoundOut = { stepMinor: 0, stepMajor: 0, levels: [] }
  if (n < 30) return empty
  const close = bars[n - 1].close
  if (!(close > 0) || !Number.isFinite(close)) return empty
  const atr = atr14At(bars, n - 1)
  const mag = Math.floor(Math.log10(close))
  const stepMajor = Math.pow(10, mag)
  const stepMinor = stepMajor / 10
  const span = Number.isFinite(atr) && atr > 0 ? 3 * atr : close * 0.1
  const kLo = Math.ceil((close - span) / stepMinor - 1e-9)
  const kHi = Math.floor((close + span) / stepMinor + 1e-9)
  const tol = Number.isFinite(atr) && atr > 0 ? 0.15 * atr : null
  const from = Math.max(0, n - window)
  const levels: RoundLevel[] = []
  for (let k = kLo; k <= kHi; k++) {
    if (k <= 0) continue
    const p = Number((k * stepMinor).toPrecision(12))
    let touches: number | null = null
    let lastTouchAgo: number | null = null
    if (tol !== null) {
      let t = 0
      for (let j = n - 1; j >= from; j--) {
        if (bars[j].low - tol <= p && bars[j].high + tol >= p) {
          t += 1
          if (lastTouchAgo === null) lastTouchAgo = n - 1 - j
        }
      }
      touches = t
    }
    levels.push({ p, major: k % 10 === 0, touches, lastTouchAgo })
  }
  levels.sort((a, b) => Math.abs(a.p - close) - Math.abs(b.p - close))
  return { stepMinor, stepMajor, levels: levels.slice(0, 9) }
}

// ---------------------------------------------------------------------------
// Партия M1 (tv-research 2026-12-11): качество тренда по Кауфману —
// Efficiency Ratio: чистый ход за окно ÷ сумма абсолютных приращений (0..1).
// ATR-перцентиль (партия I) меряет УРОВЕНЬ волатильности, ER — шум пути:
// 1.0 = цена прошла окно почти без возвратов, 0 = пила без итогового хода.
// ---------------------------------------------------------------------------

export interface ErOut {
  er: number | null
  dir: 'up' | 'down'
  windowBars: number
}

export function erState(bars: Bar[], n = 20): ErOut {
  const len = bars.length
  if (len < 30) return { er: null, dir: 'up', windowBars: n }
  const from = len - n
  const net = bars[len - 1].close - bars[from].close
  let path = 0
  for (let i = from + 1; i < len; i++) path += Math.abs(bars[i].close - bars[i - 1].close)
  return {
    er: path > 0 ? Math.abs(net) / path : null,
    dir: net >= 0 ? 'up' : 'down',
    windowBars: n,
  }
}

// ---------------------------------------------------------------------------
// Партия M3 (tv-research 2026-12-11): синтетический «VIX» Уильямса (VixFix).
// WVF_i = (max(close,22)_i − close_i) / max(close,22)_i × 100 — глубина
// отскока вниз от 22-барного максимума закрытий. Перцентиль текущего WVF
// в СВОЁМ окне 252 (только прошлое относительно каждого бара — без взгляда
// в будущее) выделяет панические сбрасывания: WVF ≥ 90-го перцентиля.
// Литература: Williams, «trading stocks without a published VIX» — фильтр
// «fake crash» с порогом на верхние 10% lookback 252.
// ---------------------------------------------------------------------------

export interface VixSpike {
  t: number
  wvf: number
  pctRank: number
  idx: number // внутренний индекс бара — для исходов без O(n²)-поиска
}

export interface VixOut {
  wvf: number | null
  pctRank: number | null
  windowBars: number | null
  spikes: number // шипов (перцентиль ≥ 90) в доступном окне
  postStats: { n: number; med5: number | null; med10: number | null } | null
}

/** WVF на баре i (по подтверждённым закрытиям ≤ i). */
function wvfAt(closes: number[], i: number, lookback = 22): number | null {
  if (i < lookback - 1) return null
  let hh = -Infinity
  for (let j = i - lookback + 1; j <= i; j++) {
    if (closes[j] > hh) hh = closes[j]
  }
  if (!Number.isFinite(hh) || hh <= 0) return null
  return ((hh - closes[i]) / hh) * 100
}

/** Панель VixFix: текущее состояние + пер-барные шипы + исходы после шипов.
 *  Перцентиль каждого бара считается по СВОЕЙ истории (окно 252 баров назад
 *  от бара) — детерминировано и не перерисовывается. postStats — только
 *  ЗАВЕРШЁННЫЕ горизонты (после шипа есть полные 5/10 баров истории). */
export function vixState(bars: Bar[], lookback = 22, rankWindow = 252, thrPctile = 90): VixOut & { spikeList: VixSpike[] } {
  const n = bars.length
  const closes = bars.map((b) => b.close)
  const wvfs: (number | null)[] = new Array(n).fill(null)
  for (let i = lookback - 1; i < n; i++) wvfs[i] = wvfAt(closes, i, lookback)

  const pctRankAt = (i: number): number | null => {
    if (wvfs[i] === null) return null
    const from = Math.max(0, i - rankWindow + 1)
    let count = 0
    let le = 0
    for (let j = from; j <= i; j++) {
      const w = wvfs[j]
      if (w === null) continue
      count += 1
      if (w <= (wvfs[i] as number)) le += 1
    }
    return count >= 30 ? (le / count) * 100 : null
  }

  const iLast = n - 1
  const wvf = wvfs[iLast]
  const pctRank = pctRankAt(iLast)
  const windowBars = Math.min(rankWindow, n)

  // шипы и исходы — только в ПОСЛЕДНЕМ rankWindow-окне: счётчик должен быть
  // сопоставим с показанным «Окно: N бар.» (вся история давала бы 58% шипов
  // на заявленных 252 барах — несопоставимая статистика в карточке)
  const fromWin = Math.max(lookback - 1, n - rankWindow)
  const spikeList: VixSpike[] = []
  for (let i = fromWin; i < n; i++) {
    const pr = pctRankAt(i)
    if (pr !== null && pr >= thrPctile) spikeList.push({ t: Math.floor(bars[i].time / 1000), wvf: wvfs[i] as number, pctRank: pr, idx: i })
  }

  // исходы: только завершённые горизонты — медиана изменения закрытия
  // через 5/10 подтверждённых баров после шипа
  const rets5: number[] = []
  const rets10: number[] = []
  for (const s of spikeList) {
    if (s.idx + 5 <= n - 1 && closes[s.idx] > 0) rets5.push((closes[s.idx + 5] / closes[s.idx] - 1) * 100)
    if (s.idx + 10 <= n - 1 && closes[s.idx] > 0) rets10.push((closes[s.idx + 10] / closes[s.idx] - 1) * 100)
  }
  const med = (arr: number[]): number | null => {
    if (arr.length === 0) return null
    const s = [...arr].sort((a, b) => a - b)
    const m = Math.floor(s.length / 2)
    return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2
  }
  return {
    wvf,
    pctRank,
    windowBars: wvf === null ? null : windowBars,
    spikes: spikeList.length,
    spikeList,
    postStats: spikeList.length > 0 ? { n: rets5.length, med5: med(rets5), med10: med(rets10) } : null,
  }
}

/** VixFix-события последних `depth` баров: шип = перцентиль WVF ≥ 90 в
 *  собственном 252-барном окне. Статистика исходов — в карточке уровней. */
export function vixEvents(bars: Bar[], depth = 10, thrPctile = 90): EventOut[] {
  const n = bars.length
  if (n < 30) return []
  const closes = bars.map((b) => b.close)
  const eventsOut: EventOut[] = []
  for (let i = Math.max(21, n - depth); i < n; i++) {
    const w = wvfAt(closes, i)
    if (w === null) continue
    const from = Math.max(0, i - 252 + 1)
    let count = 0
    let le = 0
    for (let j = from; j <= i; j++) {
      const wj = wvfAt(closes, j)
      if (wj === null) continue
      count += 1
      if (wj <= w) le += 1
    }
    if (count < 30) continue
    const pr = (le / count) * 100
    if (pr < thrPctile) continue
    eventsOut.push({
      bar: i,
      time: bars[i].time,
      type: 'VIXFIX',
      side: 1,
      price: bars[i].close,
      levelPrice: 0,
      score: 0,
      detail: `VixFix-шип: отскок от 22-барного максимума закрытий ${w.toFixed(1)}% (${Math.round(pr)}-й перцентиль окна ${count}). Паническое сбрасывание — Williams VixFix «fake crash»: статистику продолжения — карточка «Паника продаж» вкладки уровней.`,
    })
  }
  return eventsOut
}

// ---------------------------------------------------------------------------
// E1: VSA-события (окно) — для ленты событий и флагов графика
// ---------------------------------------------------------------------------

/** VSA-события последних `depth` подтверждённых баров. Каждый тип события
 *  детерминирован баром — повторные прогоны пишут ту же строку (idempotent). */
export function vsaEvents(bars: Bar[], depth = 40): EventOut[] {
  const events: EventOut[] = []
  const n = bars.length
  for (let i = Math.max(21, n - depth); i < n; i++) {
    const v = vsaAtBar(bars, i)
    if (!v) continue
    events.push({
      bar: i,
      time: bars[i].time,
      type: 'VSA',
      side: v.side,
      price: bars[i].close,
      levelPrice: 0,
      score: 0,
      detail: `${v.label} — ${v.detail}`,
    })
  }
  return events
}

// ---------------------------------------------------------------------------
// Оркестратор: полный контекст потока и структуры для /api/analysis
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Партия N (цикл саморазвития 2026-12-11): пивоты недели, конфлюенс уровней,
// дивидендные гэпы — всё по подтверждённым барам, без взгляда в будущее
// ---------------------------------------------------------------------------

/** N2: классические floor trader pivots от ЗАВЕРШЁННОЙ недели. Неделя-источник
 *  — последняя ПОЛНОСТЬЮ закрытая (агрегация как в periodLevels: только
 *  подтверждённые дневные бары); текущая (неполная) неделя в расчёт не входит,
 *  поэтому уровни не «плывут» в течение недели — не перерисовываются. */
export function weeklyPivots(bars: Bar[]): FlowContext['pivots'] {
  const n = bars.length
  if (n < 10) return null
  const p = periodLevels(bars)
  if (p.prevWeekHigh === null || p.prevWeekLow === null || p.prevWeekClose === null) return null
  const h = p.prevWeekHigh
  const l = p.prevWeekLow
  const c = p.prevWeekClose
  const pp = (h + l + c) / 3
  const rng = h - l
  // barsAgo: сколько подтверждённых баров ТЕКУЩЕЙ недели висит после
  // недели-источника (1 — неделя закрылась последним баром пятницы…)
  const curWeek = weekKey(bars[n - 1].time)
  let barsAgo = 0
  for (let i = n - 1; i >= 0 && weekKey(bars[i].time) === curWeek; i--) barsAgo++
  // неделя-источник: первый дневной бар прошлой недели (честная отметка, от чего посчитано)
  let weekStart: number | null = null
  for (let i = 0; i < n; i++) {
    const wk = weekKey(bars[i].time)
    if (wk !== curWeek && weekKey(bars[Math.min(i + 1, n - 1)].time) === curWeek) {
      // bars[i] — последний бар недели ПЕРЕД текущей (её последний бар)
      // ищем первый бар той же недели, что и bars[i]
      const srcWk = wk
      for (let j = i; j >= 0 && weekKey(bars[j].time) === srcWk; j--) weekStart = bars[j].time
      break
    }
  }
  if (weekStart === null) return null
  return {
    pp,
    r1: 2 * pp - l,
    s1: 2 * pp - h,
    r2: pp + rng,
    s2: pp - rng,
    weekStart,
    barsAgo,
  }
}

const CONF_LABEL = { sr: 'S/R', poc: 'POC', round: 'круг', liq: 'ликв.', avwap: 'AVWAP', week: 'неделя', month: 'месяц', w52: '52н', fib: 'фиб' } as const

export { CONF_LABEL as CONFLUENCE_KIND_LABEL }

/** N1: конфлюенс уровней. Собирает цены независимых источников (движок S/R,
 *  naked POC, круглые уровни, пулы EQH/EQL, AVWAP-якоря, хай/лоу прошлой
 *  недели и прошлого месяца, экстремум года), кластеризует их с допуском
 *  0.5×ATR14 (single-linkage по цене) и отбирает кластеры, где сошлись
 *  минимум ДВА РАЗНЫХ источника: перекрытие независимых расчётов —
 *  классическая фильтрация «шумовых» одиночных уровней. */
export function confluenceZones(
  bars: Bar[],
  engineLevels: { p: number }[],
  src: {
    poc: number[]
    round: { p: number; major: boolean }[]
    liq: { p: number; kind: string }[]
    avwap: number[]
    week: number[]
    month: number[]
    w52: number[]
    fib: number[]
  },
): ConfluenceOut | null {
  const n = bars.length
  if (n < 15) return null
  const atr = atr14At(bars, n - 1)
  if (!Number.isFinite(atr) || atr <= 0) return null
  const tol = 0.5 * atr
  const close = bars[n - 1].close
  const tagged: { p: number; kind: ConfluenceKind }[] = []
  const push = (p: number | null | undefined, kind: ConfluenceKind): void => {
    if (typeof p === 'number' && Number.isFinite(p) && p > 0) tagged.push({ p, kind })
  }
  for (const lv of engineLevels) push(lv.p, 'sr')
  for (const p of src.poc) push(p, 'poc')
  for (const r of src.round) push(r.p, 'round')
  for (const q of src.liq) push(q.p, 'liq')
  for (const v of src.avwap) push(v, 'avwap')
  for (const v of src.week) push(v, 'week')
  for (const v of src.month) push(v, 'month')
  for (const v of src.w52) push(v, 'w52')
  for (const v of src.fib) push(v, 'fib')
  if (tagged.length < 2) return null
  tagged.sort((a, b) => a.p - b.p)
  const zones: ConfluenceZone[] = []
  let cluster: { p: number; kind: ConfluenceKind }[] = [tagged[0]]
  const flush = (): void => {
    const kinds = [...new Set(cluster.map((c) => c.kind))]
    if (kinds.length >= 2) {
      const ps = cluster.map((c) => c.p).sort((a, b) => a - b)
      const mid = ps[Math.floor(ps.length / 2)]
      const d = Math.abs(mid - close) / atr
      zones.push({
        p: mid,
        kinds,
        score: kinds.length,
        distAtr: Number.isFinite(d) ? d : null,
        nearSide: mid > close ? 'above' : mid < close ? 'below' : 'on',
      })
    }
  }
  for (let i = 1; i < tagged.length; i++) {
    if (tagged[i].p - cluster[0].p <= tol) cluster.push(tagged[i])
    else {
      flush()
      cluster = [tagged[i]]
    }
  }
  flush()
  zones.sort((a, b) => (b.score - a.score) || ((a.distAtr ?? Infinity) - (b.distAtr ?? Infinity)))
  return { zones: zones.slice(0, 8), tol, windowBars: 14 }
}

const DAY_MS = 86_400_000
const isoUtc = (s: string): number => {
  const [y, m, d] = s.split('-').map(Number)
  return Date.UTC(y, (m ?? 1) - 1, d ?? 1)
}
const mskIsoOfBar = (tMs: number): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date(tMs))

/** N3: дивидендные гэпы. Гэп ВНИЗ на открытии, случившийся в первые
 *  horizonDays календарных дней ПОСЛЕ отсечки (lastBuyDate — последний день
 *  покупки с дивидендом; на следующий торговый день бумага торгуется
 *  «без дивиденда» и часто открывается гэпом вниз на его размер).
 *  Порог гэпа — тот же адаптивный, что в gapStats; fill — касание закрытия
 *  предыдущего дня за fillWindow баров. Только история, без обещаний. */
export function dividendGapStats(
  bars: Bar[],
  cutoffs: DivCutoff[],
  source: string,
  window = 250,
  fillWindow = 10,
  horizonDays = 10,
): DivGapOut | null {
  if (cutoffs.length === 0) return null
  const n = bars.length
  if (n < 30) return null
  const thresholdPct = gapThreshold(bars)
  const cut = cutoffs.map((c) => isoUtc(c.lastBuyDate))
  const from = Math.max(1, n - window)
  let nDiv = 0
  let filledN = 0
  let pctSum = 0
  const btfs: number[] = []
  let last: DivGapOut['last'] = null
  for (let i = from; i < n; i++) {
    const prevClose = bars[i - 1].close
    if (!(prevClose > 0)) continue
    const gapPct = ((bars[i].open - prevClose) / prevClose) * 100
    // только гэпы ВНИЗ у отсечек (гэп вверх у дивиденда — не дивидендный эффект)
    if (!(gapPct <= -thresholdPct)) continue
    const barUtc = isoUtc(mskIsoOfBar(bars[i].time))
    const daysAfter = cut.map((c) => Math.round((barUtc - c) / DAY_MS)).filter((d) => d >= 0 && d <= horizonDays)
    if (daysAfter.length === 0) continue
    nDiv += 1
    pctSum += -gapPct
    let btf: number | null = null
    for (let j = i; j < Math.min(i + fillWindow, n); j++) {
      if (bars[j].high >= prevClose) {
        btf = j - i
        break
      }
    }
    if (btf !== null) {
      filledN += 1
      btfs.push(btf)
    }
    last = { time: bars[i].time, pct: gapPct, filled: btf !== null, barsToFill: btf }
  }
  btfs.sort((a, b) => a - b)
  const med = btfs.length > 0 ? btfs[Math.floor(btfs.length / 2)] : null
  // ближайшая объявленная отсечка (сегодня и позже, МСК)
  const todayIso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date())
  const upcoming = [...cutoffs].filter((c) => c.lastBuyDate >= todayIso).sort((a, b) => a.lastBuyDate.localeCompare(b.lastBuyDate))[0] ?? null
  const nextCutoff = upcoming
    ? { date: upcoming.lastBuyDate, daysLeft: Math.round((isoUtc(upcoming.lastBuyDate) - isoUtc(todayIso)) / DAY_MS), value: upcoming.value, yieldPct: upcoming.yieldPct }
    : null
  return {
    cutoffs: cutoffs.length,
    n: nDiv,
    fillRate: nDiv > 0 ? filledN / nDiv : null,
    medBarsToFill: med,
    avgPct: nDiv > 0 ? pctSum / nDiv : null,
    last,
    nextCutoff,
    source,
  }
}

/** O2: авто-Фибо. Нога = последние два ПРОТИВОПОЛОЖНЫХ подтверждённых пивота
 *  (фракталы k=2: пивот виден только после двух баров после него — не
 *  перерисовывается). Направление ноги задаёт сторону ретрейсмента: для ноги
 *  вверх уровни под хаем (high − range×r), для ноги вниз — над лоу
 *  (low + range×r). Касания — та же метрика, что у круглых уровней (окно
 *  250 баров, допуск 0.15×ATR14). null — в окне нет пары противоположных
 *  пивотов (плоский рынок). */
export function fibState(bars: Bar[], window = 250): FibOut | null {
  const n = bars.length
  if (n < 30) return null
  const from = Math.max(2, n - window)
  const pivots = findPivots(bars, from, n - 1)
  if (pivots.length < 2) return null
  const last = pivots[pivots.length - 1]
  // ближайший противоположный пивот перед последним
  let prev: Pivot | null = null
  for (let i = pivots.length - 2; i >= 0; i--) {
    if (pivots[i].kind !== last.kind) {
      prev = pivots[i]
      break
    }
  }
  if (!prev) return null
  const atr = atr14At(bars, n - 1)
  const tol = Number.isFinite(atr) && atr > 0 ? 0.15 * atr : null
  const legLow = last.kind === 'H' ? prev.p : last.p
  const legHigh = last.kind === 'H' ? last.p : prev.p
  if (!(legHigh > legLow)) return null
  const dir: FibOut['dir'] = last.kind === 'H' ? 'up' : 'down'
  const range = legHigh - legLow
  const ratios = [0.382, 0.5, 0.618, 0.786]
  const touchFrom = Math.max(0, n - window)
  const levels = ratios.map((r) => {
    // для ноги вверх ретрейсмент меряется ОТ хая вниз; для ноги вниз — от лоу вверх
    const p = dir === 'up' ? legHigh - range * r : legLow + range * r
    let touches: number | null = null
    let lastTouchAgo: number | null = null
    if (tol !== null) {
      let t = 0
      for (let j = n - 1; j >= touchFrom; j--) {
        if (bars[j].low - tol <= p && bars[j].high + tol >= p) {
          t += 1
          if (lastTouchAgo === null) lastTouchAgo = n - 1 - j
        }
      }
      touches = t
    }
    return { ratio: r, p, touches, lastTouchAgo }
  })
  return { legLow, legHigh, dir, pivotTime: last.t, barsAgo: n - 1 - last.i, levels, windowBars: Math.min(window, n) }
}

/** O1: Zweig Breadth Thrust (Инвестопедия/marketinout): сигнал — когда
 *  10-дневная EMA дневной breadth (доля бумаг выше своей SMA50) поднимается
 *  с уровня ниже 40% до ≥ 61.5% за ≤ 10 торговых дней. Исторически такой
 *  «выстрел» ширины после паники сопровождал сильные рынки (Zweig 1986).
 *  Честность: EMA сеется первым значением серии; при < 11 точках серии —
 *  null (сигналу не на чем считаться). barsAgo — расстояние до последнего
 *  минимума < 40% внутри окна 10 баров. */
export function breadthThrust(
  pctSeries: number[],
  opt: { emaLen?: number; lowPct?: number; highPct?: number; lookback?: number } = {},
): { active: boolean; barsAgo: number | null; ema: number | null } | null {
  const emaLen = opt.emaLen ?? 10
  const lowPct = opt.lowPct ?? 40
  const highPct = opt.highPct ?? 61.5
  const lookback = opt.lookback ?? 10
  if (pctSeries.length < emaLen + 1) return null
  const alpha = 2 / (emaLen + 1)
  let ema = pctSeries[0]
  const emaSeries: number[] = []
  for (let i = 1; i < pctSeries.length; i++) {
    ema = pctSeries[i] * alpha + ema * (1 - alpha)
    emaSeries.push(ema)
  }
  const tail = emaSeries.slice(-lookback)
  let barsAgo: number | null = null
  for (let k = tail.length - 1; k >= 0; k--) {
    if (tail[k] < lowPct) {
      barsAgo = tail.length - 1 - k
      break
    }
  }
  const cur = emaSeries[emaSeries.length - 1]
  const active = cur >= highPct && barsAgo !== null
  return { active, barsAgo, ema: cur }
}

// ---------------------------------------------------------------------------
// Q-партия (tv-research 2026-12-13): кросс-секционные хелперы сканера.
// Здесь же живёт breadthThrust (партия O1) — кросс-секционные метрики считаются
// в /api/scan поверх дневных серий вселенной, и их чистая математика соседствует.
// ---------------------------------------------------------------------------

/** Q1: выборочная корреляция Пирсона дневных ДОХОДНОСТЕЙ двух бумаг по ОБЩИМ
 *  торговым дням (ключ — время дневного бара; у бумаги могли быть отсутствующие
 *  дни — приостановки, поздние листинги). null — общих дней меньше minCommon:
 *  нестабильная оценка по короткому пересечению не выдаётся за корреляцию
 *  (тот же принцип полного окна, что у breadth/RS). Вырожденная серия
 *  (константные доходности) — тоже null. */
export function corrOfReturns(a: Map<number, number>, b: Map<number, number>, minCommon = 50): number | null {
  let sx = 0
  let sy = 0
  let n = 0
  for (const [t, x] of a) {
    const y = b.get(t)
    if (y === undefined) continue
    sx += x
    sy += y
    n += 1
  }
  if (n < minCommon) return null
  const mx = sx / n
  const my = sy / n
  let sxy = 0
  let sxx = 0
  let syy = 0
  for (const [t, x] of a) {
    const y = b.get(t)
    if (y === undefined) continue
    const dx = x - mx
    const dy = y - my
    sxy += dx * dy
    sxx += dx * dx
    syy += dy * dy
  }
  if (sxx <= 1e-15 || syy <= 1e-15) return null
  const r = sxy / Math.sqrt(sxx * syy)
  return Number.isFinite(r) ? Math.max(-1, Math.min(1, r)) : null
}

/** Q2: композитный ранг — средний перцентиль метрик в кросс-секции.
 *  scores[i] — набор метрик строки i (null — метрика не оценена: неполное окно).
 *  Перцентиль v в колонке j = (строго меньших + 0.5×равных) ÷ число оценённых
 *  в колонке (midrank — устойчив к связкам, standard rank statistics). Строка
 *  получает среднее своих доступных перцентилей × 100; меньше 2 доступных
 *  метрик — null (агрегат из одной метрики был бы непрозрачной копией её же). */
export function compositeRank(scores: (number | null)[][]): (number | null)[] {
  const n = scores.length
  if (n === 0) return []
  const m = Math.max(...scores.map((s) => s.length))
  const colVals: number[][] = []
  for (let j = 0; j < m; j++) {
    const vals: number[] = []
    for (let i = 0; i < n; i++) {
      const v = scores[i][j]
      if (v !== null && Number.isFinite(v)) vals.push(v)
    }
    colVals.push(vals)
  }
  const out: (number | null)[] = []
  for (let i = 0; i < n; i++) {
    let sum = 0
    let cnt = 0
    for (let j = 0; j < m; j++) {
      const v = scores[i][j]
      if (v === null || !Number.isFinite(v)) continue
      const vals = colVals[j]
      if (vals.length === 0) continue
      let lt = 0
      let eq = 0
      for (const u of vals) {
        if (u < v) lt += 1
        else if (u === v) eq += 1
      }
      sum += (lt + 0.5 * eq) / vals.length
      cnt += 1
    }
    out.push(cnt >= 2 ? (sum / cnt) * 100 : null)
  }
  return out
}

// ---------------------------------------------------------------------------
// V-партия (tv-research 2026-12-13): рыночная панель контекста (market
// internals) — метрики уровня ВСЕЛЕННОЙ, а не отдельной бумаги. V1 широта
// паники (доля бумаг в VixFix-шипе — washout-метр, Sentimentrader TCTM);
// V2 рыночный SMT (новые максимумы cap-взвешенного индекса без участия
// широты — «weak rally»); V3 дисперсия r20 считается прямо в /api/scan из
// уже собираемых ходов (квартили, Solnik/von Reibnitz).
// ---------------------------------------------------------------------------

/** V1: перцентили WVF последних `tail` баров серии — точки той же математики,
 *  что vixState (карточка «Паника продаж»), одним проходом по WVF-серии.
 *  Возврат выровнен на хвост: out[i] отвечает бару n - out.length + i.
 *  null — меньше 30 значений WVF в 252-окне (та же честная гвардия, что у
 *  vixState; у короткой серии перцентиль считается по доступной глубине). */
export function vixPctRankTail(closes: number[], tail = 20, lookback = 22, rankWindow = 252): (number | null)[] {
  const n = closes.length
  const wvfs: (number | null)[] = new Array(n).fill(null)
  for (let i = lookback - 1; i < n; i++) wvfs[i] = wvfAt(closes, i, lookback)
  const out: (number | null)[] = []
  for (let i = Math.max(lookback - 1, n - tail); i < n; i++) {
    const w = wvfs[i]
    if (w === null) {
      out.push(null)
      continue
    }
    const from = Math.max(0, i - rankWindow + 1)
    let count = 0
    let le = 0
    for (let j = from; j <= i; j++) {
      const wj = wvfs[j]
      if (wj === null) continue
      count += 1
      if (wj <= w) le += 1
    }
    out.push(count >= 30 ? (le / count) * 100 : null)
  }
  return out
}

/** V2: рыночный SMT — дивергенция cap-взвешенного индекса и широты рынка.
 *  narrow: индекс сделал новый N-дневный максимум закрытий, а доля бумаг выше
 *  SMA50 — НЕТ (рост без участия); broad: широта сделала новый N-дневный
 *  максимум раньше индекса. Оба или ни одного → state null (дивергенции нет —
 *  честно, не выдуманный сигнал). Серии — ТОЛЬКО подтверждённые (формирующийся
 *  день исключается вызывающим кодом ДО вызова); p.t — ключ торговой даты
 *  (unix-сек, та же конвенция, что у дневных баров), серии выравниваются по
 *  общим дням (у индекса и широты дни совпадают не всегда — приостановки).
 *  fromHigh — насколько сейчас от максимума окна, % (контекст для тултипа). */
export interface MarketSmtPoint {
  t: number
  v: number
}
export function marketSmt(
  idx: MarketSmtPoint[],
  breadth: MarketSmtPoint[],
  lookback = 20,
): {
  state: 'narrow' | 'broad' | null
  idxNewHigh: boolean | null
  brNewHigh: boolean | null
  idxFromHigh: number | null
  brFromHigh: number | null
  days: number
} | null {
  const idxMap = new Map<number, number>()
  for (const p of idx) idxMap.set(p.t, p.v)
  const days = breadth.filter((p) => idxMap.has(p.t)).sort((a, b) => a.t - b.t)
  if (days.length < lookback + 1) return null
  const n = days.length
  const brVals = days.map((p) => p.v)
  const idxVals = days.map((p) => idxMap.get(p.t)!)
  const brLast = brVals[n - 1]
  const idxLast = idxVals[n - 1]
  let brPrevMax = -Infinity
  let idxPrevMax = -Infinity
  for (let i = n - lookback; i < n - 1; i++) {
    if (brVals[i] > brPrevMax) brPrevMax = brVals[i]
    if (idxVals[i] > idxPrevMax) idxPrevMax = idxVals[i]
  }
  let brMaxAll = -Infinity
  let idxMaxAll = -Infinity
  for (let i = 0; i < n; i++) {
    if (brVals[i] > brMaxAll) brMaxAll = brVals[i]
    if (idxVals[i] > idxMaxAll) idxMaxAll = idxVals[i]
  }
  const idxNewHigh = idxLast > idxPrevMax
  const brNewHigh = brLast > brPrevMax
  const state = idxNewHigh && !brNewHigh ? 'narrow' : brNewHigh && !idxNewHigh ? 'broad' : null
  return {
    state,
    idxNewHigh,
    brNewHigh,
    idxFromHigh: idxMaxAll > 0 ? (idxLast / idxMaxAll) * 100 - 100 : null,
    brFromHigh: brMaxAll > 0 ? (brLast / brMaxAll) * 100 - 100 : null,
    days: lookback,
  }
}

export interface FlowCandleFetcher {
  (symbolId: string, interval: string, limit: number): Promise<{ bars: Bar[]; source: string }>
}

// ---------------------------------------------------------------------------
// P1 (цикл саморазвития 2026-12-12): самопроверка целостности серии.
// Торговые решения принимаются на этих барах — терминал обязан уметь показать,
// есть ли в серии дубли времени, нарушения порядка, битые OHLC, нулевой объём
// и длинные разрывы календаря (обрывы провайдеров). Правило честности:
// структурные дефекты (дубли/порядок/битые) — однозначный брак; «разрыв» —
// ФАКТ о календаре (новогодние каникулы тоже дают большой разрыв будних
// дней), а не автоматическое обвинение провайдера.
// ---------------------------------------------------------------------------

const INTEGRITY_GAP_MIN_DAYS = 8 // будних дней между соседними дневными барами
const INTEGRITY_GAP_CAP = 12 // максимум записей разрывов в отчёте

/** Календарный день бара в МСК: 'YYYY-MM-DD' (бары дневной серии — открытие
 *  торгового дня; границы дня считаем по биржевой таймзоне, как tradingDayOf). */
function mskDayIso(tMs: number): string {
  return new Date(tMs + 3 * 3600 * 1000).toISOString().slice(0, 10)
}

/** Сколько будних (Пн–Пт) календарных дней строго МЕЖДУ двумя барами. Праздники
 *  неизвестны — поэтому значение трактуется как факт календаря, а не как ошибка
 *  данных (см. IntegrityOut.gaps). Итерация ограничена 420 днями: дольше —
 *  «разрыв всей серии», и счёт просто срезается (достаточно для отчёта). */
function weekdaysBetween(fromMs: number, toMs: number): number {
  const a = mskDayIso(fromMs)
  const b = mskDayIso(toMs)
  if (b <= a) return 0
  // идём по дням от a+1 до b-1 в МСК
  const start = new Date(`${a}T00:00:00Z`).getTime() // сдвиг +3h уже учтён в ISO
  const dayMs = 86_400_000
  let count = 0
  for (let i = 1; i <= 420; i++) {
    const t = start + i * dayMs
    const iso = new Date(t).toISOString().slice(0, 10)
    if (iso >= b) break
    const wd = new Date(t).getUTCDay()
    if (wd >= 1 && wd <= 5) count += 1
  }
  return count
}

export function integrityState(bars: Bar[], nowMs = Date.now()): IntegrityOut {
  const n = bars.length
  let dupTimes = 0
  let orderViol = 0
  let badBars = 0
  let zeroVol = 0
  const gaps: IntegrityOut['gaps'] = []
  for (let i = 0; i < n; i++) {
    const b = bars[i]
    const ohlcOk =
      Number.isFinite(b.open) && Number.isFinite(b.high) && Number.isFinite(b.low) && Number.isFinite(b.close) &&
      b.open > 0 && b.high > 0 && b.low > 0 && b.close > 0 &&
      b.high >= b.low && b.high >= Math.max(b.open, b.close) - 1e-9 && b.low <= Math.min(b.open, b.close) + 1e-9
    if (!ohlcOk) badBars += 1
    if (!(b.volume > 0)) zeroVol += 1
    if (i > 0) {
      const prev = bars[i - 1]
      if (b.time === prev.time) dupTimes += 1
      else if (b.time < prev.time) orderViol += 1
      else {
        const wd = weekdaysBetween(prev.time, b.time)
        if (wd >= INTEGRITY_GAP_MIN_DAYS) gaps.push({ from: prev.time, to: b.time, weekDays: wd })
      }
    }
  }
  const lastTime = n > 0 ? bars[n - 1].time : 0
  const firstTime = n > 0 ? bars[0].time : 0
  const lastAgeDays = n > 0 ? Math.max(0, Math.floor((nowMs - lastTime) / 86_400_000)) : 0
  // новейшие разрывы первыми (вход справа налево — трейдер смотрит свежее)
  gaps.reverse()
  return {
    n,
    firstTime,
    lastTime,
    dupTimes,
    orderViol,
    badBars,
    zeroVol,
    gaps: gaps.slice(0, INTEGRITY_GAP_CAP),
    gapMinDays: INTEGRITY_GAP_MIN_DAYS,
    lastAgeDays,
  }
}

export async function buildFlowContext(opts: {
  symbolId: string
  bars: Bar[] // подтверждённые бары анализируемой серии (1D)
  params: EngineParams
  priceStep: number
  megaAnchorTime: number | null // unix sec последнего MEGA_UP (0 — нет)
  fetchCandles: FlowCandleFetcher
  // партия N1: уровни движка для конфлюенса (только цены; сортировка/сторона не нужны)
  engineLevels?: { p: number }[]
  // партия N3: отсечки дивидендов для статистики гэпов (пусто — divGaps=null)
  dividendCutoffs?: DivCutoff[]
  dividendSource?: string
}): Promise<FlowContext> {
  const { symbolId, bars, params, priceStep, megaAnchorTime, fetchCandles } = opts
  const n = bars.length

  const structure = swingStructure(bars)
  const liq = eqhEql(bars)
  const div = detectDivergences(bars)
  const vsaLast = n > 0 ? vsaAtBar(bars, n - 1) : null

  // MTF-чипы: 10m/1h через провайдер (синтетика исключена), 1D — сама серия
  const mtf: FlowContext['mtf'] = []
  const trendOf = (bs: Bar[]): 'up' | 'down' | 'flat' => {
    const m = bs.length
    if (m < 55) return 'flat'
    const closes = bs.map((b) => b.close)
    const s20 = sma(closes, m - 1, 20)
    const s50 = sma(closes, m - 1, 50)
    const c = bs[m - 1].close
    if (!Number.isFinite(s20) || !Number.isFinite(s50)) return 'flat'
    return c > s20 && s20 > s50 ? 'up' : c < s20 && s20 < s50 ? 'down' : 'flat'
  }
  mtf.push({ interval: '1D', trend: trendOf(bars), source: 'series' })
  for (const tf of ['10m', '1h'] as const) {
    try {
      const set = await fetchCandles(symbolId, tf, 120)
      if (set.bars.length < 55 || set.source.includes('synthetic')) continue
      mtf.push({ interval: tf, trend: trendOf(set.bars), source: set.source })
    } catch {
      // младший ТФ недоступен — чип просто не рисуется
    }
  }

  // AVWAP от старта текущей недели (якорь = правило, без взгляда в будущее)
  const curWeek = weekKey(bars[n - 1].time)
  let weekIdx = -1
  for (let i = n - 1; i >= 0; i--) {
    if (weekKey(bars[i].time) === curWeek) weekIdx = i
    else break
  }
  // якорь осмыслен от 2 баров недели (одиночный понедельник — просто цена дня);
  // в начале недели бар может быть один — тогда якорь появится со вторника
  const week = weekIdx >= 0 && weekIdx < n - 1 ? anchorVwap(bars, weekIdx) : null

  // AVWAP от последнего MEGA_UP
  let mega: FlowContext['anchors']['mega'] = null
  const anchorSec = megaAnchorTime ?? 0
  if (anchorSec > 0) {
    const idx = bars.findIndex((b) => Math.floor(b.time / 1000) === anchorSec)
    if (idx >= 0 && idx < n - 2) {
      const av = anchorVwap(bars, idx)
      if (av) mega = { ...av, anchorTime: anchorSec }
    }
  }

  const np = nakedPocs(bars, params, priceStep)
  // партия I: режим волатильности (NR7/внутренний бар, ATR-перцентиль) + гэпы
  const range = rangeState(bars)
  const gaps = gapStats(bars)
  // партия K: якорь 52 недель + психологические (круглые) уровни с касаниями
  const w52 = w52State(bars)
  const round = roundLevels(bars)
  // партия M: качество тренда по Кауфману (ER) + паника продаж (VixFix)
  const er = erState(bars)
  const vixFull = vixState(bars)
  const { spikeList: _spikeList, ...vix } = vixFull
  // партия N2: недельные floor trader pivots от завершённой недели
  const pivots = weeklyPivots(bars)
  // партия O2: авто-Фибо от последней подтверждённой свинг-ноги
  const fib = fibState(bars)
  // партия N3: дивидендные гэпы (отсечения календаря; без источника — честно null)
  const divGaps = dividendGapStats(bars, opts.dividendCutoffs ?? [], opts.dividendSource ?? 'none')
  // партия P1: самопроверка целостности серии (дубли/порядок/битые OHLC/
  // нулевой объём/длинные разрывы календаря) — честный отчёт о данных
  const integrity = integrityState(bars)
  // партия N1: конфлюенс независимых источников уровней (O2: + fib-ретрейсменты)
  const periodsN = periodLevels(bars)
  const confluence = confluenceZones(bars, opts.engineLevels ?? [], {
    poc: np.list.map((x) => x.p),
    round: round.levels.map((l) => ({ p: l.p, major: l.major })),
    liq: liq.pools.map((q) => ({ p: q.p, kind: q.kind })),
    avwap: [week?.vwap, mega?.vwap].filter((v): v is number => typeof v === 'number' && Number.isFinite(v)),
    week: [periodsN.prevWeekHigh, periodsN.prevWeekLow].filter((v): v is number => v !== null),
    month: [periodsN.prevMonthHigh, periodsN.prevMonthLow].filter((v): v is number => v !== null),
    w52: [w52.high, w52.low].filter((v): v is number => v !== null),
    fib: fib ? fib.levels.filter((l) => l.ratio <= 0.618).map((l) => l.p) : [],
  })

  return {
    structure: structure.info,
    vsaLast: vsaLast ? { kind: vsaLast.kind, label: vsaLast.label, side: vsaLast.side, time: bars[n - 1].time, detail: vsaLast.detail } : null,
    divergences: div.infos.map((d) => ({ type: d.type, time: d.time, detail: d.detail })).slice(-4).reverse(),
    eqhEql: liq.pools,
    nakedPoc: np,
    anchors: { week, mega },
    periods: periodsN,
    mtf,
    range,
    gaps: { last: gaps.last, stats: gaps.stats },
    w52,
    round,
    er,
    vix,
    pivots,
    confluence,
    divGaps,
    fib,
    integrity,
  }
}

/** Все события партий E–K одним списком — мержатся в events /api/analysis
 *  и персистятся вместе с движковыми (детерминированные id → idempotent). */
export function flowEvents(bars: Bar[]): EventOut[] {
  const structure = swingStructure(bars)
  const liq = eqhEql(bars)
  const div = detectDivergences(bars)
  const vsa = vsaEvents(bars)
  const rng = rangeEvents(bars)
  const gaps = gapEvents(bars)
  const w52 = w52Events(bars)
  const vix = vixEvents(bars)
  // новейшие в конце (как у движка) — events.slice мержится с хвоста
  return [...structure.events, ...liq.events, ...div.events, ...vsa, ...rng, ...gaps, ...w52, ...vix]
}

export { WD_LABEL, mskWeekday }
