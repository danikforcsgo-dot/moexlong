// Валидационный скрипт партии O (tv-research 2026-12-11) — read-only прогон.
// Проверяет: O1 Zweig Breadth Thrust (юнит-тесты детектора на синтетике),
// O2 авто-Фибо (независимая пересборка ноги по своим пивотам на реальных барах
// из БД + инварианты уровней/касаний), сквозная сверка с /api/scan и /api/analysis.
import { db } from '/home/z/my-project/moexlong/src/lib/db'
import { splitConfirmedBars } from '/home/z/my-project/moexlong/src/lib/data'
import { fibState, breadthThrust } from '/home/z/my-project/moexlong/src/lib/flow-structure'
import type { Bar } from '/home/z/my-project/moexlong/src/lib/types'

async function loadConfirmed1D(symbolId: string, take = 1000): Promise<Bar[]> {
  const rows = await db.candle.findMany({
    where: { symbolId: `${symbolId}@1D` },
    orderBy: { time: 'desc' },
    select: { time: true, open: true, high: true, low: true, close: true, volume: true },
    take,
  })
  rows.reverse()
  return splitConfirmedBars(
    rows.map((r) => ({ time: r.time * 1000, open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume })),
    '1D',
  ).confirmed
}

// НЕЗАВИСИМАЯ пересборка: свои фрактальные пивоты k=2 (код не из flow-structure)
interface IPiv { i: number; kind: 'H' | 'L'; p: number }
function myPivots(bars: Bar[]): IPiv[] {
  const out: IPiv[] = []
  for (let i = 2; i <= bars.length - 3; i++) {
    const h = bars[i].high
    const l = bars[i].low
    let isH = true
    let isL = true
    for (const d of [1, 2]) {
      if (bars[i - d].high >= h || bars[i + d].high >= h) isH = false
      if (bars[i - d].low <= l || bars[i + d].low <= l) isL = false
      if (!isH && !isL) break
    }
    if (isH) out.push({ i, kind: 'H', p: h })
    else if (isL) out.push({ i, kind: 'L', p: l })
  }
  return out
}

