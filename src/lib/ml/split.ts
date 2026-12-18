// ---------------------------------------------------------------------------
// Volume split: три модели, читающие долю покупателей P свечи по её признакам
// (порт Vol.SML E1, наш лад — учитель на MOEX без footprint: CLV-закон по
// 10m-детям дневной свечи вместо footprint-доли).
//   • ML Logit (Student k=5): η = θ0 + θ1·z + θ2·l + θ3·z·l + θ4·c
//   • Калибровка (Student k=2): η = θ0 + θ1·clvLogit — перекалибровка закона
//     «доля = CLV-доля» (наш аналог LTF-движка оригинала)
//   • Малая сеть (Net): tanh-скрытый слой, выход sigmoid, обучение DEKF
// Учитель оценивает каждую свечу ДО обучения (prequential log loss), и валидная
// модель с наименьшей суммой кросс-энтропий — победитель; P = его чтение.
// ---------------------------------------------------------------------------

import { choleskySolve, crossEntropy, sigmoid, unpackInfo5, packInfo5 } from './math'

export interface StudentRow {
  x: number[] // design row, length k: [1, …features]
  v: number // row weight (volume; 1 for chart candles)
  y: number // teacher share in [0, 1]
}

export interface StudentState {
  k: 4 | 5 | 2
  theta: number[]
  info: number[] // upper triangle, 15 values (5×5) — packed layout of the original
  valid: boolean
  score: number // summed prequential cross-entropy
  nextFit: number // doubling trick: full refit when count ≥ nextFit
  rows: StudentRow[]
}

export function newStudent(k: 4 | 5 | 2): StudentState {
  return { k, theta: new Array<number>(k).fill(0), info: new Array<number>(15).fill(0), valid: false, score: 0, nextFit: 8, rows: [] }
}

export interface NetState {
  width: number
  inputs: number
  theta: number[]
  cov: number[]
  seen: number
  loss: number // loss since (re)birth — rival promotion metric
}

const GOLDEN = (Math.sqrt(5) - 1) / 2

// Glorot-uniform weights from a golden-ratio Weyl sequence, zero biases,
// per-block covariance on the layer's Glorot variance (exact original layout).
export function newNet(width: number, inputs: number): NetState {
  const reads = inputs + 1
  const hidden = width * reads
  const count = hidden + width + 1
  const theta = new Array<number>(count).fill(0)
  const cov = new Array<number>(width * reads * reads + (width + 1) * (width + 1)).fill(0)
  const gHid = 2 / (inputs + width)
  const gOut = 2 / (width + 1)
  for (let idx = 0; idx < count; idx++) {
    const inHidden = idx < hidden
    const isBias = inHidden ? idx % reads === 0 : idx === hidden
    if (!isBias) {
      const t = (idx + 1) * GOLDEN
      // Uniform on [−a, a] has variance a²/3, so a = √(3·Glorot variance).
      theta[idx] = Math.sqrt(3 * (inHidden ? gHid : gOut)) * (2 * (t - Math.floor(t)) - 1)
    }
  }
  for (let h = 0; h < width; h++) {
    for (let i = 0; i < reads; i++) cov[h * reads * reads + i * reads + i] = gHid
  }
  for (let i = 0; i < width + 1; i++) cov[width * reads * reads + i * (width + 1) + i] = gOut
  return { width, inputs, theta, cov, seen: 0, loss: 0 }
}

