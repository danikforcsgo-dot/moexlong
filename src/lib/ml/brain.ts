// ---------------------------------------------------------------------------
// Brain: в каждом закрытии отвечает на два вопроса о каждой из следующих
// пяти свечей — закроется ли она выше (price) и ведут ли её покупатели (flow,
// шаг CVD вверх). На каждый вопрос и каждый горизонт — свои четыре эксперта:
//   • History — как часто приходил каждый ответ (KT, корень дерева);
//   • Sequence — CTW по видам последних свечей;
//   • Neural — tanh-скрытый слой + sigmoid на девяти чтениях свечи (DEKF);
//   • Recent — partition tree weighting (следует за сменой рынка).
// Миксер взвешивает экспертов доверием, заработанным на этом вопросе
// (правило Байеса + fixed share 1/(n+1)). Прогноз оценивается при закрытии
// его свечи ДО обучения экспертов (prequential), и заявки brains проверяются
// против простого угадывания (History), тест на 5% уровне — по discordant
// парам (точный биномиальный).
// ---------------------------------------------------------------------------

import { binomialTestDiscordant } from './math'
import { newForecastNet, fnetLearn, fnetLogit, type FNetState } from './split'
import {
  newContextTree,
  treePlace,
  treeForecast,
  treeHistory,
  treeAbsorb,
  newPartition,
  partitionOdds,
  partitionAbsorb,
  type TreeState,
  type PartitionState,
} from './tree'

export const OUTCOME_DOWN = 0
export const OUTCOME_UP = 1
export const OUTCOMES = 2
export const EXPERTS = 4
export const HORIZONS = 5
export const RECENT_CALLS = 10

interface ForecastRec {
  bar: number // bar index of the closed candle the forecast was made on
  readings: number[]
  context: number[]
  known: number
  oddsHistory: number[]
  oddsSequence: number[]
  oddsNeural: number[]
  oddsRecent: number[]
  up: number // the brain's odds of up
  callUp: boolean
  countUp: boolean // plain guessing's call (History's likelier answer)
}

interface QuestionState {
  horizon: number
  tree: TreeState
  net: FNetState
  phases: PartitionState
  trust: number[]
  /** Окно последних RECENT_CALLS оценённых записей: для каждой — угадал ли
   *  каждый эксперт (паттерн ML Adaptive DMI: recency decay + softmax поверх
   *  байесовского доверия). Поле опционально — состояния, сохранившиеся до
   *  этой версии, мигрируют пустым окном в loadMlState. */
  expertRecent?: boolean[][]
  waiting: ForecastRec[]
  scored: number
  hits: number
  countHits: number
  brainOnly: number
  countOnly: number
  recent: boolean[]
  up: number | null // the live forecast's odds of up (null while broken)
  strong: boolean
}

function newQuestion(horizon: number): QuestionState {
  return {
    horizon,
    tree: newContextTree(OUTCOMES),
    net: newForecastNet(9), // width = inputs = READINGS
    phases: newPartition(OUTCOMES),
    trust: new Array<number>(EXPERTS).fill(1 / EXPERTS),
    expertRecent: [],
    waiting: [],
    scored: 0,
    hits: 0,
    countHits: 0,
    brainOnly: 0,
    countOnly: 0,
    recent: [],
    up: null,
    strong: false,
  }
}

// Паттерн ML Adaptive DMI: свежие результаты эксперта важнее давних. Окно
// последних оценок каждого эксперта (угадал/мимо) мягко смешивается с
// байесовским доверием: w = (1−λ)·trust + λ·softmax(точность/T). Пока окно
// короткое (< 3 оценок) — чистое байесовское доверие.
const RECENT_LAMBDA = 0.3
const RECENT_TEMPERATURE = 0.25
const RECENT_MIN_SCORES = 3

function mixedWeights(q: QuestionState): number[] {
  const recent = q.expertRecent ?? []
  if (recent.length < RECENT_MIN_SCORES) return q.trust.slice()
  const acc = [0, 1, 2, 3].map((i) => recent.reduce((a, r) => a + (r[i] ? 1 : 0), 0) / recent.length)
  const mx = Math.max(...acc)
  const exps = acc.map((a) => Math.exp((a - mx) / RECENT_TEMPERATURE))
  const sum = exps.reduce((a, b) => a + b, 0)
  return [0, 1, 2, 3].map((i) => (1 - RECENT_LAMBDA) * q.trust[i] + RECENT_LAMBDA * (exps[i] / sum))
}

