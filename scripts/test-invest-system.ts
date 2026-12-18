// Валидатор партии Z — инвест-система усреднения (2026-12-17).
// Юнит-кейсы (чистая simulatePortfolio на синтетике):
//   A вход по open следующего дня + размер транша + комиссия;
//   B НЕТ стоп-лосса: глубокое падение — позиция жива, только доливки;
//   C доливка: закрытие ≤ средняя×(1−шаг) → покупка на следующем open,
//     средняя пересчитывается, тейк следует за средней;
//   D лимит доливок исчерпывается;
//   E потолок веса блокирует доливку;
//   F лимит бумаг: при полном портфеле новый вход не проходит;
//   G тейк: касание high внутри дня и гэп через уровень;
//   H дивиденд на баре отсечки, за вычетом НДФЛ;
//   I фильтр корзины (>SMA50) режет вход;
//   J фильтр бумаги (>SMA20) режет вход;
//   K тайм-стоп: выход по open после N баров;
//   L сигналы «сейчас»: свежий MEGA_UP и «пора усреднять»;
//   M детерминизм двух прогонов;
//   N cashNow+investedNow = финальный капитал;
//   P санитайзер дивидендов: 4 юнит-эшелона (сырой номинал сплита,
//     уже-скорректированный API, мусор без доходности, легальная высокая
//     доходность, заниженный номинал консолидации).
// Живая часть: сборка датасета по 41 бумаге, симуляция, сверка инвариантов.
// Скрипт ничего не пишет в БД и не зовёт мутирующие операции.
import {
  DEFAULT_INVEST_PARAMS,
  INVEST_PRESETS,
  simulatePortfolio,
  type InvestDataset,
  type InvestParams,
  type InvestSeries,
} from '../src/lib/invest/portfolio'
import { buildInvestDataset, sanitizeDividend, type SplitRow } from '../src/lib/invest/history'
import type { Bar } from '../src/lib/types'

let pass = 0
let fail = 0
let skip = 0
function ok(cond: boolean, label: string, extra = '') {
  if (cond) {
    pass++
    console.log(`  PASS ${label}`)
  } else {
    fail++
    console.log(`  FAIL ${label}${extra ? ` — ${extra}` : ''}`)
  }
}
function section(name: string) {
  console.log(`\n=== ${name} ===`)
}

/* ── синтетика ── */
const DAY = 86_400_000
const T0 = Date.UTC(2024, 0, 1)

function mkBar(i: number, o: number, h: number, l: number, c: number, v = 1_000_000): Bar {
  return { time: T0 + i * DAY, open: o, high: h, low: l, close: c, volume: v }
}
function series(symbolId: string, ticker: string, bars: Bar[], megaIdx: [number, number][]): InvestSeries {
  return { symbolId, ticker, name: `Тест ${ticker}`, bars, megaIdx: new Map(megaIdx) }
}
function dataset(symbols: InvestSeries[], divs: InvestDataset['divs'] = []): InvestDataset {
  let fromMs = Number.POSITIVE_INFINITY
  let toMs = 0
  for (const s of symbols) {
    if (s.bars.length) {
      fromMs = Math.min(fromMs, s.bars[0].time)
      toMs = Math.max(toMs, s.bars[s.bars.length - 1].time)
    }
  }
  return {
    symbols,
    divs,
    paramsHash: 'test',
    builtAt: Date.now(),
    fromMs: Number.isFinite(fromMs) ? fromMs : 0,
    toMs,
    divsTotal: divs.length,
    divsMatched: divs.length,
    divsAdjusted: 0,
    divsDropped: 0,
  }
}
/** ровная история + заданные бары-сценарий; MEGA_UP на последнем «ровном» баре */
function baseScenario(after: { o: number; h: number; l: number; c: number }[], signalAt = 29): InvestSeries {
  const bars: Bar[] = []
  for (let i = 0; i <= signalAt; i++) bars.push(mkBar(i, 100, 100.5, 99.5, 100))
  after.forEach((a, k) => bars.push(mkBar(signalAt + 1 + k, a.o, a.h, a.l, a.c)))
  return series('moex:TEST', 'TEST', bars, [[signalAt, 55]])
}

