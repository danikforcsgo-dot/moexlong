// ---------------------------------------------------------------------------
// MRI-lite — «предсказуемость окна»: отличает реальное 64-барное окно от его
// «случайного близнеца» (паттерн Market Randomness Index, упрощённая версия).
//
// Близнец сохраняет каждый шаг, но монетка решает, переворачивать ли каждые
// 4 бара вверх ногами: волатильность сохраняется, порядок исчезает. Только
// ПОРЯДОК шагов отличает реальное окно от случайного.
//
// Модель: логистическая регрессия (Ньютон + ridge, детерминированно) на
// 8 агрегатах окна (нормированный дрейф, σ шагов, автокорреляции 1 и 5,
// асимметрия, куртозис, эффективность пути, доля «жирных» шагов), обученная
// на реальных окнах (y=1) и близнецах (y=0) скользящего ряда дневных шагов.
//
// Показатель M = p/(1−p) — во сколько раз текущее окно типичнее реального
// рынка, чем случайного. Направления НЕ даёт — только режим предсказуемости:
// фильтр доверия к сигналам (M ≥ 1.5 — рынок не похож на монету).
//
// Чистая функция свечей (без персистентности), случайность близнецов —
// seeded PRNG (mulberry32) от символа и последнего бара: воспроизводимо.
// ---------------------------------------------------------------------------

import { sigmoid, choleskySolve } from './math'
import type { Bar } from '@/lib/types'

export interface MriOut {
  valid: boolean
  /** M = p/(1−p), зажат [0.1, 10]; null — модель не валидна */
  m: number | null
  /** вероятность «реальное окно» для последнего окна */
  pReal: number | null
  /** out-of-sample точность разделения реальное/случайное (2-fold CV);
   *  ≈0.5 — модель НЕ отличает, шкала M неинформативна (урок Unbroke Grader) */
  acc: number | null
  rows: number // обучающих строк (реальные + близнецы)
  win: number // длина окна в барах
}

const WIN = 64 // длина окна (как в оригинале MRI)
const STRIDE = 4 // шаг скользящего окна (перекрытие режем — строки коррелируют)
const MAX_WINDOWS = 160 // cap числа окон (глубина ≈ 64 + 160·4 = 704 бара)
const MIN_ROWS = 60 // ниже — модель не идентифицирована
const K = 9 // перехват + 8 агрегатов

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function seedFrom(key: string, lastBar: number): number {
  let h = 2166136261
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  h ^= Math.floor(lastBar)
  return h >>> 0
}

const clip = (v: number, lo: number, hi: number): number =>
  Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo

/** 8 агрегатов окна из его log-шагов (все O(1) масштаба). */
function windowFeatures(steps: number[]): number[] | null {
  const N = steps.length
  if (N < 10 || steps.some((s) => !Number.isFinite(s))) return null
  let sum = 0
  let sumSq = 0
  for (const s of steps) {
    sum += s
    sumSq += s * s
  }
  const mean = sum / N
  const varr = Math.max(sumSq / N - mean * mean, 1e-12)
  const sd = Math.sqrt(varr)
  let c1 = 0
  let c5 = 0
  for (let i = 5; i < N; i++) {
    c1 += steps[i] * steps[i - 1]
    c5 += steps[i] * steps[i - 5]
  }
  const ac1 = clip(sumSq > 0 ? c1 / sumSq : 0, -1, 1)
  const ac5 = clip(sumSq > 0 ? c5 / sumSq : 0, -1, 1)
  let m3 = 0
  let m4 = 0
  for (const s of steps) {
    const d = s - mean
    m3 += d * d * d
    m4 += d * d * d * d
  }
  const skew = clip(m3 / N / (sd * sd * sd), -3, 3) / 3
  const kurt = clip(m4 / N / (sd * sd * sd * sd) - 3, -8, 8) / 8
  let absSum = 0
  for (const s of steps) absSum += Math.abs(s)
  const eff = absSum > 0 ? Math.abs(sum) / absSum : 0
  let fat = 0
  for (const s of steps) if (Math.abs(s) > 2 * sd) fat += 1
  return [
    clip(mean / sd, -3, 3),
    clip(sd * 100, 0, 3), // дневные шаги ~1–3%: масштаб 0.01–0.03 → сотни
    ac1,
    ac5,
    skew,
    kurt,
    eff * 2 - 1,
    (fat / N) * 2 - 1,
  ]
}

/** Близнец: каждые 4 бара монетка решает — переворачивать ли отрезок. */
function twinSteps(steps: number[], rnd: () => number): number[] {
  const out = steps.slice()
  for (let s = 0; s < out.length; s += 4) {
    if (rnd() < 0.5) {
      for (let j = s; j < Math.min(s + 4, out.length); j++) out[j] = -out[j]
    }
  }
  return out
}

function fitLogistic(rows: { x: number[]; y: number }[]): { theta: number[]; ok: boolean } {
  const theta = new Array<number>(K).fill(0)
  const ridge = 0.5 // заметный приор: признаки коррелируют, выборка мала
  for (let iter = 0; iter < 30; iter++) {
    const g = new Array<number>(K).fill(0)
    const h = new Array<number>(K * K).fill(0)
    for (const r of rows) {
      let eta = 0
      for (let j = 0; j < K; j++) eta += theta[j] * r.x[j]
      const p = sigmoid(eta)
      const w = Math.max(p * (1 - p), 1e-3)
      for (let a = 0; a < K; a++) {
        g[a] += (p - r.y) * r.x[a]
        for (let b = 0; b < K; b++) h[a * K + b] += w * r.x[a] * r.x[b]
      }
    }
    for (let j = 0; j < K; j++) h[j * K + j] += ridge
    const step = choleskySolve(h, g, K)
    if (!step || !step.every(Number.isFinite)) return { theta, ok: theta.every(Number.isFinite) }
    let moved = 0
    for (let j = 0; j < K; j++) {
      theta[j] -= step[j]
      moved += Math.abs(step[j])
    }
    if (moved < 1e-8) break
  }
  return { theta, ok: theta.every(Number.isFinite) }
}

