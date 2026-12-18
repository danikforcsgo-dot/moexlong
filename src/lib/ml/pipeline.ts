// ---------------------------------------------------------------------------
// Пайплайн ML «Vol.SML наш лад» для одного символа (ТФ 1D).
//
// Поток на каждый закрытый дневной бар (prequential — всё оценивается ДО
// обучения на этом баре):
//   1. учитель: доля покупателей дня. Учитель — 10m-«движок»: логистическая
//      модель (1, z, l, z·l) на детях дня, обучаемая на CLV-долях 10m-свечей
//      (close-location assumption, как в режиме «order flow off» оригинала).
//      Без валидного движка или детей — собственная CLV-доля дня;
//   2. три модели читают признаки дня (z, l, z·l, c), победитель по
//      prequential log loss даёт P; buy = V·P, sell = V·(1−P). До первой
//      валидной модели P = учитель (наша адаптация: волны/CVD живут с бара 1);
//   3. волны: линии price/CVD, качки гэпа, виды волн;
//   4. brain: settle старых прогнозов (оценка + обучение экспертов), затем
//      ask — прогнозы на 5 свечей вперёд по обоим вопросам.
//
// Состояние персистентно в MlState («moex:SBER|1D|ml») — обучение переживает
// рестарты, как и настройки терминала. Инкрементально: обрабатываются только
// бары после state.lastBar.
// ---------------------------------------------------------------------------

import { getCandles, splitConfirmedBars } from '@/lib/data'
import type { Bar } from '@/lib/types'
import {
  crossEntropy,
  logStep,
  closeLocationCentered,
  closeLocationShare,
  sigmoid,
  surprise,
  straightness,
  rankCoordinate,
  tanhSafe,
} from './math'
import {
  newStudent,
  teachStudent,
  studentLogit,
  newNet,
  netLearn,
  netLogit,
  laplaceBatch,
  pickModel,
  type StudentState,
  type NetState,
  type ModelKind,
  type StudentRow,
} from './split'
import { newBrain, brainProcessBar, brainSnapshot, type BrainState, type BrainOut } from './brain'
import { newWaves, wavesStep, wavesSnapshot, kindOf, type WavesState, type WavesOut } from './waves'
import { mriLite, type MriOut } from './mri'

export const ML_STATE_VERSION = 3
const TRAIN_BARS = 600 // глубина первого прогона (дневные бары)
const CVD_SERIES_CAP = 240
const LTF_IDENTIFY_ROWS = 24 // строк достаточно, чтобы идентифицировать 4 веса

interface RunningStats {
  sumSq: number
  nSq: number
  sumVol: number
  nVol: number
}

export interface MlSymbolState {
  v: number // ML_STATE_VERSION
  lastBar: number // unix sec of the last processed confirmed bar
  prevClose: number
  chart: RunningStats // featZ / featL rulers
  ltf: {
    stud: StudentState // k=4: [1, z, l, z·l]
    stats: RunningStats
    dayCount: number
  }
  logit: StudentState // k=5
  calib: StudentState // k=2 (calibrates the CLV law)
  net: NetState
  netRival: NetState | null
  netScore: number // prequential score of the split network (separate from loss)
  brain: BrainState
  waves: WavesState
  cvdSeries: { t: number; p: number; cvd: number; buy: number; sell: number }[]
  trainedBars: number
  taughtCount: number
  lastWinner: ModelKind | null
  lastTeacher: '10m' | 'clv' | null
  // Последнее состояние волн/ленты (опционально — старые состояния без полей
  // мигрируют лениво): повторный вызов без нового бара больше не теряет
  // текущие волны и lastFlat в снимке
  lastFlat?: { price: number | null; cvd: number | null } | null
  lastForming?: { x: number | null; y: number | null }
  lastKind?: number | null
}

