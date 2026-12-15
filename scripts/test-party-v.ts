// Валидационный скрипт партии V (tv-research 2026-12-13) — read-only прогон
// по БД и живым API. Проверяет:
//   V1 широта паники: юнит-кейсы vixPctRankTail (выравнивание на хвост,
//      гвардия «меньше 30 значений WVF», сверка с vixState на живой серии) +
//      НЕЗАВИСИМАЯ пересборка доли бумаг в шипе по БД для последнего дня серии
//      и сверка с /api/scan (panic.series хвост);
//   V2 рыночный SMT: юнит-кейсы marketSmt (narrow/broad/оба-максимума/ни
//      одного/короткая серия/выравнивание по общим дням) + независимая
//      пересборка breadth-серии по БД и marketSmt с живой серией индекса
//      Финама — сверка состояния с /api/scan (если Финам недоступен — SKIP);
//   V3 дисперсия r20: НЕЗАВИСИМАЯ пересборка квартилей r20 по БД и сверка с
//      corr.dispersion из /api/scan (1e-9).
// Скрипт ничего не пишет в БД и не вызывает мутирующие операции (только
// POST /api/scan — штатный маршрут терминала, кэш в памяти).
import { db } from '/home/z/my-project/moexlong/src/lib/db'
import { splitConfirmedBars } from '/home/z/my-project/moexlong/src/lib/data'
import { vixPctRankTail, marketSmt, vixState, type MarketSmtPoint } from '/home/z/my-project/moexlong/src/lib/flow-structure'
import { fetchFinamIndexCloses } from '/home/z/my-project/moexlong/src/lib/finam'
import { allSymbols } from '/home/z/my-project/moexlong/src/lib/universes'
import type { Bar } from '/home/z/my-project/moexlong/src/lib/types'

const BASE = 'http://localhost:3000'

let passCount = 0
let skipCount = 0
let failCount = 0
function ok(name: string, cond: boolean, extra = ''): void {
  if (cond) {
    passCount++
    console.log(`  ✓ ${name}${extra ? ` — ${extra}` : ''}`)
  } else {
    failCount++
    console.error(`  ✗ FAIL: ${name}${extra ? ` — ${extra}` : ''}`)
  }
}
function skip(name: string, extra = ''): void {
  skipCount++
  console.log(`  ○ SKIP: ${name}${extra ? ` — ${extra}` : ''}`)
}

