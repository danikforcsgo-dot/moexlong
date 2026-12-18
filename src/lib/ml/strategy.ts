// ---------------------------------------------------------------------------
// Стратегическая модель — «learning machine под нашу стратегию» (P(win) v3).
//
// Глобальная логистическая модель (Laplace-апдейты, 19 весов), которая учится
// на исходах ВСЕХ сигналов Mega Spike покупателя (MEGA_UP) по вселенной.
// Разметка — ТРОЙНОЙ БАРЬЕР (López de Prado, «Advances in Financial ML»):
//   • профит  = entry + 1.5·ATR(14) — коснулся первым → успех (y = 1);
//   • стоп    = entry − 1.0·ATR(14) — коснулся первым → неуспех (y = 0);
//   • вертикаль времени = 5 дневных баров → знак исходного шага.
// (Фиксированный горизонт игнорировал путь цены: сигнал с ралли +8% и обвалом
//  после считался «ростом» — теперь путь учитывается, метка = судьба сделки.)
// Признаки x — ЧЕТЫРЕ блока, все масштабированы и сравнимы между тикерами:
//   4C-движок:
//     [1, ln(volumeRatio), 2·clv−1, retAtr, bodyAtr, deltaProxy, trendAtr]
//   Анатомия профиля (D/B/P/DZ на окне profLb ЗА сигнальный бар):
//     one-hot + vaWidthN + pocPosN
//   Диагностика бара:
//     distLowAtr, distHighAtr, volTrendN
//   Реальный поток и контекст рынка (новые):
//     buyShareN  — доля покупателей сигнального бара от 10m-учителя
//                  пер-символьного пайплайна (MlState), 2p−1; 0 = нет данных;
//     breadthN   — доля вселенной с MEGA_UP за последние ~5 баров (рыночный
//                  контекст, внутренний прокси вместо недоступного IMOEX);
//     volRegimeN — режим волатильности (k-means-lite по ATR% всех сигналов,
//                  3 кластера → −1/0/+1, паттерн ML Adaptive SuperTrend).
// Честность показаний:
//   • prequential: прогноз ДО обучения на строке;
//   • recency decay: строка вносит вклад в Laplace с весом exp(−Δдней/45);
//   • сжатие к базовой вероятности: p = (k·base + n·p_model)/(k+n) —
//     малая выборка не притворится уверенной (паттерн Volume Profile ML);
//   • отказ «нет аналога»: Mahalanobis-дистанция признаков до обучающего
//     облака выше 97.5-перцентиля обучающих строк → прочерк вместо цифры;
//   • Brier score + калибровочные корзины + conformal-полоса (80%);
//   • вторая модель: kNN с метрикой Лоренца Σln(1+|Δx|) (jdehorty), взвешенный
//     голос, пурга ±7 дней (перекрытие 5-барных меток), соседей мало/далеко —
//     отказ; итог = бленд логистики и kNN + флаг согласия.
// ---------------------------------------------------------------------------

import { allSymbols } from '@/lib/universes'
import { getCandles, splitConfirmedBars } from '@/lib/data'
import { buildProfile } from '@/lib/engine'
import { runEngineCached } from '@/lib/engine-memo'
import { classifyProfileAnatomy } from '@/lib/profile-anatomy'
import { loadSettings } from '@/lib/server/settings'
import { sanitizeParams } from '@/lib/params'
import { sigmoid, choleskySolve, unpackInfoN, packInfoN, quantileNearest } from './math'
import { mfeMaeAt, mskWeekday, WD_LABEL } from '@/lib/flow-structure'
import type { Bar, EngineParams } from '@/lib/types'

export const STRATEGY_HORIZON = 5
const K = 19 // число весов (старые 16 + buyShareN + breadthN + volRegimeN)
const SIGNAL_MAX_AGE_DAYS = 120 // глубина сбора исходов
const MAX_ROWS = 500 // предобучение cap (строки сортированы по времени)

// тройной барьер (в единицах ATR(14) сигнального бара)
const BARRIER_PT_ATR = 1.5
const BARRIER_SL_ATR = 1.0

// сжатие к базовой вероятности (shrinkage)
const SHRINK_K_LOGIT = 15
const SHRINK_K_KNN = 10

// kNN-Лоренц
const KNN_K = 15
const KNN_MIN_LIBRARY = 30
const KNN_PURGE_SEC = 7 * 86_400 // соседи ±7 дней не участвуют (перекрытие меток)
const KNN_CEIL_Q = 0.95 // потолок дистанции = 95-перцентиль ближайших обучающих

// отказ «нет аналога»
const ABSTAIN_MIN_ROWS = 40
const ABSTAIN_Q = 0.975

const RECENCY_TAU_DAYS = 45
const CONF_ALPHA = 0.2 // 80%-conformal полоса
const LOW_DATA_SCORED = 30 // ниже — бейдж «мало данных»
const VALID_MIN_TRAINED = 15 // с этого числа строк модель считается валидной
const PFI_MIN_SCORED = 12 // ниже — PFI не считается (диагностика вводит в заблуждение)

/** Партия Q3: человекочитаемые имена СОДЕРЖАТЕЛЬНЫХ признаков x[1..18]
 *  (x[0] — перехват, в PFI не участвует). Порядок обязан совпадать со сборкой
 *  x в signalCore + сборке полных 19 признаков в doStrategyRun. */
export const STRATEGY_FEATURE_NAMES: string[] = [
  'Объём × (Mega)',
  'Позиция закрытия (CLV)',
  'Ход бара в ATR',
  'Тело бара в ATR',
  'Дельта-прокси',
  'Тренд к SMA50',
  'Анатомия D',
  'Анатомия B',
  'Анатомия P',
  'Анатомия ДЗ',
  'Ширина Value Area',
  'Позиция POC',
  'Дистанция до лоу 20',
  'Дистанция до хая 60',
  'Объём 5/20',
  'Покупатели 10m',
  'Ширина MEGA',
  'Режим волатильности',
]

export interface StrategyState {
  v: number
  theta: number[]
  info: number[] // upper triangle K×K
  trained: number
  hits: number // предсказанное направление совпало (prequential, p после сжатия)
  scored: number // строк с известным исходом
  valid: boolean
}

function freshStrategy(): StrategyState {
  // Диагональ 0.1 = слабый гауссовский приор N(0, σ²=10): не даёт информации
  // схлопнуться на сепарабельных данных. Модель БЕЗ персистентности: строки
  // каждый раз заново выводятся из свечей, обучение — чистая функция данных.
  return { v: 3, theta: new Array<number>(K).fill(0), info: priorInfo(), trained: 0, hits: 0, scored: 0, valid: false }
}

function priorInfo(): number[] {
  const m = new Array<number>(K * K).fill(0)
  for (let i = 0; i < K; i++) m[i * K + i] = 0.1
  return packInfoN(m, K)
}

async function loadStrategy(): Promise<StrategyState> {
  return freshStrategy()
}

// ---------------------------------------------------------------------------
// Признаки сигнального бара
// ---------------------------------------------------------------------------

function atr14(bars: Bar[], i: number): number {
  if (i < 14) return NaN
  let atr = 0
  for (let j = i - 13; j <= i; j++) {
    const b = bars[j]
    const pc = bars[j - 1].close
    atr += Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc))
  }
  return atr / 14
}

/** finite-safe clamp: признак вне модели не должен быть NaN/Infinity */
function clipF(v: number, lo: number, hi: number): number {
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo
}