const P = (patch: Partial<InvestParams> = {}): InvestParams => ({ ...DEFAULT_INVEST_PARAMS, ...patch })

/* ── A: вход ── */
{
  section('A — вход по open следующего дня')
  // MEGA_UP на баре 29 (close 100), вход на open бара 30 = 102
  const s = baseScenario([{ o: 102, h: 103, l: 101, c: 102.5 }, { o: 103, h: 104, l: 102, c: 103 }])
  const r = simulatePortfolio(dataset([s]), P())
  ok(r.holdings.length === 1, 'позиция открыта', JSON.stringify(r.holdings.length))
  const h = r.holdings[0]
  const comm = DEFAULT_INVEST_PARAMS.commBps / 10_000
  const qty = Math.floor((1_000_000 * 0.05) / 102)
  ok(h?.qty === qty, `размер транша ${qty} акций`, String(h?.qty))
  ok(h?.avgEntry === 102, 'вход по open следующего дня', String(h?.avgEntry))
  ok(h?.tranches === 1 && h.adds === 0, 'одна покупка')
  const expectedCash = 1_000_000 - qty * 102 * (1 + comm)
  ok(Math.abs((r.stats.cashNowRub ?? 0) - expectedCash) < 1, 'кэш после комиссии', `${r.stats.cashNowRub} vs ${expectedCash}`)
  ok(r.trades.length === 0, 'сделок не закрыто')
}

/* ── B: нет стоп-лосса ── */
{
  section('B — без стоп-лосса: глубокое падение не закрывает позицию')
  // вход на open=100 (бар 30), дальше падение до −50%
  const after = [
    { o: 100, h: 101, l: 90, c: 91 }, // ≤ 92 → триггер доливки
    { o: 90, h: 91, l: 89, c: 90 }, // доливка на open 90
    { o: 89, h: 90, l: 80, c: 81 }, // новое усреднение
    { o: 80, h: 81, l: 79, c: 80 },
    { o: 60, h: 61, l: 50, c: 51 },
    { o: 50, h: 51, l: 49, c: 50 }, // −50% от входа, стопа нет
    { o: 50, h: 52, l: 49, c: 51 },
  ]
  const s = baseScenario(after)
  const r = simulatePortfolio(dataset([s]), P())
  ok(r.trades.length === 0, 'ни одна сделка не закрыта (стопа нет)', JSON.stringify(r.trades.length))
  ok(r.holdings.length === 1, 'позиция жива')
  ok((r.holdings[0]?.adds ?? 0) > 0, 'были доливки', String(r.holdings[0]?.adds))
  ok((r.holdings[0]?.unrealizedPct ?? 0) < -20, 'позиция глубоко в минусе и удерживается', String(r.holdings[0]?.unrealizedPct))
}

/* ── C: механика доливки ── */
{
  section('C — доливка пересчитывает среднюю и тейк')
  const s = baseScenario([
    { o: 100, h: 101, l: 90, c: 91 }, // триггер (91 ≤ 92)
    { o: 90, h: 91, l: 89, c: 90 }, // доливка на 90
    { o: 95, h: 96, l: 94, c: 95 }, // тихий день
    { o: 96, h: 97, l: 95, c: 96 },
  ])
  const r = simulatePortfolio(dataset([s]), P())
  const h = r.holdings[0]
  ok((h?.adds ?? 0) === 1, 'ровно одна доливка', String(h?.adds))
  if (h) {
    ok(h.tranches === 2, 'две покупки')
    ok(h.avgEntry < 100, 'средняя ниже первой покупки', String(h.avgEntry))
    ok(h.avgEntry > 90, 'средняя выше цены доливки', String(h.avgEntry))
    ok(h.avgImprovePct > 0, 'улучшение средней положительное', String(h.avgImprovePct))
    ok(Math.abs(h.tpPrice - h.avgEntry * 1.15) < 1e-3, 'тейк следует за средней', `${h.tpPrice} vs ${h.avgEntry * 1.15}`)
  }
}

