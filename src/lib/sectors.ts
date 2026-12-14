// Секторы MOEX-вселенной терминала (партия L, фильтр сканера «Сектор»).
//
// ВАЖНО: вселена тикеров заморожена пользователем (41 имя, см. universes.ts) —
// этот файл НЕ расширяет вселенную и НЕ импортируется ей: это статическая
// классификация уже существующих имён для группировки/фильтрации в UI.
// Каждое из 41 имён входит ровно в один сектор (проверяется тестом секторов
// при релизе партии; дрейф между файлами должен ломать проверку, а не UI).
//
// Классификация по основному бизнесу эмитента (стабильная фактура, не «стиль
// торговли»): Татнефть/Транснефть — нефтяной блок, Полюс — золотодобыча,
// Мечел — угольная металлургия, Novabev — дистрибуция (потребительский),
// Группа Позитив — ИТ/кибербезопасность, АФК Система — конгломерат холдингов.

export interface SectorDef {
  id: string
  label: string
  tickers: string[]
}

export const SECTORS: SectorDef[] = [
  {
    id: 'oilgas',
    label: 'Нефть и газ',
    tickers: ['GAZP', 'LKOH', 'NVTK', 'ROSN', 'SIBN', 'SNGS', 'SNGSP', 'TATN', 'TRNFP'],
  },
  {
    id: 'metals',
    label: 'Металлы и добыча',
    tickers: ['ALRS', 'CHMF', 'GMKN', 'MAGN', 'MTLR', 'NLMK', 'PLZL', 'RUAL'],
  },
  {
    id: 'finance',
    label: 'Финансы и биржи',
    tickers: ['MOEX', 'SBER', 'SPBE', 'SVCB', 'T', 'VTBR'],
  },
  {
    id: 'telecom-it',
    label: 'Телеком и IT',
    tickers: ['MTSS', 'POSI', 'RTKM', 'VKCO', 'YDEX'],
  },
  {
    id: 'power',
    label: 'Электроэнергетика',
    tickers: ['HYDR', 'IRAO'],
  },
  {
    id: 'consumer',
    label: 'Потребительский сектор',
    tickers: ['BELU', 'MGNT', 'OZON', 'X5'],
  },
  {
    id: 'transport',
    label: 'Транспорт и логистика',
    tickers: ['AFLT', 'CNRU', 'FESH', 'FLOT'],
  },
  {
    id: 'chem',
    label: 'Химия и упаковка',
    tickers: ['PHOR', 'SGZH'],
  },
  {
    id: 'holding',
    label: 'Конгломераты',
    tickers: ['AFKS'],
  },
]

// ticker → sector id (первое вхождение; список построен без пересечений)
const TICKER_SECTOR = new Map<string, string>()
for (const s of SECTORS) {
  for (const t of s.tickers) {
    if (!TICKER_SECTOR.has(t)) TICKER_SECTOR.set(t, s.id)
  }
}

/** id сектора тикера или null — неизвестный тикер (не из 41-вселенной)
 *  фильтр «все» не скрывает: строка без сектора не выпадает при sector='all'
 *  и честно скрывается только при явном выборе конкретного сектора. */
export function sectorOf(ticker: string): string | null {
  return TICKER_SECTOR.get(ticker) ?? null
}

export function sectorLabel(id: string): string | null {
  return SECTORS.find((s) => s.id === id)?.label ?? null
}