// Scores the forecast made `horizon` bars before against the answer that came,
// then lets the experts learn that answer (settle()).
function settle(q: QuestionState, answer: number | null, barIndex: number): void {
  while (q.waiting.length > 0 && barIndex - q.waiting[0].bar >= q.horizon) {
    const made = q.waiting.shift() as ForecastRec
    if (barIndex - made.bar === q.horizon) {
      if (answer !== null) {
        const cameUp = answer === OUTCOME_UP
        const brainRight = made.callUp === cameUp
        const countRight = made.countUp === cameUp
        q.scored += 1
        if (brainRight) q.hits += 1
        if (countRight) q.countHits += 1
        if (brainRight && !countRight) q.brainOnly += 1
        if (countRight && !brainRight) q.countOnly += 1
        if (q.recent.length === RECENT_CALLS) q.recent.shift()
        q.recent.push(brainRight)
        // окно «кто угадал» по каждому эксперту — сырьё recency-смесителя
        if (!Array.isArray(q.expertRecent)) q.expertRecent = []
        const calls = [made.oddsHistory, made.oddsSequence, made.oddsNeural, made.oddsRecent].map(
          (o) => (o[OUTCOME_UP] > 0.5) === cameUp,
        )
        q.expertRecent.push(calls)
        if (q.expertRecent.length > RECENT_CALLS) q.expertRecent.shift()
        // Bayesian trust update by the odds each expert gave the answer, then
        // fixed share 1/(scored+1) spread evenly.
        const grown = [
          q.trust[0] * made.oddsHistory[answer],
          q.trust[1] * made.oddsSequence[answer],
          q.trust[2] * made.oddsNeural[answer],
          q.trust[3] * made.oddsRecent[answer],
        ]
        const whole = grown[0] + grown[1] + grown[2] + grown[3]
        const share = 1 / (q.scored + 1)
        for (let i = 0; i < EXPERTS; i++) {
          const g = whole > 0 ? grown[i] / whole : 1 / EXPERTS
          q.trust[i] = (1 - share) * g + share / EXPERTS
        }
        // Only now the experts learn that candle.
        treePlace(q.tree, made.context, made.known)
        treeAbsorb(q.tree, answer)
        fnetLearn(q.net, made.readings, answer === OUTCOME_UP ? 1 : 0)
        partitionAbsorb(q.phases, answer)
      }
    }
  }
}

// Forecasts the answer about the candle `horizon` bars ahead (ask()).
function ask(q: QuestionState, readings: number[], context: number[], known: number, barIndex: number): void {
  treePlace(q.tree, context, known)
  const oddsHistory = treeHistory(q.tree)
  const oddsSequence = treeForecast(q.tree)
  const upNet = 1 / (1 + Math.exp(-fnetLogit(q.net, readings)))
  const oddsNeural = [1 - upNet, upNet]
  const oddsRecent = partitionOdds(q.phases)
  const wts = mixedWeights(q)
  let up = 0
  for (let i = 0; i < EXPERTS; i++) {
    const odds = [oddsHistory, oddsSequence, oddsNeural, oddsRecent][i]
    up += wts[i] * odds[OUTCOME_UP]
  }
  const upHistory = oddsHistory[OUTCOME_UP]
  q.up = up
  q.strong = Math.max(up, 1 - up) > Math.max(upHistory, 1 - upHistory)
  q.waiting.push({
    bar: barIndex,
    readings,
    context: context.slice(0, 4),
    known,
    oddsHistory,
    oddsSequence,
    oddsNeural,
    oddsRecent,
    up,
    callUp: up > 0.5,
    countUp: upHistory > 0.5,
  })
  if (q.waiting.length > HORIZONS * 4) q.waiting.shift() // hard bound on the queue
}

export interface BrainState {
  priceQs: QuestionState[]
  flowQs: QuestionState[]
  kinds: number[] // kinds of the latest candles, newest first
  kindsKnown: number
  upStepSum: number
  upSteps: number
  downStepSum: number
  downSteps: number
  barIndex: number
}

export function newBrain(): BrainState {
  return {
    priceQs: Array.from({ length: HORIZONS }, (_, i) => newQuestion(i + 1)),
    flowQs: Array.from({ length: HORIZONS }, (_, i) => newQuestion(i + 1)),
    kinds: new Array<number>(newContextTree(2).depth).fill(0),
    kindsKnown: 0,
    upStepSum: 0,
    upSteps: 0,
    downStepSum: 0,
    downSteps: 0,
    barIndex: 0,
  }
}

export interface BarAnswers {
  flatPrice: number | null
  flatCvd: number | null
  readings: number[] | null
}