/* ── D: лимит доливок ── */
{
  section('D — лимит доливок исчерпывается')
  const after: { o: number; h: number; l: number; c: number }[] = []
  for (let k = 0; k < 14; k++) {
    // лестница вниз: каждый день новый триггер −8% от текущей средней
    after.push({ o: Math.max(30, 100 - k * 12), h: Math.max(31, 101 - k * 12), l: Math.max(29, 99 - k * 12), c: Math.max(30, 100 - k * 12) })
  }
  const s = baseScenario(after)
  const r = simulatePortfolio(dataset([s]), P())
  const h = r.holdings[0]
  ok((h?.adds ?? 0) === DEFAULT_INVEST_PARAMS.maxAdds, `доливок ровно ${DEFAULT_INVEST_PARAMS.maxAdds}`, String(h?.adds))
  ok((h?.addsLeft ?? 1) === 0, 'лимит исчерпан')
  ok(r.avgSignals.length === 0, 'сигнала «усреднить» больше нет')
  ok(h?.avgNow === false, 'avgNow погашен')
}

/* ── E: потолок веса ── */
{
  section('E — потолок веса блокирует доливку')
  const s = baseScenario([
    { o: 100, h: 101, l: 90, c: 91 }, // триггер доливки
    { o: 90, h: 91, l: 89, c: 90 }, // доливка НЕ проходит: вес превысил бы 7%
    { o: 90, h: 91, l: 89, c: 90 },
  ])
  // maxw=7% при транше 5%: позиция 5% веса + доливка 5% = >7% → блок
  const r = simulatePortfolio(dataset([s]), P({ maxWeightPct: 7 }))
  ok((r.holdings[0]?.adds ?? 1) === 0, 'доливка заблокирована потолком веса', String(r.holdings[0]?.adds))
  ok((r.holdings[0]?.tranches ?? 0) === 1, 'осталась одна покупка')
}

/* ── F: лимит бумаг ── */
{
  section('F — лимит бумаг')
  const mk = (id: string): InvestSeries => {
    const bars: Bar[] = []
    for (let i = 0; i < 30; i++) bars.push(mkBar(i, 100, 100.5, 99.5, 100))
    bars.push(mkBar(30, 102, 103, 101, 102.5))
    return series(`moex:${id}`, id, bars, [[29, 50]])
  }
  const ds = dataset([mk('AAA'), mk('BBB')])
  const r = simulatePortfolio(ds, P({ maxPositions: 1 }))
  ok(r.holdings.length === 1, 'вошла только одна бумага', String(r.holdings.length))
  ok(r.holdings[0]?.ticker === 'AAA', 'порядок детерминирован по тикеру', r.holdings[0]?.ticker)
}

/* ── G: тейк ── */
{
  section('G — тейк от средней: касание и гэп')
  const touch = baseScenario([
    { o: 100, h: 101, l: 99, c: 101 },
    { o: 101, h: 116, l: 100, c: 115 }, // high 116 ≥ тейк 115
  ])
  const r1 = simulatePortfolio(dataset([touch]), P())
  ok(r1.trades.length === 1, 'касание закрывает сделку')
  ok(r1.trades[0]?.exitPrice === 115, 'исполнение по цене тейка', String(r1.trades[0]?.exitPrice))
  ok(r1.trades[0]?.exitReason === 'tp', 'причина — тейк')

  const gap = baseScenario([
    { o: 100, h: 101, l: 99, c: 101 },
    { o: 130, h: 131, l: 129, c: 130 }, // гэп выше тейка
  ])
  const r2 = simulatePortfolio(dataset([gap]), P())
  ok(r2.trades[0]?.exitPrice === 130, 'гэп — исполнение по open', String(r2.trades[0]?.exitPrice))
  const t = r2.trades[0]
  if (t) {
    const comm = DEFAULT_INVEST_PARAMS.commBps / 10_000
    // PnL обязан вычитать комиссии ОБЕИХ сторон (вход/доливки + выход)
    const pnlRe = t.qty * 130 * (1 - comm) - t.qty * t.avgEntry * (1 + comm)
    ok(Math.abs(pnlRe - t.pnl) < 1, 'pnl сводится (с комиссиями входа и выхода)', `${pnlRe} vs ${t.pnl}`)
  }
}

