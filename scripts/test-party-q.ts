// Валидационный скрипт партии Q (tv-research 2026-12-13) — read-only прогон
// по БД и живым API. Проверяет:
//   Q1 корреляции/концентрация: юнит-кейсы corrOfReturns (совершенная/
//      анти-корреляция, вырожденная серия, короткое пересечение) +
//      НЕЗАВИСИМАЯ пересборка корреляционной матрицы по БД для 4 бумаг и
//      сверка avg/top с row.corr из /api/scan + сверка сводки вселенной;
//   Q2 композитный ранг: юнит-кейсы compositeRank (перцентили, midrank-связки,
//      гейт «< 2 метрик») + независимая пересборка w52N (close/HH250) по БД
//      и композита для всех строк /api/scan;
//   Q3 PFI: синтетика (информативный признак ранжируется первым и
//      положителен; константный признак даёт РОВНО 0 Δ; детерминизм двух
//      прогонов; гейт малой выборки) + структурные проверки strategy.pfi
//      из /api/ml (18 признаков, сортировка, конечность).
// Скрипт ничего не пишет в БД и не вызывает мутирующие операции (только
// POST /api/scan и /api/ml — штатные маршруты терминала, кэш/обучение в памяти).
import { db } from '/home/z/my-project/moexlong/src/lib/db'
import { splitConfirmedBars } from '/home/z/my-project/moexlong/src/lib/data'
import { corrOfReturns, compositeRank } from '/home/z/my-project/moexlong/src/lib/flow-structure'
import { computePfi, STRATEGY_FEATURE_NAMES } from '/home/z/my-project/moexlong/src/lib/ml/strategy'
import type { StratRow, PfiRow } from '/home/z/my-project/moexlong/src/lib/ml/strategy'
import { allSymbols } from '/home/z/my-project/moexlong/src/lib/universes'
import type { Bar } from '/home/z/my-project/moexlong/src/lib/types'

const BASE = 'http://localhost:3000'

let passCount = 0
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

