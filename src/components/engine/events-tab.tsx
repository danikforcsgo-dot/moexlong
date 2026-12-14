'use client'

import { Badge } from '@/components/ui/badge'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { EVENT_HELP, EVENT_LABELS, EVENT_TONE, SIDE_TONED_EVENTS, fmtPrice, fmtTime } from '@/lib/format'
import type { AnalysisResult, EventOut } from '@/lib/types'
import { useState } from 'react'

function toneClass(ev: EventOut): string {
  // side-aware events take their color from ev.side (1 = bullish, -1 = bearish)
  const tone = SIDE_TONED_EVENTS.has(ev.type) && ev.side !== 0
    ? ev.side > 0 ? 'up' : 'down'
    : EVENT_TONE[ev.type] ?? 'neutral'
  if (tone === 'up') return 'border-teal-500/30 text-teal-300'
  if (tone === 'down') return 'border-red-500/30 text-red-300'
  return 'border-zinc-600 text-zinc-300'
}

function EventsSkeleton() {
  return (
    <div className="space-y-2 pt-1">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2.5 py-2 space-y-1.5">
          <div className="flex items-center gap-2">
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="h-3 w-16" />
          </div>
          <Skeleton className="h-3 w-full" />
        </div>
      ))}
    </div>
  )
}

interface Props {
  result: AnalysisResult | null
  loading: boolean
  onFocusEvent?: (bar: number) => void
}

export function EventsTab({ result, loading, onFocusEvent }: Props) {
  const [showHelp, setShowHelp] = useState(false)
  if (!result) {
    if (loading) {
      return (
        <ScrollArea className="h-full min-h-0">
          <EventsSkeleton />
        </ScrollArea>
      )
    }
    return <div className="text-[12px] text-zinc-500 py-8 text-center">Нет данных</div>
  }
  const events = [...result.events].reverse()
  const helpTypes = [...new Set(result.events.map((e) => e.type))]
  // per-symbol price step (consilium 2-b #3): low-price tickers (HYDR/SGZH/IRAO,
  // step 0.0001) lost 2 decimals at the default step — lvl prices differed
  // from the chart/scanner formatting
  const fp = (v: number) => fmtPrice(v, result.meta.priceStep)
  return (
    <ScrollArea className="h-full min-h-0">
      <div className="space-y-1.5 pb-3">
        <button
          onClick={() => setShowHelp(!showHelp)}
          className="w-full text-left text-[10px] text-zinc-500 hover:text-zinc-300 transition-colors border border-dashed border-zinc-800 rounded-md px-2 py-1.5"
          aria-expanded={showHelp}
        >
          {showHelp ? 'Скрыть справку по событиям' : 'Что означают события?'}
        </button>
        {showHelp && (
          <div className="rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-2 space-y-1">
            {helpTypes.map((t) => (
              <div key={t} className="text-[10px] leading-snug">
                <span className="text-zinc-300 font-medium">{EVENT_LABELS[t] ?? t}</span>
                <span className="text-zinc-500"> — {EVENT_HELP[t] ?? 'без описания'}</span>
              </div>
            ))}
          </div>
        )}
        {onFocusEvent && events.length > 0 && (
          <div className="text-[10px] text-zinc-600 px-0.5">Клик по событию — показать этот бар на графике</div>
        )}
        {events.map((ev, i) => {
          const clickable = onFocusEvent != null && ev.bar >= 0 && ev.bar < result.candles.length
          return (
            <button
              // index suffix: two same-type events can share (bar, type, time) —
              // a duplicated React key corrupts list reconciliation (audit 2-c)
              key={`${ev.bar}-${ev.type}-${ev.time}-${i}`}
              onClick={clickable ? () => onFocusEvent(ev.bar) : undefined}
              className={`w-full text-left flex items-start gap-2 rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2.5 py-2 transition-colors ${
                clickable ? 'hover:border-zinc-600 hover:bg-zinc-900/80 cursor-pointer' : 'cursor-default'
              }`}
              title={`${EVENT_HELP[ev.type] ?? ''}${clickable ? ' · клик: показать бар на графике' : ''}`}
              // the action promise must not appear on non-clickable rows
              // (consilium 2-c #6): screen readers read aria-label as fact
              aria-label={
                clickable
                  ? `${EVENT_LABELS[ev.type] ?? ev.type} — показать бар на графике`
                  : `${EVENT_LABELS[ev.type] ?? ev.type}`
              }
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <Badge variant="outline" className={`text-[9px] px-1.5 py-0 ${toneClass(ev)}`}>
                    {EVENT_LABELS[ev.type] ?? ev.type}
                  </Badge>
                  <span className="text-[10px] text-zinc-500">{fmtTime(ev.time)}</span>
                  {ev.levelPrice > 0 && <span className="text-[10px] tabular-nums text-zinc-400">lvl {fp(ev.levelPrice)}</span>}
                </div>
                <div className="text-[11px] text-zinc-400 mt-0.5 leading-snug">{ev.detail}</div>
              </div>
            </button>
          )
        })}
        {events.length === 0 && (
          <div className="text-[11px] text-zinc-600 py-8 text-center">Событий не зафиксировано</div>
        )}
      </div>
    </ScrollArea>
  )
}
