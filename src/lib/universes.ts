import { SymbolInfo } from './types'

export interface UniverseDef {
  id: 'moex'
  label: string
  intervals: string[]
  defaultInterval: string
}

// Russian market only: MOEX equities board (TQBR), real data via the
// Finam Trade API (primary) with the T-Bank Invest API as the reserve feed.
// Crypto and US stock universes were removed by user request; the MOEX ISS
// provider was removed 2026-12-13 by the same directive.
export const UNIVERSES: UniverseDef[] = [
  {
    id: 'moex',
    label: 'MOEX · акции (Финам, реальные)',
    intervals: ['1D', '1h', '10m'],
    defaultInterval: '1D',
  },
]

interface MoexDef {
  ticker: string
  name: string
  base: number // approximate price level, RUB (offline synthetic fallback only)
  volBase: number // average daily volume, shares
  step?: number // MOEX price step (display/level rounding); 0.01 for the vast board
}

// Moscow Exchange TQBR shares (real data via Finam Trade API / T-Bank API).
// !!! LIST IS FROZEN BY USER REQUEST (2026-12-09) !!!
// The universe is exactly the two original names + the 39 tickers pasted by
// the user (41 total). NEVER add new tickers here, never run seed scripts to
// extend it, and never "improve liquidity" by appending names — this is a
// standing user constraint that overrides any future improvement plan.
// (A previous attempt added 15 extra names; user ordered full removal.)
// Names in Russian — they double as search hints in the symbol picker.
// Low-priced names (HYDR 0.48 ₽, SGZH 0.67 ₽, IRAO 2.32 ₽) carry their real
// MOEX price step 0.0001 — with the default 0.01 the engine's level rounding
// would collapse their S/R zones to 2-3 kopeck buckets.
const MOEX: MoexDef[] = [
  { ticker: 'SBER', name: 'Сбербанк', base: 312, volBase: 7_400_000 },
  { ticker: 'GAZP', name: 'Газпром', base: 135, volBase: 12_000_000 },
  { ticker: 'AFLT', name: 'Аэрофлот', base: 33, volBase: 15_000_000 },
  { ticker: 'AFKS', name: 'АФК Система', base: 7.54, volBase: 30_000_000 },
  { ticker: 'ALRS', name: 'АЛРОСА', base: 20.95, volBase: 2_500_000 },
  { ticker: 'BELU', name: 'Novabev Group', base: 265.4, volBase: 200_000 },
  { ticker: 'CHMF', name: 'Северсталь', base: 584.2, volBase: 3_000_000 },
  { ticker: 'CNRU', name: 'ЦК ППК', base: 802.6, volBase: 100_000 },
  { ticker: 'FESH', name: 'ФЕСКО', base: 73.11, volBase: 2_000_000 },
  { ticker: 'FLOT', name: 'Совкомфлот', base: 78.06, volBase: 3_000_000 },
  { ticker: 'GMKN', name: 'Норникель', base: 105.94, volBase: 2_000_000 },
  { ticker: 'HYDR', name: 'РусГидро', base: 0.484, volBase: 30_000_000, step: 0.0001 },
  { ticker: 'IRAO', name: 'Интер РАО', base: 2.321, volBase: 40_000_000, step: 0.0001 },
  { ticker: 'LKOH', name: 'ЛУКОЙЛ', base: 5837, volBase: 500_000 },
  { ticker: 'MAGN', name: 'ММК', base: 19.625, volBase: 6_000_000 },
  { ticker: 'MGNT', name: 'Магнит', base: 1630, volBase: 400_000 },
  { ticker: 'MOEX', name: 'Московская биржа', base: 162.28, volBase: 2_000_000 },
  { ticker: 'MTLR', name: 'Мечел', base: 35.49, volBase: 4_000_000 },
  { ticker: 'MTSS', name: 'МТС', base: 166.4, volBase: 1_500_000 },
  { ticker: 'NLMK', name: 'НЛМК', base: 63.98, volBase: 4_000_000 },
  { ticker: 'NVTK', name: 'Новатэк', base: 952, volBase: 1_200_000 },
  { ticker: 'OZON', name: 'Озон', base: 3305, volBase: 600_000 },
  { ticker: 'PHOR', name: 'ФосАгро', base: 5142, volBase: 200_000 },
  { ticker: 'PLZL', name: 'Полюс', base: 992, volBase: 300_000 },
  { ticker: 'POSI', name: 'Группа Позитив', base: 1333.6, volBase: 200_000 },
  { ticker: 'ROSN', name: 'Роснефть', base: 317.4, volBase: 2_500_000 },
  { ticker: 'RTKM', name: 'Ростелеком', base: 40.19, volBase: 5_000_000 },
  { ticker: 'RUAL', name: 'РУСАЛ', base: 20.255, volBase: 5_000_000 },
  { ticker: 'SIBN', name: 'Славнефть-Мегион', base: 501.6, volBase: 300_000 },
  { ticker: 'SGZH', name: 'Сегежа', base: 0.666, volBase: 10_000_000, step: 0.0001 },
  { ticker: 'SNGS', name: 'Сургутнефтегаз', base: 15.04, volBase: 15_000_000 },
  { ticker: 'SNGSP', name: 'Сургутнефтегаз-п', base: 41.19, volBase: 3_500_000 },
  { ticker: 'SPBE', name: 'СПБ Биржа', base: 143.2, volBase: 5_000_000 },
  { ticker: 'SVCB', name: 'Совкомбанк-п', base: 10.555, volBase: 10_000_000 },
  { ticker: 'T', name: 'Т-Технологии', base: 279.7, volBase: 1_500_000 },
  { ticker: 'TATN', name: 'Татнефть', base: 531, volBase: 2_000_000 },
  { ticker: 'TRNFP', name: 'Транснефть-п', base: 992.8, volBase: 150_000 },
  { ticker: 'VTBR', name: 'ВТБ', base: 54.91, volBase: 90_000_000 },
  { ticker: 'VKCO', name: 'ВК', base: 216.75, volBase: 1_000_000 },
  { ticker: 'X5', name: 'X5 Group', base: 2296, volBase: 300_000 },
  { ticker: 'YDEX', name: 'Яндекс', base: 3031, volBase: 1_000_000 },
]

export function allSymbols(): SymbolInfo[] {
  const out: SymbolInfo[] = []
  for (const m of MOEX) {
    out.push({
      symbolId: `moex:${m.ticker}`,
      universe: 'moex',
      ticker: m.ticker,
      name: m.name,
      currency: 'RUB',
      priceStep: m.step ?? 0.01,
      source: 'moex',
    })
  }
  return out
}

// findSymbol runs hundreds of times per render (picker, scanner, footer, tabs):
// cache the lookup by symbolId instead of rebuilding the whole symbol array on
// every call. Миссы НЕ кэшируются (аудит, приоритет 3.1): произвольный
// symbolId из запроса больше не растит Map — поиск по 41 тикеру микросекундный.
const symbolCache = new Map<string, SymbolInfo>()

export function findSymbol(symbolId: string): SymbolInfo | undefined {
  const hit = symbolCache.get(symbolId)
  if (hit !== undefined) return hit
  const found = allSymbols().find((s) => s.symbolId === symbolId)
  if (found) symbolCache.set(symbolId, found)
  return found
}

export function moexDef(ticker: string): MoexDef | undefined {
  return MOEX.find((m) => m.ticker === ticker)
}

export function intervalsFor(_universe: string): string[] {
  return UNIVERSES[0].intervals
}

export function defaultIntervalFor(_universe: string): string {
  return UNIVERSES[0].defaultInterval
}
