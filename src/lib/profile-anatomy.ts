// Profile Anatomy classifier — TypeScript port of the "Volume Profile
// Anatomies (D / B / P / Double Zone)" reference classifier, adapted to the
// 4C engine's displayed rolling profile (profLb × pRs).
//
// Parity notes vs the Pine reference:
//  - smoothing kernel [1,2,1]/4 with edge clamping, `smoothN` passes
//    (Pine f_classify);
//  - the classifier ALWAYS runs on the smoothed array: its POC is the argmax
//    of the smoothed rows (Pine array.max/array.indexof), while the Value
//    Area follows the reference RENDERER (Pine f_drawProfile) and expands on
//    the RAW rows from the RAW argmax row — that is exactly how the original
//    script draws the histogram it labels;
//  - Value Area expands from POC always taking the LARGER neighbour until
//    `vaPct` of total row volume is covered (Pine f_valueArea);
//  - 2nd peak: plateau-safe local max (>= neighbours) at distance
//    >= max(3, round(20% of rows)) from POC with height >= secondRatio × POC;
//    boundary rows (0 / n-1) are allowed like in Pine;
//  - Double Zone when the valley bottom between the peaks is
//    <= valleyRatio × 2nd-peak height (Pine compares against the 2nd peak,
//    NOT the POC — kept as-is);
//  - otherwise by POC position from the bottom: > posHi → P (bulge on top),
//    < posLo → B (bulge at the bottom), else D;
//  - momentum strength from the shape (D normal / B,P strong / DZ weak),
//    direction supplied by the caller (close vs the profile window's oldest
//    close — Pine: `close >= close[lb-1]`).
//
// Pure functions only: no engine state, no events, no I/O — the classifier
// NEVER feeds back into levels/markers/events, so enabling it cannot diverge
// the engine from TradingView (same policy as the audit for display-only
// additions).

import { ProfileAnatomyOut } from './types'

export interface AnatomyOptions {
  vaPct: number // value-area coverage, 0..1 (Pine vaPct/100)
  smoothN: number // smoothing passes, 0..5
  secondRatio: number // 2nd peak min height vs POC, 0..1
  valleyRatio: number // valley bottom max vs 2nd peak, 0..1
  posHi: number // P-shape if POC position above this fraction
  posLo: number // B-shape if POC position below this fraction
}

/** [1,2,1]/4 smoothing, edges clamped to the boundary rows (Pine parity). */
export function smoothRows(v: number[], passes: number): number[] {
  const s = v.slice()
  const n = s.length
  for (let p = 0; p < passes; p++) {
    const t = s.slice()
    for (let i = 0; i < n; i++) {
      const a = t[Math.max(i - 1, 0)]
      const b = t[i]
      const c = t[Math.min(i + 1, n - 1)]
      s[i] = (a + 2 * b + c) / 4
    }
  }
  return s
}

/** Value-area row range [bottom, top] INCLUSIVE: expand from the POC row,
 *  always adding the larger neighbour, until `pct` of total volume is inside
 *  (Pine f_valueArea; exhausted sides use a -1 sentinel so the loop stops
 *  cleanly when one edge hits the array boundary). */
export function valueAreaRows(v: number[], poc: number, pct: number): [number, number] {
  const n = v.length
  if (n === 0) return [0, -1]
  let total = 0
  for (const x of v) total += x
  let acc = v[poc] ?? 0
  let up = poc
  let dn = poc
  while (acc < total * pct && (up < n - 1 || dn > 0)) {
    const upV = up < n - 1 ? v[up + 1] : -1
    const dnV = dn > 0 ? v[dn - 1] : -1
    if (upV >= dnV) {
      up++
      acc += upV
    } else {
      dn--
      acc += dnV
    }
  }
  return [dn, up]
}

/** Plateau-safe best local peak at least `minSep` rows away from the POC
 *  (Pine f_classify: a boundary row counts as a peak, strict `>` growth over
 *  the best found keeps the FIRST max on plateaus). */
export function findSecondPeak(
  s: number[],
  poc: number,
  minSep: number,
): { idx: number; val: number } | null {
  const n = s.length
  let idx = -1
  let val = 0
  for (let i = 0; i < n; i++) {
    if (Math.abs(i - poc) < minSep) continue
    const cv = s[i]
    const lv = s[Math.max(i - 1, 0)]
    const rv = s[Math.min(i + 1, n - 1)]
    const isPeak = (i === 0 || cv >= lv) && (i === n - 1 || cv >= rv)
    if (isPeak && cv > val) {
      val = cv
      idx = i
    }
  }
  return idx >= 0 ? { idx, val } : null
}