/* ── H: дивиденды ── */
{
  section('H — дивиденд на отсечке за вычетом НДФЛ')
  const s = baseScenario([
    { o: 100, h: 101, l: 99, c: 101 },
    { o: 101, h: 102, l: 100, c: 101 }, // бар отсечки
    { o: 101, h: 102, l: 100, c: 101 },
  ])
  const divBar = s.bars[31] // второй бар сценария
  const ds = dataset([s], [{ symbolId: 'moex:TEST', barTime: divBar.time, value: 10, lastBuyDate: '2024-02-02' }])
  const r = simulatePortfolio(ds, P())
  const h = r.holdings[0]
  const expected = (h?.qty ?? 0) * 10 * 0.87
  ok(Math.abs((h?.dividends ?? 0) - expected) < 1, `НДФЛ 13% вычтен: ${expected.toFixed(2)}`, String(h?.dividends))
  // без дивидендов — ноль
  const r2 = simulatePortfolio(dataset([s]), P({ includeDividends: false }))
  ok((r2.holdings[0]?.dividends ?? 1) === 0, 'флаг divs=0 отключает дивиденды')
}

/* ── I: фильтр корзины ── */
{
  section('I — фильтр корзины SMA50')
  const mk = (id: string, drift: number): InvestSeries => {
    const bars: Bar[] = []
    let px = 200
    for (let i = 0; i < 81; i++) {
      px *= 1 + drift
      bars.push(mkBar(i, px, px * 1.005, px * 0.995, px))
    }
    return series(`moex:${id}`, id, bars, id === 'AAA' ? [[79, 50]] : [])
  }
  // три бумаги устойчиво падают → корзина ниже своей SMA50
  const ds = dataset([mk('AAA', -0.01), mk('BBB', -0.01), mk('CCC', -0.01)])
  const blocked = simulatePortfolio(ds, P({ filterBasket: true }))
  ok(blocked.holdings.length === 0, 'вход зарезан слабой корзиной', String(blocked.holdings.length))
  const allowed = simulatePortfolio(ds, P({ filterBasket: false }))
  ok(allowed.holdings.length > 0, 'без фильтра вход есть', String(allowed.holdings.length))
}

/* ── J: фильтр бумаги SMA20 ── */
{
  section('J — фильтр бумаги SMA20')
  // длинная ровная история 100 → сигнал на баре с close 90 (ниже SMA20)
  const bars: Bar[] = []
  for (let i = 0; i < 30; i++) bars.push(mkBar(i, 100, 100.5, 99.5, 100))
  for (let i = 30; i < 41; i++) bars.push(mkBar(i, 90, 90.5, 89.5, 90)) // просадка ниже SMA20
  const s = series('moex:TST', 'TST', bars, [[39, 50]])
  const ds = dataset([s, series('moex:O1', 'O1', bars.map((b, i) => mkBar(i + 1000, 50, 50.5, 49.5, 50)), []), series('moex:O2', 'O2', bars.map((b, i) => mkBar(i + 2000, 60, 60.5, 59.5, 60)), [])])
  const blocked = simulatePortfolio(ds, P({ filterSymbol: true }))
  ok(blocked.holdings.length === 0, 'вход зарезан SMA20', String(blocked.holdings.length))
  const allowed = simulatePortfolio(ds, P({ filterSymbol: false }))
  ok(allowed.holdings.length > 0, 'без фильтра вход есть', String(allowed.holdings.length))
}

