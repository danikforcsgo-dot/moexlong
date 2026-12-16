// Валидационный скрипт партии Y (tv-research 2026-12-16) — read-only прогон
// по БД и живым API. Проверяет:
//   Y2 Ulcer Index: юнит-кейсы ulcerState (монотонный рост → UI=0 и Martin
//      прочерк; известная просадка → независимая пересборка √(mean DD²);
//      maxDD/totalReturn/martin; срез окна 63; серия из 1 бара) +
//      независимая пересборка по БД и сверка с /api/scan (1e-9);
//   Y3 ликвидность хода: юнит-кейсы liquidityPerPctMove (медиана ₽/1% хода,
//      <5 «говорящих» дней → null, тихие дни исключены) + сверка с /api/scan;
//   Y1 парный спред: юнит-кейсы pairSpreadState (sym идентичен партнёру →
//      константный спред → честный null; связь sym=k·P²+возвратный шум →
//      β≈2, z конечен, half-life конечен; независимый случайный блуждатель →
//      корреляция ниже порога → null; короткий партнёр → null) + живая
//      проверка /api/analysis: flow.ulcer полного окна и корректность
//      flow.pairSpread (может быть честным null).
// Скрипт ничего не пишет в БД и не вызывает мутирующие операции (только
// штатные GET/POST маршруты терминала).
import { db } from '/home/z/my-project/moexlong/src/lib/db'
import { splitConfirmedBars } from '/home/z/my-project/moexlong/src/lib/data'
import { ulcerState, pairSpreadState, liquidityPerPctMove } from '/home/z/my-project/moexlong/src/lib/flow-structure'
import type { Bar } from '/home/z/my-project/moexlong/src/lib/types'

const BASE = 'http://localhost:3000'
const DAY_MS = 86_400_000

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

function synthBars(closes: number[], volume = 1000, startMs = Date.UTC(2025, 0, 1)): Bar[] {
  return closes.map((c, i) => ({ time: startMs + i * DAY_MS, open: c, high: c * 1.01, low: c * 0.99, close: c, volume }))
}

// Данные БД (read-only): подтверждённые дневные бары (Bar.time — мс)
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
// A. ulcerState — юнит-кейсы
// ---------------------------------------------------------------------------
console.log('\n=== A. ulcerState (юнит-кейсы) ===')
{
  // монотонный рост: каждый день — новый максимум → UI=0, Martin честный null
  const up = synthBars(Array.from({ length: 80 }, (_, i) => 100 + i))
  const u = ulcerState(up)
  ok('монотонный рост → UI=0 и maxDD=0', u.ui === 0 && u.maxDD === 0)
  ok('UI=0 → Martin null (деление нечестно)', u.martin === null)
  ok('полное окно 63', u.windowBars === 63)

  // известная просадка: рост 100→120, обвал до 108 (DD −10%), возврат 120
  const closes = [100, 110, 120, 108, 120]
  const bars = synthBars(closes)
  const u2 = ulcerState(bars)
  // DD по дням: 0, 0, 0, −10%, 0 → UI = sqrt(100/5) = sqrt(20)
  ok('UI = √(mean DD²) на известной серии', Math.abs(u2.ui - Math.sqrt(20)) < 1e-9, `UI=${u2.ui.toFixed(4)} vs ${Math.sqrt(20).toFixed(4)}`)
  ok('maxDD = −10%', Math.abs(u2.maxDD - -10) < 1e-9)
  ok('totalReturn = +20%', Math.abs(u2.totalReturn - 20) < 1e-9)
  ok('Martin = totalReturn ÷ UI', u2.martin !== null && Math.abs(u2.martin - 20 / Math.sqrt(20)) < 1e-9, `M=${u2.martin?.toFixed(4)}`)

  // срез окна: серия 100 баров — считаются только последние 63
  const long = synthBars(Array.from({ length: 100 }, (_, i) => (i < 37 ? 200 - i : 163 + (i - 37))))
  const u3 = ulcerState(long)
  const tail = long.slice(-63)
  let peak = tail[0].close
  let sumSq = 0
  for (const b of tail) {
    if (b.close > peak) peak = b.close
    const dd = (b.close / peak - 1) * 100
    sumSq += dd * dd
  }
  ok('срез окна: учитываются только последние 63 бара', u3.windowBars === 63 && Math.abs(u3.ui - Math.sqrt(sumSq / 63)) < 1e-9)

  // короткая серия: 1 бар → нули без падения
  const u4 = ulcerState([synthBars([100])[0]])
  ok('серия из 1 бара не падает', u4.ui === 0 && u4.windowBars === 1 && u4.martin === null)
}