/** Анатомия профиля ЗА сигнальный бар: то же окно profLb × pRs и тот же
 *  классификатор D/B/P/DZ, что рисует панель, только окно заканчивается
 *  сигнальным баром (историческая анатомия — честный признак на момент
 *  сигнала, без заглядывания в будущее). null — окна мало или anatOn=false. */
export interface AnatomyFeat {
  kind: 'D' | 'B' | 'P' | 'DZ'
  vaWidthPct: number
  pocPosPct: number
}

function anatomyAtBar(bars: Bar[], i: number, params: EngineParams, priceStep: number): AnatomyFeat | null {
  if (!params.anatOn) return null
  const lb = Math.min(Math.round(params.profLb), i + 1)
  if (lb < 60) return null // окно короче двух месяцев — анатомия не осмысленна
  const oldest = i - lb + 1
  try {
    const prof = buildProfile(bars, i, oldest, params.pRs, params, priceStep)
    const up = bars[i].close >= bars[oldest].close
    const anat = classifyProfileAnatomy(
      prof.tot,
      prof.bot,
      prof.step,
      {
        vaPct: params.anatVaPct / 100,
        smoothN: params.anatSmoothN,
        secondRatio: params.anatSecondRatio,
        valleyRatio: params.anatValleyRatio,
        posHi: params.anatPosHi,
        posLo: params.anatPosLo,
      },
      up,
    )
    if (!anat) return null
    return { kind: anat.kind, vaWidthPct: anat.vaWidthPct, pocPosPct: anat.pocPosPct }
  } catch {
    return null
  }
}

export interface SignalCore {
  /** базовые 16 значений (перехват + 4C + анатомия + диагностика); null — бар не пригоден */
  x: number[] | null
  /** ATR% сигнального бара — сырьё для режима волатильности (volRegimeN) */
  atrPct: number
}

/** Базовый состав признаков (без buyShareN/breadthN/volRegimeN — они требуют
 *  контекста всей вселенной и добавляются на этапе сборки строки). */
export function signalCore(bars: Bar[], i: number, volumeRatio: number, anat: AnatomyFeat | null): SignalCore {
  const b = bars[i]
  if (i < 60) return { x: null, atrPct: NaN }
  const atr = atr14(bars, i)
  if (!Number.isFinite(atr) || atr <= 0) return { x: null, atrPct: NaN }
  const pc = bars[i - 1].close
  const retAtr = Math.max(-8, Math.min(8, Math.log(b.close / pc) / (atr / b.close)))
  const bodyAtr = Math.max(-8, Math.min(8, (b.close - b.open) / atr))
  const clv = b.high > b.low ? (b.close - b.low) / (b.high - b.low) : 0.5
  let volSum = 0
  let n = 0
  for (let j = i - 50; j < i; j++) {
    if (bars[j].volume > 0) {
      volSum += bars[j].volume
      n += 1
    }
  }
  const meanVol = n > 0 ? volSum / n : 0
  const deltaProxy = meanVol > 0 ? Math.max(-8, Math.min(8, (b.volume * (2 * clv - 1)) / meanVol)) : 0
  let sma = 0
  for (let j = i - 49; j <= i; j++) sma += bars[j].close
  sma /= 50
  const trendAtr = Math.max(-8, Math.min(8, (b.close - sma) / atr))

  const anatD = anat?.kind === 'D' ? 1 : 0
  const anatB = anat?.kind === 'B' ? 1 : 0
  const anatP = anat?.kind === 'P' ? 1 : 0
  const anatDZ = anat?.kind === 'DZ' ? 1 : 0
  const vaWidthN = anat ? clipF((anat.vaWidthPct - 55) / 35, -1.5, 1.5) : 0
  const pocPosN = anat ? clipF((anat.pocPosPct - 50) / 30, -1.5, 1.5) : 0

  let low20 = Infinity
  let high60 = -Infinity
  let v5 = 0
  let v20 = 0
  for (let j = Math.max(0, i - 59); j <= i; j++) {
    if (bars[j].high > high60) high60 = bars[j].high
    if (j >= i - 19) {
      if (bars[j].low < low20) low20 = bars[j].low
      v20 += bars[j].volume
    }
    if (j >= i - 4) v5 += bars[j].volume
  }
  const distLowAtr = clipF((b.close - low20) / atr, 0, 8)
  const distHighAtr = clipF((high60 - b.close) / atr, 0, 8)
  const v5Avg = v5 / 5
  const v20Avg = v20 / 20
  const volTrendN = v5Avg > 0 && v20Avg > 0 ? clipF(Math.log(v5Avg / v20Avg), -2, 2) : 0

  const x = [
    1,
    Math.max(-4, Math.min(4, Math.log(Math.max(volumeRatio, 0.05)))),
    2 * clv - 1,
    retAtr,
    bodyAtr,
    deltaProxy,
    trendAtr,
    anatD,
    anatB,
    anatP,
    anatDZ,
    vaWidthN,
    pocPosN,
    distLowAtr,
    distHighAtr,
    volTrendN,
  ]
  return { x: x.every(Number.isFinite) ? x : null, atrPct: atr / b.close }
}

// ---------------------------------------------------------------------------
// Тройной барьер: судьба сделки после сигнала (метка y для обучения)
// ---------------------------------------------------------------------------

export type BarrierHit = 'PT' | 'SL' | 'TIME'

function barrierOutcome(bars: Bar[], i: number, horizon: number): { y: number | null; hit: BarrierHit; r: number | null } {
  const entry = bars[i].close
  const atr = atr14(bars, i)
  if (!Number.isFinite(atr) || atr <= 0) return { y: null, hit: 'TIME', r: null }
  const up = entry + BARRIER_PT_ATR * atr
  const dn = entry - BARRIER_SL_ATR * atr
  for (let j = i + 1; j <= i + horizon; j++) {
    if (j >= bars.length) break
    const b = bars[j]
    const hitUp = b.high >= up
    const hitDn = b.low <= dn
    if (hitUp && hitDn) {
      // оба барьера в одном баре — неоднозначно: положение закрытия внутри
      // бара решает (консервативная развязка вместо произвольного порядка)
      const bull = b.close >= (b.high + b.low) / 2
      return { y: bull ? 1 : 0, hit: bull ? 'PT' : 'SL', r: bull ? BARRIER_PT_ATR : -BARRIER_SL_ATR }
    }
    if (hitUp) return { y: 1, hit: 'PT', r: BARRIER_PT_ATR }
    if (hitDn) return { y: 0, hit: 'SL', r: -BARRIER_SL_ATR }
  }
  // вертикаль времени: знак терминального шага (стандартный binning Лопеса)
  const end = i + horizon
  if (end < bars.length) {
    // R-исход сделки с вертикалью: терминальный ход в единицах риска (1 ATR)
    // — тот же риск-номинатор, что у тейка/стопа: R = Δclose / (1.0·ATR)
    return { y: bars[end].close > entry ? 1 : 0, hit: 'TIME', r: (bars[end].close - entry) / atr }
  }
  return { y: null, hit: 'TIME', r: null } // исход ещё не наступил
}

// ---------------------------------------------------------------------------
// Вес строки (recency decay) и взвешенный Laplace-шаг
// ---------------------------------------------------------------------------

function recencyWeight(nowSec: number, tSec: number): number {
  const days = Math.max(0, (nowSec - tSec) / 86_400)
  return Math.exp(-days / RECENCY_TAU_DAYS)
}

function logitAt(theta: number[], x: number[]): number {
  let eta = 0
  for (let j = 0; j < K; j++) eta += theta[j] * x[j]
  return eta
}

