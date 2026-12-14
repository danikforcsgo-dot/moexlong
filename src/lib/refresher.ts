// Background data refresher.
//
// When the live providers are unreachable from the sandbox, user-facing
// requests fail fast into the fallback chain — but nothing was filling the
// DB cache, so the app could sit on stale data forever. This module runs a
// low-frequency maintenance loop inside the Next.js server process:
//
//   every 20s:  1. refresh the TQBR quote snapshot — Finam Trade API first
//                  (primary), T-Bank Invest API reserve (also persists to
//                  SQLite for restart-proof stale fallback)
//               2. rotate ONE universe symbol and refresh its candles for
//                  all intervals (1D, 1h, 10m) — Finam first, T-Bank
//                  reserve — persisting real bars.
//
// Circuit breakers inside lib/market.ts / lib/tinkoff.ts / lib/finam.ts make
// idle ticks essentially free while a provider is down (fail-fast, no
// network hang); the moment a provider becomes reachable the cache
// repopulates automatically — one symbol per tick, the whole universe
// (41 symbols) in ~14 minutes at the 20s cadence. By user directive
// (2026-12-13) the MOEX ISS provider is removed; Finam is the first link
// of every chain.
//
// Started from src/instrumentation.ts (server boot) and idempotent across
// dev-server hot reloads via a globalThis guard.

import { allSymbols } from './universes'
import { fetchMoexQuotes } from './market'
import { refreshSymbolCandles } from './data'

const TICK_MS = 20_000
const INTERVALS = ['1D', '1h', '10m'] as const

interface RefresherState {
  timer: NodeJS.Timeout | null
  busy: boolean
  idx: number
}

const g = globalThis as typeof globalThis & { __moexRefresher?: RefresherState }

function tick(state: RefresherState): void {
  if (state.busy) return
  state.busy = true
  void (async () => {
    try {
      // 1) board snapshot — refreshes the 5s server cache and persists a
      //    restart-proof QuoteSnapshot row on success (rate-limited inside)
      await fetchMoexQuotes().catch(() => null)
      // 2) one rotating symbol × all intervals — real bars only
      const symbols = allSymbols()
      if (symbols.length > 0) {
        const sym = symbols[state.idx % symbols.length]
        state.idx = (state.idx + 1) % symbols.length
        for (const iv of INTERVALS) {
          await refreshSymbolCandles(sym.symbolId, iv)
        }
      }
    } catch {
      // never let the maintenance loop crash the process
    } finally {
      state.busy = false
    }
  })()
}

export function ensureRefresher(): void {
  if (g.__moexRefresher) return
  const state: RefresherState = { timer: null, busy: false, idx: 0 }
  g.__moexRefresher = state
  state.timer = setInterval(() => tick(state), TICK_MS)
  state.timer.unref?.()
  console.log('[moex-refresher] started: TQBR quotes (Finam primary → T-Bank reserve) + rotating candle refresh every 20s')
  // kick immediately so a working network starts filling the cache at boot
  tick(state)
}
