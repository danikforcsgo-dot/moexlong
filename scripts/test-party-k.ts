// Проверка партии K на реальных данных вселенной (read-only против БД).
// w52State/w52Events/roundLevels прогоняются по подтверждённым 1D-барам всех 41 тикеров.
import { PrismaClient } from '@prisma/client'
import { splitConfirmedBars } from '/home/z/my-project/moexlong/src/lib/data'
import { w52State, w52Events, roundLevels } from '/home/z/my-project/moexlong/src/lib/flow-structure'
import type { Bar } from '/home/z/my-project/moexlong/src/lib/types'

// Читает фактические symbolId из SymbolMeta — вселенная не хардкодится.
// SymbolMeta хранит и ключи с суффиксом интервала (moex:SBER@1h — состояние
// интрадей-фечей); отрезаем суффикс и дедупим, иначе двойной «@1D@1D» даёт
// фиктивные «bars=0» строки для каждой бумаги.
const db = new PrismaClient()
async function main() {
  const syms = await db.symbolMeta.findMany({ select: { id: true } })
  const ids = [
    ...new Set(
      syms
        .map((s) => s.id)
        .filter((s) => s.startsWith('moex:'))
        .map((s) => s.replace(/@(1D|1h|10m)$/, '')),
    ),
  ].sort()
  console.log('symbols in DB:', ids.length)
  let w52Fired = 0
  for (const symbolId of ids) {
    const rows = await db.candle.findMany({
      where: { symbolId: `${symbolId}@1D` },
      orderBy: { time: 'asc' },
      select: { time: true, open: true, high: true, low: true, close: true, volume: true },
    })
    const bars: Bar[] = rows.map((r) => ({ time: Number(r.time), open: r.open, high: r.high, low: r.low, close: r.close, volume: r.volume }))
    const { confirmed } = splitConfirmedBars(bars, '1D')
    const w = w52State(confirmed)
    const r = roundLevels(confirmed)
    const evs = w52Events(confirmed)
    if (evs.length > 0) w52Fired += evs.length
    const close = confirmed.length > 0 ? confirmed[confirmed.length - 1].close : 0
    console.log(
      `${symbolId.replace('moex:', '').padEnd(6)} bars=${String(confirmed.length).padStart(4)} close=${close.toFixed(2).padStart(8)} ` +
      `N=${w.proxHighPct !== null ? w.proxHighPct.toFixed(1) + '%' : '—'} hi=${w.high !== null ? w.high.toFixed(2) : '—'}(${w.barsAgoHigh}) ` +
      `round=[${r.levels.slice(0, 3).map((l) => `${l.p}x${l.touches}`).join(', ')}] w52ev=${evs.length}`,
    )
  }
  console.log('W52 events fired across universe:', w52Fired)
}
main().finally(() => db.$disconnect())