// ---------------------------------------------------------------------------
// Laplace update: Newton on ½·dᵀQd + Σ v·CE(η_i), η_i = t·x_i (+ q·d) —
// «запрет» на уход от прежних весов держит информация Q (upper triangle 15).
// Строки x уже содержат 1 на месте свободного члена. Возвращает [θ, info, ok].
// ---------------------------------------------------------------------------
export function laplaceBatch(
  rows: StudentRow[],
  theta: number[],
  info: number[],
  opts: { ridge?: number; maxIter?: number } = {},
): [number[], number[], boolean] {
  const k = theta.length
  const t = theta.slice()
  const u5 = unpackInfo5(info)
  // Q as the top-left k×k block of the 5×5 symmetric layout
  const Q: number[] = new Array<number>(k * k).fill(0)
  for (let i = 0; i < k; i++) {
    for (let j = i; j < k; j++) {
      Q[i * k + j] = u5[i * 5 + j]
      Q[j * k + i] = u5[i * 5 + j]
    }
  }
  const ridge = opts.ridge ?? 0
  const maxIter = opts.maxIter ?? 40
  const evalLoss = (w: number[]): number => {
    let f = 0
    for (let i = 0; i < k; i++) {
      for (let j = 0; j < k; j++) f += 0.5 * Q[i * k + j] * (w[i] - theta[i]) * (w[j] - theta[j])
    }
    for (const r of rows) {
      let eta = 0
      for (let j = 0; j < k; j++) eta += w[j] * r.x[j]
      f += r.v * crossEntropy(eta, r.y)
    }
    return f
  }

  // d = w − theta: deviation from the anchor weights this update starts from
  const dev = (w: number[]): number[] => w.map((v, i) => v - theta[i])
  let fCur = evalLoss(t)
  let ok = true
  for (let iter = 0; iter < maxIter; iter++) {
    const g = new Array<number>(k).fill(0)
    const h = new Array<number>(k * k).fill(0)
    const d = dev(t)
    for (let i = 0; i < k; i++) {
      for (let j = 0; j < k; j++) {
        g[i] += Q[i * k + j] * d[j]
        // гессиан целевой функции = Q (приор) + Σ v·p(1−p)·xxᵀ; без Q шаг
        // не ньютоновский и при большой накопленной информации Q терял сходимость
        h[i * k + j] += Q[i * k + j]
      }
    }
    for (const r of rows) {
      let eta = 0
      for (let j = 0; j < k; j++) eta += t[j] * r.x[j]
      const p = sigmoid(eta)
      const res = r.v * (p - r.y)
      const w = r.v * p * (1 - p)
      for (let i = 0; i < k; i++) {
        g[i] += res * r.x[i]
        for (let j = 0; j < k; j++) h[i * k + j] += w * r.x[i] * r.x[j]
      }
    }
    for (let i = 0; i < k; i++) h[i * k + i] += ridge
    const s = choleskySolve(h, g, k)
    if (!s) {
      ok = false
      break
    }
    // line search
    let stepMax = 0
    for (let i = 0; i < k; i++) stepMax = Math.max(stepMax, Math.abs(s[i]))
    let a = 1
    let improved = false
    for (let ls = 0; ls < 20; ls++) {
      const next = t.map((w, i) => w - a * s[i])
      if (next.every(Number.isFinite)) {
        const fNew = evalLoss(next)
        if (fNew < fCur - 1e-12) {
          for (let i = 0; i < k; i++) t[i] = next[i]
          fCur = fNew
          improved = true
          break
        }
      }
      a /= 2
    }
    if (!improved) {
      // отсутствие улучшения при заметном шаге — сбой; нулевой шаг = сошлись
      let tmax = 1
      for (let i = 0; i < k; i++) tmax = Math.max(tmax, Math.abs(t[i]))
      if (stepMax > 1e-8 * tmax) ok = false
      break
    }
  }
  // Final information: Q + Σ w·x xᵀ, repacked into the persistent 5×5 layout
  // (weights beyond k stay zero — rows only touch the top-left block).
  const fin = new Array<number>(25).fill(0)
  for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) fin[i * 5 + j] = Q[i * k + j]
  for (const r of rows) {
    let eta = 0
    for (let j = 0; j < k; j++) eta += t[j] * r.x[j]
    const p = sigmoid(eta)
    const w = r.v * p * (1 - p)
    for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) fin[i * 5 + j] += w * r.x[i] * r.x[j]
  }
  const packed = packInfo5(fin)
  return [t, packed, ok]
}