/* ── K: тайм-стоп ── */
{
  section('K — тайм-стоп')
  const s = baseScenario([
    { o: 100, h: 101, l: 99, c: 101 },
    { o: 101, h: 102, l: 100, c: 101 },
    { o: 101, h: 102, l: 100, c: 101 },
    { o: 102, h: 103, l: 101, c: 102 }, // 4-й бар удержания → стоп на след. open
    { o: 103, h: 104, l: 102, c: 103 },
    { o: 103, h: 104, l: 102, c: 103 },
  ])
  const r = simulatePortfolio(dataset([s]), P({ timeStopBars: 3 }))
  ok(r.trades.length === 1, 'сделка закрыта тайм-стопом', JSON.stringify(r.trades.length))
  ok(r.trades[0]?.exitReason === 'time', 'причина — время')
  ok(r.trades[0]?.exitPrice === 103, 'выход по open бара после 3 баров удержания', String(r.trades[0]?.exitPrice))
}

/* ── L: сигналы сейчас ── */
{
  section('L — сигналы «сейчас»')
  // свежий MEGA_UP на последнем баре второй бумаги + позиция ниже порога у первой
  const barsA: Bar[] = []
  for (let i = 0; i < 30; i++) barsA.push(mkBar(i, 100, 100.5, 99.5, 100))
  barsA.push(mkBar(30, 100, 101, 99, 100))
  barsA.push(mkBar(31, 100, 101, 90, 91)) // триггер доливки 1
  barsA.push(mkBar(32, 90, 91, 89, 85)) // доливка 1 на open 90, триггер 2
  barsA.push(mkBar(33, 84, 85, 83, 85)) // доливка 2 на open 84
  barsA.push(mkBar(34, 84, 85, 82, 83)) // финал ниже триггера — сигнал усреднения
  const A = series('moex:AAA', 'AAA', barsA, [[29, 50]])
  const barsB: Bar[] = []
  for (let i = 0; i < 34; i++) barsB.push(mkBar(i, 60, 60.5, 59.5, 60))
  barsB.push(mkBar(34, 62, 63, 61, 62.5))
  const B = series('moex:BBB', 'BBB', barsB, [[34, 60]])
  const r = simulatePortfolio(dataset([A, B]), P())
  const fresh = r.entrySignals.find((sg) => sg.ticker === 'BBB')
  ok(fresh != null, 'свежий MEGA_UP попал в «где купить»')
  ok(fresh?.probWin == null, 'probWin без ML-аннотации = null (роут заполнит)')
  ok(r.avgSignals.length > 0, 'есть сигнал «усреднить»', JSON.stringify(r.avgSignals.length))
  const sig = r.avgSignals[0]
  if (sig) {
    const h = r.holdings.find((x) => x.symbolId === sig.symbolId)
    ok(h?.avgNow === true && sig.addsLeft === h?.addsLeft, 'сигнал согласован с позицией')
    const expected = (r.equity[r.equity.length - 1].v * 0.05)
    ok(Math.abs(sig.nextTrancheRub - expected) < 1, 'размер доливки = 5% капитала', `${sig.nextTrancheRub} vs ${expected}`)
  }
  ok(r.lastCloses.length === 2, 'последние цены обеих бумаг')
}

/* ── M: детерминизм ── */
{
  section('M — детерминизм')
  const s = baseScenario([
    { o: 100, h: 101, l: 90, c: 91 },
    { o: 90, h: 91, l: 89, c: 90 },
    { o: 95, h: 96, l: 94, c: 95 },
    { o: 96, h: 110, l: 95, c: 109 },
  ])
  const r1 = simulatePortfolio(dataset([s]), P())
  const r2 = simulatePortfolio(dataset([s]), P())
  ok(JSON.stringify(r1) === JSON.stringify(r2), 'два прогона байт-в-байт')
}