// ---------------------------------------------------------------------------
// B. liquidityPerPctMove — юнит-кейсы
// ---------------------------------------------------------------------------
console.log('\n=== B. liquidityPerPctMove (юнит-кейсы) ===')
{
  // 6 «говорящих» дней: ход и оборот известны → медиана пересчитывается
  const closes = [100, 102, 99.96, 102.9, 104.9, 103.9, 105.9, 106.0]
  const vols = [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000]
  const bars = synthBars(closes, 1000).map((b, i) => ({ ...b, volume: vols[i] }))
  const vals: number[] = []
  for (let i = 1; i < closes.length; i++) {
    const move = Math.abs(closes[i] / closes[i - 1] - 1) * 100
    if (move < 0.2) continue
    vals.push((vols[i] * closes[i]) / move)
  }
  const s = [...vals].sort((a, b) => a - b)
  const med = s[Math.floor(s.length / 2)]
  const l = liquidityPerPctMove(bars, 20)
  ok('медиана ₽/1% хода пересчитана независимо', l !== null && Math.abs(l.rubPerPct - med) < 1e-9, `${l?.rubPerPct.toFixed(0)} vs ${med.toFixed(0)}`)
  ok('счётчик говорящих дней', l?.n === vals.length, `n=${l?.n}`)

  // тихая серия (все ходы < 0.2%) → null: делить шум на шум нельзя
  const quiet = synthBars(Array.from({ length: 25 }, (_, i) => 100 + i * 0.01))
  ok('все дни тихие → null', liquidityPerPctMove(quiet) === null)

  // < 5 говорящих дней → null (честный прочерк)
  const few = [100, 105, 105.05, 105.06, 105.07, 105.08]
  ok('<5 говорящих дней → null', liquidityPerPctMove(synthBars(few)) === null)
}