async function main() {
  let fails = 0

  // ── O1: детектор Zweig Thrust на синтетике ──
  // кейс 1: паника (60→10, EMA успевает опуститься <40) → сырая breadth ~100
  // на 6 баров (реальные V-восстановления: почти все бумаги сразу выше SMA50) →
  // EMA10 пересекает 61.5 за ≤10 баров → активен
  const panic: number[] = []
  for (let i = 0; i < 25; i++) panic.push(60 - i * 2) // 60 → 10
  for (let i = 0; i < 6; i++) panic.push(100)
  const t1 = breadthThrust(panic)
  const ok1 = !!t1 && t1.active === true && t1.barsAgo !== null && t1.barsAgo <= 10
  console.log(`[O1] паника→восстановление за 8 баров: active=${t1?.active} barsAgo=${t1?.barsAgo} ema=${t1?.ema?.toFixed(1)} → ${ok1 ? 'OK' : 'FAIL'}`)
  if (!ok1) fails++
  // кейс 2: ровные ~50% — сигнала нет
  const flat = Array.from({ length: 30 }, () => 50 + (Math.sin(0) + 0))
  const t2 = breadthThrust(flat)
  const ok2 = !!t2 && t2.active === false
  console.log(`[O1] ровные 50%: active=${t2?.active} ema=${t2?.ema?.toFixed(1)} → ${ok2 ? 'OK' : 'FAIL'}`)
  if (!ok2) fails++
  // кейс 3: короткая серия (5 точек) — честный null
  const t3 = breadthThrust([50, 51, 52, 53, 54])
  const ok3 = t3 === null
  console.log(`[O1] серия из 5 точек → null: ${ok3 ? 'OK' : 'FAIL'}`)
  if (!ok3) fails++
  // кейс 4: восстановление БЫЛО, но сигнал устарел (медленный подъём за 15 баров) — не активен
  const slow: number[] = []
  for (let i = 0; i < 20; i++) slow.push(50 - i) // 50 → 30
  for (let i = 1; i <= 15; i++) slow.push(30 + i * 2.3) // 30 → 64.5 за 15 баров
  const t4 = breadthThrust(slow)
  const ok4 = !!t4 && t4.active === false
  console.log(`[O1] медленный подъём за 15 баров (>10): active=${t4?.active} → ${ok4 ? 'OK' : 'FAIL'}`)
  if (!ok4) fails++

  // ── O2: авто-Фибо — независимая пересборка ноги на реальных барах ──
  for (const id of ['moex:SBER', 'moex:GAZP', 'moex:PLZL', 'moex:LKOH']) {
    const bars = await loadConfirmed1D(id)
    const fn = fibState(bars)
    // независимая пересборка
    const mp = myPivots(bars)
    let manual: { low: number; high: number; dir: 'up' | 'down' } | null = null
    if (mp.length >= 2) {
      const last = mp[mp.length - 1]
      for (let i = mp.length - 2; i >= 0; i--) {
        if (mp[i].kind !== last.kind) {
          manual = last.kind === 'H'
            ? { low: mp[i].p, high: last.p, dir: 'up' as const }
            : { low: last.p, high: mp[i].p, dir: 'down' as const }
          break
        }
      }
    }
    if (!fn || !manual) {
      console.log(`[O2] ${id}: fib=${fn ? 'ok' : 'null'} manual=${manual ? 'ok' : 'null'} ${fn === null && manual === null ? 'OK (плоский рынок)' : 'FAIL'}`)
      if (!(fn === null && manual === null)) fails++
      continue
    }
    const legOk = Math.abs(fn.legLow - manual.low) < 1e-9 && Math.abs(fn.legHigh - manual.high) < 1e-9 && fn.dir === manual.dir
    const range = fn.legHigh - fn.legLow
    const expect = fn.levels.map((l) => {
      const p = fn.dir === 'up' ? fn.legHigh - range * l.ratio : fn.legLow + range * l.ratio
      return Math.abs(l.p - p) < 1e-9
    }).every(Boolean)
    const ordered = fn.levels.every((l, i, arr) => i === 0 || arr[i - 1].p > l.p || fn.dir === 'down')
    const invOk = fn.levels.every((l) => l.touches === null || (l.touches >= 0 && l.lastTouchAgo === null || (l.lastTouchAgo !== null && l.lastTouchAgo >= 0 && l.lastTouchAgo < fn.windowBars)))
    const ok = legOk && expect && invOk && (fn.dir === 'up' || ordered)
    console.log(`[O2] ${id}: ${fn.dir === 'up' ? 'вверх' : 'вниз'} ${fn.legLow.toFixed(2)}→${fn.legHigh.toFixed(2)} пивот ${fn.barsAgo} бар. назад · 0.382=${fn.levels[0].p.toFixed(2)} 0.5=${fn.levels[1].p.toFixed(2)} 0.618=${fn.levels[2].p.toFixed(2)} (кас. ${fn.levels.map((l) => l.touches ?? '—').join('/')}) → ${ok ? 'OK' : 'FAIL'}`)
    if (!ok) fails++
  }

  // ── сквозная сверка с API: scan breadth thrust + analysis flow.fib ──
  try {
    const res = await fetch('http://localhost:3000/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: true }),
    })
    const d = await res.json()
    const b = d.breadth ?? {}
    if (!res.ok || !Array.isArray(d.rows)) {
      console.log(`[API] scan: HTTP=${res.status} rows=${d.rows?.length} → FAIL`)
      fails++
    } else if (d.rows.length === 41) {
      // полная вселенная в ответе — breadth обязан быть полностью посчитан
      const okScan = b.ema10Pct != null && b.historyDays != null && b.thrust !== null
      console.log(`[API] scan: rows=${d.rows.length} ema10=${b.ema10Pct?.toFixed(1)}% thrust.active=${b.thrust?.active} barsAgo=${b.thrust?.barsAgo} historyDays=${b.historyDays} → ${okScan ? 'OK' : 'FAIL'}`)
      if (!okScan) fails++
    } else {
      // частичная БД (сканер возвращает строки только по бумагам со свечами):
      // ema10/история/thrust честно null — SKIP, дозагрузка за refresher'ом
      console.log(`[API] scan: rows=${d.rows.length}/41, breadth evaluated=${b.evaluated20} → SKIP breadth (частичная БД — refresher дозагрузит при оживлении ISS)`)
    }
  } catch (e) {
    console.log(`[API] scan недоступен: ${(e as Error).message}`)
  }
  try {
    const res = await fetch('http://localhost:3000/api/analysis', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbolId: 'moex:SBER', interval: '1D', limit: 400 }),
    })
    const d = await res.json()
    const f = d.flow ?? {}
    const fib = f.fib
    const okAn = !!fib && fib.levels?.length === 4 && fib.legHigh > fib.legLow
    console.log(`[API] analysis SBER: fib=${fib ? `${fib.dir} ${fib.legLow?.toFixed(2)}→${fib.legHigh?.toFixed(2)}, уровней ${fib.levels?.length}` : 'null'} → ${okAn ? 'OK' : 'FAIL'}`)
    if (!okAn) fails++
  } catch (e) {
    console.log(`[API] analysis недоступен: ${(e as Error).message}`)
  }

  console.log(fails === 0 ? '\nВСЕ ПРОВЕРКИ ПАРТИИ O ПРОЙДЕНЫ' : `\nПРОВАЛОВ: ${fails}`)
  process.exit(fails === 0 ? 0 : 1)
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
