// Forming-bar Mega probe verification (полная проверка проекта):
//   1. BYTE-PARITY: runEngine output (levels/markers/events/profile/dots/stats)
//      must be IDENTICAL with and without `forming` — the probe is display-only
//      and must never mutate the confirmed replay (anti-repaint guarantee).
//   2. PROBE FIRES: a synthetic mega forming bar (5× average volume, bullish
//      close) must produce formingMega side='up' with a sane ratio/thr/barTime.
//   3. PROBE STAYS HONEST: a weak forming bar (below-threshold volume) must
//      produce null — no premature «формируется».
import { runEngine } from '../src/lib/engine'
import { sanitizeParams } from '../src/lib/params'
import type { Bar } from '../src/lib/types'

const STEP = 0.01

// deterministic mid-size series with varied volumes (no mega conditions of its own)
function makeBars(n: number): Bar[] {
  const bars: Bar[] = []
  let price = 300
  let vol = 1_000_000
  for (let i = 0; i < n; i++) {
    const drift = Math.sin(i / 9) * 0.004 + (i % 17 === 0 ? -0.008 : 0.0015)
    const open = price
    const close = open * (1 + drift)
    const high = Math.max(open, close) * 1.004
    const low = Math.min(open, close) * 0.996
    vol = Math.round(vol * (0.85 + ((i * 37) % 30) / 100))
    bars.push({
      time: Date.UTC(2026, 0, 5 + i, 0, 0, 0) - 3 * 3600_000, // 00:00 MSK
      open: Math.round(open / STEP) * STEP,
      high: Math.round(high / STEP) * STEP,
      low: Math.round(low / STEP) * STEP,
      close: Math.round(close / STEP) * STEP,
      volume: vol,
    })
    price = close
  }
  return bars
}

let failed = 0
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`)
  if (!ok) failed++
}

const bars = makeBars(220)
const params = sanitizeParams({})
const priceStep = STEP

// 1) byte-parity
const base = runEngine({ bars, params, priceStep })
const withForming = runEngine({ bars, params, priceStep, forming: null })
check(
  'parity (forming=null): JSON identical',
  JSON.stringify(base) === JSON.stringify(withForming),
)

// A realistic mega bar: 5× volume, bullish close near the high, WIDE range
// (≥ 1 ATR — the msxQualRng=1.0 quality gate requires it, same as Pine)
const forming: Bar = {
  ...bars[bars.length - 1],
  time: bars[bars.length - 1].time + 86_400_000,
  open: bars[bars.length - 1].close,
  high: bars[bars.length - 1].close * 1.006,
  low: bars[bars.length - 1].close * 0.982,
  close: bars[bars.length - 1].close * 1.004,
  volume: Math.round(bars[bars.length - 1].volume * 5),
}
const probed = runEngine({ bars, params, priceStep, forming })
const stripForming = (r: ReturnType<typeof runEngine>) => JSON.stringify({ ...r, formingMega: null })
check(
  'parity (forming=mega bar): confirmed output identical',
  stripForming(base) === stripForming(probed),
)

// 2) probe fires on the mega forming bar
const fm = probed.formingMega
check('probe fires on 5× volume mega bar', fm !== null, fm ? `side=${fm.side} ratio=${fm.ratio.toFixed(2)}x thr=${fm.thr}` : '')
check('probe side=up (bullish close)', fm?.side === 'up')
check('probe barTime = forming bar open (ms)', fm?.barTime === forming.time)
check('probe price anchors to forming low (raw fb.low)', fm?.price === forming.low, fm ? `price=${fm.price}` : '')
check('probe detail mentions "forming buyer"', (fm?.detail ?? '').includes('forming buyer'))

// 3) honest null on a weak forming bar: same wide range/shape but LOW volume
const weak: Bar = { ...forming, volume: Math.round(bars[bars.length - 1].volume * 0.5) }
const probedWeak = runEngine({ bars, params, priceStep, forming: weak })
check('probe is null on below-threshold volume', probedWeak.formingMega === null)

// 4) confirmed replay still detects the same bar once it CLOSES (continuity):
//    append the mega bar to the confirmed series and re-run — MEGA_UP must exist
const closed = runEngine({ bars: [...bars, forming], params, priceStep })
const hasMegaUp = closed.events.some((e) => e.type === 'MEGA_UP' && e.time === forming.time)
check('confirmed MEGA_UP appears after the bar closes', hasMegaUp)

console.log(failed === 0 ? 'FORMING MEGA PROBE OK' : `${failed} CHECK(S) FAILED`)
if (failed > 0) process.exit(1)
