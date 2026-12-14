'use client'

// Дивидендный календарь по замороженной вселенной (41 бумага).
// Данные: GET /api/dividends?scope=universe (Финам → Т-Банк → офлайн-снимок).
// Две даты важны трейдеру:
//   отсечка (lastBuyDate)  — последний день покупки с дивидендом; на следующем
//                            торговом дне цена обычно гэпает на сумму дивиденда
//   закрытие реестра       — recordDate
// Строки тикеров кликабельны — переключают график на эту бумагу.

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { fetchJsonSafe } from '@/lib/client-fetch'
import { FundamentalsCard } from '@/components/engine/fundamentals-card'
import { RefreshCw } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import {
  daysUntilDividend,
  fmtDivAmountRu,
  fmtDivYieldRu,
  fmtRuDateIso,
  type ClientDividendEvent,
} from './use-dividends'

export interface CalendarItem {
  symbolId: string
  ticker: string
  name: string
  events: ClientDividendEvent[]
  next: ClientDividendEvent | null
  last: ClientDividendEvent | null
  source: string
  degraded?: boolean
}

interface CalendarResponse {
  updatedAt: number
  items: CalendarItem[]
}

interface Props {
  symbolId: string
  onPickSymbol: (symbolId: string) => void
}

/* ─────────────────────────────── rows ───────────────────────────────── */

function sourceLabel(source: string, updatedAt: number | null): string {
  switch (source) {
    case 'finam':
      return 'Финам API'
    case 't-bank':
      return 'Т-Банк API'
    case 'iss':
      return 'MOEX ISS'
    case 'seed': {
      const d = updatedAt ? new Date(updatedAt) : null
      const s = d
        ? d.toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric' })
        : ''
      return `офлайн-снимок${s ? ` от ${s}` : ''}`
    }
    default:
      return 'нет данных'
  }
}

function DaysBadge({ dateIso }: { dateIso: string }) {
  const n = daysUntilDividend(dateIso)
  const label = n <= 0 ? 'сегодня' : `${n} дн`
  if (n <= 7) {
    return (
      <Badge variant="outline" className="text-[9px] px-1.5 py-0 border-amber-500/50 text-amber-300 bg-amber-500/10">
        <span className="inline-block w-1.5 h-1.5 rounded-full bg-amber-400 animate-pulse mr-1" aria-hidden />
        {label}
      </Badge>
    )
  }
  if (n <= 30) {
    return (
      <Badge variant="outline" className="text-[9px] px-1.5 py-0 border-amber-500/40 text-amber-300">
        {label}
      </Badge>
    )
  }
  return <Badge variant="outline" className="text-[9px] px-1.5 py-0 border-zinc-700 text-zinc-400">{label}</Badge>
}

function CalendarSkeleton() {
  return (
    <div className="space-y-2 pt-1">
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2.5 py-2 flex items-center gap-2">
          <Skeleton className="h-3.5 w-16" />
          <Skeleton className="h-3.5 w-20" />
          <Skeleton className="h-3 w-full" />
        </div>
      ))}
    </div>
  )
}

/* ─────────────────────────────── rows ───────────────────────────────── */

function EventRow({
  item,
  ev,
  onPickSymbol,
  showDays,
}: {
  item: CalendarItem
  ev: ClientDividendEvent
  onPickSymbol: (symbolId: string) => void
  showDays: boolean
}) {
  return (
    <div className="flex items-center gap-2 rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2.5 py-1.5">
      <span className="text-[11px] tabular-nums text-zinc-300 w-[62px] shrink-0">{fmtRuDateIso(ev.lastBuyDate, false)}</span>
      <button
        onClick={() => onPickSymbol(item.symbolId)}
        className="text-[11px] font-semibold text-teal-300 hover:text-teal-200 transition-colors shrink-0 w-[46px] text-left"
        title={`${item.name} — показать график`}
        aria-label={`Открыть график ${item.ticker}`}
      >
        {item.ticker}
      </button>
      <span className="text-[10px] text-zinc-500 truncate flex-1 hidden sm:inline">{item.name}</span>
      <span className="text-[11px] tabular-nums text-zinc-100 ml-auto shrink-0" title="Сумма на акцию">
        {fmtDivAmountRu(ev.value)}
      </span>
      <span className="text-[10px] tabular-nums text-amber-300/90 w-[44px] text-right shrink-0" title="Доходность к цене отсечки">
        {fmtDivYieldRu(ev.yieldPct)}
      </span>
      {showDays && <DaysBadge dateIso={ev.lastBuyDate} />}
    </div>
  )
}