// Один взвешенный Laplace-шаг (строка за строкой — честный prequential).
// w — вес строки (recency decay): и градиент, и накопленная информация
// масштабируются весом, старые строки тянут веса слабее.
function laplaceSingle(s: StrategyState, x: number[], y: number, w: number): void {
  const q = unpackInfoN(s.info, K)
  const t = s.theta.slice()
  const g = new Array<number>(K).fill(0)
  const h = new Array<number>(K * K).fill(0)
  for (let i = 0; i < K; i++) {
    for (let j = 0; j < K; j++) g[i] += q[i * K + j] * (t[j] - s.theta[j])
  }
  let eta = 0
  for (let j = 0; j < K; j++) eta += t[j] * x[j]
  const p = sigmoid(eta)
  // пол веса Фишера: на уверенных строках p(1−p)→0 и информация перестаёт
  // расти — веса убегают в сатурацию (prob 0/1). Пол 0.05 удерживает
  // накопление информации и умеренность прогнозов.
  const fisher = Math.max(p * (1 - p), 0.05)
  for (let i = 0; i < K; i++) {
    g[i] += w * (p - y) * x[i]
    for (let j = 0; j < K; j++) h[i * K + j] = q[i * K + j] + w * fisher * x[i] * x[j]
  }
  for (let i = 0; i < K; i++) h[i * K + i] += 1e-6
  const step = choleskySolve(h, g, K)
  if (step && step.every(Number.isFinite)) {
    for (let i = 0; i < K; i++) t[i] -= step[i]
    s.theta = t
    const eta2 = logitAt(s.theta, x)
    const p2 = sigmoid(eta2)
    const w2 = w * Math.max(p2 * (1 - p2), 0.05)
    const fin = new Array<number>(K * K).fill(0)
    for (let i = 0; i < K; i++) {
      for (let j = 0; j < K; j++) fin[i * K + j] = q[i * K + j] + w2 * x[i] * x[j]
    }
    s.info = packInfoN(fin, K)
    s.valid = s.trained >= VALID_MIN_TRAINED && Number.isFinite(s.theta.reduce((a, b) => a + b, 0))
  } else {
    s.info = packInfoN(q, K)
  }
}

// ---------------------------------------------------------------------------
// kNN с метрикой Лоренца (вторая модель, jdehorty-паттерн)
// ---------------------------------------------------------------------------

/** D(x,y) = Σ ln(1 + |xi − yi|) по содержательным признакам (без перехвата):
 *  лог гасит выбросы — сосед «по форме», а не «по одному диковинному признаку». */
function lorentzDist(a: number[], b: number[]): number {
  let d = 0
  for (let j = 1; j < K; j++) d += Math.log1p(Math.abs(a[j] - b[j]))
  return d
}

/** 1-D k-means-lite по ATR% всех сигналов: 3 кластера, старт с квартилей,
 *  детерминированный (без случайности — воспроизводимость между прогонами). */
function volatilityRegimeFn(values: number[]): (v: number) => number {
  const finite = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  if (finite.length < 24) return () => 0 // мало строк — нейтральный режим
  const at = (p: number): number => finite[Math.round(p * (finite.length - 1))]
  let cent = [at(0.25), at(0.5), at(0.75)]
  for (let iter = 0; iter < 12; iter++) {
    const sums = [0, 0, 0]
    const counts = [0, 0, 0]
    for (const v of finite) {
      let best = 0
      let bd = Infinity
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(v - cent[c])
        if (d < bd) {
          bd = d
          best = c
        }
      }
      sums[best] += v
      counts[best] += 1
    }
    const next = cent.slice()
    for (let c = 0; c < 3; c++) if (counts[c] > 0) next[c] = sums[c] / counts[c]
    next.sort((a, b) => a - b) // кластеры остаются упорядочены по волатильности
    if (next.every((v, i) => Math.abs(v - cent[i]) < 1e-9)) break
    cent = next
  }
  return (v: number) => {
    if (!Number.isFinite(v)) return 0
    let best = 0
    let bd = Infinity
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(v - cent[c])
      if (d < bd) {
        bd = d
        best = c
      }
    }
    return best - 1 // −1 низкая / 0 средняя / +1 высокая волатильность
  }
}

// ---------------------------------------------------------------------------
// Сбор исходов + обучение
// ---------------------------------------------------------------------------

export interface SignalPrediction {
  symbolId: string
  ticker: string
  barTime: number // unix sec of the signal bar
  price: number
  prob: number | null // показанная вероятность (бленд + сжатие); null — отказ обеих моделей
  probLogit: number | null // только логистика (после сжатия), для тултипа
  probKnn: number | null // только kNN (после сжатия), для тултипа
  agree: boolean | null // модели согласны в направлении (null — kNN недоступен)
  abstain: boolean // «нет аналога»: признаки далеко от обучающего облака
  resolved: boolean // исход уже известен (вошёл в обучение)
  outcomeUp: boolean | null
  hit: BarrierHit | null // какой барьер решил исход
  anat: 'D' | 'B' | 'P' | 'DZ' | null
}

export interface CalibrationBucket {
  lo: number
  hi: number
  n: number
  wins: number
  pMean: number // средний прогноз в корзине
}

export interface EquityPoint {
  t: number // unix sec сигнального бара
  ticker: string
  symbolId: string
  hit: BarrierHit
  r: number // R-исход сделки (+1.5 PT / −1 SL / терминальный ход в ATR)
  cum: number // накопленная кривая после сделки
}

/** Equity по сигналам (партия P2, честный бэктест правил): каждая РАЗРЕШЁННАЯ
 *  сделка — отдельная сделка в единицах R (риск = 1.0·ATR сигнального бара);
 *  исход по тройному барьеру БЕЗ взгляда в будущее (барьеры ищутся только на
 *  барах ПОСЛЕ сигнала). Это кривая ПО ПОСЛЕДОВАТЕЛЬНОСТИ сигналов вселенной,
 *  не портфельная симуляция: пересечения позиций во времени не моделируются. */
export interface EquityOut {
  n: number // сделок в кривой
  totalR: number // Σ R
  winRate: number | null // доля сделок с R > 0
  pf: number | null // profit factor: Σ выигрышей / Σ |проигрышей| (null — потерь нет)
  maxDD: number // максимальная просадка кривой от пика, в R
  maxWinStreak: number // длиннейшая серия выигрышей
  maxLossStreak: number // длиннейшая серия проигрышей
  first: number | null // unix sec первого сигнала кривой
  last: number | null // unix sec последнего сигнала кривой
  points: EquityPoint[]
}

/** Партия Q3 (tv-research 2026-12-13): пермутационная важность признака
 *  (Permutation Feature Importance, Molnar «Interpretable ML» / scikit-learn)
 *  — ДИАГНОСТИКА, не изменение модели: признак перемешивается в истории
 *  сигналов (детерминированный сдвиг на полвыборки, без случайности), модель
 *  переобучается по ТОЙ ЖЕ честной prequential-схеме с purge, и ΔBrier
 *  показывает, насколько портится Brier. Большой положительный Δ — признак
 *  реально несёт информацию; около нуля/отрицательный — не влияет или мешает. */
export interface PfiRow {
  name: string // человекочитаемое имя признака (STRATEGY_FEATURE_NAMES)
  dBrier: number // brierPerm − база (та же lite-схема без перестановки)
  brierPerm: number // Brier с перемешанным признаком
}

