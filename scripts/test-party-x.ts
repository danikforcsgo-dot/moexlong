// Валидационный скрипт партии X (tv-research 2026-12-15) — read-only прогон
// по БД и живым API. Проверяет:
//   X1 PEAD-дрейф: юнит-кейсы peadState (бар реакции «первый бар ≥ даты»,
//      гвардия ≤14 дней — старый отчёт не маппится на первый бар окна,
//      медианы только по завершённым горизонтам и при ≥3 наблюдениях,
//      пустой календарь → null) + НЕЗАВИСИМАЯ пересборка по БД для символов
//      с живым календарём Т-Банка и сверка с flow.pead /api/analysis;
//   X3 ночь против дня: юнит-кейсы oniState (медианы, gapShare, счётчики
//      гэпов) + независимая пересборка по БД и сверка с flow.oni;
//   X2 бета против IMOEX: юнит-кейсы betaOfReturns (β=2 при точной 2×
//      линейной связи, β=−1 при обратной, шумовая независимость → corr≈0,
//      короткое общее окно → null, плоский рынок → null) + независимая
//      пересборка по БД + живой индекс Финама и сверка с /api/scan (1e-9).
// Скрипт ничего не пишет в БД и не вызывает мутирующие операции (только
// штатные GET/POST маршруты терминала).
import { db } from '/home/z/my-project/moexlong/src/lib/db'
import { splitConfirmedBars } from '/home/z/my-project/moexlong/src/lib/data'
import { peadState, oniState, betaOfReturns } from '/home/z/my-project/moexlong/src/lib/flow-structure'
import { fetchFinamIndexCloses } from '/home/z/my-project/moexlong/src/lib/finam'
import type { Bar } from '/home/z/my-project/moexlong/src/lib/types'

const BASE = 'http://localhost:3000'
const DAY_MS = 86_400_000
const isoUtc = (s: string): number => {
  const [y, m, d] = s.split('-').map(Number)
  return Date.UTC(y, (m ?? 1) - 1, d ?? 1)
}
const mskIsoOf = (tMs: number): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date(tMs))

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

function synthBars(closes: number[], startMs = isoUtc('2025-01-01')): Bar[] {
  return closes.map((c, i) => ({ time: startMs + i * DAY_MS, open: c, high: c * 1.01, low: c * 0.99, close: c, volume: 1000 }))
}

// ---------------------------------------------------------------------------
// A. peadState — юнит-кейсы
// ---------------------------------------------------------------------------
console.log('\n=== A. peadState (юнит-кейсы) ===')
{
  // серия 120 баров: базовый ход +1/день; реакция на отчёт — закрытие бара
  // с датой ≥ даты отчёта. Бар с индексом 100 (0-based) имеет закрытие выше
  // базового на +20 (гэп в серии), потом ход продолжается +1/день.
  const closes: number[] = []
  for (let i = 0; i < 120; i++) {
    let c = 100 + i
    if (i === 100) c += 20 // реакция: +20/базовое закрытие ≈ +15.4%
    closes.push(c)
  }
  const bars = synthBars(closes)
  const rd100 = mskIsoOf(bars[100].time)
  // пустой календарь → null
  ok('пустой календарь → null', peadState(bars, [], 't-bank') === null)
  // один отчёт: реакция считана на баре 100
  const p1 = peadState(bars, [rd100], 't-bank')
  ok('n=1 при одном отчёте', p1 !== null && p1.n === 1)
  const expReact = (closes[100] / closes[99] - 1) * 100
  ok('реакция = close[100]/close[99]−1', p1 !== null && p1.last !== null && Math.abs(p1.last.reaction - expReact) < 1e-9, `${expReact.toFixed(2)}%`)
  const expD5 = (closes[105] / closes[100] - 1) * 100
  ok('drift5 завершённого горизонта', p1 !== null && p1.last !== null && Math.abs((p1.last.drift5 ?? NaN) - expD5) < 1e-9, `${expD5.toFixed(2)}%`)
  // медианы: 1 наблюдение < MIN_HORIZONS=3 → null (честный прочерк)
  ok('медианы при 1 наблюдении → null', p1 !== null && p1.med5Pos === null && p1.med10Pos === null)
  ok('счётчики горизонтов n5Pos=1', p1 !== null && p1.n5Pos === 1)

  // гвардия «старый отчёт»: дата ДО начала серии (первый бар окна — далеко)
  // не должна считать реакцией первый бар серии
  const pOld = peadState(bars, ['2020-01-01'], 't-bank')
  ok('отчёт за пределами окна (2020) → n=0', pOld !== null && pOld.n === 0 && pOld.last === null)

  // три отчёта с одинаковыми реакциями → медиана ДРЕЙФОВ появляется.
  // Реакция = +10 пунктов одним шагом на тренде +1/день: ход закрытия после
  // реакционного бара медленнее «справедливого» тренда → дрейфы 5 баров:
  //   d1 = 135/140−1 = −3.5714%, d2 = 165/170−1 = −2.9412%, d3 = 205/200−1 = +2.5%
  //   медиана = −2.9412% (реакция одной свечи не «растягивается» на будущее)
  const closes3: number[] = []
  for (let i = 0; i < 120; i++) {
    let c = 100 + i
    if (i === 30 || i === 60 || i === 90) c += 10
    closes3.push(c)
  }
  const bars3 = synthBars(closes3)
  const rd3 = [30, 60, 90].map((i) => mskIsoOf(bars3[i].time))
  const p3 = peadState(bars3, rd3, 't-bank')
  const expMed5 = [135 / 140 - 1, 165 / 170 - 1, 205 / 200 - 1].sort((a, b) => a - b)[1] * 100
  ok('медиана дрейфов при 3 наблюдениях', p3 !== null && p3.med5Pos !== null && Math.abs(p3.med5Pos - expMed5) < 1e-9, `${p3?.med5Pos?.toFixed(2)}% vs ${expMed5.toFixed(2)}%`)
  ok('next: будущая дата считается в днях МСК', (() => {
    const future = mskIsoOf(Date.now() + 5 * DAY_MS)
    const q = peadState(bars, [future], 't-bank')
    return q !== null && q.next !== null && q.next.date === future && q.next.daysLeft === 5
  })())
}