function freshState(): MlSymbolState {
  return {
    v: ML_STATE_VERSION,
    lastBar: 0,
    prevClose: 0,
    chart: { sumSq: 0, nSq: 0, sumVol: 0, nVol: 0 },
    ltf: { stud: newStudent(4), stats: { sumSq: 0, nSq: 0, sumVol: 0, nVol: 0 }, dayCount: 0 },
    logit: newStudent(5),
    calib: newStudent(2),
    net: newNet(1, 3),
    netRival: newNet(2, 3),
    netScore: 0,
    brain: newBrain(),
    waves: newWaves(),
    cvdSeries: [],
    trainedBars: 0,
    taughtCount: 0,
    lastWinner: null,
    lastTeacher: null,
  }
}

// ---------------------------------------------------------------------------
// Persist
// ---------------------------------------------------------------------------

async function loadMlState(symbolId: string): Promise<MlSymbolState> {
  try {
    const { db } = await import('@/lib/db')
    const row = await db.mlState.findUnique({ where: { id: `${symbolId}|1D|ml` } })
    if (row) {
      const parsed = JSON.parse(row.state) as MlSymbolState
      // Полная проверка формы: синтаксически валидный JSON с тем же v, но без
      // обязательных подобъектов (brain/logit/calib/net/waves/ltf) ронял
      // каждый doRun → постоянный 500. Повреждённое состояние → freshState.
      const shapeOk =
        parsed &&
        parsed.v === ML_STATE_VERSION &&
        typeof parsed.lastBar === 'number' &&
        parsed.ltf?.stud &&
        parsed.logit &&
        Array.isArray(parsed.logit.theta) &&
        parsed.calib &&
        Array.isArray(parsed.calib.theta) &&
        parsed.net &&
        Array.isArray(parsed.net.theta) &&
        parsed.brain &&
        parsed.waves &&
        Array.isArray(parsed.cvdSeries)
      if (shapeOk) {
        // миграция старых состояний: поле expertRecent brain-миксера появилось
        // позже (recency + softmax, паттерн ML Adaptive DMI) — пустое окно,
        // миксер стартует на чистом байесовском доверии
        if (parsed.brain) {
          for (const q of [...(parsed.brain.priceQs ?? []), ...(parsed.brain.flowQs ?? [])]) {
            if (q && !Array.isArray(q.expertRecent)) q.expertRecent = []
          }
        }
        return parsed
      }
    }
  } catch (e) {
    console.error('[ml] loadMlState failed — fresh state', e)
  }
  return freshState()
}

async function saveMlState(symbolId: string, st: MlSymbolState): Promise<void> {
  const { db } = await import('@/lib/db')
  const payload = JSON.stringify(st)
  await db.mlState.upsert({
    where: { id: `${symbolId}|1D|ml` },
    create: { id: `${symbolId}|1D|ml`, state: payload },
    update: { state: payload },
  })
}

// Single-flight per symbol: concurrent /api/ml calls share one run.
const inFlight = new Map<string, Promise<MlSnapshot>>()

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

export interface SplitOut {
  winner: ModelKind | null
  valid: { logit: boolean; calib: boolean; net: boolean }
  losses: { logit: number; calib: number; net: number } // avg per-bar cross-entropy
  width: number // current split network width
  teacher: '10m' | 'clv' | null
  buyShare: number | null // last closed bar
  buyVol: number | null
  sellVol: number | null
  volume: number | null
}

export interface MlSnapshot {
  symbolId: string
  interval: '1D'
  updatedAtMs: number
  trainedBars: number
  barsAvailable: number
  firstBarTime: number | null
  lastBarTime: number | null
  lastBarClose: number | null
  split: SplitOut
  brain: BrainOut
  waves: WavesOut
  cvdSeries: MlSymbolState['cvdSeries']
  lastFlat: { price: number | null; cvd: number | null } | null
  mri: MriOut
}

export async function runMlPipeline(symbolId: string): Promise<MlSnapshot> {
  const running = inFlight.get(symbolId)
  if (running) return running
  const p = doRun(symbolId).finally(() => inFlight.delete(symbolId))
  inFlight.set(symbolId, p)
  return p
}