export interface StrategyOut {
  valid: boolean
  trained: number
  scored: number
  accuracy: number | null
  brier: number | null // 0 — идеально, 0.25 — монета
  confBand: number | null // 80%-conformal полоса (±)
  base: number | null // базовая вероятность исхода по вселенной
  library: number // строк с исходами (библиотека обучения)
  knnOn: boolean // kNN-модель активна
  lowData: boolean // scored < LOW_DATA_SCORED
  calibration: CalibrationBucket[]
  signals: SignalPrediction[] // свежие сигналы вселенной (новейшие сначала)
  /** Партия H2: путь исхода сделок (MFE/MAE в ATR, медианные бары до
   *  барьера) по разрешённым сигналам окна — «как реально шли сделки». */
  deal: { n: number; medMfe: number | null; medMae: number | null; medBars: number | null } | null
  /** Партия H2: вин-рейт по дню недели сигнального бара (MSK), Пн–Пт. */
  weekday: { wd: number; label: string; n: number; wins: number; rate: number }[]
  /** Партия P2: equity-кривая по сигналам (бэктест тройного барьера в R) —
   *  накопленная кривая, просадка, серии; null — разрешённых сделок нет. */
  equity: EquityOut | null
  /** Партия Q3: пермутационная важность признаков (PFI) — ΔBrier по каждому
   *  содержательному признаку, сортировка по убыванию вклада; null — scored
   *  < PFI_MIN_SCORED (диагностика на крошечной выборке вводит в заблуждение). */
  pfi: PfiRow[] | null
  /** Партия W3: PSI-дрейф признаков — распределение признака у СВЕЖИХ сигналов
   *  (последние PSI_RECENT_ROWS строк) против обучающей библиотеки
   *  (разрешённые строки до окна). Пороги: <0.1 стабильно, 0.1–0.25 смещение,
   *  >0.25 сильный сдвиг (классическая шкала Siddiqui/Qlik); значения ~ из-за
   *  0.5-псевдосчёта в нулевых бинах. null — окон мало (честный отказ). */
  psi: PsiRow[] | null
  updatedAtMs: number
}

export interface StrategyRun {
  out: StrategyOut
  perSymbolProb: Map<string, number | null>
  perSymbolAbstain: Map<string, boolean>
  /** Партия C1: согласие моделей (логистика vs kNN) на свежем сигнале тикера. */
  perSymbolAgree: Map<string, boolean | null>
}

let cache: { at: number; run: Promise<StrategyRun> } | null = null
const CACHE_MS = 120_000

export function ensureStrategyModel(): Promise<StrategyRun> {
  const now = Date.now()
  if (cache && now - cache.at < CACHE_MS) return cache.run
  const run = doStrategyRun().catch((e) => {
    console.error('[ml-strategy] run failed', e)
    return {
      out: {
        valid: false,
        trained: 0,
        scored: 0,
        accuracy: null,
        brier: null,
        confBand: null,
        base: null,
        library: 0,
        knnOn: false,
        lowData: true,
        calibration: [],
        signals: [],
        deal: null,
        weekday: [],
        equity: null,
        pfi: null,
        psi: null,
        updatedAtMs: Date.now(),
      },
      perSymbolProb: new Map<string, number | null>(),
      perSymbolAbstain: new Map<string, boolean>(),
      perSymbolAgree: new Map<string, boolean | null>(),
    } satisfies StrategyRun
  })
  cache = { at: now, run }
  return run
}

/** Доля покупателей сигнального бара от 10m-учителя пер-символьного пайплайна:
 *  MlState.cvdSeries хранит {t, p} закрытых баров. Признак необязателен —
 *  отсутствие записи (пайплайн ещё не гонялся по тикеру) даёт нейтраль 0. */
async function loadBuyShareMap(symbolId: string): Promise<Map<number, number>> {
  const map = new Map<number, number>()
  try {
    const { db } = await import('@/lib/db')
    const row = await db.mlState.findUnique({ where: { id: `${symbolId}|1D|ml` } })
    if (row) {
      const parsed = JSON.parse(row.state) as { cvdSeries?: { t: number; p: number }[] }
      if (Array.isArray(parsed?.cvdSeries)) {
        for (const e of parsed.cvdSeries) {
          if (e && typeof e.t === 'number' && Number.isFinite(e.p) && e.p > 0 && e.p < 1) {
            map.set(e.t, e.p)
          }
        }
      }
    }
  } catch {
    // признак необязателен — тихий нейтраль
  }
  return map
}

// ---------------------------------------------------------------------------
// Партия Q3: пермутационная важность признаков (PFI) — диагностика модели.
// Строка данных вынесена на уровень модуля, чтобы lite-проход и валидационный
// скрипт работали с одним типом.
// ---------------------------------------------------------------------------

export interface StratRow {
  t: number
  x16: number[] // базовый состав (16)
  buyShareN: number
  y: number | null // null = исход ещё не наступил
  hit: BarrierHit
  atrPct: number
  symbolId: string
  ticker: string
  price: number
  anat: 'D' | 'B' | 'P' | 'DZ' | null
  // партия H2: путь исхода (MFE/MAE в ATR, бары до барьера) и день недели
  mfe: number | null
  mae: number | null
  barsBar: number | null
  wd: number
  // партия P2: R-исход сделки (тейк/стоп/вертикаль) для equity-кривой
  r: number | null
  /** unix sec бара, на котором исход полностью определён (горизонт
   *  STRATEGY_HORIZON торговых баров после сигнала). По нему работает purge
   *  prequential-цикла: метка обучается только когда её барьер уже закрыт. */
  resolveT?: number
}

/** Lite-проход prequential-обучения, в точности повторяющий схему основного
 *  цикла doStrategyRun: purge перекрывающихся меток (строка обучается только
 *  когда её исход разрешён к моменту прогноза текущей), recency decay,
 *  сжатие к базовой вероятности, гейт s.valid (trained ≥ 15). Нужен PFI:
 *  ΔBrier должен сравнивать ПРОХОДЫ ОДНОЙ СХЕМЫ (перестановка — единственная
 *  разница), а не смешивать lite с основным циклом. */
function prequentialLiteBrier(trimmed: number[], xsArr: (number[] | null)[], rows: StratRow[], nowSec: number): number | null {
  const s = freshStrategy()
  let winsRun = 1 // псевдо-счёт Лапласа — как в основном цикле
  let nRun = 2
  let brierSum = 0
  let scoredN = 0
  const pending: { i: number; y: number; resolveT: number }[] = []
  const trainPending = (rec: { i: number; y: number }): void => {
    laplaceSingle(s, xsArr[rec.i] as number[], rec.y, recencyWeight(nowSec, rows[rec.i].t))
    winsRun += rec.y
    nRun += 1
    s.trained += 1
  }
  // сколько pending-меток уже разрешено к моменту barT (без опоры на порядок
  // вставки: у бумаг с пропусками resolveT может идти не монотонно)
  const drainReady = (barT: number): void => {
    for (;;) {
      let ready = -1
      for (let p = 0; p < pending.length; p++) {
        if (pending[p].resolveT <= barT && (ready === -1 || pending[p].resolveT < pending[ready].resolveT)) ready = p
      }
      if (ready === -1) break
      trainPending(pending.splice(ready, 1)[0])
    }
  }
  for (const i of trimmed) {
    const row = rows[i]
    drainReady(row.t)
    const y = row.y
    if (y === null) continue
    const x = xsArr[i]
    if (!x) continue
    if (s.valid) {
      const pModel = sigmoid(logitAt(s.theta, x))
      const base = winsRun / nRun
      const pDisp = (SHRINK_K_LOGIT * base + s.trained * pModel) / (SHRINK_K_LOGIT + s.trained)
      scoredN += 1
      brierSum += (pDisp - y) * (pDisp - y)
    }
    // trading-day purge: метка разрешается временем бара +STRATEGY_HORIZON
    // (для legacy-строк без resolveT — старый календарный фолбэк)
    const resolveT = row.resolveT ?? row.t + STRATEGY_HORIZON * 86_400
    pending.push({ i, y, resolveT })
  }
  drainReady(Infinity)
  return scoredN > 0 ? brierSum / scoredN : null
}

