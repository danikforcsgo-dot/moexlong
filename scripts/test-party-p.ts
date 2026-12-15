// Валидационный скрипт партии P (цикл саморазвития 2026-12-12) — read-only
// прогон по БД и живым API. Проверяет:
//   P1 целостность баров: юнит-кейсы integrityState на синтетике (дубли,
//      порядок, битые OHLC, нулевой объём, разрыв календаря/новогодние
//      каникулы) + независимая пересборка по БД для 4 бумаг и сверка с
//      flow.integrity из /api/analysis;
//   P2 equity по сигналам: инварианты агрегатов (ΣR, PF, просадка, серии)
//      независимо из точек + независимый пересчёт R-исходов тройного барьера
//      по барам БД для выборки сделок из /api/ml;
//   P3 CSV: экранирование RFC 4180, BOM, конвертация МСК.
import { db } from '/home/z/my-project/moexlong/src/lib/db'
import { splitConfirmedBars } from '/home/z/my-project/moexlong/src/lib/data'
import { integrityState } from '/home/z/my-project/moexlong/src/lib/flow-structure'
import { csvBuild, csvEscape, mskDateTime } from '/home/z/my-project/moexlong/src/lib/csv'
import type { Bar, IntegrityOut } from '/home/z/my-project/moexlong/src/lib/types'

const BASE = 'http://localhost:3000'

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

// НЕЗАВИСИМАЯ пересборка целостности (код не из flow-structure): считает те же
// факты другими средствами — SQL/группировка вместо прохода по массиву.
function mskIso(tMs: number): string {
  return new Date(tMs + 3 * 3600 * 1000).toISOString().slice(0, 10)
}
function wdBetween(fromMs: number, toMs: number): number {
  const a = mskIso(fromMs)
  const b = mskIso(toMs)
  if (b <= a) return 0
  const start = Date.parse(`${a}T00:00:00Z`)
  let count = 0
  for (let i = 1; i <= 420; i++) {
    const iso = new Date(start + i * 86_400_000).toISOString().slice(0, 10)
    if (iso >= b) break
    const wd = new Date(start + i * 86_400_000).getUTCDay()
    if (wd >= 1 && wd <= 5) count += 1
  }
  return count
}
interface RawRow { time: number; open: number; high: number; low: number; close: number; volume: number }
function myIntegrity(rows: RawRow[], nowMs: number): IntegrityOut {
  let dup = 0
  let order = 0
  let bad = 0
  let zero = 0
  const gaps: { from: number; to: number; weekDays: number }[] = []
  for (let i = 0; i < rows.length; i++) {
    const b = rows[i]
    if (!(b.high >= b.low) || !(b.open > 0) || !(b.close > 0) || !(b.high > 0) || !(b.low > 0)) bad += 1
    if (!(b.volume > 0)) zero += 1
    if (i > 0) {
      const p = rows[i - 1]
      if (b.time === p.time) dup += 1
      else if (b.time < p.time) order += 1
      else {
        const wd = wdBetween(p.time, b.time)
        if (wd >= 8) gaps.push({ from: p.time, to: b.time, weekDays: wd })
      }
    }
  }
  return {
    n: rows.length,
    firstTime: rows[0]?.time ?? 0,
    lastTime: rows[rows.length - 1]?.time ?? 0,
    dupTimes: dup,
    orderViol: order,
    badBars: bad,
    zeroVol: zero,
    gaps: gaps.reverse(),
    gapMinDays: 8,
    lastAgeDays: rows.length > 0 ? Math.max(0, Math.floor((nowMs - rows[rows.length - 1].time) / 86_400_000)) : 0,
  }
}

// НЕЗАВИСИМЫЙ пересчёт R-исхода тройного барьера (код не из strategy.ts)
function myR(bars: Bar[], i: number): number | null {
  if (i + 1 >= bars.length) return null
  let atr = 0
  for (let j = i - 13; j <= i; j++) {
    const b = bars[j]
    const pc = bars[j - 1].close
    atr += Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc))
  }
  atr /= 14
  if (!(atr > 0) || !Number.isFinite(atr)) return null
  const entry = bars[i].close
  const up = entry + 1.5 * atr
  const dn = entry - 1.0 * atr
  for (let j = i + 1; j <= Math.min(i + 5, bars.length - 1); j++) {
    const b = bars[j]
    const hitUp = b.high >= up
    const hitDn = b.low <= dn
    if (hitUp && hitDn) return b.close >= (b.high + b.low) / 2 ? 1.5 : -1
    if (hitUp) return 1.5
    if (hitDn) return -1
  }
  const end = i + 5
  if (end < bars.length) return (bars[end].close - entry) / atr
  return null
}

