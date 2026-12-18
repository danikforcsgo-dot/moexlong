// Партия Z: инвест-система усреднения (long-only, MOEX TQBR).
//
// Философия (запрос пользователя 2026-12-17): инвестирование подразумевает
// усреднение — падение цены ниже средней входа — это возможность ДОЛИТЬСЯ,
// а не повод выходить по стоп-лоссу. Стоп-лосса в системе НЕТ. Сигналы нужны
// двух видов: «где купить» (свежий MEGA_UP) и «где усреднить» (позиция ниже
// средней входа на порог усреднения).
//
// Протокол честности (никакого взгляда в будущее):
//   • сигнал на вход — подтверждённый MEGA_UP на закрытии бара t; исполнение
//     — по OPEN бара t+1 (рыночная заявка на открытии);
//   • сигнал на доливку — закрытие бара t ≤ средняя×(1 − avgStepPct); доливка
//     — по OPEN бара t+1, средняя пересчитывается, тейк следует за средней;
//   • тейк-профит — ЛИМИТНАЯ заявка на уровне средняя×(1 + tpPct): гэп вверх
//     через уровень → исполнение по open (что было на бирже), касание high →
//     исполнение по цене тейка; заявка стоит с момента покупки;
//   • тайм-стоп (опция) — выход по open после N баров удержания;
//   • дивиденды — за позицию, удержанную НА ЗАКРЫТИИ бара отсечки (lastBuyDate
//     = последний день покупки с дивидендом); продажа внутри дня отсечки
//     дивиденд не даёт;
//   • только подтверждённые дневные бары (splitConfirmedBars), только long,
//     без плеча (наличные не могут уйти в минус), комиссия с обеих сторон.
//
// Файл ЧИСТЫЙ: ни БД, ни провайдеров, ни ML — только математика по готовому
// датасету (history.ts) и параметры. Это делает симуляцию полностью
// детерминированной и тестируемой юнит-кейсами.

import type { Bar } from '@/lib/types'

// ---------------------------------------------------------------------------
// Типы
// ---------------------------------------------------------------------------

/** Одна бумага вселенной: подтверждённые 1D бары + индексы баров MEGA_UP. */
export interface InvestSeries {
  symbolId: string
  ticker: string
  name: string
  /** подтверждённые дневные бары, по возрастанию времени */
  bars: Bar[]
  /** индекс бара (в bars) → score события MEGA_UP движка на этом баре */
  megaIdx: Map<number, number>
}

/** Дивиденд, привязанный к бару отсечки (lastBuyDate совпал с торг. днём). */
export interface InvestDiv {
  symbolId: string
  /** unix ms бара-отсечки (совпадает с bar.time этой бумаги) */
  barTime: number
  /** ₽ за акцию */
  value: number
  /** ISO-дата последнего дня покупки с дивидендом (MSK) */
  lastBuyDate: string
}

export interface InvestDataset {
  symbols: InvestSeries[] // замороженная вселенная, отсортирована по ticker
  divs: InvestDiv[]
  paramsHash: string
  builtAt: number
  fromMs: number
  toMs: number
  /** сколько дивидендов провайдер дал вообще / легли на бар истории /
   *  нормализованы сплит-фактором / отвергнуты как несовместимые с ценой */
  divsTotal: number
  divsMatched: number
  divsAdjusted: number
  divsDropped: number
}

export interface InvestParams {
  capital: number // стартовый капитал, ₽
  tranchePct: number // % от текущего капитала на каждую покупку (вход/доливка)
  maxPositions: number // максимум бумаг одновременно
  maxWeightPct: number // максимум веса одной бумаги, % капитала
  avgStepPct: number // шаг усреднения: падение закрытия от средней входа, %
  maxAdds: number // максимум доливок на позицию (0 = не усреднять)
  tpPct: number // тейк-профит от средней входа, %
  timeStopBars: number // вертикаль: выход после N баров удержания (0 = выкл.)
  commBps: number // комиссия, базисных пунктов, с КАЖДОЙ стороны
  divTaxPct: number // НДФЛ на дивиденды, % (13 — стандартная ставка РФ)
  includeDividends: boolean // учитывать дивиденды в кэше
  filterBasket: boolean // новые входы только при корзина > SMA50
  filterSymbol: boolean // новые входы только при бумага > SMA20
}