/** Партия Q3: PFI по всем содержательным признакам. Перестановка — детерминированный
 *  сдвиг значений признака на полвыборки среди РАЗРЕШЁННЫХ строк (строки без
 *  исхода в обучении/показе не участвуют, их значения не влияют на Brier).
 *  Без случайности — воспроизводимость между прогонами (тот же принцип, что у
 *  детерминированного k-means-lite режима волатильности). Экспортирована для
 *  валидационного скрипта (read-only, синтетика + живой прогон). */
export function computePfi(trimmed: number[], xsArr: (number[] | null)[], rows: StratRow[], nowSec: number): PfiRow[] | null {
  const resolvedList = trimmed.filter((i) => rows[i].y !== null)
  if (resolvedList.length < PFI_MIN_SCORED) return null
  const base = prequentialLiteBrier(trimmed, xsArr, rows, nowSec)
  if (base === null) return null
  const out: PfiRow[] = []
  for (let j = 1; j < K; j++) {
    // копия матрицы признаков со сдвинутой колонкой j (только разрешённые строки)
    const perm = xsArr.map((x) => (x ? x.slice() : null))
    const vals = resolvedList.map((i) => (xsArr[i] as number[])[j])
    const half = Math.floor(vals.length / 2)
    const rotated = vals.slice(half).concat(vals.slice(0, half))
    resolvedList.forEach((i, k) => {
      ;(perm[i] as number[])[j] = rotated[k]
    })
    const bp = prequentialLiteBrier(trimmed, perm, rows, nowSec)
    if (bp !== null) {
      out.push({ name: STRATEGY_FEATURE_NAMES[j - 1] ?? `Признак ${j}`, dBrier: bp - base, brierPerm: bp })
    }
  }
  out.sort((a, b) => b.dBrier - a.dBrier)
  return out
}

/** Партия W3: PSI-дрейф признаков (Population Stability Index — мониторинг
 *  дрейфа распределений, стандартная практика продакшн-ML). ДИАГНОСТИКА, не
 *  изменение модели: распределение каждого признака у СВЕЖИХ сигналов
 *  (последние PSI_RECENT_ROWS строк trimmed) сравнивается с обучающей
 *  библиотекой (разрешённые строки до свежего окна). Бины — децили базового
 *  окна (обучающей библиотеки); PSI = Σ (p_base − p_recent)·ln(p_base/p_recent)
 *  с 0.5-псевдосчётом в пустых бинах (Laplace-сглаживание, чтобы ln не взрывался:
 *  значения честно помечены «~» в UI). Шкала: <0.1 стабильно, 0.1–0.25 смещение,
 *  >0.25 сильный сдвиг. Постоянный признак (декили выродились) пропускается —
 *  PSI на нём бессмыслен. Экспортирована для scripts/test-party-w.ts. */
export interface PsiRow {
  name: string
  psi: number // 0 — распределения совпадают, >0.25 — сильный сдвиг
  baseN: number // строк в базовом (обучающем) окне
  recentN: number // строк в свежем окне
}

const PSI_RECENT_ROWS = 30 // сколько последних сигналов считаем «свежим окном»
const PSI_MIN_BASE = 80 // ниже — PSI не считается (мало данных для бинов)
const PSI_MIN_RECENT = 15
const PSI_MAX_BINS = 10 // децили базового окна
const PSI_PSEUDO = 0.5 // псевдосчёт в пустых бинах (Laplace)

/** PSI по одному признаку: квантильные бины по базе, доли окон, сумма (p−q)ln(p/q). */
export function psiForColumn(
  baseVals: number[],
  recentVals: number[],
): number | null {
  if (baseVals.length < PSI_MIN_BASE || recentVals.length < PSI_MIN_RECENT) return null
  const baseSorted = [...baseVals].filter(Number.isFinite).sort((a, b) => a - b)
  if (baseSorted.length < PSI_MIN_BASE) return null
  // децильные границы базового окна; вырожденность (константа) → отказ
  const edges: number[] = []
  for (let k = 1; k < PSI_MAX_BINS; k++) {
    const v = baseSorted[Math.floor((baseSorted.length * k) / PSI_MAX_BINS)]
    if (edges.length === 0 || v > edges[edges.length - 1]) edges.push(v)
  }
  if (edges.length < 2) return null // константный признак — PSI бессмыслен
  const nBins = edges.length + 1
  const binOf = (v: number): number => {
    let b = 0
    while (b < edges.length && v > edges[b]) b++
    return b
  }
  const baseCnt = new Array<number>(nBins).fill(0)
  const recentCnt = new Array<number>(nBins).fill(0)
  for (const v of baseVals) if (Number.isFinite(v)) baseCnt[binOf(v)]++
  for (const v of recentVals) if (Number.isFinite(v)) recentCnt[binOf(v)]++
  // 0.5-псевдосчёт: доля никогда не 0/1, ln ограничен; помечаем «~» в UI
  const pBase = baseCnt.map((c) => (c + PSI_PSEUDO) / (baseCnt.reduce((a, b) => a + b, 0) + PSI_PSEUDO * nBins))
  const pRec = recentCnt.map((c) => (c + PSI_PSEUDO) / (recentCnt.reduce((a, b) => a + b, 0) + PSI_PSEUDO * nBins))
  let psi = 0
  for (let b = 0; b < nBins; b++) psi += (pBase[b] - pRec[b]) * Math.log(pBase[b] / pRec[b])
  return psi
}

/** PSI по всем содержательным признакам (j ≥ 1 — колонка 0 это intercept).
 *  База — разрешённые (y ≠ null) строки ДО свежего окна; свежее окно —
 *  последние PSI_RECENT_ROWS строк trimmed по времени сигнала (там и
 *  неразрешённые: модель именно на них сейчас прогнозирует). */
export function computePsi(trimmed: number[], xsArr: (number[] | null)[], rows: StratRow[]): PsiRow[] | null {
  if (trimmed.length < PSI_RECENT_ROWS + PSI_MIN_BASE) return null
  const recent = trimmed.slice(-PSI_RECENT_ROWS)
  const base = trimmed.slice(0, trimmed.length - PSI_RECENT_ROWS).filter((i) => rows[i].y !== null)
  if (base.length < PSI_MIN_BASE) return null
  const out: PsiRow[] = []
  for (let j = 1; j < K; j++) {
    // гард на null-строки базы (аудит 2026-12-15): computePsi экспортирована
    // и для скриптов — несимметричный фильтр ронял весь расчёт на одной null
    const baseVals = base
      .filter((i) => xsArr[i] !== null)
      .map((i) => (xsArr[i] as number[])[j])
      .filter(Number.isFinite)
    const recentVals = recent.map((i) => xsArr[i]).filter((x): x is number[] => x !== null).map((x) => x[j]).filter(Number.isFinite)
    const psi = psiForColumn(baseVals, recentVals)
    if (psi !== null) {
      out.push({ name: STRATEGY_FEATURE_NAMES[j - 1] ?? `Признак ${j}`, psi, baseN: baseVals.length, recentN: recentVals.length })
    }
  }
  out.sort((a, b) => b.psi - a.psi)
  return out
}

