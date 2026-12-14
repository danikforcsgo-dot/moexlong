// ---------------------------------------------------------------------------
// Волны (wave map): цена и CVD превращаются в две линии стандартизированных
// шагов; каждая качка гэпа между ними — волна одного из четырёх видов
// (бычья конвергенция / бычья дивергенция / медвежья конвергенция /
// медвежья дивергенция — квадрант реального движения price × CVD).
// Порт логики оригинала: robustZ-линии, подтверждение экстремума возвратом на
// типичный размер изменения, формирование волны от экстремума до экстремума.
// Плотность (kNN + Otsu) для карты точек упрощена до ранговых координат —
// UI показывает облако волн и текущую формирующуюся волну.
// ---------------------------------------------------------------------------

import { robustZ, scaledBySpread, insertSorted, quantileNearest, NORMAL_MEDIAN_ABS } from './math'

export interface WavesState {
  stepsSorted: number[]
  flowsSorted: number[]
  changesSorted: number[]
  volSum: number
  volN: number
  priceLine: number
  cvdLine: number
  gapPrev: number | null
  cvdPath: number
  legDir: number
  gapExt: number | null
  extBar: number
  priceExt: number | null
  cvdExt: number | null
  startBar: number
  priceStart: number | null
  cvdStart: number | null
  waveX: number[]
  waveY: number[]
  waveSizesX: number[]
  waveSizesY: number[]
}

export function newWaves(): WavesState {
  return {
    stepsSorted: [],
    flowsSorted: [],
    changesSorted: [],
    volSum: 0,
    volN: 0,
    priceLine: 0,
    cvdLine: 0,
    gapPrev: null,
    cvdPath: 0,
    legDir: 0,
    gapExt: null,
    extBar: 0,
    priceExt: null,
    cvdExt: null,
    startBar: 0,
    priceStart: null,
    cvdStart: null,
    waveX: [],
    waveY: [],
    waveSizesX: [],
    waveSizesY: [],
  }
}

const WAVE_CAP = 400

export interface WaveStepOut {
  stepped: boolean
  flatPrice: number | null
  flatCvd: number | null
  kind: number | null
  formingX: number | null
  formingY: number | null
  waveDone: { x: number; y: number; kind: number } | null
}