/* ── N: баланс ── */
{
  section('N — cash + позиции = капитал')
  const after: { o: number; h: number; l: number; c: number }[] = []
  for (let k = 0; k < 12; k++) after.push({ o: 100 - k * 3, h: 101 - k * 3, l: 98 - k * 3, c: 99 - k * 3 })
  const s = baseScenario(after)
  const r = simulatePortfolio(dataset([s]), P())
  const fin = r.equity[r.equity.length - 1].v
  const sum = (r.stats.cashNowRub ?? 0) + (r.stats.investedNowRub ?? 0)
  ok(Math.abs(sum - fin) < 1, `баланс сходится (${sum.toFixed(0)} vs ${fin})`)
}

/* ── P: санитайзер дивидендов ── */
{
  section('P — санитайзер дивидендов (сплит-номиналы Финама)')
  const splits: SplitRow[] = [{ execDate: '2024-02-19', factor: 100 }]
  // сырой номинал старой акции (Транснефть-2023)
  const raw = sanitizeDividend(16_665.2, 1265, 11.87, splits, '2023-07-19')
  ok(raw != null && Math.abs(raw.value - 166.652) < 0.01, `сырой номинал ÷100 → ${raw?.value}`)
  ok(raw?.adjusted === true, 'помечен как нормализованный')
  // уже-скорректированный ответ API: делить на фактор нельзя — верим доходности
  const adj = sanitizeDividend(166.652, 1265, 11.87, splits, '2023-07-19')
  ok(adj != null && Math.abs(adj.value - 1265 * 0.1187) < 0.01, `скорректированный API → по доходности ${adj?.value?.toFixed(2)}`)
  // мусор без доходности — отвергается
  const bad = sanitizeDividend(5_000, 100, null, [], '2023-01-01')
  ok(bad == null, 'мусор (50× цены, без доходности) отвергнут')
  // легальная высокая доходность — не трогаем (Газпром-2022)
  const gazp = sanitizeDividend(51.03, 163.89, 25.34, [], '2022-10-10')
  ok(gazp != null && Math.abs(gazp.value - 51.03) < 1e-6 && gazp.adjusted === false, 'легальные 31% доходности не тронуты')
  // заниженный номинал консолидации (ВТБ до 5000:1) — верим доходности
  const vtbr = sanitizeDividend(0.02, 130, 10, [], '2023-07-10')
  ok(vtbr != null && Math.abs(vtbr.value - 13) < 0.01, `консолидация ×5000 → по доходности ${vtbr?.value}`)
}

/* ── Q: журнал покупок (маркеры графика) ── */
{
  section('Q — журнал покупок: вход/доливка с ценой и датой')
  const s = baseScenario([
    { o: 100, h: 101, l: 90, c: 91 }, // вход на open 100 (бар 30)
    { o: 90, h: 91, l: 89, c: 90 }, // доливка на open 90 (бар 31)
    { o: 95, h: 96, l: 94, c: 95 },
  ])
  const r = simulatePortfolio(dataset([s]), P())
  const h = r.holdings[0]
  ok((h?.buys.length ?? 0) === 2, 'две записи в журнале покупок', JSON.stringify(h?.buys.length))
  const b0 = h?.buys[0]
  const b1 = h?.buys[1]
  ok(b0?.kind === 'entry' && b0.addNo === 0 && Math.abs(b0.price - 100) < 1e-6, 'первая запись — вход по 100')
  ok(b0?.t === s.bars[30].time, 'дата входа = бар исполнения')
  ok(b1?.kind === 'add' && b1.addNo === 1 && Math.abs(b1.price - 90) < 1e-6, 'вторая запись — доливка по 90')
  ok(b1?.t === s.bars[31].time, 'дата доливки = бар исполнения')
  if (h && b0 && b1) {
    const wAvg = (b0.price * b0.qty + b1.price * b1.qty) / (b0.qty + b1.qty)
    ok(Math.abs(wAvg - h.avgEntry) < 1e-3, 'взвешенная средняя журнала = avgEntry', `${wAvg.toFixed(4)} vs ${h.avgEntry}`)
    ok(b0.qty + b1.qty === h.qty, 'сумма qty журнала = qty позиции')
  }
  // закрытая сделка: журнал переносится в trade + дата выхода не раньше покупок
  const g = baseScenario([
    { o: 100, h: 101, l: 99, c: 101 },
    { o: 130, h: 131, l: 129, c: 130 }, // гэп через тейк
  ])
  const r2 = simulatePortfolio(dataset([g]), P())
  const t = r2.trades[0]
  ok((t?.buys.length ?? 0) === 1 && t?.buys[0]?.kind === 'entry', 'у закрытой сделки журнал с входом')
  ok((t?.exitTime ?? 0) >= (t?.buys[t.buys.length - 1]?.t ?? 0), 'выход не раньше последней покупки')
}