export const DEFAULT_INVEST_PARAMS: InvestParams = {
  capital: 1_000_000,
  tranchePct: 5,
  maxPositions: 8,
  maxWeightPct: 15,
  avgStepPct: 8,
  maxAdds: 3,
  tpPct: 15,
  timeStopBars: 0,
  commBps: 5,
  divTaxPct: 13,
  includeDividends: true,
  filterBasket: false,
  filterSymbol: false,
}

/** Одна фактическая покупка системы (вход или доливка) — для маркеров на
 *  графике: «где мы покупали» видно прямо на свечах выбранной бумаги. */
export interface InvestBuy {
  /** ms бара исполнения (покупка по open этого дня) */
  t: number
  price: number // цена покупки (open бара)
  qty: number // куплено штук за этот трaнш
  kind: 'entry' | 'add' // вход или доливка
  addNo: number // номер доливки (1..maxAdds), 0 у входа
}

export interface InvestTrade {
  symbolId: string
  ticker: string
  name: string
  entryTime: number // ms бара первой покупки
  exitTime: number // ms бара выхода
  tranches: number // всего покупок (1 + доливки)
  adds: number
  firstEntry: number
  avgEntry: number
  qty: number
  exitPrice: number
  exitReason: 'tp' | 'time'
  pnl: number // чистыми: выход − комиссии + дивиденды − вложено
  pnlPct: number // % от суммарного вложенного ноушнала
  dividends: number
  commissions: number
  holdBars: number
  /** насколько средняя входа ниже первой покупки, % (0 без доливок) */
  avgImprovePct: number
  /** все фактические покупки сделки (вход + доливки) — хронологически */
  buys: InvestBuy[]
}

/** Позиция на конец истории (не закрыта — «портфель сейчас»). */
export interface InvestHolding {
  symbolId: string
  ticker: string
  name: string
  entryTime: number
  tranches: number
  adds: number
  addsLeft: number
  firstEntry: number
  avgEntry: number
  avgImprovePct: number
  qty: number
  lastClose: number
  lastBarTime: number
  unrealizedPct: number // (lastClose−avgEntry)/avgEntry ×100
  weightPct: number // вес в капитале на конец истории
  dividends: number
  holdBars: number
  /** цена, ниже которой закрытие даёт сигнал усреднения */
  avgTriggerPrice: number
  /** lastClose ≤ avgTriggerPrice — усреднять можно прямо сейчас */
  avgNow: boolean
  tpPrice: number
  /** все фактические покупки открытой позиции — для маркеров графика */
  buys: InvestBuy[]
}

/** «Где купить» — свежий MEGA_UP на последнем подтверждённом баре. */
export interface EntrySignalNow {
  symbolId: string
  ticker: string
  name: string
  price: number // закрытие сигнального бара
  signalTime: number
  score: number
  basketOk: boolean // прошла бы фильтрация корзины на этом баре
  symOk: boolean // прошла бы фильтрация SMA20 на этом баре
  held: boolean // уже в портфеле системы
  /** P(win) тройного барьера ML (аннотация роутом; null = модели нет) */
  probWin: number | null
}

/** «Где усреднить» — позиция системы ниже средней входа на порог усреднения. */
export interface AvgSignalNow {
  symbolId: string
  ticker: string
  name: string
  avgEntry: number
  lastClose: number
  dropPct: number // (lastClose−avgEntry)/avgEntry ×100 (≤ порога усреднения)
  addsLeft: number
  weightPct: number
  /** рекомендуемая следующая доливка, ₽ (tranchePct% текущего капитала) */
  nextTrancheRub: number
}

export interface EquityPoint {
  t: number
  v: number // капитал портфеля (кэш + позиции по закрытию)
  b: number | null // равновзвешенная корзина вселенной (бенчмарк)
}
export interface DrawdownPoint {
  t: number
  d: number // % от исторического максимума (≤ 0)
}
export interface MonthlyCell {
  y: number
  m: number // 0..11
  r: number | null
}

export interface InvestStats {
  totalReturnPct: number
  years: number
  cagrPct: number | null
  maxDrawdownPct: number
  sharpe: number | null
  sortino: number | null
  nTrades: number
  nWins: number
  winRatePct: number
  profitFactor: number | null
  avgHoldBars: number | null
  avgTranches: number | null
  totalAdds: number
  avgImprovePct: number | null
  totalDividends: number
  totalCommissions: number
  avgExposurePct: number | null
  basketReturnPct: number | null
  nHoldings: number
  investedNowRub: number
  cashNowRub: number
}

export interface LastCloseRow {
  symbolId: string
  ticker: string
  name: string
  close: number
  dateMs: number
}