// One closed candle through the wave tracker. delta = buy − sell volume of the
// candle; returns the candle's flat steps (kind inputs) and the wave state.
export function wavesStep(
  st: WavesState,
  barIndex: number,
  close: number,
  volume: number,
  chartStep: number,
  delta: number,
): WaveStepOut {
  const out: WaveStepOut = { stepped: false, flatPrice: null, flatCvd: null, kind: null, formingX: null, formingY: null, waveDone: null }
  if (!(volume > 0) || !Number.isFinite(chartStep) || !Number.isFinite(delta)) return out

  const zPrice = robustZ(st.stepsSorted, chartStep)
  const flow = st.volN > 0 ? delta / (st.volSum / st.volN) : NaN
  const zCvd = Number.isFinite(flow) ? robustZ(st.flowsSorted, flow) : NaN
  out.flatPrice = scaledBySpread(st.stepsSorted, chartStep)
  out.flatCvd = Number.isFinite(flow) ? scaledBySpread(st.flowsSorted, flow) : null
  insertSorted(st.stepsSorted, chartStep)
  st.volSum += volume
  st.volN += 1
  st.cvdPath += delta
  if (Number.isFinite(flow)) insertSorted(st.flowsSorted, flow)
  if (Number.isFinite(zPrice) && Number.isFinite(zCvd)) {
    st.priceLine += zPrice
    st.cvdLine += zCvd
    out.stepped = true
  } else {
    return out
  }

  // Extremes and waves.
  const gap = st.cvdLine - st.priceLine
  if (st.gapPrev !== null) {
    const change = gap - st.gapPrev
    const reversal = st.changesSorted.length > 0 ? quantileNearest(st.changesSorted, 0.5) / NORMAL_MEDIAN_ABS : NaN
    insertSorted(st.changesSorted, Math.abs(change))
    let turned = false
    if (Number.isFinite(reversal) && reversal > 0) {
      if (st.legDir === 0) {
        st.legDir = change >= 0 ? 1 : -1
        st.gapExt = gap
        st.extBar = barIndex
        st.priceExt = Math.log(close)
        st.cvdExt = st.cvdPath
      } else if (st.legDir > 0 ? gap > (st.gapExt as number) : gap < (st.gapExt as number)) {
        st.gapExt = gap
        st.extBar = barIndex
        st.priceExt = Math.log(close)
        st.cvdExt = st.cvdPath
      } else if (Math.abs((st.gapExt as number) - gap) >= reversal) {
        turned = true
      }
    }
    if (turned) {
      // The extreme is confirmed. From the second one on, it completes a wave;
      // the next wave starts at it.
      if (st.priceStart !== null && st.cvdStart !== null && st.priceExt !== null && st.cvdExt !== null) {
        if (st.waveX.length >= WAVE_CAP) {
          const oldX = Math.abs(st.waveX.shift() as number)
          const oldY = Math.abs(st.waveY.shift() as number)
          const ix = st.waveSizesX.indexOf(oldX)
          if (ix >= 0) st.waveSizesX.splice(ix, 1)
          const iy = st.waveSizesY.indexOf(oldY)
          if (iy >= 0) st.waveSizesY.splice(iy, 1)
        }
        const x = st.priceExt - st.priceStart
        const y = (st.cvdExt - st.cvdStart) / (st.volSum / st.volN)
        st.waveX.push(x)
        st.waveY.push(y)
        insertSorted(st.waveSizesX, Math.abs(x), WAVE_CAP)
        insertSorted(st.waveSizesY, Math.abs(y), WAVE_CAP)
        out.waveDone = { x, y, kind: kindOf(x, y) }
      }
      st.startBar = st.extBar
      st.priceStart = st.priceExt
      st.cvdStart = st.cvdExt
      st.legDir = -st.legDir
      st.gapExt = gap
      st.extBar = barIndex
      st.priceExt = Math.log(close)
      st.cvdExt = st.cvdPath
    }
  }
  st.gapPrev = gap

  // The forming wave so far, measured as the waves are.
  out.formingX = st.priceStart !== null ? Math.log(close) - st.priceStart : null
  out.formingY = st.cvdStart !== null && st.volN > 0 ? (st.cvdPath - st.cvdStart) / (st.volSum / st.volN) : null
  return out
}

// Kind of a wave or a candle: the quadrant of (price change, CVD change).
export function kindOf(x: number, y: number): number {
  if (y > 0) return x > 0 ? 0 : 1 // bull conv / bull div
  return x < 0 ? 2 : 3 // bear conv / bear div
}

export interface WavesOut {
  kindCounts: number[] // completed waves per kind
  formingKind: number | null
  recentWaves: { x: number; y: number; kind: number }[] // last 48 for the map
  currentKind: number | null // kind of the last closed candle
}

export function wavesSnapshot(
  st: WavesState,
  lastKind: number | null,
  formingX: number | null,
  formingY: number | null,
): WavesOut {
  const recentWaves: { x: number; y: number; kind: number }[] = []
  for (let i = Math.max(0, st.waveX.length - 48); i < st.waveX.length; i++) {
    const x = st.waveX[i]
    const y = st.waveY[i]
    recentWaves.push({ x, y, kind: kindOf(x, y) })
  }
  // full counts (not only the recent window)
  const all = [0, 0, 0, 0]
  for (let i = 0; i < st.waveX.length; i++) all[kindOf(st.waveX[i], st.waveY[i])] += 1
  const formingKind = formingX !== null && formingY !== null ? kindOf(formingX, formingY) : null
  return {
    kindCounts: all,
    formingKind,
    recentWaves,
    currentKind: lastKind,
  }
}