interface Kid {
  v: number
  r: number
  y: number // CLV share of the 10m candle
  z: number // filled when read
  l: number
}

async function doRun(symbolId: string): Promise<MlSnapshot> {
  const st = await loadMlState(symbolId)

  const [day, ltfRaw] = await Promise.all([getCandles(symbolId, '1D', TRAIN_BARS + 40), getCandles(symbolId, '10m', 2200)])
  // Доктрина «синтетика запрещена» (аудит консилиума — найдено при верификации):
  // analysis/scan/signal-monitor отказываются считать по выдуманным барам, а
  // pipeline молча обучался на synthetic-свечах (провайдеры недоступны + кеш
  // пуст) и персистил MlState фикцией. ML обязан держать тот же гвард.
  if (day.source.includes('synthetic') || ltfRaw.source.includes('synthetic')) {
    throw new Error('synthetic-refused: providers down and cache empty — ML training on fabricated bars is forbidden')
  }
  const { confirmed } = splitConfirmedBars(day.bars, '1D')
  const ltfConfirmed = splitConfirmedBars(ltfRaw.bars, '10m').confirmed
  if (confirmed.length < 30) {
    // недостаточно данных для осмысленного обучения — отдаём снимок как есть
    return snapshotFor(
      symbolId,
      st,
      confirmed,
      st.lastFlat ?? null,
      st.lastForming ?? { x: null, y: null },
      st.lastKind ?? null,
      mriLite(symbolId, confirmed),
    )
  }

  // Лог-шаги всей 10m-серии (ln c/c[1], как logStep оригинала).
  const steps10: number[] = ltfConfirmed.map((k, j) => (j === 0 ? NaN : logStep(k.close, ltfConfirmed[j - 1].close)))

  // Дети дня: 10m-бары между открытием дня и открытием следующего дня —
  // не зависим от конвенции провайдера о границе дневной свечи.
  const children: Kid[][] = new Array(confirmed.length).fill(null).map(() => [])
  {
    let ptr = 0
    for (let i = 0; i < confirmed.length; i++) {
      const start = confirmed[i].time
      const end = i + 1 < confirmed.length ? confirmed[i + 1].time : confirmed[i].time + 86_400_000
      while (ptr < ltfConfirmed.length && ltfConfirmed[ptr].time < start) ptr++
      let j = ptr
      while (j < ltfConfirmed.length && ltfConfirmed[j].time < end) j++
      const kids: Kid[] = []
      for (let k = ptr; k < j; k++) {
        const v = ltfConfirmed[k].volume
        const r = steps10[k]
        if (!(v > 0) || !Number.isFinite(r)) continue
        kids.push({
          v,
          r,
          y: closeLocationShare(ltfConfirmed[k].high, ltfConfirmed[k].low, ltfConfirmed[k].close),
          z: NaN,
          l: NaN,
        })
      }
      children[i] = kids
      ptr = j
    }
  }

  // Точка старта прогона: инкрементально после lastBar, иначе — хвост TRAIN_BARS.
  let startIdx = 1
  if (st.lastBar > 0) {
    startIdx = confirmed.findIndex((b) => b.time > st.lastBar * 1000)
    if (startIdx < 0) startIdx = confirmed.length // всё уже обработано
  } else {
    startIdx = Math.max(1, confirmed.length - TRAIN_BARS + 1)
  }
  if (startIdx > 0 && startIdx < confirmed.length && st.prevClose === 0) {
    st.prevClose = confirmed[startIdx - 1].close
  }

  let lastFlat: { price: number | null; cvd: number | null } | null = null
  let lastForming: { x: number | null; y: number | null } | null = null
  let lastKind: number | null = null

  for (let i = startIdx; i < confirmed.length; i++) {
    const bar = confirmed[i]
    const close = bar.close
    const chartStep = logStep(close, st.prevClose)
    st.prevClose = close

    // ── 1. Учитель: 10m-движок по детям дня ──
    const kids = children[i]
    let teacher = NaN
    let teacherTf: '10m' | 'clv' = 'clv'
    const ltfRows: StudentRow[] = []
    for (const kid of kids) {
      // признаки ребёнка — по статистике ДО этого ребёнка (порядок оригинала)
      if (st.ltf.stats.nSq > 0 && st.ltf.stats.sumSq > 0) kid.z = kid.r / Math.sqrt(st.ltf.stats.sumSq / st.ltf.stats.nSq)
      if (st.ltf.stats.nVol > 0) kid.l = Math.log(kid.v / (st.ltf.stats.sumVol / st.ltf.stats.nVol))
      // статистика обновляется ПОСЛЕ чтения ребёнка
      st.ltf.stats.sumSq += kid.r * kid.r
      st.ltf.stats.nSq += 1
      st.ltf.stats.sumVol += kid.v
      st.ltf.stats.nVol += 1
      if (Number.isFinite(kid.z) && Number.isFinite(kid.l) && Number.isFinite(kid.y)) {
        ltfRows.push({ x: [1, kid.z, kid.l, kid.z * kid.l], v: kid.v, y: kid.y })
      }
    }
    if (st.ltf.stud.valid && kids.length > 0) {
      let num = 0
      let den = 0
      for (const kid of kids) {
        if (!Number.isFinite(kid.z) || !Number.isFinite(kid.l)) continue
        num += kid.v * sigmoid(studentLogit(st.ltf.stud, [1, kid.z, kid.l, kid.z * kid.l]))
        den += kid.v
      }
      if (den > 0) {
        teacher = num / den
        teacherTf = '10m'
      }
    }
    if (!Number.isFinite(teacher)) {
      // наш лад: без валидного учителя доля = CLV-доля самой дневной свечи
      teacher = closeLocationShare(bar.high, bar.low, close)
      teacherTf = 'clv'
    }
    // обучение 10m-движка на детях закрытого дня
    st.ltf.dayCount += 1
    if (ltfRows.length > 0) {
      if (!st.ltf.stud.valid) {
        st.ltf.stud.rows.push(...ltfRows)
        if (st.ltf.stud.rows.length > 2000) st.ltf.stud.rows.splice(0, st.ltf.stud.rows.length - 2000)
        if (st.ltf.stud.rows.length >= LTF_IDENTIFY_ROWS) {
          // первичная идентификация — от нулевой априорной информации (Q=0)
          const zeroInfo = new Array<number>(15).fill(0)
          const [th, inf, ok] = laplaceBatch(st.ltf.stud.rows, st.ltf.stud.theta, zeroInfo, { ridge: 1e-6 })
          if (ok) {
            st.ltf.stud.theta = th
            st.ltf.stud.info = inf
            st.ltf.stud.valid = true
            st.ltf.stud.rows = [] // после первой идентификации — только Laplace (порядок оригинала)
          } else {
            // строк ещё недостаточно для положительно определённого гессиана —
            // оставляем накопление и попробуем на следующем дне
            st.ltf.stud.rows.splice(0, st.ltf.stud.rows.length - 2000)
          }
        }
      } else {
        for (const row of ltfRows) teachStudent(st.ltf.stud, row, st.ltf.dayCount)
      }
    }

    // ── 2. Признаки дня и три модели ──
    const featZ =
      Number.isFinite(chartStep) && st.chart.nSq > 0 && st.chart.sumSq > 0
        ? chartStep / Math.sqrt(st.chart.sumSq / st.chart.nSq)
        : NaN
    const featL = bar.volume > 0 && st.chart.nVol > 0 ? Math.log(bar.volume / (st.chart.sumVol / st.chart.nVol)) : NaN
    const featC = closeLocationCentered(bar.high, bar.low, close)
    const featOk = Number.isFinite(featZ) && Number.isFinite(featL) && Number.isFinite(featC)

    let winner: ModelKind | null = null
    let winEta = NaN
    if (featOk) {
      const y = Math.min(Math.max(teacher, 0.001), 0.999)
      const xLogit = [1, featZ, featL, featZ * featL, featC]
      const clvLogit = Math.log(y / (1 - y))
      const xCalib = [1, clvLogit]
      const etaLogit = studentLogit(st.logit, xLogit)
      const etaCalib = studentLogit(st.calib, xCalib)
      const etaNet = netLogit(st.net, [featZ, featL, featC])
      // победитель — на прошлых свечах (оценка текущей ещё не добавлена)
      winner = pickModel([
        { kind: 'logit', valid: st.logit.valid, score: st.logit.score },
        { kind: 'calib', valid: st.calib.valid, score: st.calib.score },
        { kind: 'net', valid: st.net.seen >= st.net.theta.length, score: st.netScore },
      ])
      winEta = winner === 'logit' ? etaLogit : winner === 'calib' ? etaCalib : winner === 'net' ? etaNet : NaN

      // prequential: оценка ДО обучения
      st.logit.score += crossEntropy(etaLogit, y)
      st.calib.score += crossEntropy(etaCalib, y)
      st.netScore += crossEntropy(etaNet, y)
      // затем обучение
      teachStudent(st.logit, { x: xLogit, v: 1, y }, st.taughtCount + 1)
      teachStudent(st.calib, { x: xCalib, v: 1, y }, st.taughtCount + 1)
      netLearn(st.net, [featZ, featL, featC], y)
      if (st.netRival) netLearn(st.netRival, [featZ, featL, featC], y)
      // продвижение двойной сети (как в оригинале, рост до ширины 4)
      if (st.netRival && st.netRival.seen >= st.netRival.theta.length && st.netRival.loss < st.net.loss && st.net.width < 4) {
        const carried = st.netScore
        st.net = st.netRival
        st.net.loss = 0
        st.netScore = carried
        const nextWidth = st.net.width * 2
        st.netRival = nextWidth <= 4 ? newNet(nextWidth, 3) : null
      }
      st.taughtCount += 1
    }

    // P свечи: победитель, а до его валидности — учитель (CLV-закон)
    const P = winner !== null && Number.isFinite(winEta) ? sigmoid(winEta) : Math.min(Math.max(teacher, 0.02), 0.98)
    const buyVol = bar.volume * P
    const sellVol = bar.volume * (1 - P)
    const delta = buyVol - sellVol

    // ── 3. Волны ──
    const w = wavesStep(st.waves, i, close, bar.volume, chartStep, delta)
    lastFlat = { price: w.flatPrice, cvd: w.flatCvd }
    lastForming = { x: w.formingX, y: w.formingY }
    lastKind = w.flatPrice !== null && w.flatCvd !== null ? kindOf(w.flatPrice, w.flatCvd) : null
    st.lastFlat = lastFlat
    st.lastForming = lastForming
    st.lastKind = lastKind

    // ── 4. Brain ──
    const inStep = w.flatPrice !== null ? tanhSafe(w.flatPrice) : NaN
    const inVolume = tanhSafe(featL)
    const inLean = 2 * P - 1
    const inHidden = surprise(teacher, Number.isFinite(winEta) ? winEta : 0)
    const inPath = kids.length > 0 ? straightness(kids.map((k) => k.r)) : 0
    const inWaveX = w.formingX !== null && st.waves.waveSizesX.length > 0 ? rankCoordinate(w.formingX, st.waves.waveSizesX) : 0
    const inWaveY = w.formingY !== null && st.waves.waveSizesY.length > 0 ? rankCoordinate(w.formingY, st.waves.waveSizesY) : 0
    const readings =
      Number.isFinite(inStep) &&
      Number.isFinite(inVolume) &&
      Number.isFinite(featC) &&
      Number.isFinite(inLean) &&
      Number.isFinite(inHidden) &&
      Number.isFinite(inPath)
        ? [inStep, inVolume, inStep * inVolume, featC, inLean, inHidden, inPath, inWaveX, inWaveY]
        : null
    brainProcessBar(st.brain, { flatPrice: w.flatPrice, flatCvd: w.flatCvd, readings })
    // ожидаемые шаги CVD (для паритета с lanes)
    if (w.flatCvd !== null) {
      if (w.flatCvd > 0) {
        st.brain.upStepSum += w.flatCvd
        st.brain.upSteps += 1
      } else if (w.flatCvd < 0) {
        st.brain.downStepSum += -w.flatCvd
        st.brain.downSteps += 1
      }
    }

    // статистика признаков обновляется ПОСЛЕ чтения бара
    if (Number.isFinite(chartStep)) {
      st.chart.sumSq += chartStep * chartStep
      st.chart.nSq += 1
    }
    if (bar.volume > 0) {
      st.chart.sumVol += bar.volume
      st.chart.nVol += 1
    }

    st.cvdSeries.push({ t: Math.floor(bar.time / 1000), p: P, cvd: st.waves.cvdPath, buy: buyVol, sell: sellVol })
    if (st.cvdSeries.length > CVD_SERIES_CAP) st.cvdSeries.shift()
    st.trainedBars += 1
    st.lastBar = Math.floor(bar.time / 1000)
    st.lastWinner = winner
    st.lastTeacher = teacherTf
  }

  try {
    await saveMlState(symbolId, st)
  } catch (e) {
    console.error('[ml] saveMlState failed — обучение не переживёт рестарт', e)
  }
  return snapshotFor(
    symbolId,
    st,
    confirmed,
    lastFlat ?? st.lastFlat ?? null,
    lastForming ?? st.lastForming ?? { x: null, y: null },
    lastKind ?? st.lastKind ?? null,
    mriLite(symbolId, confirmed),
  )
}