async function doStrategyRun(): Promise<StrategyRun> {
  const s = await loadStrategy()
  let engineParams: ReturnType<typeof sanitizeParams>
  try {
    engineParams = (await loadSettings()).engine
  } catch {
    engineParams = sanitizeParams({})
  }
  const symbols = allSymbols()
  const universeSize = Math.max(1, symbols.length)
  const nowSec = Math.floor(Date.now() / 1000)
  const minBarSec = Math.floor((Date.now() - SIGNAL_MAX_AGE_DAYS * 86_400_000) / 1000)

  // интерфейс строки вынесен на уровень модуля (StratRow) — его же используют
  // lite-проход PFI и валидационный скрипт
  const rows: StratRow[] = []
  const detTimes: number[] = [] // все детекции вселенной — для breadth
  const queue = [...symbols]
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    for (;;) {
      const sym = queue.shift()
      if (!sym) break
      try {
        const set = await getCandles(sym.symbolId, '1D', 260)
        if (set.bars.length < 60 || set.source.includes('synthetic')) continue
        const { confirmed } = splitConfirmedBars(set.bars, '1D')
        if (confirmed.length < 60) continue
        const buyMap = await loadBuyShareMap(sym.symbolId)
        // мемоизация через общий типизированный кэш движка: повторные прогоны
        // стратегии по неизменной серии бесплатны
        const eng = runEngineCached({ cacheKey: `strat:${sym.symbolId}`, bars: confirmed, params: engineParams, priceStep: sym.priceStep, eventCap: 2000 })
        const detections: { barTimeSec: number; price: number; ratio: number }[] = []
        for (const ev of eng.events) {
          if (ev.type !== 'MEGA_UP') continue
          const barTimeSec = Math.floor(ev.time / 1000)
          const ratioMatch = /volume ([\d.]+)x/.exec(ev.detail)
          const ratio = ratioMatch ? parseFloat(ratioMatch[1]) : NaN
          detections.push({ barTimeSec, price: ev.price, ratio: Number.isFinite(ratio) ? ratio : 2 })
        }
        for (const det of detections) {
          detTimes.push(det.barTimeSec)
          if (det.barTimeSec < minBarSec) continue
          const idx = confirmed.findIndex((b) => Math.floor(b.time / 1000) === det.barTimeSec)
          if (idx < 0) continue
          const anat = anatomyAtBar(confirmed, idx, engineParams, sym.priceStep)
          const core = signalCore(confirmed, idx, det.ratio, anat)
          if (!core.x) continue
          const bp = buyMap.get(det.barTimeSec)
          const buyShareN = bp !== undefined ? clipF(2 * bp - 1, -1, 1) : 0
          const outcome = barrierOutcome(confirmed, idx, STRATEGY_HORIZON)
          const path = mfeMaeAt(confirmed, idx, STRATEGY_HORIZON)
          // Бар, на котором исход полностью определён: STRATEGY_HORIZON
          // ТОРГОВЫХ баров после сигнала (не 5 календарных дней — выходные
          // растягивают горизонт, и purge по календарю обучал пятничную
          // метку уже в среду, зная бары до пятницы следующей недели).
          const resolveIdx = Math.min(idx + STRATEGY_HORIZON, confirmed.length - 1)
          const resolveT = outcome.y !== null ? Math.floor(confirmed[resolveIdx].time / 1000) : undefined
          rows.push({
            t: det.barTimeSec,
            x16: core.x,
            buyShareN,
            y: outcome.y,
            hit: outcome.y === null ? 'TIME' : outcome.hit,
            atrPct: core.atrPct,
            symbolId: sym.symbolId,
            ticker: sym.ticker,
            price: det.price,
            anat: anat?.kind ?? null,
            mfe: path ? path.mfe : null,
            mae: path ? path.mae : null,
            barsBar: path ? path.barsToBarrier : null,
            wd: mskWeekday(det.barTimeSec * 1000),
            r: outcome.r,
            resolveT,
          })
        }
      } catch {
        // инструмент пропущен тихо (провайдер недоступен и т.п.)
      }
    }
  })
  await Promise.all(workers)

  // breadth: доля вселенной с MEGA_UP за последние ~5 баров (рыночный контекст)
  detTimes.sort((a, b) => a - b)
  const breadthAt = (t: number): number => {
    let count = 0
    for (let i = detTimes.length - 1; i >= 0; i--) {
      if (detTimes[i] <= t - 5 * 86_400) break
      if (detTimes[i] <= t) count += 1
    }
    return Math.min(1, count / universeSize)
  }
  // волатильный режим — причинный фит (аудит 2-a #3): центроиды строки строятся
  // только по сигналам с t' ≤ t. Прежний фит по всей выборке подмешивал в
  // признак строки будущие относительно неё сигналы — прекуеншнел-метрики
  // были оптимистичны. Рефит каждые 20 строк по времени (стоимость ничтожна:
  // k-means-lite ≤ 12 итераций), последний фит — на всю выборку: для самой
  // свежей строки всё уже в прошлом (живой инференс не меняется).
  const REGIME_REFIT_EVERY = 20
  const byT = rows.map((r) => ({ t: r.t, atr: r.atrPct })).sort((a, b) => a.t - b.t)
  const regimeFits: { uptoT: number; fn: (v: number) => number }[] = []
  for (let k = REGIME_REFIT_EVERY; k < byT.length; k += REGIME_REFIT_EVERY) {
    regimeFits.push({ uptoT: byT[k].t, fn: volatilityRegimeFn(byT.slice(0, k + 1).map((e) => e.atr)) })
  }
  if (byT.length > 0) {
    regimeFits.push({ uptoT: byT[byT.length - 1].t, fn: volatilityRegimeFn(byT.map((e) => e.atr)) })
  }
  const regimeFnAt = (t: number): ((v: number) => number) | null => {
    let fn: ((v: number) => number) | null = null
    for (const f of regimeFits) {
      if (f.uptoT > t) break
      fn = f.fn
    }
    return fn
  }

  // сборка полных признаков (19): + buyShareN + breadthN + volRegimeN
  const xs: (number[] | null)[] = rows.map((r) => {
    if (!r.x16) return null
    const rfn = regimeFnAt(r.t)
    if (!rfn) return null // холодный старт: строка раньше первого причинного фита
    const x = [...r.x16, r.buyShareN, clipF(breadthAt(r.t) * 3, 0, 2), clipF(rfn(r.atrPct), -1, 1)]
    return x.every(Number.isFinite) ? x : null
  })
  const okIdx: number[] = []
  for (let i = 0; i < rows.length; i++) if (xs[i]) okIdx.push(i)

  // prequential проход по времени сигнала
  okIdx.sort((a, b) => rows[a].t - rows[b].t)
  const trimmed = okIdx.slice(-MAX_ROWS)

  // --- отказ «нет аналога»: Mahalanobis-дистанция до обучающего облака ---
  const resolvedIdx = trimmed.filter((i) => rows[i].y !== null)
  let abstainThreshold = Infinity
  let mahalanobis: ((x: number[]) => number | null) | null = null
  if (resolvedIdx.length >= ABSTAIN_MIN_ROWS) {
    const n = resolvedIdx.length
    const mu = new Array<number>(K).fill(0)
    for (const i of resolvedIdx) {
      const x = xs[i] as number[]
      for (let j = 0; j < K; j++) mu[j] += x[j] / n
    }
    const cov = new Array<number>(K * K).fill(0)
    for (const i of resolvedIdx) {
      const x = xs[i] as number[]
      for (let a = 0; a < K; a++) {
        const da = x[a] - mu[a]
        for (let b = 0; b < K; b++) cov[a * K + b] += (da * (x[b] - mu[b])) / n
      }
    }
    let trace = 0
    for (let j = 0; j < K; j++) trace += cov[j * K + j]
    const ridge = Math.max(1e-4, (trace / K) * 0.05)
    const reg = cov.slice()
    for (let j = 0; j < K; j++) reg[j * K + j] += ridge
    const d2s: number[] = []
    let ok = true
    for (const i of resolvedIdx) {
      const x = xs[i] as number[]
      const d = x.map((v, j) => v - mu[j])
      const z = choleskySolve(reg, d, K)
      if (!z) {
        ok = false
        break
      }
      d2s.push(d.reduce((acc, v, j) => acc + v * z[j], 0))
    }
    if (ok && d2s.length === n) {
      d2s.sort((a, b) => a - b)
      abstainThreshold = quantileNearest(d2s, ABSTAIN_Q)
      mahalanobis = (x: number[]): number | null => {
        const d = x.map((v, j) => v - mu[j])
        const z = choleskySolve(reg, d, K)
        return z ? d.reduce((acc, v, j) => acc + v * z[j], 0) : null
      }
    }
  }

  // --- prequential обучение + честные метрики показанной политики ---
  let winsRun = 1 // псевдо-счёт Лапласа: база стартует с 0.5
  let nRun = 2
  let brierSum = 0
  const absErrs: number[] = []
  const calib: CalibrationBucket[] = [0, 0.2, 0.4, 0.6, 0.8].map((lo) => ({
    lo,
    hi: lo + 0.2,
    n: 0,
    wins: 0,
    pMean: 0,
  }))
  const pDispOfResolved = new Map<number, number | null>()
  // purge перекрывающихся тройных барьеров (аудит 2-a #1, CRITICAL): метка
  // строки разрешается через STRATEGY_HORIZON баров ('1D' → 5·86400с). Прежде
  // строка обучалась сразу после своего сигнала — модель на шаге t уже знала
  // исходы сделок, физически разрешённых ПОЗЖЕ t (кластеры сигналов по всей
  // вселенной идут с разницей 0–2 дня) — Brier/accuracy были завышены.
  // Теперь строка обучается только когда её исход известен к моменту прогноза
  // текущей строки — тот же принцип, что KNN_PURGE_SEC у kNN-библиотеки.
  // trading-day purge: метка строки разрешается на баре +STRATEGY_HORIZON
  // ТОРГОВЫХ баров (resolveT — время этого бара из confirmed). Календарные
  // 5·86400с ошибались на выходных: пятничный сигнал обучался в среду, хотя
  // его барьер использует бары до пятницы следующей недели (look-ahead).
  const pending: { i: number; y: number; resolveT: number }[] = []
  const trainPending = (rec: { i: number; y: number }): void => {
    laplaceSingle(s, xs[rec.i] as number[], rec.y, recencyWeight(nowSec, rows[rec.i].t))
    winsRun += rec.y
    nRun += 1
    s.trained += 1
  }
  const drainReady = (barT: number): void => {
    for (;;) {
      let ready = -1
      for (let p = 0; p < pending.length; p++) {
        if (pending[p].resolveT <= barT && (ready === -1 || pending[p].resolveT < pending[ready].resolveT)) ready = p
      }
      if (ready === -1) break
      trainPending(pending.splice(ready, 1)[0])
    }
  }
  for (const i of trimmed) {
    const row = rows[i]
    // сперва дотренировать строки, чьи метки разрешены к моменту текущей
    drainReady(row.t)
    const y = row.y
    if (y === null) continue
    const x = xs[i] as number[]
    const eta = logitAt(s.theta, x)
    let pDisp: number | null = null
    if (s.valid) {
      // (n — число строк, обученных ДО этой: честный prequential c purge)
      const pModel = sigmoid(eta)
      const base = winsRun / nRun
      pDisp = (SHRINK_K_LOGIT * base + s.trained * pModel) / (SHRINK_K_LOGIT + s.trained)
      const call = pDisp > 0.5 === (y === 1)
      if (call) s.hits += 1
      s.scored += 1
      brierSum += (pDisp - y) * (pDisp - y)
      absErrs.push(Math.abs(pDisp - y))
      const bucket = calib[Math.min(4, Math.max(0, Math.floor(pDisp * 5)))]
      bucket.n += 1
      bucket.wins += y
      bucket.pMean += (pDisp - bucket.pMean) / bucket.n
    }
    pDispOfResolved.set(i, pDisp)
    const resolveT = row.resolveT ?? row.t + STRATEGY_HORIZON * 86_400
    pending.push({ i, y, resolveT })
  }
  // финал: к концу окна исходы всех строк известны — дотренировать остаток
  // (итоговая модель та же, что жила бы в реальном времени на этой истории)
  drainReady(Infinity)

  // --- kNN-библиотека + потолок дистанции ---
  const libIdx = resolvedIdx
  let knnOn = libIdx.length >= KNN_MIN_LIBRARY
  let knnCeil = Infinity
  if (knnOn) {
    const minDists: number[] = []
    for (const i of libIdx) {
      const xi = xs[i] as number[]
      const ti = rows[i].t
      let md = Infinity
      for (const j of libIdx) {
        if (j === i) continue
        if (Math.abs(rows[j].t - ti) < KNN_PURGE_SEC) continue
        const d = lorentzDist(xi, xs[j] as number[])
        if (d < md) md = d
      }
      if (Number.isFinite(md)) minDists.push(md)
    }
    if (minDists.length >= 10) {
      minDists.sort((a, b) => a - b)
      knnCeil = quantileNearest(minDists, KNN_CEIL_Q)
    } else {
      knnOn = false
    }
  }

  const baseFinal = winsRun / nRun
  const shrunkLogit = (pModel: number, n: number): number =>
    (SHRINK_K_LOGIT * baseFinal + n * pModel) / (SHRINK_K_LOGIT + n)

  const knnProb = (x: number[], t: number): { p: number | null; m: number } => {
    if (!knnOn) return { p: null, m: 0 }
    const neigh: { d: number; y: number }[] = []
    for (const j of libIdx) {
      if (Math.abs(rows[j].t - t) < KNN_PURGE_SEC) continue
      neigh.push({ d: lorentzDist(x, xs[j] as number[]), y: rows[j].y as number })
    }
    if (neigh.length === 0) return { p: null, m: 0 }
    neigh.sort((a, b) => a.d - b.d)
    const top = neigh.slice(0, Math.min(KNN_K, neigh.length))
    if (top[0].d > knnCeil) return { p: null, m: top.length } // нет аналога — честный отказ
    let wSum = 0
    let wySum = 0
    for (const nb of top) {
      const w = 1 / (1 + nb.d)
      wSum += w
      wySum += w * nb.y
    }
    const pRaw = wSum > 0 ? wySum / wSum : 0.5
    return { p: (SHRINK_K_KNN * baseFinal + top.length * pRaw) / (SHRINK_K_KNN + top.length), m: top.length }
  }

  // --- показанные вероятности (новейшие сначала) ---
  const signals: SignalPrediction[] = trimmed
    .slice(-60)
    .reverse()
    .map((i) => {
      const row = rows[i]
      const x = xs[i] as number[]
      const d2 = mahalanobis ? mahalanobis(x) : null
      const abstain = d2 !== null && d2 > abstainThreshold
      if (row.y !== null) {
        // разрешённая строка: prob = её prequential показ (честная история);
        // null — строка обучалась до валидности модели (показа ещё не было)
        const p = pDispOfResolved.get(i) ?? null
        return {
          symbolId: row.symbolId,
          ticker: row.ticker,
          barTime: row.t,
          price: row.price,
          prob: p,
          probLogit: p,
          probKnn: null,
          agree: null,
          abstain,
          resolved: true,
          outcomeUp: row.y === 1,
          hit: row.hit,
          anat: row.anat,
        }
      }
      const pLogit = s.valid ? shrunkLogit(sigmoid(logitAt(s.theta, x)), s.trained) : null
      const knn = knnProb(x, row.t)
      let prob: number | null = null
      let agree: boolean | null = null
      if (pLogit !== null && knn.p !== null) {
        prob = (pLogit + knn.p) / 2
        agree = pLogit > 0.5 === knn.p > 0.5
      } else if (pLogit !== null) {
        prob = pLogit
      } else if (knn.p !== null) {
        prob = knn.p
      }
      return {
        symbolId: row.symbolId,
        ticker: row.ticker,
        barTime: row.t,
        price: row.price,
        prob,
        probLogit: pLogit,
        probKnn: knn.p,
        agree,
        abstain,
        resolved: false,
        outcomeUp: null,
        hit: null,
        anat: row.anat,
      }
    })

  const perSymbolProb = new Map<string, number | null>()
  const perSymbolAbstain = new Map<string, boolean>()
  const perSymbolAgree = new Map<string, boolean | null>()
  for (const sig of signals) {
    // только СВЕЖИЕ (неразрешённые) сигналы: историческая prequential-оценка
    // уже закрытой сделки не должна показываться как P(win) свежего MEGA_UP
    if (sig.resolved) continue
    if (!perSymbolProb.has(sig.symbolId)) {
      perSymbolProb.set(sig.symbolId, sig.abstain || !Number.isFinite(sig.prob ?? NaN) ? null : sig.prob)
      perSymbolAbstain.set(sig.symbolId, sig.abstain)
      perSymbolAgree.set(sig.symbolId, sig.abstain ? null : sig.agree)
    }
  }

  // --- партия H2: путь исхода сделок + вин-рейт по дням недели ---
  const resolvedRows = trimmed.filter((i) => rows[i].y !== null)
  const mfes: number[] = []
  const maes: number[] = []
  const barsArr: number[] = []
  for (const i of resolvedRows) {
    const r = rows[i]
    if (r.mfe !== null && r.mae !== null) {
      mfes.push(r.mfe)
      maes.push(r.mae)
    }
    if (r.barsBar !== null) barsArr.push(r.barsBar)
  }
  const med = (arr: number[]): number | null => {
    if (arr.length === 0) return null
    const s = [...arr].sort((a, b) => a - b)
    return quantileNearest(s, 0.5)
  }
  const deal = resolvedRows.length > 0 ? { n: resolvedRows.length, medMfe: med(mfes), medMae: med(maes), medBars: med(barsArr) } : null
  const wdAgg = new Map<number, { n: number; wins: number }>()
  for (const i of resolvedRows) {
    const r = rows[i]
    if (r.wd < 1 || r.wd > 5) continue // торги Пн–Пт
    const a = wdAgg.get(r.wd) ?? { n: 0, wins: 0 }
    a.n += 1
    a.wins += rows[i].y === 1 ? 1 : 0
    wdAgg.set(r.wd, a)
  }
  const weekday = [1, 2, 3, 4, 5]
    .filter((wd) => wdAgg.has(wd))
    .map((wd) => {
      const a = wdAgg.get(wd)!
      return { wd, label: WD_LABEL[wd], n: a.n, wins: a.wins, rate: a.wins / a.n }
    })

  // --- партия P2: equity-кривая по сигналам (бэктест тройного барьера в R) ---
  // resolvedRows уже отсортированы по времени сигнала (trimmed отсортирован,
  // filter сохраняет порядок) — кривая идёт хронологически, без взгляда в
  // будущее (r считался только по барам ПОСЛЕ сигнального).
  const eqPts: EquityPoint[] = []
  let cumR = 0
  let eqPeak = 0
  let eqMaxDD = 0
  let eqWins = 0
  let grossWin = 0
  let grossLoss = 0
  let curWinStreak = 0
  let curLossStreak = 0
  let maxWinStreak = 0
  let maxLossStreak = 0
  for (const i of resolvedRows) {
    const row = rows[i]
    if (row.r === null || !Number.isFinite(row.r)) continue
    const r = row.r
    cumR += r
    if (r > 0) {
      eqWins += 1
      grossWin += r
      curWinStreak += 1
      curLossStreak = 0
      if (curWinStreak > maxWinStreak) maxWinStreak = curWinStreak
    } else if (r < 0) {
      grossLoss += -r
      curLossStreak += 1
      curWinStreak = 0
      if (curLossStreak > maxLossStreak) maxLossStreak = curLossStreak
    }
    if (cumR > eqPeak) eqPeak = cumR
    if (eqPeak - cumR > eqMaxDD) eqMaxDD = eqPeak - cumR
    eqPts.push({ t: row.t, ticker: row.ticker, symbolId: row.symbolId, hit: row.hit, r, cum: cumR })
  }
  const equity = eqPts.length > 0
    ? {
        n: eqPts.length,
        totalR: cumR,
        winRate: eqWins / eqPts.length,
        pf: grossLoss > 0 ? grossWin / grossLoss : null,
        maxDD: eqMaxDD,
        maxWinStreak,
        maxLossStreak,
        first: eqPts[0].t,
        last: eqPts[eqPts.length - 1].t,
        points: eqPts,
      }
    : null

  const scored = s.scored
  const confBand = scored >= LOW_DATA_SCORED && absErrs.length > 0 ? quantileNearest([...absErrs].sort((a, b) => a - b), 1 - CONF_ALPHA) : null

  // --- партия Q3: пермутационная важность признаков (PFI) ---
  // Диагностика поверх НЕизменённой модели: те же строки, та же prequential-
  // схема (lite-проход), перестановка признака — единственная разница. Стоит
  // копейки: 18 признаков × ~десятки строк × Laplace-шаги 19×19. scored —
  // из основного прохода (гейт «мало данных» честен и здесь).
  const pfi = s.valid ? computePfi(trimmed, xs, rows, nowSec) : null

  // --- партия W3: PSI-дрейф признаков (диагностика, модель не меняется) ---
  // те же trimmed-строки, что у PFI: база = обучающая библиотека (разрешённые
  // строки до свежего окна), свежее окно = последние 30 сигналов вселенной.
  const psi = s.valid ? computePsi(trimmed, xs, rows) : null

  return {
    out: {
      valid: s.valid,
      trained: s.trained,
      scored,
      accuracy: scored > 0 ? s.hits / scored : null,
      brier: scored > 0 ? brierSum / scored : null,
      confBand,
      base: baseFinal,
      library: libIdx.length,
      knnOn,
      lowData: scored < LOW_DATA_SCORED,
      calibration: calib,
      signals,
      deal,
      weekday,
      equity,
      pfi,
      psi,
      updatedAtMs: Date.now(),
    },
    perSymbolProb,
    perSymbolAbstain,
    perSymbolAgree,
  }
}
