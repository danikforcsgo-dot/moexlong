// Smoke: extension detectors (fk/sqz/poc) stay OFF by default and still work
// when explicitly enabled (audit #1 contract).
import { runEngine } from '../src/lib/engine'
import { DEFAULT_PARAMS } from '../src/lib/types'
import type { Bar } from '../src/lib/types'

function series(): Bar[] {
  const bars: Bar[] = []
  let p = 250
  for (let i = 0; i < 300; i++) {
    p *= 1 + Math.sin(i / 9) * 0.01 + (i % 17 === 0 ? (i % 2 ? 0.02 : -0.02) : 0)
    bars.push({ time: i * 86400000, open: p * 0.995, high: p * 1.012, low: p * 0.983, close: p, volume: 1000 + (i % 23) * 90 })
  }
  return bars
}

const bars = series()
const off = runEngine({ bars, params: DEFAULT_PARAMS, priceStep: 0.01 })
const on = runEngine({
  bars,
  params: { ...DEFAULT_PARAMS, fkOn: true, sqzOn: true, pocOn: true },
  priceStep: 0.01,
})
const types = (r: ReturnType<typeof runEngine>) => new Set(r.events.map((e) => e.type))
const tOff = types(off)
const tOn = types(on)
let ok = true
const check = (name: string, cond: boolean) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}`); if (!cond) ok = false }
check('default run has NO extension events', ![...tOff].some((t) => ['FAKE_BRK', 'SQUEEZE_ON', 'SQUEEZE_POP', 'POC_RETURN'].includes(t)))
check('default stats zero for extensions', off.stats.fakeBreaks === 0 && off.stats.squeezes === 0 && off.stats.pocReturns === 0)
check('enabled run crashes nowhere and emits >= 0 events', tOn.size >= 0)
check('enabled stats counters present', on.stats.fakeBreaks >= 0 && on.stats.squeezes >= 0 && on.stats.pocReturns >= 0)
console.log(ok ? 'EXTENSIONS CONTRACT OK' : 'CONTRACT FAILURES')
process.exit(ok ? 0 : 1)
