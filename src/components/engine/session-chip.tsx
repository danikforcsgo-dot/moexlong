'use client'

import { useSyncExternalStore } from 'react'

/**
 * Trading-session chip (MOEX TQBR, МСК): shows the current Moscow time and the
 * session phase so the trader can immediately interpret live behaviour —
 * why the forming Mega candle is not moving (market closed), why quotes may be
 * stale (закрыто), or that the unified session is running (bars print live).
 *
 * Unified MOEX equity schedule (единая сессия, T+ spot equities, МСК):
 *   06:00–07:00  предторговый период (заявки, без сделок)
 *   07:00–23:50  единая торговая сессия
 *   иначе        рынок закрыт (Сб/Вс — всегда закрыто)
 *
 * Holiday calendars are NOT accounted for (tooltip says so honestly).
 * The clock is the BROWSER time converted to UTC+3 — МСК has no DST since
 * 2014, so the conversion is exact. The tick store (useSyncExternalStore)
 * makes this a pure external value: the server snapshot is null (chip hidden
 * in SSR HTML, no hydration mismatch) and the client re-renders the moment it
 * hydrates, then once per 30 s.
 */

type Tone = 'open' | 'auction' | 'closed'

interface Phase {
  label: string
  tone: Tone
  hint: string
}

function phaseOf(mins: number, weekday: number): Phase {
  if (weekday === 0 || weekday === 6) {
    return { label: 'рынок закрыт', tone: 'closed', hint: 'выходной день' }
  }
  if (mins >= 360 && mins < 420) {
    return { label: 'предторговый период', tone: 'auction', hint: 'заявки собираются с 06:00 МСК, торги стартуют в 07:00' }
  }
  if (mins >= 420 && mins < 1430) {
    return { label: 'сессия открыта', tone: 'open', hint: 'единая сессия Т+: торги до 23:50 МСК' }
  }
  return { label: 'рынок закрыт', tone: 'closed', hint: 'предторговый период с 06:00 МСК, торги с 07:00' }
}

/** Shared 30 s tick store: the snapshot is a cached wall-clock ms value that
 *  only advances on notification, so React's Object.is comparison never
 *  cascades into a re-render loop. Listeners share ONE interval; it stops
 *  when the last subscriber unmounts. */
let cachedNow: number | null = null
let timer: ReturnType<typeof setInterval> | null = null
const listeners = new Set<() => void>()

function subscribe(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange)
  if (timer == null) {
    // при новом монтировании не показываем время прошлого маунта до 30с
    cachedNow = Date.now()
    timer = setInterval(() => {
      cachedNow = Date.now()
      for (const l of listeners) l()
    }, 30_000)
  }
  return () => {
    listeners.delete(onStoreChange)
    if (listeners.size === 0 && timer != null) {
      clearInterval(timer)
      timer = null
      cachedNow = null
    }
  }
}

function getSnapshot(): number {
  return cachedNow ?? (cachedNow = Date.now())
}

function getServerSnapshot(): number | null {
  return null
}

export function SessionChip() {
  const now = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
  if (now == null) return null
  const msk = new Date(now + 3 * 3_600_000) // МСК = UTC+3, no DST
  const mins = msk.getUTCHours() * 60 + msk.getUTCMinutes()
  const ph = phaseOf(mins, msk.getUTCDay())
  const hh = String(msk.getUTCHours()).padStart(2, '0')
  const mm = String(msk.getUTCMinutes()).padStart(2, '0')
  const dot =
    ph.tone === 'open' ? 'bg-teal-400 animate-pulse' : ph.tone === 'auction' ? 'bg-amber-400' : 'bg-zinc-500'
  const text =
    ph.tone === 'open' ? 'text-teal-300' : ph.tone === 'auction' ? 'text-amber-300' : 'text-zinc-400'
  return (
    <div
      className="flex items-center gap-1.5 px-1.5 sm:px-2 py-1 rounded-md border border-zinc-800 bg-zinc-900/70 shrink-0"
      title={`Торговая сессия MOEX: ${ph.label}. ${ph.hint}. Время — МСК (UTC+3) по часам вашего браузера; праздничные дни календарём не учитываются`}
    >
      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${dot}`} aria-hidden />
      <span className="text-[10px] text-zinc-400 hidden md:inline">МСК</span>
      <span className="text-[11px] font-semibold tabular-nums text-zinc-200">
        {hh}:{mm}
      </span>
      <span className={`text-[10px] ${text}`}>{ph.label}</span>
    </div>
  )
}
