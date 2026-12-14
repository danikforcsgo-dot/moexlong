// ---------------------------------------------------------------------------
// Числовые примитивы порта Vol.SML («наш лад») — математика без Pine-специфики.
// Все функции безопасны к вырожденным входам: NaN наружу не отдаётся (терминал
// показывает «—» вместо значения), NaN внутри модели не отравляет веса.
// ---------------------------------------------------------------------------

export const NORMAL_IQR = 1.3489795003921634
export const NORMAL_MEDIAN_ABS = 0.6744897501960817
export const KT_PRIOR = 0.5

export function sigmoid(u: number): number {
  if (!Number.isFinite(u)) return 0.5
  if (u >= 0) {
    const e = Math.exp(-u)
    return 1 / (1 + e)
  }
  const e = Math.exp(u)
  return e / (1 + e)
}

export function tanhSafe(u: number): number {
  if (!Number.isFinite(u)) return 0
  if (u > 20) return 1
  if (u < -20) return -1
  const e = Math.exp(2 * u)
  return (e - 1) / (e + 1)
}

// Cross-entropy of a Bernoulli with logit link, written without overflow:
// max(η,0) + ln(1 + e^−|η|) − y·η (Pine parity).
export function crossEntropy(eta: number, y: number): number {
  if (!Number.isFinite(eta)) return 20 // saturated penalty instead of NaN
  return Math.max(eta, 0) + Math.log1p(Math.exp(-Math.abs(eta))) - y * eta
}

export function logStep(close: number, prevClose: number): number {
  return close > 0 && prevClose > 0 ? Math.log(close / prevClose) : NaN
}

// Close location: (2c − h − l)/(h − l) in [−1, 1] (features) — the model target
// uses (c − l)/(h − l) in [0, 1]; both kept, as in the original.
export function closeLocationCentered(high: number, low: number, close: number): number {
  return high > low ? (2 * close - high - low) / (high - low) : 0
}

export function closeLocationShare(high: number, low: number, close: number): number {
  return high > low ? (close - low) / (high - low) : 0.5
}

export function logitOf(p: number): number {
  const q = Math.min(Math.max(p, 1e-9), 1 - 1e-9)
  return Math.log(q / (1 - q))
}

// Insert into an ascending array keeping order (binary search), capped.
export function insertSorted(sorted: number[], v: number, cap = 2000): void {
  if (!Number.isFinite(v)) return
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (sorted[mid] <= v) lo = mid + 1
    else hi = mid
  }
  sorted.splice(lo, 0, v)
  if (sorted.length > cap) sorted.shift()
}

// Nearest-rank quantile of an ascending array.
export function quantileNearest(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN
  return sorted[Math.min(Math.max(Math.round(p * (sorted.length - 1)), 0), sorted.length - 1)]
}

// A value measured against earlier ones: minus median, over IQR scaled to σ of
// a normal variable. NaN with fewer than two earlier values or without spread.
export function robustZ(sorted: number[], v: number): number {
  if (sorted.length < 2 || !Number.isFinite(v)) return NaN
  const spread = (quantileNearest(sorted, 0.75) - quantileNearest(sorted, 0.25)) / NORMAL_IQR
  return spread > 0 ? (v - quantileNearest(sorted, 0.5)) / spread : NaN
}

// Same ruler but UNSHIFTED (no median subtraction) — signs stay, so the kind
// of a candle (quadrant of price/CVD step) is stable across bars.
export function scaledBySpread(sorted: number[], v: number): number {
  if (sorted.length < 2 || !Number.isFinite(v)) return NaN
  const spread = (quantileNearest(sorted, 0.75) - quantileNearest(sorted, 0.25)) / NORMAL_IQR
  return spread > 0 ? v / spread : NaN
}

// A value's rank among sizes: sign · (share of sizes that changed less),
// in (−1, 1) — the wave-map coordinate.
export function rankCoordinate(v: number, sizes: number[]): number {
  if (!Number.isFinite(v) || sizes.length === 0) return 0
  const at = binarySearchRightmost(sizes, Math.abs(v))
  return Math.sign(v) * ((at + 0.5) / (sizes.length + 1))
}

export function binarySearchRightmost(sorted: number[], v: number): number {
  let lo = 0
  let hi = sorted.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (sorted[mid] <= v) lo = mid + 1
    else hi = mid
  }
  return lo
}

export function logSum(a: number, b: number): number {
  if (!Number.isFinite(a)) return b
  if (!Number.isFinite(b)) return a
  return Math.max(a, b) + Math.log1p(Math.exp(-Math.abs(a - b)))
}