// One closed teacher candle for a Student: a full fit over every row until the
// weights are identified and again each time the count doubles, a Laplace
// update in between (the original's teach(), without Firth's penalty — our
// rows are volume-weighted and the ridge guard covers separation).
export function teachStudent(s: StudentState, row: StudentRow, count: number): void {
  s.rows.push(row)
  if (s.rows.length > 600) s.rows.shift()
  if (!s.valid || count >= s.nextFit) {
    // Полный рефит — от НУЛЕВОЙ априорной информации по всем сохранённым
    // строкам: s.info уже содержит их вклад (Q + Σ H), передача его как Q
    // повторно добавляла те же строки и раздувала информацию (веса замерзали).
    const zeroInfo = new Array<number>(15).fill(0)
    const [th, inf, ok] = laplaceBatch(s.rows, s.theta, zeroInfo, { ridge: 1e-6 })
    if (ok) {
      s.theta = th
      s.info = inf
      s.valid = true
      s.nextFit = 2 * count
    }
  } else {
    const [th, inf, ok] = laplaceBatch([row], s.theta, s.info)
    if (ok) {
      s.theta = th
      s.info = inf
    }
  }
}

// The logit a Student gives one candle from its own parameters only.
export function studentLogit(s: StudentState, x: number[]): number {
  let eta = 0
  for (let j = 0; j < s.k; j++) eta += s.theta[j] * x[j]
  return eta
}

// One step of the decoupled extended Kalman filter for a Bernoulli likelihood
// with logit link, on weights in blocks (exact port of dekfStep).
export function dekfStep(
  theta: number[],
  cov: number[],
  j: number[],
  reads: number,
  units: number,
  last: number,
  eta: number,
  y: number,
): void {
  const p = sigmoid(eta)
  const w = p * (1 - p)
  const gains = new Array<number>(theta.length).fill(0)
  let jcj = 0
  for (let b = 0; b <= units; b++) {
    const base = b * reads
    const len = b < units ? reads : last
    const at = b * reads * reads
    let quad = 0
    for (let i = 0; i < len; i++) {
      const row = at + i * len
      let gain = 0
      for (let k = 0; k < len; k++) gain += cov[row + k] * j[base + k]
      gains[base + i] = gain
      quad += j[base + i] * gain
    }
    jcj += quad
  }
  const f = 1 / (w * jcj + 1)
  const decay = -w * f
  for (let b = 0; b <= units; b++) {
    const base = b * reads
    const len = b < units ? reads : last
    const at = b * reads * reads
    for (let i = 0; i < len; i++) {
      const gain = gains[base + i]
      let cell = at + i * len + i
      let mirror = cell
      theta[base + i] += gain * (y - p) * f
      for (let k = i; k < len; k++) {
        const next = cov[cell] + gain * gains[base + k] * decay
        cov[cell] = next
        cov[mirror] = next
        cell += 1
        mirror += len
      }
    }
  }
}

// Output logit of the network and its gradient over every weight.
// Net layout: output block = [bias, w_h0…w_h(width−1)] — выход НЕ связан с
// входами напрямую (в отличие от ForecastNet ниже).
export function netForward(net: NetState, x: number[]): [number, number[]] {
  const d = net.inputs
  const reads = d + 1
  const outBase = net.width * reads
  const jac = new Array<number>(net.theta.length).fill(0)
  let eta = net.theta[outBase]
  jac[outBase] = 1
  for (let h = 0; h < net.width; h++) {
    const base = h * reads
    let pre = net.theta[base]
    for (let i = 0; i < d; i++) pre += net.theta[base + 1 + i] * x[i]
    const a = Math.tanh(pre)
    const vOut = net.theta[outBase + 1 + h]
    eta += vOut * a
    jac[outBase + 1 + h] = a
    const da = vOut * (1 - a * a)
    jac[base] = da
    for (let i = 0; i < d; i++) jac[base + 1 + i] = da * x[i]
  }
  return [eta, jac]
}

// Score one teacher candle, then learn it by one DEKF step.
export function netLearn(net: NetState, x: number[], y: number): void {
  const [eta, j] = netForward(net, x)
  net.loss += crossEntropy(eta, y)
  const reads = net.inputs + 1
  dekfStep(net.theta, net.cov, j, reads, net.width, net.width + 1, eta, y)
  net.seen += 1
}

// Logit without the gradient (Net layout: output = [bias, hidden…]).
export function netLogit(net: NetState, x: number[]): number {
  const d = net.inputs
  const reads = d + 1
  const outBase = net.width * reads
  let eta = net.theta[outBase]
  for (let h = 0; h < net.width; h++) {
    const base = h * reads
    let pre = net.theta[base]
    for (let i = 0; i < d; i++) pre += net.theta[base + 1 + i] * x[i]
    eta += net.theta[outBase + 1 + h] * Math.tanh(pre)
  }
  return eta
}