/* ───────────────────────────── tab root ─────────────────────────────── */

export function DividendsTab({ symbolId, onPickSymbol }: Props) {
  const [data, setData] = useState<CalendarResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)

  const load = useCallback(async (refresh: boolean) => {
    setLoading(true)
    setError(null)
    try {
      const resp = await fetchJsonSafe<CalendarResponse>('/api/dividends?scope=universe', {
        timeoutMs: 45_000,
        retries: refresh ? 1 : 2,
        retryDelayMs: 1500,
      })
      if (resp && Array.isArray(resp.items)) {
        setData(resp)
        setLoaded(true)
      } else {
        setError('Пустой ответ сервера')
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось загрузить календарь')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    // one warm-up fetch per tab mount; the server caches the assembly 5 min.
    // Deferred to a macrotask: load() flips loading/error BEFORE its first
    // await, so calling it directly would run setState synchronously inside
    // the effect body (react-hooks/set-state-in-effect) — a cascading
    // re-render during commit. Initial loading=true already renders the
    // skeleton, deferring only moves the fetch start by one macrotask.
    const t = setTimeout(() => void load(false), 0)
    return () => clearTimeout(t)
  }, [load])

  const items = data?.items ?? []
  const current = items.find((i) => i.symbolId === symbolId) ?? null
  const upcoming = items
    .filter((i) => i.next)
    .sort((a, b) => (a.next!.lastBuyDate < b.next!.lastBuyDate ? -1 : 1))
  const recent = items
    .filter((i) => i.last)
    .sort((a, b) => (a.last!.lastBuyDate > b.last!.lastBuyDate ? -1 : 1))
    .slice(0, 24)

  const updatedAtLabel = data
    ? new Date(data.updatedAt).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' })
    : ''
  const src = data ? (items.find((i) => !i.degraded && i.source !== 'none')?.source ?? items[0]?.source ?? 'none') : 'none'

  return (
    <ScrollArea className="h-full min-h-0">
      <div className="space-y-2 pb-3">
        {/* фундаментал текущей бумаги (P/E, ROE, beta, free float, капитализация —
         * Т-Банк GetAssetFundamentals) в начале вкладки: доходность дивидендов
         * читается вместе с P/E и див. доходностью TTM */}
        <FundamentalsCard ticker={symbolId.replace('moex:', '')} />

        {/* header */}
        <div className="flex items-center gap-2">
          <div className="flex-1 min-w-0">
            <div className="text-[12px] font-semibold text-zinc-200">Дивидендный календарь</div>
            <div className="text-[10px] text-zinc-500 leading-tight">
              41 бумага · отсечка = последний день покупки{updatedAtLabel ? ` · обновлено ${updatedAtLabel}` : ''}
            </div>
          </div>
          <Button
            size="sm"
            variant="outline"
            className="h-7 border-zinc-700 text-zinc-300 hover:bg-zinc-800 shrink-0"
            onClick={() => void load(true)}
            disabled={loading}
            title="Обновить календарь"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin text-teal-400' : ''}`} />
          </Button>
        </div>

        {loading && !loaded && <CalendarSkeleton />}
        {error && (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/5 px-2.5 py-2 text-[11px] text-amber-300 leading-snug">
            {error}. Данные появятся автоматически после восстановления связи — или нажмите «Обновить».
          </div>
        )}

        {!loading && !error && (
          <>
            {/* current symbol block */}
            {current && (
              <div className="rounded-md border border-teal-600/30 bg-teal-600/5 px-2.5 py-2 space-y-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[11px] font-semibold text-teal-300">{current.ticker}</span>
                  <span className="text-[10px] text-zinc-400 truncate">{current.name}</span>
                  <Badge variant="outline" className="text-[9px] px-1.5 py-0 border-zinc-700 text-zinc-400 ml-auto">
                    {sourceLabel(current.source, data?.updatedAt ?? null)}
                  </Badge>
                </div>
                {current.next ? (
                  <div className="text-[11px] leading-snug">
                    <span className="text-zinc-300 font-medium">{fmtDivAmountRu(current.next.value)}</span>
                    <span className="text-amber-300/90"> ({fmtDivYieldRu(current.next.yieldPct)})</span>
                    <span className="text-zinc-500"> · отсечка {fmtRuDateIso(current.next.lastBuyDate)}</span>
                    {current.next.recordDate && current.next.recordDate !== current.next.lastBuyDate && (
                      <span className="text-zinc-500"> · реестр {fmtRuDateIso(current.next.recordDate, false)}</span>
                    )}
                    {current.next.paymentDate && (
                      <span className="text-zinc-500"> · выплата {fmtRuDateIso(current.next.paymentDate, false)}</span>
                    )}
                  </div>
                ) : current.last ? (
                  <div className="text-[11px] text-zinc-400 leading-snug">
                    Объявленных отсечек нет · последняя выплата{' '}
                    <span className="text-zinc-200">{fmtDivAmountRu(current.last.value)}</span>{' '}
                    <span className="text-zinc-500">({fmtRuDateIso(current.last.lastBuyDate)})</span>
                  </div>
                ) : (
                  <div className="text-[11px] text-zinc-500 leading-snug">
                    Не платит дивиденды в окне данных (с 2019 г.)
                  </div>
                )}
                {current.degraded && (
                  <div className="text-[10px] text-amber-400/80 leading-snug">
                    Провайдеры недоступны — показан офлайн-снимок (могут отсутствовать свежие объявления)
                  </div>
                )}
              </div>
            )}

            {/* upcoming cuts across the universe */}
            <div className="text-[10px] text-zinc-600 px-0.5 pt-1">Предстоящие отсечки (по дате)</div>
            {upcoming.length > 0 ? (
              <div className="space-y-1">
                {upcoming.map((i) => (
                  <EventRow key={`up-${i.symbolId}`} item={i} ev={i.next!} onPickSymbol={onPickSymbol} showDays />
                ))}
              </div>
            ) : (
              <div className="text-[11px] text-zinc-500 px-1 py-2 leading-snug">
                Объявленных отсечек сейчас нет — компании раскрывают дивиденды после совета директоров.
                Последние выплаты ниже.
              </div>
            )}

            {/* recent payouts */}
            {recent.length > 0 && (
              <>
                <div className="text-[10px] text-zinc-600 px-0.5 pt-1">Последние выплаты</div>
                <div className="space-y-1">
                  {recent.map((i) => (
                    <EventRow key={`last-${i.symbolId}`} item={i} ev={i.last!} onPickSymbol={onPickSymbol} showDays={false} />
                  ))}
                </div>
              </>
            )}

            {upcoming.length === 0 && recent.length === 0 && items.length > 0 && (
              <div className="text-[11px] text-zinc-600 py-6 text-center">В окне данных (с 2019 г.) выплат нет</div>
            )}

            <div className="text-[10px] text-zinc-600 leading-snug px-0.5">
              Сумма — на 1 акцию. Доходность — к цене отсечки (если источник даёт). На графике выбранной бумаги
              дивиденды отмечены золотой пунктирной линией и ромбом.
            </div>
          </>
        )}
      </div>
    </ScrollArea>
  )
}