// Straightness of a candle's path through its lower-timeframe candles:
// V = (Σr)² / Σr² (variance ratio, 1 for a random walk) mapped to (V−1)/(V+1).
export function straightness(steps: number[]): number {
  let net = 0
  let squares = 0
  for (const r of steps) {
    if (Number.isFinite(r)) {
      net += r
      squares += r * r
    }
  }
  const ratio = squares > 0 ? (net * net) / squares : 1
  return (ratio - 1) / (ratio + 1)
}

// What the teacher says of the buy share beyond what the candle's shape says:
// tanh(logit(share) − η) — the brain's «hidden» reading.
export function surprise(share: number, eta: number): number {
  if (!Number.isFinite(share) || share <= 0) return -1
  if (share >= 1) return 1
  if (!Number.isFinite(eta)) return 0
  return tanhSafe(logitOf(share) - eta)
}

// Exact two-sided binomial tail for the brain-vs-guessing test on discordant
// pairs: H0 p=0.5, n = discordant pairs, k = the larger side's count.
// Returns p in [0, 1]; 1 when there is nothing to test.
export function binomialTestDiscordant(k: number, n: number): number {
  if (!Number.isFinite(k) || !Number.isFinite(n) || n <= 0 || k <= n / 2) return 1
  const kk = Math.min(Math.round(k), n)
  // pmf via logs; two-sided p = 2 · P(X ≥ kk) — ПОЛНЫЙ верхний хвост.
  // Аудит 2-a #2: раньше возвращалась 2·P(X=kk) (одна точка вместо хвоста) —
  // p систематически занижался и флаг significant срабатывал слишком часто.
  let logPmf = -n * Math.LN2 // pmf(0) = C(n,0)·0.5^n
  let tail = 0
  for (let i = 1; i <= n; i++) {
    logPmf += Math.log((n - i + 1) / i)
    if (i >= kk) tail += Math.exp(logPmf)
  }
  const p = Math.min(1, 2 * tail)
  return Number.isFinite(p) ? p : 1
}

// ---------------------------------------------------------------------------
// Small dense symmetric solve: A·x = b via Cholesky (A n×n, full row-major
// symmetric matrix). Returns null when not positive definite — callers treat
// it as «step not identified», exactly like the original's cholesky5 guard.
// ---------------------------------------------------------------------------
export function choleskySolve(a: number[], b: number[], n: number): number[] | null {
  const l = new Array<number>(n * n).fill(0)
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let sum = a[i * n + j]
      for (let k = 0; k < j; k++) sum -= l[i * n + k] * l[j * n + k]
      if (i === j) {
        if (!(sum > 1e-12) || !Number.isFinite(sum)) return null
        l[i * n + j] = Math.sqrt(sum)
      } else {
        if (!Number.isFinite(sum)) return null
        l[i * n + j] = sum / l[j * n + j]
      }
    }
  }
  const y = new Array<number>(n).fill(0)
  for (let i = 0; i < n; i++) {
    let s = b[i]
    for (let k = 0; k < i; k++) s -= l[i * n + k] * y[k]
    y[i] = s / l[i * n + i]
  }
  const x = new Array<number>(n).fill(0)
  for (let i = n - 1; i >= 0; i--) {
    let s = y[i]
    for (let k = i + 1; k < n; k++) s -= l[k * n + i] * x[k]
    x[i] = s / l[i * n + i]
  }
  return x.every(Number.isFinite) ? x : null
}

// Unpack a 15-value upper triangle (5×5, row-major without the lower part) —
// the persistent layout of logistic information matrices (k ≤ 5 weights).
export function unpackInfo5(info: number[]): number[] {
  const m = new Array<number>(25).fill(0)
  const idx = [
    [0, 0], [0, 1], [0, 2], [0, 3], [0, 4],
    [1, 1], [1, 2], [1, 3], [1, 4],
    [2, 2], [2, 3], [2, 4],
    [3, 3], [3, 4],
    [4, 4],
  ]
  idx.forEach(([i, j], t) => {
    m[i * 5 + j] = info[t]
    m[j * 5 + i] = info[t]
  })
  return m
}

export function packInfo5(m: number[]): number[] {
  return [m[0], m[1], m[2], m[3], m[4], m[6], m[7], m[8], m[9], m[12], m[13], m[14], m[18], m[19], m[24]]
}

// Generic upper-triangle pack/unpack for n×n symmetric matrices.
export function unpackInfoN(info: number[], n: number): number[] {
  const m = new Array<number>(n * n).fill(0)
  let t = 0
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      m[i * n + j] = info[t]
      m[j * n + i] = info[t]
      t++
    }
  }
  return m
}

export function packInfoN(m: number[], n: number): number[] {
  const out: number[] = []
  for (let i = 0; i < n; i++) for (let j = i; j < n; j++) out.push(m[i * n + j])
  return out
}