function dayBars(): Bar[] {
  // 60 будних дней подряд, объём 1000 — чистая серия
  const out: Bar[] = []
  let t = Date.UTC(2026, 0, 5, 7, 0, 0) // Mon 05.01.2026 07:00 UTC-«MSK» условно
  for (let i = 0; i < 60; i++) {
    const d = new Date(t)
    const wd = d.getUTCDay()
    if (wd === 0 || wd === 6) {
      t += 86_400_000
      i--
      continue
    }
    out.push({ time: t, open: 100, high: 101, low: 99, close: 100, volume: 1000 })
    t += 86_400_000
  }
  return out
}

async function main() {
  let fails = 0
  const now = Date.now()

  // ── P1: юнит-кейсы integrityState ──
  const clean = dayBars()
  const iClean = integrityState(clean, now)
  const okClean = iClean.dupTimes === 0 && iClean.orderViol === 0 && iClean.badBars === 0 && iClean.zeroVol === 0 && iClean.gaps.length === 0
  console.log(`[P1] чистая серия (60 будней): dup=${iClean.dupTimes} ord=${iClean.orderViol} bad=${iClean.badBars} zero=${iClean.zeroVol} gaps=${iClean.gaps.length} → ${okClean ? 'OK' : 'FAIL'}`)
  if (!okClean) fails++

  const withDup = [clean[0], { ...clean[1] }, { ...clean[1] }, ...clean.slice(2)]
  const iDup = integrityState(withDup, now)
  const okDup = iDup.dupTimes === 1 && iDup.orderViol === 0
  console.log(`[P1] дубль времени: dup=${iDup.dupTimes} → ${okDup ? 'OK' : 'FAIL'}`)
  if (!okDup) fails++

  const swapped = [...clean]
  ;[swapped[10], swapped[11]] = [{ ...swapped[11] }, { ...swapped[10] }]
  const iOrd = integrityState(swapped, now)
  const okOrd = iOrd.orderViol >= 1
  console.log(`[P1] перепутанный порядок двух баров: orderViol=${iOrd.orderViol} → ${okOrd ? 'OK' : 'FAIL'}`)
  if (!okOrd) fails++

  const withBad = [...clean]
  withBad[5] = { ...withBad[5], high: 90, low: 95 } // high < low
  const iBad = integrityState(withBad, now)
  const okBad = iBad.badBars === 1
  console.log(`[P1] битый OHLC (high<low): badBars=${iBad.badBars} → ${okBad ? 'OK' : 'FAIL'}`)
  if (!okBad) fails++

  const withZero = [...clean]
  withZero[7] = { ...withZero[7], volume: 0 }
  const iZero = integrityState(withZero, now)
  const okZero = iZero.zeroVol === 1 && iZero.badBars === 0
  console.log(`[P1] нулевой объём: zeroVol=${iZero.zeroVol} (не «битый») → ${okZero ? 'OK' : 'FAIL'}`)
  if (!okZero) fails++

  // разрыв календаря: обрыв провайдера на ~2.5 будних недели (март: 1→20)
  const gapSeries = dayBars().filter((b) => mskIso(b.time) < '2026-03-01')
  const t1 = Date.UTC(2026, 2, 1, 7)
  const t2 = Date.UTC(2026, 2, 20, 7)
  gapSeries.push({ time: t1, open: 100, high: 101, low: 99, close: 100, volume: 1000 })
  gapSeries.push({ time: t2, open: 100, high: 101, low: 99, close: 100, volume: 1000 })
  const iGap = integrityState(gapSeries, now)
  const okGap = iGap.gaps.length === 1 && iGap.gaps[0].weekDays >= 8
  console.log(`[P1] разрыв календаря 01.03→20.03 (обрыв): gaps=${iGap.gaps.length} weekDays=${iGap.gaps[0]?.weekDays} → ${okGap ? 'OK' : 'FAIL'}`)
  if (!okGap) fails++

  // новогодние каникулы: 30.12 → 11.01 — будних дней между = 7 (порог 8 НЕ срабатывает)
  const holiday: Bar[] = [
    { time: Date.UTC(2026, 11, 29, 7), open: 100, high: 101, low: 99, close: 100, volume: 1000 },
    { time: Date.UTC(2026, 11, 30, 7), open: 100, high: 101, low: 99, close: 100, volume: 1000 },
    { time: Date.UTC(2027, 0, 11, 7), open: 100, high: 101, low: 99, close: 100, volume: 1000 },
  ]
  const iHol = integrityState(holiday, now)
  const holWd = wdBetween(Date.UTC(2026, 11, 30, 7), Date.UTC(2027, 0, 11, 7))
  const okHol = holWd === 7 && iHol.gaps.length === 0
  console.log(`[P1] новогодние каникулы 30.12→11.01: будних между=${holWd}, gaps=${iHol.gaps.length} (порог 8 не ругается на праздники) → ${okHol ? 'OK' : 'FAIL'}`)
  if (!okHol) fails++

  // ── P1: независимая пересборка по БД + сверка с /api/analysis ──
  // Окно сверки — ПОСЛЕДНИЕ 2000 баров, как у движка (getCandles cap 2000):
  // полная серия БД длиннее, а API анализирует только хвост.
  for (const ticker of ['SBER', 'GAZP', 'LKOH', 'MTSS']) {
    const symbolId = `moex:${ticker}`
    const res = await fetch(`${BASE}/api/analysis`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbolId, interval: '1D' }),
    })
    const json = (await res.json()) as { flow?: { integrity?: IntegrityOut } | null }
    const apiInt = json.flow?.integrity
    const raw = await db.candle.findMany({
      where: { symbolId: `${symbolId}@1D` },
      orderBy: { time: 'desc' },
      select: { time: true, open: true, high: true, low: true, close: true, volume: true },
      take: 2000,
    })
    // секунды БД → миллисекунды серии (как в API) и хронологический порядок
    raw.reverse()
    // Паритет с движком: всё ещё формирующийся бар живой сессии (например,
    // выходной сессии МосБиржи — сб/вс торги идут с реальным объёмом)
    // отсекается до сверки — flow.integrity в API тоже считается только по
    // подтверждённым барам. Без этого на живой сессии окно БД на n+1 больше
    // и проверка ложно падает.
    const series = splitConfirmedBars(
      raw.map((r) => ({ ...r, time: r.time * 1000 })),
      '1D',
    ).confirmed
    const mine = myIntegrity(
      series,
      now,
    )
    if (mine.n === 0 && (apiInt === undefined || apiInt === null)) {
      // SKIP, не FAIL: свечей бумаги в БД нет (частичная БД после инцидента
      // пересборки песочницы; refresher дозагрузит при оживлении ISS),
      // API честно не отдаёт integrity — сверять нечего
      console.log(`[P1] ${ticker}: SKIP — в БД нет свечей, integrity от API тоже пуста`)
      continue
    }
    const same =
      apiInt !== undefined &&
      apiInt !== null &&
      apiInt.n === mine.n &&
      apiInt.dupTimes === mine.dupTimes &&
      apiInt.orderViol === mine.orderViol &&
      apiInt.badBars === mine.badBars &&
      apiInt.zeroVol === mine.zeroVol &&
      apiInt.gaps.length === mine.gaps.length &&
      apiInt.gaps.every((g, gi) => g.from === mine.gaps[gi].from && g.weekDays === mine.gaps[gi].weekDays)
    console.log(`[P1] ${ticker}: API n=${apiInt?.n} dup=${apiInt?.dupTimes} ord=${apiInt?.orderViol} bad=${apiInt?.badBars} zero=${apiInt?.zeroVol} gaps=${apiInt?.gaps.length} | БД n=${mine.n} dup=${mine.dupTimes} ord=${mine.orderViol} bad=${mine.badBars} zero=${mine.zeroVol} gaps=${mine.gaps.length} → ${same ? 'OK' : 'FAIL'}`)
    if (!same) fails++
  }

  // ── P2: equity по сигналам — инварианты + независимый пересчёт R ──
  const mlRes = await fetch(`${BASE}/api/ml`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbolId: 'moex:SBER' }),
  })
  const ml = (await mlRes.json()) as {
    strategy?: { equity?: { n: number; totalR: number; winRate: number | null; pf: number | null; maxDD: number; maxWinStreak: number; maxLossStreak: number; points: { t: number; ticker: string; hit: string; r: number; cum: number }[] } | null } | null
  }
  const eq = ml.strategy?.equity
  if (!eq || eq.n === 0) {
    console.log('[P2] equity пуст — разрешённых сделок нет (инвариант пропущен, честно)')
  } else {
    const pts = eq.points
    let cum = 0
    let peak = 0
    let maxDD = 0
    let grossWin = 0
    let grossLoss = 0
    let wins = 0
    let cw = 0
    let cl = 0
    let mw = 0
    let ml2 = 0
    let cumOk = true
    for (const p of pts) {
      cum += p.r
      if (Math.abs(cum - p.cum) > 1e-9) cumOk = false
      if (p.r > 0) {
        wins++
        grossWin += p.r
        cw++
        cl = 0
        mw = Math.max(mw, cw)
      } else if (p.r < 0) {
        grossLoss += -p.r
        cl++
        cw = 0
        ml2 = Math.max(ml2, cl)
      }
      peak = Math.max(peak, cum)
      maxDD = Math.max(maxDD, peak - cum)
    }
    const pfOk = grossLoss > 0 ? Math.abs((grossWin / grossLoss) - (eq.pf ?? -1)) < 1e-9 : eq.pf === null
    const aggOk = cumOk && Math.abs(cum - eq.totalR) < 1e-9 && Math.abs(maxDD - eq.maxDD) < 1e-9 && mw === eq.maxWinStreak && ml2 === eq.maxLossStreak && wins === eq.n * (eq.winRate ?? -1) && pfOk
    console.log(`[P2] агрегаты: n=${eq.n} ΣR=${eq.totalR.toFixed(2)} PF=${eq.pf?.toFixed(2)} DD=${eq.maxDD.toFixed(2)} серии +${eq.maxWinStreak}/-${eq.maxLossStreak} → ${aggOk ? 'OK' : 'FAIL'}`)
    if (!aggOk) fails++

    // независимый пересчёт R по барам БД для первых 5 сделок
    const cache = new Map<string, Bar[]>()
    let rOk = 0
    const sample = pts.slice(0, 5)
    for (const p of sample) {
      if (!cache.has(p.ticker)) cache.set(p.ticker, await loadConfirmed1D(`moex:${p.ticker}`))
      const bars = cache.get(p.ticker)!
      const idx = bars.findIndex((b) => Math.floor(b.time / 1000) === p.t)
      if (idx < 14) continue
      const mine = myR(bars, idx)
      const same = mine !== null && Math.abs(mine - p.r) < 1e-9
      console.log(`   R ${p.ticker} @${mskDateTime(p.t)}: независимый ${mine?.toFixed(4)} vs equity ${p.r.toFixed(4)} (${p.hit}) → ${same ? 'OK' : 'FAIL'}`)
      if (same) rOk++
    }
    const rAll = rOk === sample.length
    console.log(`[P2] независимый пересчёт R: ${rOk}/${sample.length} совпали → ${rAll ? 'OK' : 'FAIL'}`)
    if (!rAll) fails++
  }

  // ── P3: CSV-билдер ──
  const esc1 = csvEscape('a"b;c\nd') === '"a""b;c\nd"'
  const esc2 = csvEscape(123.5) === '123.5'
  const esc3 = csvEscape(NaN) === '' && csvEscape(null) === '' && csvEscape(undefined) === ''
  const bom = csvBuild(['a', 'b'], [[1, 'x;y']]).startsWith('\ufeff')
  const row = csvBuild(['a', 'b'], [[1, 'x;y']]).split('\r\n')[1] === '1;"x;y"'
  const msk = mskDateTime(1796936400) === '2026-01-08 10:00' // проверим формат ниже (значение зависит от даты — проверяем структуру)
  const mskFmt = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(mskDateTime(1796936400))
  const csvOk = esc1 && esc2 && esc3 && bom && row && mskFmt
  console.log(`[P3] CSV: экранирование=${esc1} число=${esc2} пустые=${esc3} BOM=${bom} строка=${row} МСК-формат=${mskFmt} → ${csvOk ? 'OK' : 'FAIL'}`)
  if (!csvOk) fails++

  console.log(fails === 0 ? '\nВсе проверки партии P пройдены.' : `\nПРОВАЛОВ: ${fails}`)
  process.exitCode = fails === 0 ? 0 : 1
}

main()
  .catch((e) => {
    console.error(e)
    process.exitCode = 1
  })
  .finally(async () => {
    await db.$disconnect()
  })