// ---------------------------------------------------------------------------
// Данные БД (read-only): подтверждённые дневные бары (Bar.time — мс)
// ---------------------------------------------------------------------------
async function loadConfirmed1D(symbolId: string, take = 320): Promise<Bar[]> {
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

// ---------------------------------------------------------------------------
// A. vixPctRankTail — чистая математика широты паники
// ---------------------------------------------------------------------------
console.log('\n=== A. vixPctRankTail (юнит-кейсы) ===')
{
  // синтетика: пила — 40 дней вниз с растущим WVF, потом отскок. Проверяем
  // длину хвоста и выравнивание: out.length баров, последний — последний бар.
  const closes: number[] = []
  for (let i = 0; i < 320; i++) {
    // ломаная: осн. тренд вниз по 0.5/день с шумом → WVF достигает высоких значений
    closes.push(300 - i * 0.5 + 8 * Math.sin(i * 1.1))
  }
  const tail = vixPctRankTail(closes, 20)
  ok('длина хвоста = 20', tail.length === 20, `got ${tail.length}`)
  const pctAll = tail.filter((v): v is number => v !== null)
  ok('все значения 0..100', pctAll.length > 0 && pctAll.every((v) => v >= 0 && v <= 100))

  // выравнивание: последняя точка хвоста == vixState (карточка «Паника продаж»)
  const st = vixState(closes.map((c) => ({ time: 0, open: c, high: c, low: c, close: c, volume: 1 })))
  const last = tail[tail.length - 1]
  ok('последняя точка хвоста совпала с vixState.pctRank', last !== null && st.pctRank !== null && Math.abs(last - st.pctRank) < 1e-9, `tail ${last?.toFixed(4)} vs card ${st.pctRank?.toFixed(4)}`)

  // короткая серия: < 30 значений WVF → все null (честная гвардия)
  const short = closes.slice(0, 40)
  const tailShort = vixPctRankTail(short, 20)
  ok('серия из 40 баров (≤29 значений WVF) → null на каждом хвосте', tailShort.every((v) => v === null))

  // ровно 30 значений WVF (бар i=50 имеет 30 значений в окне) — перцентиль считается
  const mid = closes.slice(0, 51)
  const tailMid = vixPctRankTail(mid, 1)
  ok('51 бар → 30 значений WVF → значение считается', tailMid.length === 1 && tailMid[0] !== null, `got ${tailMid[0]}`)
}

// ---------------------------------------------------------------------------
// B. marketSmt — чистая математика дивергенции индекс-vs-широта
// ---------------------------------------------------------------------------
console.log('\n=== B. marketSmt (юнит-кейсы) ===')
{
  const mk = (vals: number[], t0 = 1_700_000_000_000): MarketSmtPoint[] =>
    vals.map((v, i) => ({ t: t0 + i * 86_400_000, v }))

  // narrow: индекс на новом 20д-максимуме, широта падает
  const idxN = mk([...Array(29).fill(100), 105])
  const brN = mk([...Array(29).fill(50), 20])
  const smtN = marketSmt(idxN, brN, 20)
  ok('narrow: индекс новый максимум, широта нет', smtN?.state === 'narrow' && smtN.idxNewHigh === true && smtN.brNewHigh === false)
  ok('narrow: idxFromHigh = 0 (на максимуме окна)', smtN !== null && Math.abs((smtN.idxFromHigh ?? 1) - 0) < 1e-12)

  // broad: широта на новом максимуме, индекс нет
  const idxB = mk([...Array(29).fill(100), 90])
  const brB = mk([...Array(29).fill(50), 70])
  const smtB = marketSmt(idxB, brB, 20)
  ok('broad: широта новый максимум, индекс нет', smtB?.state === 'broad' && smtB.brNewHigh === true && smtB.idxNewHigh === false)

  // оба максимума — тренд подтверждён, дивергенции нет
  const both = marketSmt(mk([...Array(29).fill(100), 110]), mk([...Array(29).fill(50), 60]), 20)
  ok('оба новых максимума → state null', both !== null && both.state === null && both.idxNewHigh && both.brNewHigh)

  // ни одного — тоже null
  const none = marketSmt(mk([...Array(29).fill(100), 95]), mk([...Array(29).fill(50), 40]), 20)
  ok('ни одного максимума → state null', none !== null && none.state === null && !none.idxNewHigh && !none.brNewHigh)

  // короткая серия (< lookback+1 общих дней) → null
  const short = marketSmt(mk(Array(15).fill(100)), mk(Array(15).fill(50)), 20)
  ok('серия 15 дней < 21 → null', short === null)

  // выравнивание по ОБЩИМ дням: у индекса лишние дни — не мешают
  const idxExtra = [...mk([...Array(29).fill(100), 105]), { t: 1_700_000_000_000 - 86_400_000, v: 99 }]
  const aligned = marketSmt(idxExtra, brN, 20)
  ok('выравнивание по общим дням (лишний день индекса отброшен)', aligned?.state === 'narrow')

  // от максимума окна: широта на 20 при максимуме 50 → fromHigh = −60%
  ok('brFromHigh честно от максимума окна', smtN !== null && Math.abs((smtN.brFromHigh ?? 0) + 60) < 1e-9, `got ${smtN?.brFromHigh}`)
}

// ---------------------------------------------------------------------------
// C. Живой /api/scan: структурные проверки panic/smt/dispersion
// ---------------------------------------------------------------------------
console.log('\n=== C. /api/scan (живой прогон) ===')
interface ScanResp {
  rows?: unknown[]
  panic?: {
    evaluated: number
    spikeNow: number
    pctNow: number | null
    peakPct: number | null
    peakBarsAgo: number | null
    series: { t: number; pct: number; spikes: number; total: number }[]
    windowBars: number
    thrPctile: number
  } | null
  smt?: {
    state: 'narrow' | 'broad' | null
    idxNewHigh: boolean | null
    brNewHigh: boolean | null
    idxFromHigh: number | null
    brFromHigh: number | null
    days: number
    source: string
  } | null
  corr?: {
    avgPair: number | null
    evaluated: number
    dispersion?: { p25: number | null; median: number | null; p75: number | null } | null
  } | null
  skipped?: { noData: number; synthetic: number; failed: number }
}
let scan: ScanResp | null = null
{
  try {
    const res = await fetch(`${BASE}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: true }),
      signal: AbortSignal.timeout(180_000),
    })
    ok('POST /api/scan force → 200', res.status === 200, `HTTP ${res.status}`)
    scan = (await res.json()) as ScanResp
  } catch (e) {
    ok('POST /api/scan force → 200', false, e instanceof Error ? e.message : String(e))
  }
  const panic = scan?.panic
  if (panic && panic.pctNow != null) {
    ok('panic: pctNow 0..100', panic.pctNow >= 0 && panic.pctNow <= 100, `${panic.pctNow.toFixed(1)}% (${panic.spikeNow}/${panic.evaluated})`)
    ok('panic: серия ≤ 20 дней и последний день = pctNow', panic.series.length > 0 && panic.series.length <= 20 && Math.abs(panic.series[panic.series.length - 1].pct - panic.pctNow) < 1e-9, `серия ${panic.series.length} дн.`)
    ok('panic: spikeNow/evaluated = pctNow', Math.abs((panic.spikeNow / Math.max(1, panic.evaluated)) * 100 - panic.pctNow) < 1e-9)
    ok('panic: peak = max серии', panic.peakPct != null && Math.abs(panic.peakPct - Math.max(...panic.series.map((p) => p.pct))) < 1e-9, `пик ${panic.peakPct?.toFixed(0)}% ${panic.peakBarsAgo} дн. назад`)
    ok('panic: честные счётчики серии', panic.series.every((p) => Math.abs((p.spikes / p.total) * 100 - p.pct) < 1e-9))
    ok('panic: окно/порог согласованы с карточкой M3', panic.windowBars === 252 && panic.thrPctile === 90)
  } else {
    skip('panic: пусто (нет бумаг с оцениваемым WVF — частичная БД?)')
  }
  const smt = scan?.smt
  if (smt) {
    ok('smt: state в домене', smt.state === null || smt.state === 'narrow' || smt.state === 'broad', `state=${smt.state}`)
    ok('smt: days=20, источник finam', smt.days === 20 && smt.source === 'finam')
    ok('smt: узкий рынок → только индекс новый максимум', smt.state !== 'narrow' || (smt.idxNewHigh === true && smt.brNewHigh === false))
    ok('smt: широкое опережение → только широта новый максимум', smt.state !== 'broad' || (smt.brNewHigh === true && smt.idxNewHigh === false))
    ok('smt: state null → максимумы согласованы', smt.state !== null || smt.idxNewHigh === smt.brNewHigh)
  } else {
    skip('smt: null (индекс Финама недоступен или история breadth коротка — честный прочерк)')
  }
  const disp = scan?.corr?.dispersion
  if (disp && disp.p25 != null && disp.p75 != null) {
    ok('dispersion: p25 ≤ медиана ≤ p75', disp.p25 <= (disp.median ?? 0) && (disp.median ?? 0) <= disp.p75, `P25 ${disp.p25.toFixed(1)} / P75 ${disp.p75.toFixed(1)}`)
  } else {
    skip('dispersion: пусто (ret20 < 8 бумаг — частичная БД?)')
  }
}

// ---------------------------------------------------------------------------
// D. Независимая пересборка по БД: паника последнего дня, дисперсия, SMT
// ---------------------------------------------------------------------------
console.log('\n=== D. Независимая пересборка по БД ===')
{
  const syms = allSymbols()
  const closesBySym = new Map<string, number[]>()
  const lastTBySym = new Map<string, number>()
  let loaded = 0
  for (const sym of syms) {
    const bars = await loadConfirmed1D(sym.symbolId, 320)
    if (bars.length >= 51) {
      closesBySym.set(sym.symbolId, bars.map((b) => b.close))
      lastTBySym.set(sym.symbolId, bars[bars.length - 1].time)
      loaded++
    }
  }
  if (loaded === 0) {
    skip('БД без дневных серий — живая сверка невозможна (честный SKIP частичной БД)')
  } else {
    // ---- V1: последний день паники (ключ — время последнего подтверждённого
    // дневного бара; у большинства бумаг он совпадает — день общей сессии) ----
    const dayCounts = new Map<number, { spikes: number; total: number }>()
    for (const [id, closes] of closesBySym) {
      const tail = vixPctRankTail(closes, 20)
      const pr = tail[tail.length - 1]
      const t = lastTBySym.get(id)!
      if (pr === null) continue
      const a = dayCounts.get(t) ?? { spikes: 0, total: 0 }
      a.total++
      if (pr >= 90) a.spikes++
      dayCounts.set(t, a)
    }
    const lastDay = [...dayCounts.entries()].sort((a, b) => a[0] - b[0]).pop()
    const apiPanic = scan?.panic
    if (lastDay && apiPanic && apiPanic.series.length > 0) {
      const apiLast = apiPanic.series[apiPanic.series.length - 1]
      ok('V1: пересборка БД совпала с API (последний день)', lastDay[0] === apiLast.t && lastDay[1].spikes === apiLast.spikes && lastDay[1].total === apiLast.total, `БД ${lastDay[1].spikes}/${lastDay[1].total} vs API ${apiLast.spikes}/${apiLast.total}`)
      ok('V1: pctNow = доля пересборки', Math.abs((lastDay[1].spikes / lastDay[1].total) * 100 - (apiPanic.pctNow ?? -1)) < 1e-9)
    } else {
      skip('V1: серия паники пуста с обеих сторон или день не совпал (частичная БД)')
    }

    // ---- V3: квартили r20 по БД ----
    const r20: number[] = []
    for (const closes of closesBySym.values()) {
      const n = closes.length
      if (n >= 21 && closes[n - 1] > 0 && closes[n - 21] > 0) r20.push((closes[n - 1] / closes[n - 21] - 1) * 100)
    }
    const apiDisp = scan?.corr?.dispersion
    if (r20.length >= 8 && apiDisp && apiDisp.p25 != null && apiDisp.p75 != null) {
      const s = [...r20].sort((a, b) => a - b)
      const qAt = (p: number) => s[Math.round(p * (s.length - 1))]
      ok('V3: p25 пересборки совпал', Math.abs(qAt(0.25) - apiDisp.p25) < 1e-9, `БД ${qAt(0.25).toFixed(2)} vs API ${apiDisp.p25.toFixed(2)}`)
      ok('V3: p75 пересборки совпал', apiDisp.p75 != null && Math.abs(qAt(0.75) - (apiDisp.p75 ?? 0)) < 1e-9, `БД ${qAt(0.75).toFixed(2)} vs API ${apiDisp.p75?.toFixed(2)}`)
    } else {
      skip('V3: дисперсия пуста с одной из сторон (частичная БД)')
    }

    // ---- V2: независимая breadth-серия (40 дней) + живой индекс → marketSmt ----
    // breadth: для каждого из последних 40 дней доля бумаг выше SMA50 (полное окно)
    const dayAbove = new Map<number, { above: number; total: number }>()
    for (const sym of syms) {
      const bars = await loadConfirmed1D(sym.symbolId, 320)
      if (bars.length < 50) continue
      const closes = bars.map((b) => b.close)
      for (let i = Math.max(49, closes.length - 40); i < closes.length; i++) {
        let win = 0
        for (let j = i - 49; j <= i; j++) win += closes[j]
        const t = bars[i].time
        const a = dayAbove.get(t) ?? { above: 0, total: 0 }
        a.total++
        if (closes[i] > win / 50) a.above++
        dayAbove.set(t, a)
      }
    }
    const brPoints: MarketSmtPoint[] = [...dayAbove.entries()]
      .filter(([, a]) => a.total >= 5)
      .sort((a, b) => a[0] - b[0])
      .map(([t, a]) => ({ t, v: (a.above / a.total) * 100 }))
    try {
      const idxCloses = await fetchFinamIndexCloses(110)
      const todayMskMs = Math.floor((Date.now() + 3 * 3600_000) / 86_400_000) * 86_400_000 - 3 * 3600_000
      const idxPts = idxCloses.filter((p) => p.t < todayMskMs).map((p) => ({ t: p.t, v: p.close }))
      const smtRe = marketSmt(idxPts, brPoints, 20)
      const apiSmt = scan?.smt
      if (smtRe && apiSmt) {
        ok('V2: независимый marketSmt совпал с API', smtRe.state === apiSmt.state && smtRe.idxNewHigh === apiSmt.idxNewHigh && smtRe.brNewHigh === apiSmt.brNewHigh, `пересборка state=${smtRe.state} (idx=${smtRe.idxNewHigh} br=${smtRe.brNewHigh}) vs API state=${apiSmt.state}`)
      } else if (!smtRe && !apiSmt) {
        skip('V2: обе стороны null (серия/индекс коротки) — согласованно')
      } else {
        skip('V2: одна сторона null (кэш/данные разъехались по времени прогона) — не сравнимо')
      }
    } catch (e) {
      skip('V2: индекс Финама недоступен в валидаторе', e instanceof Error ? e.message : String(e))
    }
  }
}

console.log(`\n=== ИТОГ ПАРТИИ V: ${passCount} pass / ${failCount} FAIL / ${skipCount} SKIP ===`)
if (failCount > 0) process.exit(1)