function snapshotFor(
  symbolId: string,
  st: MlSymbolState,
  confirmed: Bar[],
  lastFlat: { price: number | null; cvd: number | null } | null = null,
  lastForming: { x: number | null; y: number | null } = { x: null, y: null },
  lastKind: number | null = null,
  mri: MriOut = { valid: false, m: null, pReal: null, acc: null, rows: 0, win: 64 },
): MlSnapshot {
  const last = confirmed[confirmed.length - 1]
  const taught = Math.max(st.taughtCount, 1)
  const lastRow = st.cvdSeries.length > 0 ? st.cvdSeries[st.cvdSeries.length - 1] : null
  const split: SplitOut = {
    winner: st.lastWinner,
    valid: {
      logit: st.logit.valid,
      calib: st.calib.valid,
      net: st.net.seen >= st.net.theta.length,
    },
    losses: {
      logit: st.logit.score / taught,
      calib: st.calib.score / taught,
      net: st.netScore / taught,
    },
    width: st.net.width,
    teacher: st.lastTeacher,
    buyShare: lastRow ? lastRow.p : null,
    buyVol: lastRow ? lastRow.buy : null,
    sellVol: lastRow ? lastRow.sell : null,
    volume: last ? last.volume : null,
  }
  return {
    symbolId,
    interval: '1D',
    updatedAtMs: Date.now(),
    trainedBars: st.trainedBars,
    barsAvailable: confirmed.length,
    firstBarTime: confirmed.length > 0 ? Math.floor(confirmed[0].time / 1000) : null,
    lastBarTime: last ? Math.floor(last.time / 1000) : null,
    lastBarClose: last ? last.close : null,
    split,
    brain: brainSnapshot(st.brain),
    waves: wavesSnapshot(st.waves, lastKind, lastForming.x, lastForming.y),
    cvdSeries: st.cvdSeries,
    lastFlat,
    mri,
  }
}
