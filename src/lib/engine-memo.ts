// ---------------------------------------------------------------------------
// Typed memoizer for the heavy engine replay (runEngine).
//
// runEngine is a PURE function of (confirmed bars, params, priceStep, forming,
// markerHistory, eventCap), but a single replay over 1000-2000 bars costs
// O(bars × levels × profile rows) and the terminal re-runs it constantly:
//   • /api/analysis — the cache-hit path still replays the engine once just to
//     probe the still-forming bar (formingMega);
//   • /api/analysis buildHtf — a full DAILY replay on EVERY intraday request
//     (the 30s poll of a 1h/10m chart re-ran the same daily engine forever);
//   • /api/scan — 41 junior + up to 41 senior replays per scan, while scans
//     fire every ~30s from the UI;
//   • /api/ml strategy pass — 41 daily replays per run.
// Bars only actually change when a bar CLOSES (or the provider cache rotates),
// so between those moments every identical call is a pure waste of CPU.
//
// Design:
//   • LRU Map keyed by cacheKey + a CHEAP bars fingerprint (sampled rolling
//     hash over OHLCV — O(n/8), no full rehash) + paramsHash + priceStep +
//     the two output-shaping caps;
//   • shared EngineRunResult references — callers MUST NOT mutate (documented
//     on the type); routes only read or shallow-spread before serving;
//   • TTL + LRU cap bound memory; a silent bypass (never a stale result) — the
//     fingerprint includes the first/last bar time and the sampled closes, so
//     any provider rotation produces a different key.
// ---------------------------------------------------------------------------

import { runEngine, type EngineRunResult, type RunEngineOptions } from './engine'
import type { Bar } from './types'
import { hashParams } from './params'

interface MemoEntry {
  fingerprint: string
  result: EngineRunResult
  at: number
}

const MEMO_MAX = 128 // entries: 41 scan juniors + 41 seniors + HTF set + analysis set, with headroom
const MEMO_TTL_MS = 20 * 60_000 // a stuck fingerprint cannot outlive a trading session's rhythm

const memo = new Map<string, MemoEntry>()

export interface EngineMemoOptions extends RunEngineOptions {
  /** Caller-scoped namespace: "an:moex:SBER:1D", "htf:moex:SBER", "scan:j:1D:moex:GAZP" …
   *  Only a namespace — correctness does NOT depend on it (the fingerprint
   *  carries the data), it merely separates populations for LRU fairness. */
  cacheKey: string
}

export interface EngineMemoStats {
  entries: number
  hits: number
  misses: number
}

let hits = 0
let misses = 0

/**
 * Cheap fingerprint of a bar series: length, boundary times, last close and a
 * sampled rolling hash (every 8th bar) over OHLCV. A provider cache rotation
 * that keeps `length` but swaps values flips the hash; an appended bar flips
 * length + lastTime. NOT cryptographic — collisions between two DIFFERENT
 * series that agree on all sampled fields would require identical histories
 * at every 8th bar AND identical boundaries, which the deterministic provider
 * layer does not produce.
 */
export function barsFingerprint(bars: Bar[]): string {
  const n = bars.length
  if (n === 0) return '0'
  const first = bars[0]
  const last = bars[n - 1]
  let h = 2166136261 >>> 0
  for (let i = 0; i < n; i += 8) {
    const b = bars[i]
    // FNV-1a-ish mix of quantized OHLCV (1e-4 price / 1 volume resolution —
    // far below any real tick, far above float noise)
    h = (h ^ Math.round(b.open * 10000)) >>> 0
    h = Math.imul(h, 16777619) >>> 0
    h = (h ^ Math.round(b.high * 10000)) >>> 0
    h = Math.imul(h, 16777619) >>> 0
    h = (h ^ Math.round(b.low * 10000)) >>> 0
    h = Math.imul(h, 16777619) >>> 0
    h = (h ^ Math.round(b.close * 10000)) >>> 0
    h = Math.imul(h, 16777619) >>> 0
    h = (h ^ Math.round(b.volume)) >>> 0
    h = Math.imul(h, 16777619) >>> 0
    // реальное buy/sell разбиение (T-Bank) меняет профили БЕЗ изменения
    // OHLCV — arrival/loss of attribution must invalidate the memo too
    // (сумма пары квантуется в 1 акцию, absence = -1 для обеих сторон)
    h = (h ^ Math.round(b.volumeBuy ?? -1)) >>> 0
    h = Math.imul(h, 16777619) >>> 0
    h = (h ^ Math.round(b.volumeSell ?? -1)) >>> 0
    h = Math.imul(h, 16777619) >>> 0
  }
  return `${n}|${first.time}|${last.time}|${Math.round(last.close * 10000)}|${Math.round(last.volume)}|${h.toString(36)}`
}

function evictExpired(now: number): void {
  for (const [k, e] of memo) {
    if (now - e.at > MEMO_TTL_MS) memo.delete(k)
  }
}

/** Memoized runEngine. Same contract as runEngine; the returned object is
 *  SHARED between callers — treat it as immutable (read-only), never push/
 *  splice/assign into its arrays. */
export function runEngineCached({ cacheKey, bars, params, priceStep, forming, markerHistory, eventCap }: EngineMemoOptions): EngineRunResult {
  const fp = `${cacheKey}\u0001${barsFingerprint(bars)}\u0001${hashParams(params)}\u0001${priceStep}\u0001${markerHistory ?? 300}\u0001${eventCap ?? 400}\u0001${forming ? barsFingerprint([forming]) : 'nof'}`
  const now = Date.now()
  const hit = memo.get(fp)
  if (hit && now - hit.at <= MEMO_TTL_MS) {
    // LRU touch: delete + re-set moves the entry to the tail of the Map order
    memo.delete(fp)
    memo.set(fp, { ...hit, at: now })
    hits++
    return hit.result
  }
  const result = runEngine({ bars, params, priceStep, forming, markerHistory, eventCap })
  memo.set(fp, { fingerprint: fp, result, at: now })
  if (memo.size > MEMO_MAX) {
    // Map preserves insertion order → the first key is the least-recently-used
    const oldest = memo.keys().next().value
    if (oldest !== undefined) memo.delete(oldest)
  }
  if (memo.size % 16 === 0) evictExpired(now) // amortised TTL sweep
  misses++
  return result
}

/** Diagnostic counters (dev log / audit): how many replays the memo absorbed. */
export function engineMemoStats(): EngineMemoStats {
  return { entries: memo.size, hits, misses }
}
