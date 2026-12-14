export function fmtPrice(v: number | null | undefined, step = 0.01): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  // guard: step 0/NaN would make -Math.log10(step) = Infinity → garbage decimals
  if (!Number.isFinite(step) || step <= 0) step = 0.01
  const dec = Math.min(6, Math.max(0, Math.round(-Math.log10(step))))
  return v.toLocaleString('ru-RU', { minimumFractionDigits: dec, maximumFractionDigits: dec })
}

export function fmtVol(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  if (Math.abs(v) >= 1e9) return (v / 1e9).toFixed(2) + 'B'
  if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(1) + 'M'
  if (Math.abs(v) >= 1e3) return (v / 1e3).toFixed(1) + 'K'
  return String(Math.round(v))
}

export function fmtPct(v: number | null | undefined, sign = true): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  const s = sign && v > 0 ? '+' : ''
  return `${s}${v.toFixed(2)}%`
}

export function fmtTime(ms: number | null | undefined, withTime = false): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—'
  // MSK everywhere: bar/event timestamps are exchange time — a browser in
  // another timezone must not shift event dates (audit, data §2.2)
  const date = new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: 'short', year: '2-digit' }).format(ms)
  if (!withTime) return date
  return `${date} ${new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' }).format(ms)}`
}

export function timeAgo(ms: number): string {
  const diff = Date.now() - ms
  const m = Math.floor(diff / 60000)
  if (m < 1) return 'только что'
  if (m < 60) return `${m} мин назад`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} ч назад`
  const d = Math.floor(h / 24)
  if (d < 30) return `${d} дн назад`
  return fmtTime(ms)
}

export const EVENT_LABELS: Record<string, string> = {
  BREAK_SUP: 'Пробой поддержки',
  BREAK_RES: 'Пробой сопротивления',
  SWEEP: 'Свип уровня',
  SNAPBACK_WIN: 'Snapback (win)',
  CLIMAX: 'Volume Climax',
  MEGA_UP: 'Mega Spike — покупатель',
  MEGA_UP_FORMING: 'Mega Spike формируется',
  MEGA_DOWN: 'Mega Spike — продавец',
  MAGNET_HIT_UP: 'Magnet-цель сверху достигнута',
  MAGNET_HIT_DN: 'Magnet-цель снизу достигнута',
  VFL_ABS: 'VFL Абсорбция',
  PURGE: 'Уровень удалён',
  REVIVE: 'Уровень возрождён',
  FAKE_BRK: 'Ложный пробой',
  SQUEEZE_ON: 'Сжатие волатильности',
  SQUEEZE_POP: 'Выход из сжатия',
  POC_RETURN: 'Возврат к POC',
  // партии E–G
  VSA: 'VSA бар',
  BOS: 'BOS — пробой структуры',
  CHOCH: 'CHoCH — смена характера',
  LIQ_POOL: 'Пул ликвидности EQH/EQL',
  DIV_BULL: 'Бычья дивергенция',
  DIV_BEAR: 'Медвежья дивергенция',
  // партия I
  NR7: 'NR7 — узкий диапазон',
  INSIDE_BAR: 'Внутренний бар',
  GAP_UP: 'Гэп вверх',
  GAP_DOWN: 'Гэп вниз',
  // партия K
  W52_HIGH: 'Новый 52-недельный максимум',
  W52_LOW: 'Новый 52-недельный минимум',
  // партия M: синтетический «VIX» Уильямса — паническое сбрасывание
  VIXFIX: 'VixFix-шип',
}

// side-aware events take their tone from ev.side (1 = bullish, -1 = bearish)
export const SIDE_TONED_EVENTS = new Set(['FAKE_BRK', 'SQUEEZE_POP', 'VSA', 'BOS', 'CHOCH', 'DIV_BULL', 'DIV_BEAR'])

export const EVENT_TONE: Record<string, 'up' | 'down' | 'neutral'> = {
  BREAK_SUP: 'down',
  BREAK_RES: 'up',
  SWEEP: 'neutral',
  SNAPBACK_WIN: 'neutral',
  CLIMAX: 'neutral',
  MEGA_UP: 'up',
  MEGA_UP_FORMING: 'up',
  MEGA_DOWN: 'down',
  MAGNET_HIT_UP: 'neutral',
  MAGNET_HIT_DN: 'neutral',
  VFL_ABS: 'neutral',
  PURGE: 'neutral',
  REVIVE: 'up',
  FAKE_BRK: 'neutral',
  SQUEEZE_ON: 'neutral',
  SQUEEZE_POP: 'neutral',
  POC_RETURN: 'neutral',
  VSA: 'neutral',
  BOS: 'neutral',
  CHOCH: 'neutral',
  LIQ_POOL: 'neutral',
  DIV_BULL: 'neutral',
  DIV_BEAR: 'neutral',
  NR7: 'neutral',
  INSIDE_BAR: 'neutral',
  GAP_UP: 'up',
  GAP_DOWN: 'down',
  W52_HIGH: 'up',
  W52_LOW: 'down',
  VIXFIX: 'up',
}

export const EVENT_HELP: Record<string, string> = {
  BREAK_SUP: 'Закрытие ниже поддержки с запасом — уровень больше не действует, возможен ход вниз.',
  BREAK_RES: 'Закрытие выше сопротивления с запасом — уровень снят, возможен ход вверх.',
  SWEEP: 'Закрытие за уровнем с малым запасом: уровень «охлаждён», включён тест на снапбэк.',
  SNAPBACK_WIN: 'Цена вернулась за уровень в пределах окна — свип оказался ложным (win).',
  CLIMAX: 'Объём сильно выше своей средней — эмоциональный выброс, часто конец импульса.',
  MEGA_UP: 'Аномальный объём с сильным закрытием вверх — вероятный крупный покупатель.',
  MEGA_UP_FORMING: 'Аномальный объём уже виден на текущей, ещё не закрытой свече (полый треугольник на графике). Предварительный сигнал: подтверждается закрытием дня, может исчезнуть, если закрытие испортится.',
  MEGA_DOWN: 'Аномальный объём с сильным закрытием вниз — вероятный крупный продавец.',
  MAGNET_HIT_UP: 'Цена дошла до вооружённой magnet-цели выше — магнит отработал.',
  MAGNET_HIT_DN: 'Цена дошла до вооружённой magnet-цели ниже — магнит отработал.',
  VFL_ABS: 'Климакс/мега-объём в зоне уровня при слабом ходе — вероятное поглощение.',
  PURGE: 'Уровень удалён из пула (слабейший или долго без касаний).',
  REVIVE: 'Свитый уровень возрождён более сильным подтверждением.',
  FAKE_BRK: 'Тень проколола уровень, но закрытие вернулось обратно — ловушка для пробойщиков.',
  SQUEEZE_ON: 'Волатильность сжата относительно долгой средней — ждите расширения.',
  SQUEEZE_POP: 'Расширяющийся бар после сжатия задаёт направление выхода.',
  POC_RETURN: 'Цена ушла от POC на 2+ ATR и вернулась — магнит отработал.',
  VSA: 'Volume Spread Analysis: усилие (объём) против результата (спред) и позиции закрытия. Demand/Supply — институциональный импульс; No Demand/No Supply — попытка хода без объёма; Stopping Volume — высокий объём против тренда; Absorption — усилие без результата.',
  BOS: 'Break of Structure: закрытие за последним свингом в направлении тренда — продолжение структуры.',
  CHOCH: 'Change of Character: первый пробой свинга ПРОТИВ действующего тренда — ранний признак смены характера.',
  LIQ_POOL: 'Два и более свинга на почти одной цене (±0.25 ATR) — за уровнем покоится ликвидность (стопы), вероятен прокол в её сторону.',
  DIV_BULL: 'Цена обновила минимум, а кумулятивная дельта (прокси по CLV) — нет: продавцы выдыхаются. Дивергенции считаются по подтверждённым пивотам, не перерисовываются.',
  DIV_BEAR: 'Цена обновила максимум, а кумулятивная дельта (прокси по CLV) — нет: покупатели выдыхаются. Дельта здесь — оценка по дневным барам, не тиковые данные.',
  NR7: 'Диапазон (хай−лоу) бара — самый узкий из последних 7: волатильность сжалась, рынок «копит энергию»; часто предшествует расширению. Пробой границ NR7-бара — триггер направления.',
  INSIDE_BAR: 'Хай и лоу целиком внутри предыдущего бара: консолидация; направление задаёт пробой границ внутреннего бара.',
  GAP_UP: 'Открытие заметно выше закрытия предыдущего дня (порог адаптивный: не меньше 0.5% и 0.25×ATR14). Незакрытые гэпы часто работают магнитом к цене закрытия предыдущего дня.',
  GAP_DOWN: 'Открытие заметно ниже закрытия предыдущего дня. Историческая доля закрывшихся гэпов по этой бумаге — в карточке «Сжатие и разрывы» вкладки уровней.',
  W52_HIGH: 'Хай бара — максимум за последние ~250 торговых баров (52 недели, полное окно). George & Hwang (2004): годовой максимум — «якорь справедливой цены»; близость к нему (N > 90%) статистически сопровождается продолжением импульса. Подробности — карточка «52-недельный якорь» вкладки уровней.',
  W52_LOW: 'Лоу бара — минимум за последние ~250 торговых баров (полное окно). Зеркальный якорь: у годового минимума держатся продавцы; возврат вверх от него — смена годового характера.',
  VIXFIX: 'Williams VixFix — синтетический «VIX» для акций без опубликованного индекса волатильности: глубина отскока закрытия вниз от 22-барного максимума. Шип = перцентиль ≥ 90 в собственном окне 252 — паническое сбрасывание, потенциальная зона накопления. Историческую статистику продолжения — карточка «Паника продаж» вкладки уровней.',
}

export const TIER_TONE: Record<string, string> = {
  Elite: 'bg-amber-400/15 text-amber-300 border-amber-400/30',
  Strong: 'bg-teal-500/15 text-teal-300 border-teal-500/30',
  Solid: 'bg-zinc-500/15 text-zinc-300 border-zinc-500/30',
  Weak: 'bg-zinc-600/15 text-zinc-400 border-zinc-600/30',
}