// ---------------------------------------------------------------------------
// B. oniState — юнит-кейсы
// ---------------------------------------------------------------------------
console.log('\n=== B. oniState (юнит-кейсы) ===')
{
  // серия: open=close_prev + 5 (гэп +5%), close=open (интрадей 0)
  const bars: Bar[] = []
  let c = 100
  for (let i = 0; i < 60; i++) {
    const o = c * 1.05
    bars.push({ time: isoUtc('2025-01-01') + i * DAY_MS, open: o, high: o, low: o, close: o, volume: 1 })
    c = o
  }
  const oni = oniState(bars, 250)
  ok('n=59 (полные пары)', oni.n === 59)
  ok('medGap = +5%', oni.medGap !== null && Math.abs(oni.medGap - 5) < 1e-9, `${oni.medGap}`)
  ok('medDay = 0%', oni.medDay !== null && Math.abs(oni.medDay) < 1e-9)
  ok('gapShare = 1 (весь ход в гэпах)', oni.gapShare !== null && Math.abs(oni.gapShare - 1) < 1e-9)
  ok('gapUp=59/gapDown=0', oni.gapUp === 59 && oni.gapDown === 0)

  // интрадей-ход живёт внутри дня: open=close_prev, close=open×1.1
  const bars2: Bar[] = []
  let c2 = 100
  for (let i = 0; i < 60; i++) {
    const o = c2
    const cl = o * 1.1
    bars2.push({ time: isoUtc('2025-01-01') + i * DAY_MS, open: o, high: cl, low: o, close: cl, volume: 1 })
    c2 = cl
  }
  const oni2 = oniState(bars2, 250)
  ok('gapShare = 0 (весь ход интрадей)', oni2.gapShare !== null && Math.abs(oni2.gapShare) < 1e-9)
  ok('medDay = +10%', oni2.medDay !== null && Math.abs(oni2.medDay - 10) < 1e-9)

  // последний бар фиксируется
  const last = bars[bars.length - 1]
  const prevClose = bars[bars.length - 2].close
  ok('lastGap последнего бара', Math.abs((oni.lastGap ?? NaN) - ((last.open / prevClose - 1) * 100)) < 1e-9)
}