/* ── пресеты ── */
{
  section('Пресеты и дефолты')
  ok(JSON.stringify(INVEST_PRESETS[0]?.params) === JSON.stringify(DEFAULT_INVEST_PARAMS), 'пресет «База» = дефолт')
  ok(INVEST_PRESETS.length === 3 && new Set(INVEST_PRESETS.map((p) => p.id)).size === 3, 'три уникальных пресета')
}

/* ── живая часть ── */
{
  section('Живая сборка датасета (41 бумага, БД)')
  const t0 = Date.now()
  const ds = await buildInvestDataset(true)
  console.log(`  сборка ${((Date.now() - t0) / 1000).toFixed(1)} с`)
  ok(ds.symbols.length === 41, 'ровно 41 бумага', String(ds.symbols.length))
  let megaTotal = 0
  let barsOk = true
  for (const s of ds.symbols) {
    megaTotal += s.megaIdx.size
    if (s.bars.length < 60) barsOk = false
    for (let i = 1; i < s.bars.length; i++) {
      if (s.bars[i].time <= s.bars[i - 1].time) barsOk = false
    }
    for (const [idx] of s.megaIdx) if (idx < 0 || idx >= s.bars.length) barsOk = false
  }
  ok(barsOk, 'бары отсортированы/уникальны, MEGA-индексы в границах')
  ok(megaTotal > 200, `MEGA_UP в истории достаточно (${megaTotal})`)
  ok(ds.divsMatched >= 150, `дивидендов сопоставлено (${ds.divsMatched}/${ds.divsTotal})`)
  ok(ds.divsAdjusted > 0, `сплит-нормализация сработала (${ds.divsAdjusted})`, 'проверить сплиты TRNFP/GMKN')
  // все дивиденды в масштабе цен
  const bySym = new Map(ds.symbols.map((s) => [s.symbolId, s]))
  let divRatioOk = true
  let worst = 0
  for (const d of ds.divs) {
    const s = bySym.get(d.symbolId)
    const bar = s?.bars.find((b) => b.time === d.barTime)
    if (!bar) {
      divRatioOk = false
      continue
    }
    worst = Math.max(worst, d.value / bar.close)
    if (d.value / bar.close > 0.6) divRatioOk = false
  }
  ok(divRatioOk, `все дивиденды ≤60% цены отсечки (худший ${(worst * 100).toFixed(0)}%)`)

  console.log('\n=== Живая симуляция (дефолт) ===')
  const r = simulatePortfolio(ds, P())
  ok(r.equity.length > 1500, `точек equity (${r.equity.length})`)
  ok(Math.abs(r.equity[0].v - 1_000_000) < 0.01, 'первая точка = стартовый капитал', String(r.equity[0].v))
  const fin = r.equity[r.equity.length - 1].v
  ok(fin > 0 && Number.isFinite(fin), 'финальный капитал конечен', String(fin))
  const noNaN = JSON.stringify(r.stats).includes('NaN') === false
  ok(noNaN, 'в статистике нет NaN')
  ok(r.stats.basketReturnPct != null, 'бенчмарк корзины посчитан', String(r.stats.basketReturnPct))
  let tradesOk = true
  let sameDay = 0
  let buysOk = true
  for (const t of r.trades) {
    if (!(t.exitPrice > 0) || !(t.avgEntry > 0) || t.holdBars < 0 || t.tranches !== t.adds + 1) tradesOk = false
    if (t.holdBars === 0) sameDay++
    // журнал покупок сходится со сделкой (маркеры графика строятся из него)
    if ((t.buys?.length ?? 0) !== t.tranches) buysOk = false
    if (t.buys?.[0]?.kind !== 'entry' || t.buys[0].t !== t.entryTime) buysOk = false
    const qtySum = t.buys?.reduce((a, b) => a + b.qty, 0) ?? -1
    if (qtySum !== t.qty) buysOk = false
    const wAvg = t.buys?.reduce((a, b) => a + b.price * b.qty, 0) / (qtySum || 1) ?? -1
    if (Math.abs(wAvg - t.avgEntry) > 1e-3) buysOk = false
    const addNos = t.buys?.filter((b) => b.kind === 'add').map((b) => b.addNo) ?? []
    if (addNos.length !== t.adds || addNos.some((n, i) => n !== i + 1)) buysOk = false
  }
  ok(tradesOk, `${r.trades.length} закрытых сделок консистентны (тейк в день входа: ${sameDay})`)
  ok(buysOk, `журнал покупок сделок сходится (buys=tranches, qty, средняя, номера доливок)`)
  let holdBuysOk = true
  for (const h of r.holdings) {
    if ((h.buys?.length ?? 0) !== h.tranches) holdBuysOk = false
    if (h.buys?.[0]?.kind !== 'entry' || h.buys[0].t !== h.entryTime) holdBuysOk = false
    const qtySum = h.buys?.reduce((a, b) => a + b.qty, 0) ?? -1
    if (qtySum !== h.qty) holdBuysOk = false
  }
  ok(holdBuysOk, 'журнал покупок открытых позиций сходится')
  const holdOk = r.holdings.every(
    (h) => h.avgNow === (h.lastClose <= h.avgTriggerPrice && h.addsLeft > 0) || h.addsLeft === 0,
  )
  ok(holdOk, 'сигналы усреднения согласованы с позициями')
  const sigOk = r.avgSignals.every((sg) => {
    const h = r.holdings.find((x) => x.symbolId === sg.symbolId)
    return h != null && h.avgNow
  })
  ok(sigOk, '«где усреднить» ⊆ живые триггеры')
  const lastBarMega = ds.symbols.filter((s) => s.megaIdx.has(s.bars.length - 1)).map((s) => s.ticker)
  ok(
    r.entrySignals.every((sg) => lastBarMega.includes(sg.ticker)),
    `«где купить» из последнего бара (${lastBarMega.join(',') || 'пусто'})`,
  )
  const r2 = simulatePortfolio(ds, P())
  ok(JSON.stringify(r) === JSON.stringify(r2), 'живая симуляция детерминирована')

  console.log(
    `\nитог базы: ${r.stats.totalReturnPct.toFixed(1)}% (CAGR ${r.stats.cagrPct?.toFixed(1)}), maxDD ${r.stats.maxDrawdownPct.toFixed(1)}%, сделок ${r.stats.nTrades}, доливок ${r.stats.totalAdds}, дивы ${r.stats.totalDividends.toFixed(0)} ₽`,
  )
  console.log(`портфель сейчас: ${r.holdings.length} поз., «купить» ${r.entrySignals.length}, «усреднить» ${r.avgSignals.length}`)
}

console.log(`\n======== ИТОГ: ${pass} PASS / ${fail} FAIL / ${skip} SKIP ========`)
if (fail > 0) process.exit(1)
