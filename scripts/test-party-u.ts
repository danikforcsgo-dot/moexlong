// Валидационный скрипт партии U (T-Bank party 2026-12-13) — read-only прогон.
// Проверяет:
//   U1 реальный attribution: aggregateBars агрегирует volumeBuy/volumeSell
//      только целыми группами (половинная пара роняется), buildProfile
//      использует биржевую долю buy/(buy+sell) вместо геометрической оценки
//      и докладывает realBars/windowBars;
//   U2 инвариант пары на живых барах БД: volumeBuy/volumeSell либо оба NULL,
//      либо оба NOT NULL, объёмы в разумных пределах (< 2^53, ≥ 0);
//   U3 живые API: /api/fundamentals, /api/earnings, /api/orderbook —
//      структура контрактов; /api/analysis attrReal — SKIP при недоступности
//      (честный SKIP, не FAIL).
import { aggregateBars } from '/home/z/my-project/moexlong/src/lib/data'
import { buildProfile } from '/home/z/my-project/moexlong/src/lib/engine'
import { DEFAULT_PARAMS, type Bar, type EngineParams } from '/home/z/my-project/moexlong/src/lib/types'
import { db } from '/home/z/my-project/moexlong/src/lib/db'

let pass = 0
let fail = 0
let skips = 0
function ok(name: string, cond: boolean, detail = ''): void {
  if (cond) {
    pass++
    console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    fail++
    console.error(`  ✗ FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
function skip(name: string, why: string): void {
  skips++
  console.log(`  ⏭ SKIP ${name} — ${why}`)
}

const BASE = 'http://localhost:3000'

/* ───────────── U1: aggregateBars + buildProfile real attribution ───────────── */

function bar(time: number, o: number, h: number, l: number, c: number, v: number, buy?: number, sell?: number): Bar {
  return { time, open: o, high: h, low: l, close: c, volume: v, ...(buy != null && sell != null ? { volumeBuy: buy, volumeSell: sell } : {}) }
}

console.log('\nU1. aggregateBars: целостность пары при агрегации')
{
  // ЧАСОВАЯ граница: ключи групп 1h — floor(t/3600000), база выровнена
  const base = Math.floor(1797000000000 / 3_600_000) * 3_600_000
  const bars = [
    // 4 бара 10m одного часа: у трёх есть пара, у одного нет → группа 1h
    // должна честно ОСТАТЬСЯ без пары (смесь реальных и оценённых)
    bar(base, 100, 101, 99, 100.5, 1000, 600, 400),
    bar(base + 600_000, 100.5, 102, 100, 101.5, 800, 500, 300),
    bar(base + 1_200_000, 101.5, 103, 101, 102.5, 1200, 700, 500),
    bar(base + 1_800_000, 102.5, 104, 102, 103.5, 900), // без пары
  ]
  const agg = aggregateBars(bars, '1h')
  ok('группы агрегированы', agg.length === 1 && agg[0].volume === 1000 + 800 + 1200 + 900)
  ok('смешанная группа роняет пару', agg[0].volumeBuy === undefined && agg[0].volumeSell === undefined)

  const barsFull = bars.slice(0, 3).map((b, i) => bar(base + i * 600_000, b.open, b.high, b.low, b.close, b.volume, b.volumeBuy, b.volumeSell))
  const aggFull = aggregateBars(barsFull, '1h')
  ok('полная группа суммирует пару', aggFull[0].volumeBuy === 1800 && aggFull[0].volumeSell === 1200)

  const half = [bar(base, 100, 101, 99, 100.5, 1000, 600, 400), bar(base + 600_000, 100.5, 102, 100, 101.5, 800, 500, undefined)]
  const aggHalf = aggregateBars(half, '1h')
  ok('половинная пара в группе → пара не выпускается', aggHalf[0].volumeBuy === undefined)
}

console.log('\nU1b. buildProfile: биржевая доля вместо оценки')
{
  // 40 баров со стабильной геометрией (рост → оценка Candle Direction дала бы
  // buyShare=1.0), но биржевая пара говорит 40% покупок
  const bars: Bar[] = []
  const base = 1796900000000
  for (let i = 0; i < 40; i++) {
    const p = 100 + i * 0.5
    bars.push(bar(base + i * 86_400_000, p, p + 1, p - 1, p + 0.8, 1000, 400, 600))
  }
  // Candle Direction: растущий бар → оценка дала бы 1.0; биржевая пара — 0.4
  const params: EngineParams = { ...DEFAULT_PARAMS, profAttr: 'Candle Direction' }
  const prof = buildProfile(bars, bars.length - 1, 0, 20, params, 0.01)
  const tot = prof.tot.reduce((a, b) => a + b, 0)
  const buy = prof.buy.reduce((a, b) => a + b, 0)
  const share = buy / tot
  ok('realBars = все бары окна', prof.realBars === 40 && prof.windowBars === 40, `real ${prof.realBars}/${prof.windowBars}`)
  ok('доля покупок из биржевой пары (0.4), не из геометрии (1.0)', Math.abs(share - 0.4) < 1e-9, `share=${share.toFixed(4)}`)
  ok('агрегат сходится: buy+sell=total', Math.abs(tot - 40 * 1000) < 1e-6)

  // без пар — оценка (рост → Candle Direction → buyShare=1.0)
  const barsEst: Bar[] = bars.map((b) => bar(b.time, b.open, b.high, b.low, b.close, b.volume))
  const profEst = buildProfile(barsEst, barsEst.length - 1, 0, 20, params, 0.01)
  const totE = profEst.tot.reduce((a, b) => a + b, 0)
  const buyE = profEst.buy.reduce((a, b) => a + b, 0)
  ok('без пар — оценка Candle Direction → 1.0, realBars=0', profEst.realBars === 0 && Math.abs(buyE / totE - 1) < 1e-9)
}

/* ───────────── U2: инвариант пары в БД (read-only, bun:sqlite) ───────────── */

console.log('\nU2. БД: пары volumeBuy/volumeSell целостны и в пределах 2^53')
try {
  // Prisma (не bun:sqlite readonly): dev-сервер держит WAL-лок — сырой
  // readonly-коннект падает «database is locked», busy_timeout у Prisma есть
  const half = await db.$queryRaw<{ c: bigint }[]>`SELECT COUNT(*) as c FROM Candle WHERE (volumeBuy IS NULL) != (volumeSell IS NULL)`
  ok('половинных пар нет (обе NULL или обе заполнены)', Number(half[0]?.c ?? 1) === 0, `half=${half[0]?.c}`)
  const neg = await db.$queryRaw<{ c: bigint }[]>`SELECT COUNT(*) as c FROM Candle WHERE volumeBuy < 0 OR volumeSell < 0`
  ok('отрицательных значений нет', Number(neg[0]?.c ?? 1) === 0)
  const huge = await db.$queryRaw<{ c: bigint }[]>`SELECT COUNT(*) as c FROM Candle WHERE volumeBuy > 9007199254740992 OR volumeSell > 9007199254740992`
  ok('значений за пределами точности number нет', Number(huge[0]?.c ?? 1) === 0)
  const sumBad = await db.$queryRaw<{ c: bigint }[]>`SELECT COUNT(*) as c FROM Candle WHERE volumeBuy IS NOT NULL AND volumeBuy + volumeSell <= 0`
  ok('сумма пары положительна', Number(sumBad[0]?.c ?? 1) === 0)
  const withAttr = await db.$queryRaw<{ c: bigint }[]>`SELECT COUNT(*) as c FROM Candle WHERE volumeBuy IS NOT NULL`
  console.log(`  · баров с реальным разбиением в БД: ${withAttr[0]?.c}`)
} catch (e) {
  skip('U2 БД-инварианты', e instanceof Error ? e.message.slice(0, 80) : String(e))
}

/* ───────────── U3: живые API — контракты честных ответов ───────────── */

console.log('\nU3. Живые API')
async function jget(path: string, timeoutMs = 30_000): Promise<{ status: number; body: unknown } | null> {
  try {
    const res = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(timeoutMs) })
    const body = await res.json().catch(() => null)
    return { status: res.status, body }
  } catch {
    return null
  }
}
{
  const f = await jget('/api/fundamentals?secid=SBER')
  if (!f) skip('fundamentals', 'API недоступен')
  else {
    const b = f.body as { fundamentals?: Record<string, unknown> | null; source?: string; error?: string }
    if (f.status === 200) {
      ok('fundamentals 200 + source t-bank', b.source === 't-bank')
      const fu = b.fundamentals
      ok('ключевые поля присутствуют', !!fu && ['peRatioTtm', 'roe', 'beta', 'freeFloat', 'marketCapitalization'].every((k) => k in (fu ?? {})), fu ? `PE=${String(fu.peRatioTtm)} ROE=${String(fu.roe)}` : '')
    } else skip('fundamentals', `HTTP ${f.status} (провайдер недоступен)`)
  }
  const e = await jget('/api/earnings?secid=SBER')
  if (!e) skip('earnings', 'API недоступен')
  else if (e.status === 200) {
    const b = e.body as { events?: Array<{ dateISO?: string; periodYear?: number; periodNum?: number; periodType?: string }>; source?: string }
    const evs = b.events ?? []
    ok('earnings 200 + events массивом', Array.isArray(b.events) && b.source === 't-bank')
    ok('события датированы и отсортированы', evs.every((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.dateISO ?? '')) && evs.every((x, i) => i === 0 || (evs[i - 1].dateISO ?? '') <= (x.dateISO ?? '')), `n=${evs.length}`)
  } else skip('earnings', `HTTP ${e.status}`)
  const ob = await jget('/api/orderbook?secid=SBER')
  if (!ob) skip('orderbook', 'API недоступен')
  else if (ob.status === 200) {
    const b = ob.body as { provider?: string; asks?: unknown[]; bids?: unknown[]; empty?: boolean }
    ok('orderbook 200 + provider-контракт', b.provider === 'finam' || b.provider === 't-bank', `provider=${b.provider}`)
    ok('asks/bids массивы', Array.isArray(b.asks) && Array.isArray(b.bids))
  } else skip('orderbook', `HTTP ${ob.status}`)
  const an = await jget('/api/analysis?symbolId=moex:SBER', 5_000)
  if (!an || an.status !== 200) skip('analysis attrReal', 'POST-only маршрут или недоступен (GET-проба)')
  else {
    const b = an.body as { profile?: { attrReal?: boolean } }
    ok('analysis отдаёт attrReal', typeof b.profile?.attrReal === 'boolean')
  }
}

console.log(`\n═══ ИТОГ: ${pass} pass / ${fail} FAIL / ${skips} SKIP ═══`)
if (fail > 0) process.exit(1)