export interface InvestResult {
  params: InvestParams
  meta: { fromMs: number; toMs: number; tradingDays: number; symbols: number; divsMatched: number; divsTotal: number; divsAdjusted: number; divsDropped: number }
  stats: InvestStats
  equity: EquityPoint[]
  drawdown: DrawdownPoint[]
  monthly: MonthlyCell[]
  trades: InvestTrade[] // хронологически
  holdings: InvestHolding[]
  entrySignals: EntrySignalNow[]
  avgSignals: AvgSignalNow[]
  lastCloses: LastCloseRow[]
}

export interface InvestPreset {
  id: string
  label: string
  hint: string
  params: InvestParams
}

/** Пресеты (бэктест 2018-02→2026-12, 41 бумага, комиссия 5 bp, НДФЛ 13%):
 *  База +42% (CAGR 3.8) при maxDD −54.5%; с фильтрами +51% при −39.7%;
 *  долгий горизонт +57% при −46.4%. Равновзвешенная корзина: +9.6%. */
export const INVEST_PRESETS: InvestPreset[] = [
  {
    id: 'base',
    label: 'База',
    hint: 'Шаг усреднения 8%, до 3 доливок, тейк +15% от средней. Без фильтров.',
    params: { ...DEFAULT_INVEST_PARAMS },
  },
  {
    id: 'filtered',
    label: 'С фильтрами',
    hint: 'То же + новые входы только при корзине вселенной выше SMA50 и бумаге выше SMA20 — меньше просадка',
    params: { ...DEFAULT_INVEST_PARAMS, filterBasket: true, filterSymbol: true },
  },
  {
    id: 'long',
    label: 'Долгий горизонт',
    hint: 'Шаг 12%, до 5 доливок, тейк +30%, фильтр корзины — меньше шума, дольше удержание',
    params: { ...DEFAULT_INVEST_PARAMS, avgStepPct: 12, maxAdds: 5, tpPct: 30, filterBasket: true },
  },
]

// ---------------------------------------------------------------------------
// Вспомогательная математика
// ---------------------------------------------------------------------------

function sma(values: number[], len: number, i: number): number | null {
  if (i + 1 < len) return null
  let s = 0
  for (let j = i + 1 - len; j <= i; j++) s += values[j]
  return s / len
}

/** Равновзвешенная корзина вселенной: индекс = 1000 на первом дне с ≥3
 *  бумагами, дальше × (1 + средняя доходность торговавших в этот день).
 *  null — день ещё без достаточного покрытия (разгон истории). */