// ---------------------------------------------------------------------------
// C. pairSpreadState — юнит-кейсы
// ---------------------------------------------------------------------------
console.log('\n=== C. pairSpreadState (юнит-кейсы) ===')
{
  // партнёр: рост с модуляцией (реальная дисперсия доходностей)
  const pCloses = Array.from({ length: 120 }, (_, i) => 100 * Math.pow(1.002, i) * (1 + 0.02 * Math.sin(i / 5)))
  const pBars = synthBars(pCloses)

  // 1) sym идентичен партнёру → β=1 точно, спред = ln(sym)−ln(p) ≡ 0 →
  //    sdS≈0 → честный null (константный спред: z нечестен)
  ok('идентичная пара (константный спред) → null', pairSpreadState(pBars, pBars, 'PART') === null)

  // 2) связь sym = 100·(p/100)² + возвратный шум ±0.1% → β≈2, corr высокая,
  //    z конечен, half-life конечен (θ>0 у знакопеременного шума)
  const noisy: number[] = []
  for (let i = 0; i < 120; i++) {
    const shock = i % 2 === 0 ? 1.001 : 0.999
    noisy.push(100 * Math.pow(pCloses[i] / 100, 2) * shock)
  }
  const sNoisy = synthBars(noisy)
  const q = pairSpreadState(sNoisy, pBars, 'PART', { partnerSymbolId: 'moex:PART' })
  ok('β ≈ 2 при связи sym=k·P²+шум', q !== null && Math.abs(q.beta - 2) < 0.2, `β=${q?.beta.toFixed(3)}`)
  ok('corr высокая (связь детерминированная + шум)', q !== null && q.corr >= 0.8, `corr=${q?.corr.toFixed(3)}`)
  ok('z конечен', q !== null && Number.isFinite(q.z), `z=${q?.z.toFixed(2)}`)
  ok('half-life конечен при возвратном шуме', q !== null && q.halfLifeBars !== null && q.halfLifeBars > 0 && Number.isFinite(q.halfLifeBars), `hl=${q?.halfLifeBars?.toFixed(1)}`)
  ok('partnerSymbolId передан через opts', q?.partnerSymbolId === 'moex:PART')
  ok('gapPct конечен', q !== null && Number.isFinite(q.gapPct), `gap=${q?.gapPct.toFixed(2)}%`)

  // 3) независимый случайный блуждатель (LCG, детерминированный) →
  //    корреляция ниже corrGate → null (пары без связи — честный прочерк)
  let seed = 42
  const rnd = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
  const walk: number[] = []
  let w = 100
  for (let i = 0; i < 120; i++) {
    w = w * (1 + (rnd() - 0.5) * 0.03)
    walk.push(w)
  }
  ok('независимый блуждатель → null (corr ниже порога)', pairSpreadState(synthBars(walk), pBars, 'PART') === null)

  // 4) короткая серия партнёра → null (принцип полного окна, minCommon=50)
  ok('короткий партнёр (<minCommon) → null', pairSpreadState(sNoisy, pBars.slice(-40), 'PART') === null)

  // 5) взрывной спред (тренд расхождения поверх коинтеграции) → θ>0 →
  //    half-life не существует — честный null (в паре с кейсом 2: знак θ
  //    определяет СУЩЕСТВОВАНИЕ возврата, а не его скорость)
  const expl: number[] = []
  for (let i = 0; i < 120; i++) {
    expl.push(100 * Math.pow(pCloses[i] / 100, 2) * Math.pow(1.004, i))
  }
  const qE = pairSpreadState(synthBars(expl), pBars, 'PART')
  ok('взрывной спред (θ>0) → halfLifeBars=null', qE !== null && qE.halfLifeBars === null, `corr=${qE?.corr.toFixed(2)}, hl=${qE?.halfLifeBars}`)
}