/** Compact Russian annotation for the signals feed (step 4 of the anatomy
 *  port): shape + momentum direction as a single-line tag that signal-monitor
 *  appends to a fresh MEGA_UP detail. Null-safe — returns null for absent
 *  anatomy (anatOn=false or an empty profile). */
export function anatomyTag(anat: ProfileAnatomyOut | null | undefined): string | null {
  if (!anat) return null
  const shape = anat.kind === 'DZ' ? 'Двойная зона' : `${anat.kind}-форма`
  return `профиль ${shape}, ${anat.up ? 'бычий' : 'медвежий'} импульс`
}

/** Classify the shape of a volume profile given as bottom→top row volumes.
 *  `bot`/`step` map rows to prices (the engine's displayed profile geometry);
 *  `up` is the price direction over the profile window. Returns null for an
 *  empty/all-zero profile — the caller decides how to degrade the UI. */
export function classifyProfileAnatomy(
  total: number[],
  bot: number,
  step: number,
  opts: AnatomyOptions,
  up: boolean,
): ProfileAnatomyOut | null {
  const n = total.length
  if (n === 0 || !(step > 0) || !Number.isFinite(bot)) return null

  // classifier works on the smoothed array (Pine f_classify)
  const s = smoothRows(total, Math.max(0, Math.round(opts.smoothN)))
  let pocV = 0
  let poc = -1
  for (let r = 0; r < n; r++) {
    if (s[r] > pocV) {
      pocV = s[r]
      poc = r
    }
  }
  if (poc < 0 || !(pocV > 0)) return null

  const minSep = Math.max(3, Math.round(n * 0.2))
  const second = findSecondPeak(s, poc, minSep)

  let kind: ProfileAnatomyOut['kind'] = 'D'
  let bimodal = false
  if (second && second.val >= opts.secondRatio * pocV) {
    const a = Math.min(poc, second.idx)
    const b = Math.max(poc, second.idx)
    let valley = pocV
    for (let j = a; j <= b; j++) valley = Math.min(valley, s[j])
    if (valley <= opts.valleyRatio * second.val) {
      kind = 'DZ'
      bimodal = true
    }
  }
  if (!bimodal) {
    const pos = n > 1 ? poc / (n - 1) : 0.5
    kind = pos > opts.posHi ? 'P' : pos < opts.posLo ? 'B' : 'D'
  }

  // Value Area on the RAW rows from the RAW argmax row (renderer parity)
  let rawPoc = -1
  let rawMax = 0
  for (let r = 0; r < n; r++) {
    if (total[r] > rawMax) {
      rawMax = total[r]
      rawPoc = r
    }
  }
  if (rawPoc < 0 || !(rawMax > 0)) return null
  const [vaRowBot, vaRowTop] = valueAreaRows(total, rawPoc, Math.max(0, Math.min(1, opts.vaPct)))
  const vaHigh = bot + (vaRowTop + 1) * step
  const vaLow = bot + vaRowBot * step
  const range = n * step
  const vaWidthPct = range > 0 ? ((vaHigh - vaLow) / range) * 100 : 0

  // diagnostics (Pine table parity: POC position / 2nd peak as % of rows)
  const pocPosPct = n > 1 ? (poc / (n - 1)) * 100 : 50
  const secondPeakPct = second ? ((second.idx + 0.5) / n) * 100 : null
  const secondPeakRatio = second && pocV > 0 ? second.val / pocV : null

  const strength: ProfileAnatomyOut['strength'] =
    kind === 'D' ? 'NORMAL' : kind === 'DZ' ? 'WEAK' : 'STRONG'
  const phase =
    kind === 'D'
      ? 'Сбалансированный рынок · нормальная волатильность'
      : kind === 'B'
        ? 'Сбалансированный рынок · сильная краткосрочная волатильность'
        : kind === 'P'
          ? up
            ? 'Бычий momentum-разгон'
            : 'Медвежий momentum-разгон'
          : 'Сбалансированный рынок · консолидация'

  return {
    kind,
    pocPosPct,
    vaWidthPct,
    vaHigh,
    vaLow,
    vaRowTop,
    vaRowBot,
    secondPeakPct,
    secondPeakRatio,
    bimodal,
    up,
    strength,
    phase,
  }
}
