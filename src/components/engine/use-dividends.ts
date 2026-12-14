'use client'

// Client hook for the selected symbol's dividend feed (/api/dividends).
// Module-level cache: tab switches and ticker round-trips do not refetch —
// the server keeps per-symbol data 12h and the client keeps the last payload
// for the session. The header chip and the chart markers share this feed.

import { useEffect, useState } from 'react'
import { fetchJsonSafe } from '@/lib/client-fetch'

export interface ClientDividendEvent {
  lastBuyDate: string
  recordDate: string | null
  declaredDate: string | null
  paymentDate: string | null
  value: number
  currency: string
  yieldPct: number | null
  source: string
}

export interface ClientDividendFeed {
  symbolId: string
  ticker: string
  events: ClientDividendEvent[]
  source: string
  fetchedAt: number
  degraded?: boolean
  error?: string
}

const cache = new Map<string, ClientDividendFeed>()
const inflight = new Map<string, Promise<ClientDividendFeed | null>>()

async function loadFeed(symbolId: string): Promise<ClientDividendFeed | null> {
  try {
    const data = await fetchJsonSafe<ClientDividendFeed>(
      `/api/dividends?symbolId=${encodeURIComponent(symbolId)}`,
      { timeoutMs: 20_000, retries: 1 },
    )
    if (data && Array.isArray(data.events)) {
      cache.set(symbolId, data)
      return data
    }
    return null
  } catch {
    // providers down and no seed: keep whatever is cached (possibly nothing)
    return null
  }
}

export function useDividends(symbolId: string | null): ClientDividendFeed | null {
  const [feed, setFeed] = useState<ClientDividendFeed | null>(() =>
    symbolId ? cache.get(symbolId) ?? null : null,
  )
  useEffect(() => {
    if (!symbolId) return
    let alive = true
    const apply = (f: ClientDividendFeed | null): void => {
      if (alive && f) setFeed(f)
    }
    const pending = inflight.get(symbolId)
    if (pending) {
      void pending.then(apply)
      return () => {
        alive = false
      }
    }
    const task = loadFeed(symbolId)
    inflight.set(symbolId, task)
    const cached = cache.get(symbolId)
    if (cached) {
      // cached payload surfaces on a microtask: a SYNCHRONOUS setState in the
      // effect body is the cascading-render anti-pattern (react-hooks lint,
      // аудит 4.5) — the async hop keeps the same UX without the cascade
      void Promise.resolve().then(() => apply(cached))
    }
    void task
      .then(apply)
      .finally(() => {
        inflight.delete(symbolId)
      })
    return () => {
      alive = false
    }
  }, [symbolId])
  // render-level symbol guard: while the fetch for the NEW symbol is in
  // flight the state still holds the PREVIOUS symbol's feed — surfacing it
  // would flash the wrong dividend on the header chip (same pattern as the
  // liveQuote secid check in page.tsx)
  return feed && feed.symbolId === symbolId ? feed : null
}

/** Clear a stale entry so the next mount refetches (manual refresh paths). */
export function invalidateDividends(symbolId?: string): void {
  if (symbolId) cache.delete(symbolId)
  else cache.clear()
}

/* ───────────── shared MSK date/amount formatting (UI layer) ───────────── */

/** 'YYYY-MM-DD' текущей даты в таймзоне биржи (Europe/Moscow). */
export function mskTodayIso(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date())
}

/** Целые календарные дни до отсечки. */
export function daysUntilDividend(dateIso: string): number {
  const toUtc = (s: string): number => {
    const [y, m, d] = s.split('-').map(Number)
    return Date.UTC(y, (m ?? 1) - 1, d ?? 1)
  }
  return Math.round((toUtc(dateIso) - toUtc(mskTodayIso())) / 86_400_000)
}

/** 'YYYY-MM-DD' → 'DD.MM' | 'DD.MM.YYYY' (эмитентские даты — календарные дни МСК). */
export function fmtRuDateIso(iso: string | null | undefined, year = true): string {
  if (!iso) return '—'
  const [y, m, d] = iso.split('-')
  if (!d || !m) return iso
  return `${d}.${m}${year ? `.${y}` : ''}`
}

/** 37.64 → '37,64 ₽' */
export function fmtDivAmountRu(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return `${v.toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} ₽`
}

/** 13.49 → '13,49%' */
export function fmtDivYieldRu(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v) || v <= 0) return '—'
  return `${v.toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}%`
}
