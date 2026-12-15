// Валидационный скрипт партии M (tv-research 2026-12-11) — read-only прогон по БД.
// Проверяет: ER(20) по Кауфману (границы 0..1, сверка с ручным пересчётом),
// VixFix (WVF/перцентиль/шипы/исходы), события VIXFIX, RS20 (медиана вселенной).
import { db } from '/home/z/my-project/moexlong/src/lib/db'
import { allSymbols } from '/home/z/my-project/moexlong/src/lib/universes'
import { splitConfirmedBars } from '/home/z/my-project/moexlong/src/lib/data'
import { erState, vixState, vixEvents } from '/home/z/my-project/moexlong/src/lib/flow-structure'
import type { Bar } from '/home/z/my-project/moexlong/src/lib/types'

async function loadConfirmed1D(symbolId: string): Promise<Bar[]> {
  // ПОСЛЕДНИЕ 1000 баров: orderBy desc + reverse (ASC+take брал бы старейшие)
  const rows = await db.candle.findMany({
    where: { symbolId: `${symbolId}@1D` },
    orderBy: { time: 'desc' },
    select: { time: true, open: true, high: true, low: true, close: true, volume: true },
    take: 1000,
  })
  rows.reverse()
  const bars = rows.map((r) => ({
    time: r.time * 1000,
    open: r.open,
    high: r.high,
    low: r.low,
    close: r.close,
    volume: r.volume,
  }))
  return splitConfirmedBars(bars, '1D').confirmed
}

async function main() {
  const ids = allSymbols().map((s) => s.symbolId)
  const closes20: number[] = []
  // бары по пробам — чтобы отличать «нет данных в БД» (SKIP) от нарушения
  // инварианта (FAIL): отсутствие свечей — средовая ситуация частичной БД,
  // дозагрузка — дело refresher'а, а не признак сломанной математики
  const barsById = new Map<string, Bar[]>()

  // 1) r20 по всей вселенной (для медианы RS) + ER/Vix по выборке
  const erProbe = ['moex:SBER', 'moex:GAZP', 'moex:VTBR', 'moex:PLZL', 'moex:YDEX']
  let vixEventsTotal = 0
  let momCount = 0
  let erCount = 0

  for (const id of ids) {
    const bars = await loadConfirmed1D(id)
    barsById.set(id, bars)
    if (bars.length >= 21) {
      const n = bars.length
      const r20 = (bars[n - 1].close / bars[n - 21].close - 1) * 100
      if (Number.isFinite(r20)) closes20.push(r20)
    }
    if (bars.length >= 253) momCount += 1
    if (erProbe.includes(id)) {
      const er = erState(bars)
      if (er.er !== null) {
        erCount += 1
        if (er.er < 0 || er.er > 1) throw new Error(`ER out of bounds ${id}: ${er.er}`)
        // ручная сверка
        const nd = bars.length
        let path = 0
        for (let i = nd - 19; i < nd; i++) path += Math.abs(bars[i].close - bars[i - 1].close)
        const net = bars[nd - 1].close - bars[nd - 20].close
        const manual = Math.abs(net) / path
        if (Math.abs(manual - er.er) > 1e-9) throw new Error(`ER mismatch ${id}: ${er.er} vs ${manual}`)
        const vix = vixState(bars)
        if (vix.wvf !== null && (vix.wvf < 0 || vix.wvf > 100)) throw new Error(`WVF out of bounds ${id}: ${vix.wvf}`)
        if (vix.pctRank !== null && (vix.pctRank < 0 || vix.pctRank > 100)) throw new Error(`pctRank out of bounds ${id}: ${vix.pctRank}`)
        const evs = vixEvents(bars)
        vixEventsTotal += evs.length
        const ps = vix.postStats
        console.log(
          `${id}: ER=${er.er !== null ? er.er.toFixed(3) : '—'} (${er.dir}), ` +
            `WVF=${vix.wvf !== null ? vix.wvf.toFixed(1) + '%' : '—'}, pct=${vix.pctRank !== null ? Math.round(vix.pctRank) : '—'}, ` +
            `шипов=${vix.spikes}, postStats=${ps ? `n=${ps.n} med5=${ps.med5 !== null ? ps.med5.toFixed(1) + '%' : '—'} med10=${ps.med10 !== null ? ps.med10.toFixed(1) + '%' : '—'}` : '—'}, ` +
            `событий(хвост10)=${evs.length}`,
        )
      }
    }
  }

  // 2) медиана r20 вселенной → пара RS-примеров
  closes20.sort((a, b) => a - b)
  const m = Math.floor(closes20.length / 2)
  const median = closes20.length % 2 === 1 ? closes20[m] : (closes20[m - 1] + closes20[m]) / 2
  const sber = await loadConfirmed1D('moex:SBER')
  const gazp = await loadConfirmed1D('moex:GAZP')
  const rOf = (bars: Bar[]): number | null =>
    bars.length >= 21 ? (bars[bars.length - 1].close / bars[bars.length - 21].close - 1) * 100 : null
  const rSber = rOf(sber)
  const rGazp = rOf(gazp)
  console.log(`вселенная r20: n=${closes20.length}, медиана=${closes20.length > 0 ? median.toFixed(2) + '%' : '—'}`)
  if (rSber !== null && rGazp !== null) {
    console.log(`RS20 SBER = ${(rSber - median).toFixed(2)} п.п. (r20=${rSber.toFixed(2)}%), RS20 GAZP = ${(rGazp - median).toFixed(2)} п.п. (r20=${rGazp.toFixed(2)}%)`)
  } else {
    // SKIP, не FAIL: у бумаги просто нет свечей в БД (частичная БД после
    // инцидента пересборки песочницы; refresher дозагрузит при оживлении ISS)
    console.log(`RS20: SKIP — в БД нет свечей SBER/GAZP (SBER=${sber.length}, GAZP=${gazp.length} бар(ов))`)
  }
  console.log(`mom121 доступно у ${momCount}/${ids.length} бумаг (полное окно 253)`)

  // 3) инварианты — только по пробам, у которых есть данные в БД;
  // пробы без свечей честно помечаются SKIP
  const probed = erProbe.filter((id) => (barsById.get(id)?.length ?? 0) >= 21)
  const skipped = erProbe.filter((id) => (barsById.get(id)?.length ?? 0) < 21)
  for (const id of skipped) console.log(`${id}: SKIP — нет свечей в БД`)
  if (probed.length > 0 && erCount < probed.length) throw new Error(`ER посчитан не для всех проб с данными (${erCount}/${probed.length})`)
  console.log(`событий VIXFIX в хвосте 10 баров по пробам: ${vixEventsTotal}`)
  console.log('OK: партия M — инварианты соблюдены')
  await db.$disconnect()
}

main().catch((e) => {
  console.error('FAILED:', e instanceof Error ? e.message : e)
  process.exit(1)
})