// ---------------------------------------------------------------------------
// Данные БД (read-only): подтверждённые дневные бары
// ---------------------------------------------------------------------------
async function loadConfirmed1D(symbolId: string, take = 300): Promise<Bar[]> {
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
// A. corrOfReturns — чистая математика корреляции
// ---------------------------------------------------------------------------
console.log('\n=== A. corrOfReturns (юнит-кейсы) ===')
{
  // одинаковые доходности → корреляция ровно 1
  const a = new Map<number, number>()
  const b = new Map<number, number>()
  for (let i = 0; i < 60; i++) {
    const t = 1_700_000_000 + i * 86_400
    const r = Math.sin(i * 1.7) * 0.02
    a.set(t, r)
    b.set(t, r)
  }
  const rSame = corrOfReturns(a, b, 50)
  ok('совершенная корреляция = 1', rSame !== null && Math.abs(rSame - 1) < 1e-9, `got ${rSame}`)

  // анти-корреляция → −1
  const c = new Map<number, number>()
  for (const [t, v] of a) c.set(t, -v)
  const rAnti = corrOfReturns(a, c, 50)
  ok('анти-корреляция = −1', rAnti !== null && Math.abs(rAnti + 1) < 1e-9, `got ${rAnti}`)

  // короткое пересечение (< minCommon) → null (честный прочерк)
  const d = new Map<number, number>()
  let k = 0
  for (const [t, v] of a) {
    if (k >= 20) break // только 20 общих дней
    d.set(t, v)
    k++
  }
  ok('пересечение 20 дней < 50 → null', corrOfReturns(a, d, 50) === null)

  // вырожденная серия (константные доходности) → null
  const e = new Map<number, number>()
  for (const [t] of a) e.set(t, 0.001)
  ok('константная серия → null', corrOfReturns(a, e, 50) === null)

  // частичное пересечение: 55 общих дней → считается, по общим дням = 1
  const f = new Map<number, number>()
  let j = 0
  for (const [t, v] of a) {
    if (j >= 55) break
    f.set(t, v)
    j++
  }
  const rPart = corrOfReturns(a, f, 50)
  ok('55 общих дней → считается (=1)', rPart !== null && Math.abs(rPart - 1) < 1e-9, `got ${rPart}`)
}

// ---------------------------------------------------------------------------
// B. compositeRank — перцентили/связки/гейт
// ---------------------------------------------------------------------------
console.log('\n=== B. compositeRank (юнит-кейсы) ===')
{
  // 4 строки × 2 метрики, значения 1..4 без связок → перцентили 0.125/0.375/0.625/0.875
  // (midrank: lt + 0.5*eq, знаменатель 4). Композит обеих колонок одинаков.
  const scores = [
    [1, 10],
    [2, 20],
    [3, 30],
    [4, 40],
  ]
  const out = compositeRank(scores)
  ok('перцентили без связок', out.every((v) => v !== null) && Math.abs(out[0]! - 12.5) < 1e-9 && Math.abs(out[3]! - 87.5) < 1e-9, `got ${out.map((v) => v?.toFixed(1)).join('/')}`)

  // связки → midrank: колонки с ОДИНАКОВОЙ структурой связок [1,1,3,4]:
  // v=1 → (0 + 0.5·2)/4 = 0.25; v=3 → (2 + 0.5·1)/4 = 0.625; v=4 → 0.875
  const tied = compositeRank([
    [1, 1],
    [1, 1],
    [3, 3],
    [4, 4],
  ])
  ok('связка → midrank 0.25', Math.abs(tied[0]! - 25) < 1e-9 && Math.abs(tied[1]! - 25) < 1e-9 && Math.abs(tied[2]! - 62.5) < 1e-9, `got ${tied.map((v) => v?.toFixed(1)).join('/')}`)

  // строка с одной метрикой (< 2) → null; строка с двумя → считается
  const nulls = compositeRank([
    [1, null],
    [2, 2],
    [3, 3],
    [4, 4],
  ])
  ok('одна метрика → null', nulls[0] === null, `got ${nulls[0]}`)
  ok('две метрики → считается', nulls[1] !== null, `got ${nulls[1]}`)

  // пустой вход → пустой выход
  ok('пустой вход → []', compositeRank([]).length === 0)
}

// ---------------------------------------------------------------------------
// C. computePfi — синтетика PFI
// ---------------------------------------------------------------------------
console.log('\n=== C. computePfi (синтетика) ===')
{
  // детерминированный PRNG для ШУМОВЫХ признаков (независимый от чётности i —
  // иначе y = f(i) восстанавливается из любого признака-функции-i и перестановка
  // информативного признака ничего не ломает)
  const mulberry32 = (seed: number): (() => number) => {
    let a = seed >>> 0
    return () => {
      a = (a + 0x6d2b79f5) >>> 0
      let t = Math.imul(a ^ (a >>> 15), 1 | a)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }
  const N = 60
  const DAY = 86_400
  const t0 = 1_700_000_000
  const mkRows = (): { rows: StratRow[]; xs: (number[] | null)[]; trimmed: number[] } => {
    const rnd = mulberry32(12345)
    const rows: StratRow[] = []
    const xs: (number[] | null)[] = []
    for (let i = 0; i < N; i++) {
      const t = t0 + i * DAY
      // информативный признак j=1: знак из PRNG (НЕ чередующийся — периодичная
      // последовательность инвариантна к сдвигу на полвыборки и «перестановка»
      // не переставила бы ничего; y ОПРЕДЕЛЁН его знаком)
      const f1 = rnd() > 0.5 ? 2 : -2
      // шумовые признаки: крошечные (±0.01) и независимые от y —
      // на них модель не может построить прогноз, весь сигнал несёт f1
      const noise = () => (rnd() - 0.5) * 0.02
      const x = [1, f1, noise(), noise(), noise(), noise(), noise(), 0, 0, 0, 0, noise(), noise(), noise(), noise(), noise(), 0, noise(), 0]
      const y = f1 > 0 ? 1 : 0
      rows.push({
        t,
        x16: x.slice(0, 16),
        buyShareN: 0,
        y,
        hit: y === 1 ? 'PT' : 'SL',
        atrPct: 0.02,
        symbolId: `moex:T${i}`,
        ticker: `T${i}`,
        price: 100,
        anat: null,
        mfe: null,
        mae: null,
        barsBar: null,
        wd: 1,
        r: null,
        // партия T: cut-фильтры сканера на сигнальном баре (PSI/cuts их не используют в этих юнитах)
        cutE: null,
        cutR20: null,
        cutRs: null,
        cutMom: null,
        cutW52: null,
      })
      xs.push(x)
    }
    return { rows, xs, trimmed: rows.map((_, i) => i) }
  }

  const nowSec = t0 + (N + 20) * DAY
  const { rows, xs, trimmed } = mkRows()
  const pfi = computePfi(trimmed, xs, rows, nowSec)
  ok('PFI не null (44 строки ≥ 12)', pfi !== null && pfi.length === 18, `len=${pfi?.length}`)
  if (pfi) {
    const names = new Set(STRATEGY_FEATURE_NAMES)
    ok('имена признаков сходятся со словарём', pfi.every((p) => names.has(p.name)))
    ok('сортировка по убыванию ΔBrier', pfi.every((p, i) => i === 0 || pfi[i - 1].dBrier >= p.dBrier))
    ok('все значения конечны и Brier ≥ 0', pfi.every((p) => Number.isFinite(p.dBrier) && Number.isFinite(p.brierPerm) && p.brierPerm >= 0))
    const top = pfi[0]
    ok('информативный признак №1 ранжируется первым и Δ>0', top.name === STRATEGY_FEATURE_NAMES[0] && top.dBrier > 0, `top=${top.name} Δ=${top.dBrier.toFixed(4)}`)
  }

  // детерминизм: два прогона идентичны
  const pfi2 = computePfi(trimmed, xs, rows, nowSec)
  ok('детерминизм (два прогона равны)', JSON.stringify(pfi) === JSON.stringify(pfi2))

  // константный признак (j=5) → сдвиг ничего не меняет → ΔBrier РОВНО 0
  const xsConst = xs.map((x) => (x ? x.map((v, jj) => (jj === 5 ? 2 : v)) : null))
  const pfiConst = computePfi(trimmed, xsConst, rows, nowSec)
  const constRow = pfiConst?.find((p) => p.name === STRATEGY_FEATURE_NAMES[4])
  ok('константный признак → Δ ровно 0', constRow !== undefined && constRow.dBrier === 0, `Δ=${constRow?.dBrier}`)

  // гейт малой выборки: только 8 разрешённых строк < 12 → null
  const rowsFew = rows.map((r, i) => ({ ...r, y: i < 8 ? r.y : null }))
  ok('8 разрешённых строк < 12 → null', computePfi(trimmed, xs, rowsFew, nowSec) === null)
}

// ---------------------------------------------------------------------------
// D. /api/scan — независимая пересборка корреляций и композита по БД
// ---------------------------------------------------------------------------
console.log('\n=== D. /api/scan: корреляции + композит (независимая пересборка) ===')
const CORR_WINDOW = 60
const CORR_MIN_COMMON = 50
const CORR_HIGH = 0.7
const CORR_MIN_PEERS = 3
interface ScanApiRow {
  symbolId: string
  ticker: string
  rs20: number | null
  er20: number | null
  mom121: number | null
  corr: { avg: number | null; top: { ticker: string; corr: number }[] } | null
  compo: number | null
}

// честный SKIP живых секций на частичной БД: отсутствие данных — средовое
// состояние (refresher дозагрузит при оживлении ISS), а не нарушение инварианта
class SkipSection extends Error {}
try {
  const res = await fetch(`${BASE}/api/scan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ interval: '1D' }),
  })
  ok('POST /api/scan отвечает 200', res.status === 200, `status=${res.status}`)
  const data = (await res.json()) as { rows?: ScanApiRow[]; corr?: { evaluated: number; pairsTotal: number; pairsHigh: number | null; avgPair: number | null; windowBars: number } | null }
  const apiRows = data.rows ?? []
  // Частичная БД: сканер отдаёт строки только по бумагам со свечами, corr честно
  // null без полного 60-дневного окна у достаточного числа бумаг — SKIP, не FAIL
  if (apiRows.length < 35 || data.corr == null) {
    throw new SkipSection(`rows=${apiRows.length}/41, corr=${data.corr === null ? 'null' : 'есть'}; refresher дозагрузит при оживлении ISS`)
  }
  ok('строк скана ≥ 35', apiRows.length >= 35, `rows=${apiRows.length}`)
  ok('corr-чипов ≥ 30', apiRows.filter((r) => r.corr?.avg != null).length >= 30, `non-null=${apiRows.filter((r) => r.corr?.avg != null).length}`)
  ok('compo-чипов ≥ 30', apiRows.filter((r) => r.compo != null).length >= 30, `non-null=${apiRows.filter((r) => r.compo != null).length}`)

  // --- независимая пересборка дневных доходностей и w52N из БД ---
  const rets = new Map<string, Map<number, number>>()
  const w52n = new Map<string, number>()
  const tickers = new Map<string, string>()
  for (const sym of allSymbols()) {
    const bars = await loadConfirmed1D(sym.symbolId, 300)
    const closes = bars.map((b) => b.close)
    const nd = closes.length
    tickers.set(sym.symbolId, sym.ticker)
    if (nd >= CORR_WINDOW + 1) {
      const m = new Map<number, number>()
      for (let i = nd - CORR_WINDOW; i < nd; i++) {
        if (closes[i - 1] > 0) m.set(bars[i].time, closes[i] / closes[i - 1] - 1)
      }
      if (m.size >= CORR_WINDOW) rets.set(sym.symbolId, m)
    }
    if (nd >= 250) {
      let hh = -Infinity
      for (let j = nd - 250; j < nd; j++) if (bars[j].high > hh) hh = bars[j].high
      if (Number.isFinite(hh) && hh > 0) w52n.set(sym.symbolId, (closes[nd - 1] / hh) * 100)
    }
  }
  ok('бумаг с полным окном доходностей в БД ≥ 35', rets.size >= 35, `n=${rets.size}`)

  // --- независимая корреляционная матрица (верхний треугольник для сводки) ---
  const ids = [...rets.keys()]
  let pairSum = 0
  let pairN = 0
  let pairHigh = 0
  const myAvg = new Map<string, { avg: number | null; top: { ticker: string; corr: number }[] }>()
  for (let a = 0; a < ids.length; a++) {
    const peers: { ticker: string; corr: number }[] = []
    for (let b = 0; b < ids.length; b++) {
      if (b === a) continue
      const r = corrOfReturns(rets.get(ids[a])!, rets.get(ids[b])!, CORR_MIN_COMMON)
      if (r === null) continue
      if (b > a) {
        pairSum += r
        pairN += 1
        if (r >= CORR_HIGH) pairHigh += 1
      }
      peers.push({ ticker: tickers.get(ids[b]) ?? ids[b], corr: r })
    }
    peers.sort((x, y) => y.corr - x.corr)
    myAvg.set(ids[a], { avg: peers.length >= CORR_MIN_PEERS ? peers.reduce((s, p) => s + p.corr, 0) / peers.length : null, top: peers.slice(0, 3) })
  }

  // сверка corr для 4 бумаг (tolerance 5e-7 — входы БД и провайдера могут
  // отличаться на единицу последнего разряда float)
  for (const tk of ['SBER', 'GAZP', 'LKOH', 'MTSS']) {
    const row = apiRows.find((r) => r.ticker === tk)
    const my = myAvg.get(`moex:${tk}`)
    if (!row || !my) {
      ok(`corr ${tk}: строка/пересборка на месте`, false)
      continue
    }
    const avgOk = row.corr?.avg != null && my.avg != null && Math.abs(row.corr.avg - my.avg) < 5e-7
    ok(`corr avg ${tk} совпала`, avgOk, `api=${row.corr?.avg?.toFixed(4)} my=${my.avg?.toFixed(4)}`)
    const topOk = row.corr?.top?.[0] && my.top[0] && row.corr.top[0].ticker === my.top[0].ticker && Math.abs(row.corr.top[0].corr - my.top[0].corr) < 5e-7
    ok(`corr топ-сосед ${tk} совпал`, topOk, `api=${row.corr?.top?.[0]?.ticker} my=${my.top[0]?.ticker}`)
  }

  // сводка вселенной
  const s = data.corr
  ok('сводка: evaluated сходится', s?.evaluated === rets.size, `api=${s?.evaluated} my=${rets.size}`)
  ok('сводка: pairsTotal сходится', s?.pairsTotal === pairN, `api=${s?.pairsTotal} my=${pairN}`)
  ok('сводка: pairsHigh сходится', s?.pairsHigh === pairHigh, `api=${s?.pairsHigh} my=${pairHigh}`)
  ok('сводка: avgPair совпал', s?.avgPair != null && Math.abs(s.avgPair - pairSum / pairN) < 5e-7, `api=${s?.avgPair?.toFixed(4)} my=${(pairSum / pairN).toFixed(4)}`)
  ok('сводка: окно 60 дней честно', s?.windowBars === 60)

  // --- независимая пересборка композита: rs20/er20/mom121 берём из строк API,
  //     w52N — свою из БД; чистая математика compositeRank на тех же входах ---
  const myScores = apiRows.map((r) => [r.rs20, r.er20, r.mom121, w52n.get(r.symbolId) ?? null])
  const myCompo = compositeRank(myScores)
  let compoMatch = 0
  let compoMiss = 0
  for (let i = 0; i < apiRows.length; i++) {
    const a = apiRows[i].compo
    const b = myCompo[i]
    if (a === null && b === null) compoMatch++
    else if (a !== null && b !== null && Math.abs(a - b) < 1e-6) compoMatch++
    else compoMiss++
  }
  ok('композит совпал по всем строкам', compoMiss === 0, `match=${compoMatch} miss=${compoMiss}`)
} catch (e) {
  if (e instanceof SkipSection) ok('секция D (corr/композит): SKIP — частичная БД', true, e.message)
  else ok('живой прогон /api/scan не упал', false, e instanceof Error ? e.message : String(e))
}

// ---------------------------------------------------------------------------
// E. /api/ml — структурные проверки strategy.pfi (живой прогон модели)
// ---------------------------------------------------------------------------
console.log('\n=== E. /api/ml: strategy.pfi (живая модель) ===')
try {
  const res = await fetch(`${BASE}/api/ml`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbolId: 'moex:SBER' }),
  })
  ok('POST /api/ml отвечает 200', res.status === 200, `status=${res.status}`)
  const data = (await res.json()) as { strategy?: { valid: boolean; scored: number; brier: number | null; pfi?: PfiRow[] | null } | null }
  const st = data.strategy
  if (st != null && st.valid === false && st.scored === 0) {
    throw new SkipSection(`модель честно lowData: valid=false, scored=0 (частичная БД после инцидента пересборки песочницы)`)
  }
  ok('strategy валидна', st?.valid === true, `scored=${st?.scored}`)
  if (st?.valid) {
    const pfi = st.pfi
    ok('pfi не null и содержит все 18 признаков', pfi != null && pfi.length === STRATEGY_FEATURE_NAMES.length, `len=${pfi?.length}`)
    if (pfi) {
      ok('pfi отсортирован по убыванию ΔBrier', pfi.every((p, i) => i === 0 || pfi[i - 1].dBrier >= p.dBrier))
      ok('pfi значения конечны, brierPerm ≥ 0', pfi.every((p) => Number.isFinite(p.dBrier) && Number.isFinite(p.brierPerm) && p.brierPerm >= 0))
      const names = new Set(STRATEGY_FEATURE_NAMES)
      ok('pfi имена совпадают со словарём', pfi.every((p) => names.has(p.name)))
      console.log(`  · топ-3 PFI: ${pfi.slice(0, 3).map((p) => `${p.name} ${p.dBrier >= 0 ? '+' : ''}${p.dBrier.toFixed(4)}`).join(' · ')}; Brier модели ${st.brier?.toFixed(4)} (scored ${st.scored})`)
    }
  }
} catch (e) {
  if (e instanceof SkipSection) ok('секция E (живой PFI): SKIP — lowData', true, e.message)
  else ok('живой прогон /api/ml не упал', false, e instanceof Error ? e.message : String(e))
}

// ---------------------------------------------------------------------------
// Итог
// ---------------------------------------------------------------------------
console.log(`\n=== ИТОГО: ${passCount} проверок пройдено, ${failCount} провалено ===`)
if (failCount > 0) process.exit(1)
console.log('ВСЕ ПРОВЕРКИ ПАРТИИ Q ПРОЙДЕНЫ')