export function buildBasketIndex(symbols: InvestSeries[], dayList: number[]): (number | null)[] {
  const lastClose = new Map<string, number>()
  const out: (number | null)[] = new Array(dayList.length).fill(null)
  let idx = 1000
  let started = false
  for (let i = 0; i < dayList.length; i++) {
    const t = dayList[i]
    let sum = 0
    let n = 0
    for (const s of symbols) {
      // бары отсортированы — бинарный поиск дня в серии бумаги
      const arr = s.bars
      let lo = 0
      let hi = arr.length - 1
      let found = -1
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (arr[mid].time === t) {
          found = mid
          break
        }
        if (arr[mid].time < t) lo = mid + 1
        else hi = mid - 1
      }
      if (found >= 0) {
        const prev = lastClose.get(s.symbolId)
        if (prev != null && prev > 0) {
          sum += arr[found].close / prev - 1
          n++
        }
        lastClose.set(s.symbolId, arr[found].close)
      }
    }
    if (n >= 3) {
      if (!started) {
        idx = 1000
        started = true
      } else {
        idx *= 1 + sum / n
      }
      out[i] = idx
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Симуляция
// ---------------------------------------------------------------------------

interface PosMutable {
  symbolId: string
  qty: number
  avgEntry: number
  firstEntry: number
  firstEntryTime: number
  bars: number
  adds: number
  invested: number // Σ ноушнал покупок (без комиссии)
  dividends: number
  commissions: number
  tpPrice: number
  /** журнал фактических покупок (вход + доливки) — переносится в сделку/позицию */
  buys: InvestBuy[]
}

export const EXIT_REASON_LABEL: Record<InvestTrade['exitReason'], string> = {
  tp: 'тейк',
  time: 'время',
}

export function simulatePortfolio(dataset: InvestDataset, params: InvestParams): InvestResult {
  const symbols = dataset.symbols
  const divsBySymbol = new Map<string, Map<number, number>>()
  for (const d of dataset.divs) {
    let m = divsBySymbol.get(d.symbolId)
    if (!m) {
      m = new Map()
      divsBySymbol.set(d.symbolId, m)
    }
    m.set(d.barTime, d.value)
  }

  // ---- глобальная временная ось: уникальные дни всех бумаг ----
  const daySet = new Set<number>()
  for (const s of symbols) for (const b of s.bars) daySet.add(b.time)
  const dayList = [...daySet].sort((a, b) => a - b)

  // ---- предрасчёты по бумагам: закрытия, SMA20, поиск бара дня ----
  interface Prepared {
    s: InvestSeries
    closes: number[]
    sma20: (number | null)[]
    barAt: Map<number, { bar: Bar; idx: number }>
    lastMark: number // последнее известное закрытие (марк-ту-марк)
  }
  const prepared: Prepared[] = symbols.map((s) => {
    const closes = s.bars.map((b) => b.close)
    const sma20: (number | null)[] = closes.map((_, i) => sma(closes, 20, i))
    const barAt = new Map<number, { bar: Bar; idx: number }>()
    s.bars.forEach((bar, idx) => barAt.set(bar.time, { bar, idx }))
    return { s, closes, sma20, barAt, lastMark: closes.length ? closes[closes.length - 1] : 0 }
  })
  const bySymbol = new Map<string, Prepared>()
  for (const p of prepared) bySymbol.set(p.s.symbolId, p)

  // ---- корзина + SMA50 корзины (фильтр входов) ----
  const basketIdx = buildBasketIndex(symbols, dayList)
  const basketVals: number[] = []
  const basketSma50: (number | null)[] = new Array(dayList.length).fill(null)
  for (let i = 0; i < dayList.length; i++) {
    const v = basketIdx[i]
    if (v != null) {
      basketVals.push(v)
      const k = basketVals.length - 1
      basketSma50[i] = sma(basketVals, 50, k)
    }
  }

  // ---- состояние портфеля ----
  const commRate = params.commBps / 10_000
  const positions = new Map<string, PosMutable>()
  const trades: InvestTrade[] = []
  let cash = params.capital
  // заявки, назначенные по закрытию дня (вход/доливка/тайм-стоп):
  const pendingBuy = new Map<string, 'entry' | 'avg'>()
  const pendingSellTime = new Set<string>()
  const equity: EquityPoint[] = []
  const drawdown: DrawdownPoint[] = []
  let peak = params.capital
  const dailyReturns: number[] = []
  const exposure: number[] = []
  let totalDividends = 0
  let totalCommissions = 0
  let prevEquity = params.capital

  const closeTrade = (
    p: PosMutable,
    ticker: string,
    name: string,
    exitTime: number,
    exitPrice: number,
    reason: InvestTrade['exitReason'],
  ) => {
    const exitNotional = p.qty * exitPrice
    const exitComm = exitNotional * commRate
    cash += exitNotional - exitComm
    totalCommissions += exitComm
    // PnL сделки = выход − комиссия выхода + дивиденды − вложенное − комиссии
    // входа/доливок; прежняя формула не вычитала p.commissions (вход), и
    // убыточные сделки после комиссий попадали в wins/PF/CSV как прибыльные
    const pnl = exitNotional - exitComm + p.dividends - p.invested - p.commissions
    const costBasis = p.invested + p.commissions
    const avgImprovePct = p.adds > 0 ? ((p.firstEntry - p.avgEntry) / p.firstEntry) * 100 : 0
    trades.push({
      symbolId: p.symbolId,
      ticker,
      name,
      entryTime: p.firstEntryTime,
      exitTime,
      tranches: 1 + p.adds,
      adds: p.adds,
      firstEntry: round2(p.firstEntry),
      avgEntry: round4(p.avgEntry),
      qty: p.qty,
      exitPrice: round4(exitPrice),
      exitReason: reason,
      pnl: round2(pnl),
      pnlPct: round2(costBasis > 0 ? (pnl / costBasis) * 100 : 0),
      dividends: round2(p.dividends),
      commissions: round2(p.commissions + exitComm),
      holdBars: p.bars,
      avgImprovePct: round2(avgImprovePct),
      buys: p.buys,
    })
    positions.delete(p.symbolId)
  }

  for (let i = 0; i < dayList.length; i++) {
    const day = dayList[i]

    // =========== ФАЗА 1: торговый день — исполнение заявок ===========
    // 1а. тайм-стопы: полный выход по open
    for (const sid of [...pendingSellTime]) {
      const p = positions.get(sid)
      const pr = bySymbol.get(sid)
      if (!p || !pr) {
        pendingSellTime.delete(sid)
        continue
      }
      const hit = pr.barAt.get(day)
      if (!hit) continue // бумага не торгует — заявка стоит дальше
      pendingSellTime.delete(sid)
      closeTrade(p, pr.s.ticker, pr.s.name, day, hit.bar.open, 'time')
    }
    // 1б. тейк по гэпу: open ≥ тейк → выход по open (лимит бы исполнился раньше)
    for (const p of [...positions.values()]) {
      const pr = bySymbol.get(p.symbolId)
      if (!pr) continue
      const hit = pr.barAt.get(day)
      if (!hit) continue
      if (hit.bar.open >= p.tpPrice) {
        closeTrade(p, pr.s.ticker, pr.s.name, day, hit.bar.open, 'tp')
      }
    }
    // 1в. покупки (входы и доливки) по open
    if (pendingBuy.size > 0) {
      const equityOpen =
        cash +
        [...positions.values()].reduce((acc, p) => {
          const pr = bySymbol.get(p.symbolId)!
          const hit = pr.barAt.get(day)
          return acc + p.qty * (hit ? hit.bar.open : pr.lastMark)
        }, 0)
      const orderSids = [...pendingBuy.keys()].sort()
      for (const sid of orderSids) {
        const kind = pendingBuy.get(sid)!
        const pr = bySymbol.get(sid)
        if (!pr) {
          pendingBuy.delete(sid)
          continue
        }
        const hit = pr.barAt.get(day)
        if (!hit) continue // не торгует сегодня — заявка стоит дальше
        const held = positions.get(sid)
        if (kind === 'avg' && !held) {
          pendingBuy.delete(sid) // позиция закрылась по тейку — доливать нечего
          continue
        }
        if (kind === 'entry' && held) {
          pendingBuy.delete(sid)
          continue
        }
        if (kind === 'entry' && positions.size >= params.maxPositions) {
          pendingBuy.delete(sid) // нет слота — в этот день не вошли
          continue
        }
        const price = hit.bar.open
        if (!(price > 0)) {
          pendingBuy.delete(sid)
          continue
        }
        const rub = (equityOpen * params.tranchePct) / 100
        let qty = Math.floor(rub / price)
        if (qty < 1) {
          pendingBuy.delete(sid)
          continue
        }
        // без плеча: не больше наличных
        const affordable = Math.floor(cash / (price * (1 + commRate)))
        if (affordable < 1) {
          pendingBuy.delete(sid)
          continue
        }
        if (qty > affordable) qty = affordable
        let notional = qty * price
        // лимит веса одной бумаги
        const existingQty = held ? held.qty : 0
        if ((existingQty + qty) * price > (equityOpen * params.maxWeightPct) / 100) {
          if (kind === 'avg') {
            pendingBuy.delete(sid) // вес упёрся в потолок — доливку не даём
            continue
          }
          // для входа попробуем ужаться до остатка лимита веса
          const headroom = (equityOpen * params.maxWeightPct) / 100 / price - existingQty
          qty = Math.floor(headroom)
          if (qty < 1) {
            pendingBuy.delete(sid)
            continue
          }
          notional = qty * price
        }
        const comm = notional * commRate
        if (cash < notional + comm) {
          pendingBuy.delete(sid)
          continue
        }
        // исполнение
        cash -= notional + comm
        totalCommissions += comm
        if (held) {
          held.avgEntry = (held.avgEntry * held.qty + price * qty) / (held.qty + qty)
          held.qty += qty
          held.adds += 1
          held.invested += notional
          held.commissions += comm
          held.tpPrice = held.avgEntry * (1 + params.tpPct / 100)
          // журнал покупок: доливка с ценой/датой — рисуется на графике бумаги
          held.buys.push({ t: day, price: round4(price), qty, kind: 'add', addNo: held.adds })
        } else {
          positions.set(sid, {
            symbolId: sid,
            qty,
            avgEntry: price,
            firstEntry: price,
            firstEntryTime: day,
            bars: 0,
            adds: 0,
            invested: notional,
            dividends: 0,
            commissions: comm,
            tpPrice: price * (1 + params.tpPct / 100),
            buys: [{ t: day, price: round4(price), qty, kind: 'entry', addNo: 0 }],
          })
        }
        pendingBuy.delete(sid)
      }
    }
    // 1г. тейк интрадей: high ≥ лимит (после покупок — тейк следует за новой средней)
    for (const p of [...positions.values()]) {
      const pr = bySymbol.get(p.symbolId)
      if (!pr) continue
      const hit = pr.barAt.get(day)
      if (!hit) continue
      if (hit.bar.high >= p.tpPrice) {
        closeTrade(p, pr.s.ticker, pr.s.name, day, p.tpPrice, 'tp')
      }
    }

    // =========== ФАЗА 2: закрытие дня — события и триггеры ===========
    for (const p of positions.values()) {
      const pr = bySymbol.get(p.symbolId)
      if (!pr) continue
      const hit = pr.barAt.get(day)
      if (!hit) continue
      // дивиденд: удержана на закрытии бара отсечки; НДФЛ удерживаем сразу
      if (params.includeDividends) {
        const divMap = divsBySymbol.get(p.symbolId)
        const dv = divMap ? divMap.get(day) : undefined
        if (dv != null && dv > 0) {
          const amount = p.qty * dv * (1 - params.divTaxPct / 100)
          cash += amount
          p.dividends += amount
          totalDividends += amount
        }
      }
      // усреднение: закрытие ниже средней на порог — назначить доливку
      if (params.maxAdds > 0 && p.adds < params.maxAdds) {
        if (hit.bar.close <= p.avgEntry * (1 - params.avgStepPct / 100)) {
          if (!pendingBuy.has(p.symbolId)) pendingBuy.set(p.symbolId, 'avg')
        }
      }
      // тайм-стоп
      if (params.timeStopBars > 0 && p.bars >= params.timeStopBars) {
        pendingSellTime.add(p.symbolId)
      }
    }
    // новые входы: MEGA_UP на сегодняшнем баре
    const basketNow = basketIdx[i]
    const basketSmaNow = basketSma50[i]
    for (const pr of prepared) {
      const hit = pr.barAt.get(day)
      if (!hit) continue
      if (!pr.s.megaIdx.has(hit.idx)) continue
      if (positions.has(pr.s.symbolId)) continue
      if (pendingBuy.has(pr.s.symbolId)) continue
      const basketOk = !params.filterBasket || (basketNow != null && basketSmaNow != null && basketNow > basketSmaNow)
      const symOk = !params.filterSymbol || (pr.sma20[hit.idx] != null && hit.bar.close > (pr.sma20[hit.idx] as number))
      if (!basketOk || !symOk) continue
      pendingBuy.set(pr.s.symbolId, 'entry')
    }

    // =========== ФАЗА 3: марк-ту-марк на закрытии ===========
    let investedNotional = 0
    for (const p of positions.values()) {
      const pr = bySymbol.get(p.symbolId)!
      const hit = pr.barAt.get(day)
      if (hit) {
        pr.lastMark = hit.bar.close
        p.bars += 1
      }
      investedNotional += p.qty * pr.lastMark
    }
    const eqNow = cash + investedNotional
    equity.push({ t: day, v: round2(eqNow), b: basketNow != null ? round2(basketNow) : null })
    peak = Math.max(peak, eqNow)
    drawdown.push({ t: day, d: round2(eqNow > 0 ? (eqNow / peak - 1) * 100 : 0) })
    if (eqNow > 0 && prevEquity > 0) dailyReturns.push(eqNow / prevEquity - 1)
    prevEquity = eqNow
    exposure.push(eqNow > 0 ? (investedNotional / eqNow) * 100 : 0)
  }

  // ---- помесячная компоновка ----
  const monthly: MonthlyCell[] = []
  {
    let curKey = ''
    let curLast = params.capital
    let prevLast = params.capital
    for (let i = 0; i < equity.length; i++) {
      // bar.time = 00:00 МСК = 21:00 UTC предыдущего дня: сдвиг +3ч даёт
      // календарный месяц МСК (иначе 1-е число месяца уезжало в предыдущий)
      const d = new Date(equity[i].t + 3 * 3600 * 1000)
      const key = `${d.getUTCFullYear()}-${d.getUTCMonth()}`
      if (key !== curKey) {
        if (curKey) monthly.push(parseCell(curKey, curLast, prevLast))
        curKey = key
        prevLast = curLast
      }
      curLast = equity[i].v
    }
    if (curKey) monthly.push(parseCell(curKey, curLast, prevLast))
  }

  // ---- статистика ----
  const finalEquity = equity.length ? equity[equity.length - 1].v : params.capital
  const totalReturnPct = ((finalEquity - params.capital) / params.capital) * 100
  const years = dayList.length / 252
  const cagrPct = years > 0 && finalEquity > 0 ? (Math.pow(finalEquity / params.capital, 1 / years) - 1) * 100 : null
  let maxDrawdownPct = 0
  for (const d of drawdown) maxDrawdownPct = Math.min(maxDrawdownPct, d.d)
  const sharpe = meanStd(dailyReturns)
  // Sortino: downside deviation = sqrt(mean(min(r,0)²)) по ВСЕМ дням (нулевые
  // и положительные дни входят нулями), а не среднее только по отрицательным —
  // прежняя формула выбрасывала «хорошие» дни из знаменателя и завышала Sortino
  const downsideSq = dailyReturns.reduce((s, r) => s + (r < 0 ? r * r : 0), 0)
  const downsideDev = dailyReturns.length > 1 ? Math.sqrt(downsideSq / dailyReturns.length) : 0
  const sortino =
    dailyReturns.length > 1 && downsideDev > 0 ? (avg(dailyReturns) / downsideDev) * Math.sqrt(252) : null
  const wins = trades.filter((t) => t.pnl > 0)
  const losses = trades.filter((t) => t.pnl <= 0)
  const grossWin = wins.reduce((a, t) => a + t.pnl, 0)
  const grossLoss = Math.abs(losses.reduce((a, t) => a + t.pnl, 0))
  const withAdds = trades.filter((t) => t.adds > 0)
  // бенчмарк корзины: от первого дня с покрытием (не от первого дня истории,
  // когда корзина ещё не собрана — иначе сравнение с нулём)
  const firstBasketPt = equity.find((p) => p.b != null)
  const lastBasketPt = equity.length ? equity[equity.length - 1] : null
  const basketReturnPct =
    firstBasketPt && lastBasketPt && lastBasketPt.b != null
      ? ((lastBasketPt.b as number) / (firstBasketPt.b as number) - 1) * 100
      : null

  // ---- «портфель сейчас»: позиции, сигналы ----
  const holdings: InvestHolding[] = []
  for (const p of [...positions.values()].sort((a, b) => a.symbolId.localeCompare(b.symbolId))) {
    const pr = bySymbol.get(p.symbolId)!
    const lastBar = pr.s.bars[pr.s.bars.length - 1]
    const avgTrigger = p.avgEntry * (1 - params.avgStepPct / 100)
    const weightPct = finalEquity > 0 ? ((p.qty * pr.lastMark) / finalEquity) * 100 : 0
    holdings.push({
      symbolId: p.symbolId,
      ticker: pr.s.ticker,
      name: pr.s.name,
      entryTime: p.firstEntryTime,
      tranches: 1 + p.adds,
      adds: p.adds,
      addsLeft: Math.max(0, params.maxAdds - p.adds),
      firstEntry: round2(p.firstEntry),
      avgEntry: round4(p.avgEntry),
      avgImprovePct: round2(p.adds > 0 ? ((p.firstEntry - p.avgEntry) / p.firstEntry) * 100 : 0),
      qty: p.qty,
      lastClose: round4(pr.lastMark),
      lastBarTime: lastBar ? lastBar.time : dataset.toMs,
      unrealizedPct: round2(p.avgEntry > 0 ? (pr.lastMark / p.avgEntry - 1) * 100 : 0),
      weightPct: round2(weightPct),
      dividends: round2(p.dividends),
      holdBars: p.bars,
      avgTriggerPrice: round4(avgTrigger),
      avgNow: pr.lastMark <= avgTrigger && params.maxAdds > 0 && p.adds < params.maxAdds,
      tpPrice: round4(p.tpPrice),
      buys: p.buys,
    })
  }
  const investedNowRub = round2(holdings.reduce((a, h) => a + h.qty * h.lastClose, 0))

  // «где купить»: MEGA_UP на последнем подтверждённом баре каждой бумаги
  const entrySignals: EntrySignalNow[] = []
  const lastI = dayList.length - 1
  const lastBasket = lastI >= 0 ? basketIdx[lastI] : null
  const lastBasketSma = lastI >= 0 ? basketSma50[lastI] : null
  for (const pr of prepared) {
    if (!pr.s.bars.length) continue
    const lastIdx = pr.s.bars.length - 1
    if (!pr.s.megaIdx.has(lastIdx)) continue
    const bar = pr.s.bars[lastIdx]
    const basketOk =
      !params.filterBasket || (lastBasket != null && lastBasketSma != null && lastBasket > lastBasketSma)
    const symOk = !params.filterSymbol || (pr.sma20[lastIdx] != null && bar.close > (pr.sma20[lastIdx] as number))
    entrySignals.push({
      symbolId: pr.s.symbolId,
      ticker: pr.s.ticker,
      name: pr.s.name,
      price: round4(bar.close),
      signalTime: bar.time,
      score: pr.s.megaIdx.get(lastIdx) ?? 0,
      basketOk,
      symOk,
      held: positions.has(pr.s.symbolId),
      probWin: null, // аннотирует роут из ML-модели
    })
  }

  // «где усреднить»: позиции ниже порога усреднения прямо сейчас
  const avgSignals: AvgSignalNow[] = holdings
    .filter((h) => h.avgNow)
    .map((h) => ({
      symbolId: h.symbolId,
      ticker: h.ticker,
      name: h.name,
      avgEntry: h.avgEntry,
      lastClose: h.lastClose,
      dropPct: h.unrealizedPct,
      addsLeft: h.addsLeft,
      weightPct: h.weightPct,
      nextTrancheRub: round2((finalEquity * params.tranchePct) / 100),
    }))

  const lastCloses: LastCloseRow[] = prepared
    .filter((p) => p.s.bars.length > 0)
    .map((p) => ({
      symbolId: p.s.symbolId,
      ticker: p.s.ticker,
      name: p.s.name,
      close: round4(p.s.bars[p.s.bars.length - 1].close),
      dateMs: p.s.bars[p.s.bars.length - 1].time,
    }))

  const stats: InvestStats = {
    totalReturnPct: round2(totalReturnPct),
    years: round2(years),
    cagrPct: cagrPct != null ? round2(cagrPct) : null,
    maxDrawdownPct: round2(maxDrawdownPct),
    sharpe: sharpe != null ? round2(sharpe) : null,
    sortino: sortino != null ? round2(sortino) : null,
    nTrades: trades.length,
    nWins: wins.length,
    winRatePct: trades.length ? round2((wins.length / trades.length) * 100) : 0,
    profitFactor: grossLoss > 0 ? round2(grossWin / grossLoss) : grossWin > 0 ? null : 0,
    avgHoldBars: trades.length ? round2(avg(trades.map((t) => t.holdBars))) : null,
    avgTranches: trades.length ? round2(avg(trades.map((t) => t.tranches))) : null,
    totalAdds: trades.reduce((a, t) => a + t.adds, 0) + holdings.reduce((a, h) => a + h.adds, 0),
    avgImprovePct: withAdds.length ? round2(avg(withAdds.map((t) => t.avgImprovePct))) : null,
    totalDividends: round2(totalDividends),
    totalCommissions: round2(totalCommissions),
    avgExposurePct: exposure.length ? round2(avg(exposure)) : null,
    basketReturnPct: basketReturnPct != null ? round2(basketReturnPct) : null,
    nHoldings: holdings.length,
    investedNowRub,
    cashNowRub: round2(cash),
  }

  return {
    params,
    meta: {
      fromMs: dataset.fromMs,
      toMs: dataset.toMs,
      tradingDays: dayList.length,
      symbols: symbols.length,
      divsMatched: dataset.divsMatched,
      divsTotal: dataset.divsTotal,
      divsAdjusted: dataset.divsAdjusted,
      divsDropped: dataset.divsDropped,
    },
    stats,
    equity,
    drawdown,
    monthly,
    trades,
    holdings,
    entrySignals,
    avgSignals,
    lastCloses,
  }
}

// ---------------------------------------------------------------------------
// Мелочи
// ---------------------------------------------------------------------------

function round2(v: number): number {
  return Math.round(v * 100) / 100
}
function round4(v: number): number {
  return Math.round(v * 10000) / 10000
}
function avg(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0
}
function meanStd(xs: number[]): number | null {
  if (xs.length < 2) return null
  const m = avg(xs)
  const varr = xs.reduce((a, x) => a + (x - m) * (x - m), 0) / (xs.length - 1)
  const s = Math.sqrt(varr)
  return s > 0 ? (m / s) * Math.sqrt(252) : null
}
function parseCell(key: string, last: number, prev: number): MonthlyCell {
  const [ys, ms] = key.split('-')
  return { y: Number(ys), m: Number(ms), r: prev > 0 ? round2((last / prev - 1) * 100) : null }
}

/** MSK-ISO дата unix ms (для дивидендных сопоставлений/UI). */
export function isoOfMs(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Moscow',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms))
}
