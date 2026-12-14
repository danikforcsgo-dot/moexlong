// Engine invariant sanity test: runs runEngine on real cached bars (and a
// synthetic edge-case series) and asserts the output is mathematically sane.
import { runEngine } from '../src/lib/engine'
import { DEFAULT_PARAMS } from '../src/lib/types'
import type { Bar } from '../src/lib/types'

let failures = 0
function check(name: string, cond: boolean, extra = ''): void {
  if (!cond) {
    failures++
    console.log(`  FAIL ${name} ${extra}`)
  } else {
    console.log(`  ok   ${name} ${extra}`)
  }
}

// ---- load real cached bars straight from SQLite ----
async function realBars(interval: string, n: number): Promise<Bar[]> {
  const { PrismaClient } = await import('@prisma/client')
  const db = new PrismaClient()
  try {
    const rows = await db.candle.findMany({
      where: { symbolId: `moex:SBER@${interval}` },
      orderBy: { time: 'asc' },
      take: n,
    })
    return rows.map((c) => ({ time: c.time * 1000, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume }))
  } finally {
    await db.$disconnect()
  }
}

function runSuite(name: string, bars: Bar[], params = DEFAULT_PARAMS): void {
  // empty cache (offline sandbox, DB never populated) — nothing to assert
  if (bars.length === 0) {
    console.log(`\n== ${name} ==\n  SKIP no cached bars (empty DB — offline sandbox)`)
    return
  }
  console.log(`\n== ${name} (${bars.length} bars) ==`)
  const fin = bars.filter((b) => [b.open, b.high, b.low, b.close, b.volume].every((v) => Number.isFinite(v)))
  check('input bars finite', fin.length === bars.length)
  const eng = runEngine({ bars, params, priceStep: 0.01 })
  const last = bars[bars.length - 1]
  if (!last) throw new Error('runSuite invoked with empty bars array')
  const flat = bars.every((b) => b.high === b.low)
  // ATR sanity: positive on any non-degenerate series; exactly 0 is the
  // mathematically correct answer for a perfectly flat series (high=low),
  // and the engine must stay NaN/div0-free there too (verified below)
  check('ATR finite and >= 0', Number.isFinite(eng.stats.lastAtr) && eng.stats.lastAtr >= 0, `atr=${eng.stats.lastAtr.toFixed(2)}${flat ? ' (flat input)' : ''}`)
  if (!flat) check('ATR > 0 for non-flat series', eng.stats.lastAtr > 0)
  // ATR scale: daily ATR must be a small fraction of price
  const atrPct = last.close > 0 ? (eng.stats.lastAtr / last.close) * 100 : 0
  if (!flat) check('ATR/price in 0.05..15%', atrPct > 0.05 && atrPct < 15, `${atrPct.toFixed(2)}%`)
  // levels: finite, positive, near the price history
  const allInRange = eng.levels.every((l) => Number.isFinite(l.p) && l.p > 0 && l.p < last.close * 3 && l.p > last.close / 3)
  check('levels finite and in 3x price band', allInRange, `n=${eng.levels.length}`)
  // level prices should not be further than 2x the max-min band
  const hi = Math.max(...bars.map((b) => b.high))
  const lo = Math.min(...bars.map((b) => b.low))
  check('levels inside [min-low*0.9, max-high*1.1]', eng.levels.every((l) => l.p <= hi * 1.1 && l.p >= lo * 0.9) || eng.levels.length === 0)
  // zone geometry: top >= bot
  check('zoneTop >= zoneBot', eng.levels.every((l) => l.zoneTop >= l.zoneBot))
  // score in 0..100
  check('scores in 0..100', eng.levels.every((l) => l.sc >= 0 && l.sc <= 100))
  // profile
  if (eng.profile) {
    const total = eng.profile.total.reduce((s, v) => s + v, 0)
    check('profile total volume > 0', total > 0, `total=${total}`)
    const pocIdx = eng.profile.pocIdx
    check('pocIdx in range', pocIdx >= 0 && pocIdx < eng.profile.rows)
    check('pocPrice finite > 0', Number.isFinite(eng.profile.pocPrice) && eng.profile.pocPrice > 0)
  }
  // events: valid bars, finite prices
  check('events bars in range', eng.events.every((e) => e.bar >= 0 && e.bar < bars.length), `n=${eng.events.length}`)
  check('event prices finite', eng.events.every((e) => Number.isFinite(e.price) && Number.isFinite(e.levelPrice)))
  // markers/dots
  check('markers bars in range', eng.markers.every((m) => m.bar >= 0 && m.bar < bars.length))
  check('dots finite', eng.dots.every((d) => Number.isFinite(d.p) && d.sc >= 0 && d.sc <= 100))
  // stats counters non-negative
  const statVals = [eng.stats.activeSup, eng.stats.activeRes, eng.stats.sweepsTotal, eng.stats.snapbackWins, eng.stats.climaxes, eng.stats.megaUp, eng.stats.megaDown, eng.stats.purges, eng.stats.revives, eng.stats.vflAbs, eng.stats.fakeBreaks, eng.stats.squeezes, eng.stats.pocReturns]
  check('stat counters >= 0', statVals.every((v) => v >= 0), `S=${eng.stats.activeSup} R=${eng.stats.activeRes}`)
  // maxLvl respected
  check('active levels <= maxLvl*2 (S+R)', eng.stats.activeSup + eng.stats.activeRes <= params.maxLvl * 2, `sup=${eng.stats.activeSup} res=${eng.stats.activeRes} max=${params.maxLvl}`)
}

// ---- edge-case: flat series (zero range) must not produce NaN/div0 ----
function flatBars(): Bar[] {
  const bars: Bar[] = []
  for (let i = 0; i < 120; i++) {
    bars.push({ time: i * 86400000, open: 100, high: 100, low: 100, close: 100, volume: 1000 })
  }
  return bars
}

// ---- edge-case: tiny series ----
function tinyBars(): Bar[] {
  const bars: Bar[] = []
  let p = 100
  for (let i = 0; i < 40; i++) {
    p *= 1 + (i % 5 - 2) * 0.01
    bars.push({ time: i * 86400000, open: p * 0.99, high: p * 1.01, low: p * 0.98, close: p, volume: 1000 + i * 10 })
  }
  return bars
}

// ---- edge-case: single-volume bars ----
function oneVolume(): Bar[] {
  const bars: Bar[] = []
  let p = 250
  for (let i = 0; i < 200; i++) {
    p *= 1 + Math.sin(i / 9) * 0.01
    bars.push({ time: i * 86400000, open: p * 0.995, high: p * 1.01, low: p * 0.985, close: p, volume: 1 })
  }
  return bars
}

const run = async () => {
  const d1 = await realBars('1D', 900)
  const h1 = await realBars('1h', 900)
  runSuite('REAL SBER 1D', d1)
  runSuite('REAL SBER 1h', h1)
  runSuite('FLAT series (div0 probe)', flatBars())
  runSuite('TINY 40-bar series', tinyBars())
  runSuite('UNIT-VOLUME series', oneVolume())
  console.log(failures === 0 ? '\nALL ENGINE INVARIANTS OK' : `\n${failures} INVARIANT FAILURES`)
  process.exit(failures === 0 ? 0 : 1)
}
run().catch((e) => { console.error('FATAL', e); process.exit(2) })