// One closed candle through the brain: settle the older forecasts, learn, then
// ask about the candles ahead. A candle without steps breaks the sequence.
export function brainProcessBar(b: BrainState, a: BarAnswers): void {
  b.barIndex += 1
  const barIndex = b.barIndex
  // A candle without both steps breaks the sequence: the context starts again
  // after it, and no forecast is told until a candle with both closes.
  if (a.flatPrice === null || a.flatCvd === null || !a.readings) {
    b.kindsKnown = 0
    for (const q of [...b.priceQs, ...b.flowQs]) q.up = null
    return
  }
  const priceAnswer: number | null = a.flatPrice > 0 ? OUTCOME_UP : a.flatPrice < 0 ? OUTCOME_DOWN : null
  const flowAnswer: number | null = a.flatCvd > 0 ? OUTCOME_UP : a.flatCvd < 0 ? OUTCOME_DOWN : null
  for (let i = 0; i < HORIZONS; i++) {
    settle(b.priceQs[i], priceAnswer, barIndex)
    settle(b.flowQs[i], flowAnswer, barIndex)
  }
  // The candle's kind: the quadrant of (price step, CVD step).
  const kindNow =
    a.flatCvd > 0 ? (a.flatPrice > 0 ? 0 : 1) : a.flatPrice < 0 ? 2 : 3
  b.kinds.unshift(kindNow)
  b.kinds.pop()
  b.kindsKnown = a.flatCvd !== 0 ? Math.min(b.kindsKnown + 1, b.kinds.length) : 0
  const known = Math.min(b.kindsKnown, b.priceQs[0].tree.depth)
  for (let i = 0; i < HORIZONS; i++) {
    ask(b.priceQs[i], a.readings, b.kinds, known, barIndex)
    ask(b.flowQs[i], a.readings, b.kinds, known, barIndex)
  }
}

// Kind names (shared with the wave map), index per kindOf(x = price, y = cvd).
export const KIND_NAMES_RU = [
  'бычья конвергенция',
  'бычья дивергенция',
  'медвежья конвергенция',
  'медвежья дивергенция',
] as const

// ---------------------------------------------------------------------------
// Snapshot for the API
// ---------------------------------------------------------------------------

export interface ForecastOut {
  horizon: number
  priceUp: number | null
  priceCall: 'up' | 'down' | null
  flowUp: number | null
  flowCall: 'up' | 'down' | null
  strong: boolean
}

export interface RecordOut {
  scored: number
  hits: number
  countHits: number
  brainOnly: number
  countOnly: number
  recent: boolean[]
  pValue: number
  significant: boolean
}

export interface BrainOut {
  forecasts: ForecastOut[]
  priceRecord: RecordOut
  flowRecord: RecordOut
  priceTrust: number[]
  flowTrust: number[]
  trainedBars: number
}

function recordOf(qs: QuestionState[]): RecordOut {
  const acc = qs.reduce(
    (a, q) => ({
      scored: a.scored + q.scored,
      hits: a.hits + q.hits,
      countHits: a.countHits + q.countHits,
      brainOnly: a.brainOnly + q.brainOnly,
      countOnly: a.countOnly + q.countOnly,
    }),
    { scored: 0, hits: 0, countHits: 0, brainOnly: 0, countOnly: 0 },
  )
  // Discordant-пары разных горизонтов перекрываются во времени (один бар даёт
  // 5 прогнозов), поэтому один общий биномиальный тест по сумме завышал
  // значимость. Считаем p по каждому горизонту и применяем поправку Бонферрони
  // на 5 горизонтов: significant требует согласованного перевеса над угадыванием.
  const pByHorizon = qs.map((q) => binomialTestDiscordant(q.brainOnly, q.brainOnly + q.countOnly))
  const p = Math.min(1, HORIZONS * Math.min(...pByHorizon))
  return {
    ...acc,
    recent: qs[0].recent.slice(),
    pValue: p,
    significant: p < 0.05 && acc.scored >= 30,
  }
}

export function brainSnapshot(b: BrainState): BrainOut {
  const forecasts: ForecastOut[] = []
  for (let i = 0; i < HORIZONS; i++) {
    const p = b.priceQs[i]
    const f = b.flowQs[i]
    forecasts.push({
      horizon: i + 1,
      priceUp: p.up,
      priceCall: p.up === null ? null : p.up > 0.5 ? 'up' : 'down',
      flowUp: f.up,
      flowCall: f.up === null ? null : f.up > 0.5 ? 'up' : 'down',
      strong: p.strong || f.strong,
    })
  }
  return {
    forecasts,
    priceRecord: recordOf(b.priceQs),
    flowRecord: recordOf(b.flowQs),
    priceTrust: avgTrust(b.priceQs),
    flowTrust: avgTrust(b.flowQs),
    trainedBars: b.barIndex,
  }
}

function avgTrust(qs: QuestionState[]): number[] {
  const sum = new Array<number>(EXPERTS).fill(0)
  for (const q of qs) for (let i = 0; i < EXPERTS; i++) sum[i] += q.trust[i]
  return sum.map((s) => s / qs.length)
}

// Expected CVD step of a forecast (up·meanUp − (1−up)·meanDown) — kept for
// display parity with the lanes.
export function expectedStep(up: number, meanUp: number, meanDown: number): number {
  return up * meanUp - (1 - up) * meanDown
}