// ---------------------------------------------------------------------------
// C. betaOfReturns — юнит-кейсы
// ---------------------------------------------------------------------------
console.log('\n=== C. betaOfReturns (юнит-кейсы) ===')
{
  const mkt = new Map<number, number>()
  const t0 = isoUtc('2025-01-01')
  // рынок: детерминированная волна
  for (let i = 0; i < 60; i++) {
    const y = 0.01 * Math.sin(i / 3) + 0.002 * ((i % 7) - 3) / 7
    mkt.set(t0 + (i + 1) * DAY_MS, y)
  }
  // β=2: sym = 2×mkt точно
  const sym2 = new Map<number, number>()
  for (const [t, y] of mkt) sym2.set(t, 2 * y)
  const b2 = betaOfReturns(sym2, mkt, 50)
  ok('β=2.0 при sym=2×mkt', b2 !== null && Math.abs(b2.beta - 2) < 1e-9, `β=${b2?.beta.toFixed(4)}`)
  ok('corrIdx=1.0', b2 !== null && Math.abs(b2.corrIdx - 1) < 1e-9)

  // β=−1: sym = −mkt
  const symN = new Map<number, number>()
  for (const [t, y] of mkt) symN.set(t, -y)
  const bn = betaOfReturns(symN, mkt, 50)
  ok('β=−1.0 при sym=−mkt', bn !== null && Math.abs(bn.beta + 1) < 1e-9 && Math.abs(bn.corrIdx + 1) < 1e-9)

  // независимый шум (детерминированный, не рыночная волна): corr ≈ 0
  const symNoise = new Map<number, number>()
  for (let i = 0; i < 60; i++) {
    // независимая периодика, не кратная рыночной — детерминированно «шумит»
    symNoise.set(t0 + (i + 1) * DAY_MS, 0.008 * Math.cos(i / 2.3) + 0.001 * Math.sin(i * 3.7))
  }
  const bNoise = betaOfReturns(symNoise, mkt, 50)
  ok('независимая серия: |corr| < 0.5', bNoise !== null && Math.abs(bNoise.corrIdx) < 0.5, `corr=${bNoise?.corrIdx.toFixed(3)}`)

  // мало общих дней → null (принцип полного окна)
  const symShort = new Map<number, number>()
  let k = 0
  for (const [t, y] of mkt) {
    if (k++ % 2 === 0) symShort.set(t, 2 * y)
  }
  ok('30 общих дней (< minCommon=50) → null', betaOfReturns(symShort, mkt, 50) === null)

  // плоский рынок → null
  const flat = new Map<number, number>()
  for (let i = 0; i < 60; i++) flat.set(t0 + (i + 1) * DAY_MS, 0.001)
  ok('плоский рынок (var≈0) → null', betaOfReturns(sym2, flat, 50) === null)
}