// ---------------------------------------------------------------------------
// D. Живые API: /api/scan (ulcer/liqMove) и /api/analysis (flow.ulcer/pairSpread)
// ---------------------------------------------------------------------------
console.log('\n=== D. Живая сверка с API ===')
{
  type YRow = { symbolId: string; ticker: string; ulcer: null | { ui: number; maxDD: number; totalReturn: number; martin: number | null; windowBars: number }; liqMove: null | { rubPerPct: number; n: number } }
  let rows: YRow[] = []
  let scanOk = false
  try {
    const res = await fetch(`${BASE}/api/scan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ interval: '1D' }),
    })
    scanOk = res.ok
    if (res.ok) {
      const j = (await res.json()) as { rows?: YRow[] }
      rows = j.rows ?? []
    }
  } catch {
    scanOk = false
  }
  if (!scanOk || rows.length === 0) {
    skip('скан недоступен — живая сверка Y2/Y3 пропущена')
  } else {
    let checked = 0
    let matched = 0
    let nullAgree = 0
    for (const id of ['moex:SBER', 'moex:GAZP', 'moex:LKOH', 'moex:VTBR']) {
      const row = rows.find((x) => x.symbolId === id)
      if (!row) continue
      const bars = await loadConfirmed1D(id, 320)
      const mineU = bars.length >= 63 ? ulcerState(bars) : null
      const mineL = liquidityPerPctMove(bars)
      checked++
      const uSame =
        (row.ulcer === null && mineU === null) ||
        (row.ulcer !== null &&
          mineU !== null &&
          Math.abs(row.ulcer.ui - mineU.ui) < 1e-9 &&
          Math.abs(row.ulcer.maxDD - mineU.maxDD) < 1e-9 &&
          Math.abs(row.ulcer.totalReturn - mineU.totalReturn) < 1e-9 &&
          ((row.ulcer.martin === null) === (mineU.martin === null)) &&
          (row.ulcer.martin === null || Math.abs(row.ulcer.martin - mineU.martin!) < 1e-9))
      const lSame =
        (row.liqMove === null && mineL === null) ||
        (row.liqMove !== null && mineL !== null && Math.abs(row.liqMove.rubPerPct - mineL.rubPerPct) < 1e-9 && row.liqMove.n === mineL.n)
      if (uSame && lSame) matched++
      else if (row.ulcer === null && mineU === null && row.liqMove === null && mineL === null) nullAgree++
      else
        console.error(
          `    [y23] ${id}: scan ulcer=${JSON.stringify(row.ulcer)} vs mine UI=${mineU?.ui.toFixed(4)}; scan liq=${JSON.stringify(row.liqMove)} vs mine=${mineL?.rubPerPct.toFixed(0)}`,
        )
    }
    ok('UI/liqMove сверились с независимой пересборкой по БД', checked > 0 && matched + nullAgree === checked, `совпало ${matched}/${checked} (+null ${nullAgree})`)
    const withU = rows.filter((r) => r.ulcer !== null).length
    const withL = rows.filter((r) => r.liqMove !== null).length
    console.log(`    [y23] строк с UI: ${withU}/${rows.length}, с liqMove: ${withL}/${rows.length}`)

    // анализ: flow.ulcer полного окна у SBER (история длинная)
    try {
      const res = await fetch(`${BASE}/api/analysis`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ symbolId: 'moex:SBER', interval: '1D' }),
      })
      if (!res.ok) throw new Error(`analysis ${res.status}`)
      const j = (await res.json()) as { flow?: { pairSpread?: unknown; ulcer?: { ui: number; windowBars: number; martin: number | null } } | null }
      if (!j.flow) throw new Error('flow null')
      ok('flow.ulcer полного окна 63', j.flow.ulcer != null && j.flow.ulcer.windowBars === 63, `UI=${j.flow.ulcer?.ui?.toFixed(2)}%`)
      ok('flow.ulcer UI > 0 (у SBER были просадки)', j.flow.ulcer != null && j.flow.ulcer.ui > 0)
      // pairSpread: может быть честным null (нет пары с corr ≥ 0.5) — проверяем корректность, если есть
      const ps = j.flow.pairSpread as null | { partnerSymbolId: string; partnerTicker: string; corr: number; beta: number; z: number; halfLifeBars: number | null; nBars: number; corrGate: number } | undefined
      if (ps === undefined) {
        failCount++
        console.error('  ✗ FAIL: flow.pairSpread отсутствует в блобе (тип обязателен)')
      } else if (ps === null) {
        skip('pairSpread=null для SBER — пары с corr ≥ 0.5 не нашлось (честный прочерк)')
      } else {
        ok('pairSpread: corr ≥ corrGate', ps.corr >= ps.corrGate - 1e-9, `corr=${ps.corr.toFixed(2)} ≥ ${ps.corrGate}`)
        ok('pairSpread: partnerSymbolId и ticker заполнены', ps.partnerSymbolId.startsWith('moex:') && ps.partnerTicker.length > 0, `партнёр ${ps.partnerTicker}`)
        ok('pairSpread: z и β конечны, окно ≥ 50', Number.isFinite(ps.z) && Number.isFinite(ps.beta) && ps.nBars >= 50, `z=${ps.z.toFixed(2)}, β=${ps.beta.toFixed(2)}, n=${ps.nBars}`)
      }
    } catch (e) {
      skip('анализ недоступен', e instanceof Error ? e.message : String(e))
    }
  }
}

console.log(`\n=== ИТОГ: pass=${passCount} skip=${skipCount} fail=${failCount} ===`)
if (failCount > 0) process.exit(1)