function predict(theta: number[], x: number[]): number {
  let eta = 0
  for (let j = 0; j < x.length && j < theta.length; j++) eta += theta[j] * x[j]
  return sigmoid(eta)
}

export function mriLite(symbolKey: string, confirmed: Bar[]): MriOut {
  const win = WIN
  const invalid: MriOut = { valid: false, m: null, pReal: null, acc: null, rows: 0, win }
  if (confirmed.length < win + 40) return invalid
  const steps: number[] = new Array<number>(confirmed.length).fill(NaN)
  for (let i = 1; i < confirmed.length; i++) {
    const pc = confirmed[i - 1].close
    steps[i] = pc > 0 && confirmed[i].close > 0 ? Math.log(confirmed[i].close / pc) : NaN
  }
  const last = confirmed.length - 1
  const windows: number[][] = []
  for (let end = win; end <= last; end += STRIDE) {
    const w = steps.slice(end - win + 1, end + 1)
    if (w.some((s) => !Number.isFinite(s))) continue
    windows.push(w)
  }
  if (windows.length < MIN_ROWS / 2) return invalid
  const rnd = mulberry32(seedFrom(symbolKey, Math.floor(confirmed[last].time / 1000)))
  // пары (реальное, близнец) — фолды строятся по ПАРАМ, чтобы близнец не
  // оказался в тесте вместе со своим реальным оригиналом
  const pairs: { fReal: number[] | null; fTwin: number[] | null }[] = []
  for (const w of windows.slice(-MAX_WINDOWS)) {
    pairs.push({
      fReal: windowFeatures(w),
      fTwin: windowFeatures(twinSteps(w, rnd)),
    })
  }
  const rowsAll: { x: number[]; y: number }[] = []
  for (const p of pairs) {
    if (p.fReal) rowsAll.push({ x: [1, ...p.fReal], y: 1 })
    if (p.fTwin) rowsAll.push({ x: [1, ...p.fTwin], y: 0 })
  }
  if (rowsAll.length < MIN_ROWS) return invalid

  // честная оценка силы разделения: holdout по времени с эмбарго (аудит 2-a #4).
  // Окна соседних пар перекрываются на 60 из 64 баров — прежний interleave
  // (чётные/нечётные) сажал в train и test почти одинаковые окна, acc был
  // завышен. Теперь train = старшая половина пар, test = младшая с зазором
  // ≥ WIN баров; обратное направление (train из будущего) не считается.
  const EMBARGO_PAIRS = Math.ceil(WIN / STRIDE) // 16 пар = 64 бара зазора
  const h = Math.floor(pairs.length / 2)
  const toRows = (fold: typeof pairs): { x: number[]; y: number }[] => {
    const rs: { x: number[]; y: number }[] = []
    for (const p of fold) {
      if (p.fReal) rs.push({ x: [1, ...p.fReal], y: 1 })
      if (p.fTwin) rs.push({ x: [1, ...p.fTwin], y: 0 })
    }
    return rs
  }
  const rowsA = toRows(pairs.slice(0, h))
  const rowsB = toRows(pairs.slice(h + EMBARGO_PAIRS))
  let acc: number | null = null
  // для коротких серий holdout с эмбарго не идентифицирован — честный null
  // вместо завышенного acc (UI трактует null как «оценка недоступна»)
  if (rowsA.length >= MIN_ROWS && rowsB.length >= MIN_ROWS / 2) {
    const fa = fitLogistic(rowsA)
    if (fa.ok) {
      let correct = 0
      let total = 0
      for (const r of rowsB) {
        const call = predict(fa.theta, r.x) > 0.5 ? 1 : 0
        if (call === r.y) correct += 1
        total += 1
      }
      acc = total > 0 ? correct / total : null
    }
  }

  const lastWindow = steps.slice(last - win + 1, last + 1)
  const f = windowFeatures(lastWindow)
  if (!f) return invalid

  // Финальная модель для прогноза последнего окна обучается БЕЗ окон,
  // перекрывающихся с ним (эмбарго ≥ WIN баров = EMBARGO_PAIRS пар): прежний
  // fitLogistic(rowsAll) включал само последнее окно и его перекрытия с y=1 —
  // модель частично «узнавала» ответ, pReal/M были завышены (in-sample).
  const finalTrainEnd = Math.max(0, pairs.length - EMBARGO_PAIRS)
  const rowsTrain = toRows(pairs.slice(0, finalTrainEnd))
  if (rowsTrain.length < MIN_ROWS) return invalid
  const { theta, ok } = fitLogistic(rowsTrain)
  if (!ok) return invalid

  const xf = [1, ...f] // перехват на месте 0 — как в обучающих строках
  const pReal = predict(theta, xf)
  const m = clip(pReal / Math.max(1 - pReal, 0.05), 0.1, 10)
  return {
    valid: true,
    m: Number.isFinite(m) ? m : null,
    pReal: Number.isFinite(pReal) ? pReal : null,
    acc: acc !== null && Number.isFinite(acc) ? acc : null,
    rows: rowsTrain.length,
    win,
  }
}