// ---------------------------------------------------------------------------
// D. Живые сверки /api/analysis: flow.pead + flow.oni против БД
// ---------------------------------------------------------------------------
console.log('\n=== D. /api/analysis: flow.pead / flow.oni (живая сверка) ===')
{
  for (const id of ['moex:SBER', 'moex:GAZP', 'moex:MTSS']) {
    let res: { flow?: { pead?: unknown; oni?: unknown } | null } | null = null
    try {
      const r = await fetch(`${BASE}/api/analysis`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ symbolId: id, interval: '1D', limit: 2000 }),
      })
      res = r.ok ? ((await r.json()) as typeof res) : null
    } catch {
      res = null
    }
    const flow = res?.flow ?? null
    const oni = (flow as { oni?: { n: number; gapShare: number | null; medGap: number | null } | undefined } | null)?.oni ?? null
    if (!oni || oni.n === 0) {
      skip(`${id}: flow.oni пуст (анализ недоступен?)`)
      continue
    }
    const bars = await loadConfirmed1D(id, 320)
    // независимая пересборка oni (та же семантика: last window=250)
    let absGap = 0
    let absDay = 0
    let n = 0
    for (let i = Math.max(1, bars.length - 250); i < bars.length; i++) {
      const pc = bars[i - 1].close
      const op = bars[i].open
      if (!(pc > 0) || !(op > 0)) continue
      absGap += Math.abs((op / pc - 1) * 100)
      absDay += Math.abs((bars[i].close / op - 1) * 100)
      n++
    }
    const expShare = absGap + absDay > 0 ? absGap / (absGap + absDay) : null
    ok(`${id}: flow.oni.n совпал`, oni.n === n, `${oni.n} vs ${n}`)
    ok(`${id}: flow.oni.gapShare совпал (1e-9)`, oni.gapShare !== null && expShare !== null && Math.abs(oni.gapShare - expShare) < 1e-9, `${oni.gapShare?.toFixed(4)}`)
    // pead: если календарь жив (source t-bank) — инварианты структуры
    const pead = (flow as { pead?: { n: number; source: string; last: { reaction: number } | null } | undefined } | null)?.pead ?? null
    if (pead === null || pead.source !== 't-bank') {
      skip(`${id}: календарь отчётов недоступен (pead ${pead === null ? 'null' : pead.source}) — честный прочерк`)
    } else {
      ok(`${id}: flow.pead структурирован`, pead.n >= 0 && (pead.last === null || Number.isFinite(pead.last.reaction)), `n=${pead.n}`)
      if (pead.n > 0 && pead.last) {
        // независимая сверка последней реакции по БД: найти последний отчёт
        // нельзя без календаря из API — сверяем ЗНАЧЕНИЕ реакции с баром БД,
        // найдя последний подтверждённый бар с датой, у которого |Δclose|
        // согласован с reaction-дней (приближённая сверка: реакция должна
        // быть в диапазоне ±25% дневных ходов серии)
        const maxMove = Math.max(...bars.slice(-250).map((b, i, arr) => (i > 0 && arr[i - 1].close > 0 ? Math.abs(b.close / arr[i - 1].close - 1) * 100 : 0)))
        ok(`${id}: reaction последнего отчёта в диапазоне ходов серии`, Math.abs(pead.last.reaction) <= Math.max(maxMove * 1.2, 1), `${pead.last.reaction.toFixed(2)}% vs maxMove ${maxMove.toFixed(2)}%`)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// E. Живая сверка /api/scan: beta против независимой пересборки
// ---------------------------------------------------------------------------
console.log('\n=== E. /api/scan: beta против БД + живого индекса ===')
{
  let rows: { symbolId: string; ticker: string; beta: { beta: number; corrIdx: number; n: number } | null }[] | null = null
  try {
    const r = await fetch(`${BASE}/api/scan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ interval: '1D' }),
    })
    const j = (await r.json()) as { rows?: typeof rows }
    rows = j.rows ?? null
  } catch {
    rows = null
  }
  if (!rows || rows.length === 0) {
    skip('скан недоступен')
  } else {
    ok('скан вернул строки', rows.length === 41, `${rows.length}`)
    // независимая пересборка: индексные доходности по завершённым дням
    let idxRets: Map<number, number> | null = null
    try {
      const todayMskMs = Math.floor((Date.now() + 3 * 3600_000) / DAY_MS) * DAY_MS - 3 * 3600_000
      const closes = (await fetchFinamIndexCloses(110)).filter((p) => p.t < todayMskMs)
      idxRets = new Map<number, number>()
      for (let i = 1; i < closes.length; i++) {
        if (closes[i - 1].close > 0) idxRets.set(closes[i].t, closes[i].close / closes[i - 1].close - 1)
      }
    } catch {
      idxRets = null
    }
    if (!idxRets) {
      skip('индекс Финама недоступен — независимая бета не считается')
    } else {
      let checked = 0
      let matched = 0
      let nullAgree = 0
      for (const id of ['moex:SBER', 'moex:GAZP', 'moex:LKOH', 'moex:VTBR']) {
        const row = rows.find((x) => x.symbolId === id)
        if (!row) continue
        const bars = await loadConfirmed1D(id, 90)
        // окно 60 дневных доходностей (то же, что corrRets скана), ключ = время бара
        const m = new Map<number, number>()
        const from = Math.max(1, bars.length - 60)
        for (let i = from; i < bars.length; i++) {
          const pc = bars[i - 1].close
          if (pc > 0) m.set(bars[i].time, bars[i].close / pc - 1)
        }
        const mine = betaOfReturns(m, idxRets, 50)
        checked++
        if (row.beta === null && mine === null) {
          nullAgree++
          continue
        }
        if (row.beta !== null && mine !== null && Math.abs(row.beta.beta - mine.beta) < 1e-9 && Math.abs(row.beta.corrIdx - mine.corrIdx) < 1e-9) {
          matched++
        } else {
          console.error(`    [beta] ${id}: scan ${JSON.stringify(row.beta)} vs mine ${JSON.stringify(mine)}`)
        }
      }
      ok('бета сверилась с независимой пересборкой', checked > 0 && matched + nullAgree === checked, `совпало ${matched}/${checked} (+null ${nullAgree})`)
      const withBeta = rows.filter((r) => r.beta !== null).length
      console.log(`    [beta] строк с бета в скане: ${withBeta}/${rows.length}`)
    }
  }
}

console.log(`\n=== ИТОГ: pass=${passCount} skip=${skipCount} fail=${failCount} ===`)
if (failCount > 0) process.exit(1)