export type ModelKind = 'logit' | 'calib' | 'net' | 'clv'

// ---------------------------------------------------------------------------
// ForecastNet — сеть brain: в отличие от split-сети выход связан И с входами,
// И со скрытыми нейронами: η = out·[1; x; a], a = tanh(hidden·[1; x]).
// Layout: width·reads скрытых блоков + span = reads + weight (выход).
// ---------------------------------------------------------------------------

export interface FNetState {
  width: number
  inputs: number
  theta: number[]
  cov: number[]
}

export function newForecastNet(inputs: number): FNetState {
  const width = inputs
  const reads = inputs + 1
  const span = reads + width
  const varHid = 2 / (inputs + width)
  const varOut = 2 / (inputs + width + 1)
  const theta = new Array<number>(width * reads + span).fill(0)
  const cov = new Array<number>(width * reads * reads + span * span).fill(0)
  for (let h = 0; h < width; h++) {
    for (let i = 0; i <= inputs; i++) {
      const row = h * reads + i
      cov[h * reads * reads + i * reads + i] = varHid
      if (i > 0) {
        const t = (row + 1) * GOLDEN
        theta[row] = Math.sqrt(3 * varHid) * (2 * (t - Math.floor(t)) - 1)
      }
    }
  }
  for (let i = 0; i < span; i++) cov[width * reads * reads + i * span + i] = varOut
  return { width, inputs, theta, cov }
}

// Logit and gradient: hidden neuron's v·(1−a²)·[1; x], output's [1; x; a].
export function fnetForward(net: FNetState, x: number[]): [number, number[]] {
  const reads = net.inputs + 1
  const outBase = net.width * reads
  const jac = new Array<number>(net.theta.length).fill(0)
  let eta = net.theta[outBase]
  jac[outBase] = 1
  for (let i = 0; i < net.inputs; i++) {
    eta += net.theta[outBase + 1 + i] * x[i]
    jac[outBase + 1 + i] = x[i]
  }
  for (let h = 0; h < net.width; h++) {
    const base = h * reads
    let pre = net.theta[base]
    for (let i = 0; i < net.inputs; i++) pre += net.theta[base + 1 + i] * x[i]
    const a = Math.tanh(pre)
    const vOut = net.theta[outBase + reads + h]
    eta += vOut * a
    jac[outBase + reads + h] = a
    const da = vOut * (1 - a * a)
    jac[base] = da
    for (let i = 0; i < net.inputs; i++) jac[base + 1 + i] = da * x[i]
  }
  return [eta, jac]
}

export function fnetLogit(net: FNetState, x: number[]): number {
  const reads = net.inputs + 1
  const outBase = net.width * reads
  let eta = net.theta[outBase]
  for (let i = 0; i < net.inputs; i++) eta += net.theta[outBase + 1 + i] * x[i]
  for (let h = 0; h < net.width; h++) {
    const base = h * reads
    let pre = net.theta[base]
    for (let i = 0; i < net.inputs; i++) pre += net.theta[base + 1 + i] * x[i]
    eta += net.theta[outBase + reads + h] * Math.tanh(pre)
  }
  return eta
}

// Learns the answer by one node-decoupled EKF step, linearised at the current
// weights: each hidden neuron a block, the output neuron the last.
export function fnetLearn(net: FNetState, x: number[], answer: number): void {
  const [eta, j] = fnetForward(net, x)
  const reads = net.inputs + 1
  dekfStep(net.theta, net.cov, j, reads, net.width, reads + net.width, eta, answer)
}

// The valid model with the smallest prequential score; an exact tie goes to
// the lower index. Null when no model is valid yet.
export function pickModel(scores: { kind: ModelKind; valid: boolean; score: number }[]): ModelKind | null {
  let best: ModelKind | null = null
  let bestScore = Infinity
  for (const m of scores) {
    if (m.valid && Number.isFinite(m.score) && m.score < bestScore) {
      best = m.kind
      bestScore = m.score
    }
  }
  return best
}
