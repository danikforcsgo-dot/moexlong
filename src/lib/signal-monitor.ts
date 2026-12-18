// Signal monitor: background sweep of the WHOLE universe that detects buyer
// Mega Spikes (engine event MEGA_UP) and pushes them into a persistent feed.
//
// The user's problem: 41 tickers × 3 timeframes cannot be watched by hand —
// "где появился mega spike покупатель" required clicking through every chart.
// This module runs the engine over every symbol@interval on the CONFIRMED
// bars (same boundary as the scanner), extracts MEGA_UP events and persists
// them into SignalEvent with a deterministic id
// ("symbolId|interval|barTime|MEGA_UP"). Idempotent inserts mean:
//   • the first sweep back-fills the recent history (depth-limited, see DEPTH)
//     so the feed is useful immediately;
//   • every later sweep only adds genuinely NEW bars — a signal exists once
//     and its createdAt = the moment the monitor first saw it;
//   • server restarts never duplicate or re-toast anything.
//
// FORMING alerts ("формируется"): the sweep ALSO probes the still-forming
// tail bar (engine formingMega — the same gate chain evaluated live, Pine
// realtime). A firing probe upserts a MEGA_UP_FORMING row (id suffix
// "|FORMING"): created once (createdAt = first sighting → one toast),
// detail/price refreshed as volume accumulates (updates never re-toast).
// The row is resolved by the next sweep that processes the symbol: when the
// day confirms, the row disappears — replaced by the confirmed MEGA_UP row
// if the gates held, silently deleted if they did not (same honest semantics
// as the hollow chart triangle).
//
// Alerts to the user are delivered by the UI: the client polls /api/signals,
// toasts unseen rows, plays a beep and can raise browser notifications.
// The engine runs with the SAVED engine params (loadSettings, cached 60s), so
// the feed always matches what the user's charts show — turning msxOn/clxOn
// off in Setup also stops the signals.
//
// Cost per tick: the forming probe makes the replay data-dependent, not just
// bar-close-dependent: a symbol is skipped ONLY when its confirmed tail,
// params AND forming-bar values are all unchanged (memo below) — during a
// session the forming bar's OHLCV moves every refresh, so live symbols re-run
// (≤500-bar replay ≈ 1s CPU per 30s tick across the universe); after hours
// the frozen forming bar memo-hits and the tick is nearly free.

import { allSymbols } from './universes'
import { getCandles, splitConfirmedBars } from './data'
import { runEngine } from './engine'
import { anatomyTag } from './profile-anatomy'
import { loadSettings } from './server/settings'
import { hashParams, sanitizeParams } from './params'
import type { EngineParams } from './types'

const TICK_MS = 30_000
// Signals feed is 1D-only (user request: ТФ 1h и 10m удалены из сигналов) —
// the sweep no longer replays 1h/10m series, so no NEW 1h/10m rows can appear;
// historical 1h/10m rows were purged from SignalEvent.
const INTERVALS = ['1D'] as const
const POOL = 4
const MIN_BARS = 30 // same parity gate as the scan route
const DEPTH = 500 // replay depth per series (≈ scan route; deep enough for level context)
const KEEP_DAYS = 7 // feed retention

// Per-key memo (audit 2-b CPU): every 30s tick re-ran the engine over all
// keys (41 tickers × active intervals) even when NO new bar appeared. Signals
// are computed on CONFIRMED bars only, so if the newest confirmed bar and the
// engine params are unchanged, the replay output (and its MEGA_UP ids) is
// byte-identical — the whole runEngine+persist pass for that key is skipped.
// The check happens AFTER getCandles (it compares the tail of the fetched
// series), and the paramsKey folds in the confirmed-series LENGTH, so a
// provider backfill/depth change with the same newest bar still re-runs.
// formingKey extends the same idea to the FORMING probe: the probe result is
// a pure function of confirmed tail + params + forming-bar values, so a
// frozen forming bar (after hours, stale provider cache) memo-hits too.
const lastProcessed = new Map<string, { lastBarTime: number; paramsKey: string; formingKey: string }>()

interface MonitorState {
  timer: NodeJS.Timeout | null
  busy: boolean
  ticks: number
  paramsCache: { at: number; engine: EngineParams } | null
}

const g = globalThis as typeof globalThis & { __moexSignalMonitor?: MonitorState }

async function engineParams(state: MonitorState): Promise<EngineParams> {
  const now = Date.now()
  if (state.paramsCache && now - state.paramsCache.at < 60_000) return state.paramsCache.engine
  try {
    const stored = await loadSettings()
    state.paramsCache = { at: now, engine: stored.engine }
    return stored.engine
  } catch {
    // NEVER sweep with an empty EngineParams object: undefined swL/clxSma would
    // silently kill MEGA_UP detection (zero pivots, ratio 0) without any error.
    // Fall back to sanitized defaults so the feed stays alive until DB recovers.
    if (!state.paramsCache) console.warn('[signal-monitor] loadSettings failed — using default engine params')
    return state.paramsCache?.engine ?? sanitizeParams({ })
  }
}

async function sweep(state: MonitorState): Promise<void> {
  const engine = await engineParams(state)
  const engineKey = hashParams(engine) // params change → paramsKey changes → mandatory re-run
  const symbols = allSymbols()
  if (symbols.length === 0) return

  type Row = {
    id: string
    symbolId: string
    ticker: string
    interval: string
    barTime: number
    type: 'MEGA_UP' | 'MEGA_UP_FORMING'
    price: number
    detail: string
  }
  const rows = new Map<string, Row>() // confirmed MEGA_UP inserts (idempotent)
  const formingRows = new Map<string, Row>() // FORMING upserts for symbols processed THIS sweep
  const processedSymbols = new Set<string>() // whose forming state is authoritative this sweep
  // Memo этого свипа коммитится в lastProcessed ТОЛЬКО после успешной записи
  // в БД: прежний ранний lastProcessed.set терял найденные MEGA_UP навсегда,
  // если findMany/insert падал (исключение глоталось, ключ уже «обработан»)
  const stagedMemo = new Map<string, { lastBarTime: number; paramsKey: string; formingKey: string }>()
  // events older than the retention window must NEVER be inserted: the hourly
  // prune deletes them by createdAt, and the next sweep would re-insert them
  // with a fresh createdAt — a resurrection loop that re-toasts old spikes
  const minBarSec = Math.floor((Date.now() - KEEP_DAYS * 86_400_000) / 1000)
  const queue = [...symbols]
  const workers = Array.from({ length: Math.min(POOL, queue.length) }, async () => {
    for (;;) {
      const sym = queue.shift()
      if (!sym) break
      for (const interval of INTERVALS) {
        const memoKey = `${sym.symbolId}|${interval}`
        try {
          const set = await getCandles(sym.symbolId, interval, DEPTH)
          if (set.bars.length < MIN_BARS || set.source.includes('synthetic')) continue
          // Confirmed closes feed the CONFIRMED signals; the still-forming
          // tail feeds the PROVISIONAL "формируется" alert only (never a
          // confirmed MEGA_UP — barstate.isconfirmed parity holds).
          const { confirmed, forming } = splitConfirmedBars(set.bars, interval)
          if (confirmed.length < MIN_BARS) continue
          // memo check AFTER the fetch: compare against the tail of the
          // actual series (a skipped run cannot stale-serve a stale tail)
          const lastBarTime = confirmed[confirmed.length - 1].time
          const formingKey = forming
            ? `${forming.time}|${forming.open}|${forming.high}|${forming.low}|${forming.close}|${forming.volume}`
            : 'none'
          const paramsKey = `${engineKey}#${confirmed.length}`
          const memo = lastProcessed.get(memoKey)
          if (memo && memo.lastBarTime === lastBarTime && memo.paramsKey === paramsKey && memo.formingKey === formingKey) continue
          // back-fill depth (500 bars) used to overflow the engine's 400-event
          // cap and silently evict OLD MEGA_UP rows from the replay window
          const eng = runEngine({ bars: confirmed, params: engine, priceStep: sym.priceStep, eventCap: 2000, forming })
          stagedMemo.set(memoKey, { lastBarTime, paramsKey, formingKey })
          // this symbol's forming state is now authoritative for the sweep
          processedSymbols.add(sym.symbolId)
          // Anatomy annotation (step 4 of the VP Anatomies port): the classifier
          // describes the displayed profile AS OF the last confirmed close, so
          // the tag is stamped ONLY onto MEGA_UP events born on that same bar —
          // back-filled historical rows must not carry today's anatomy (it did
          // not exist when they fired). The tag is display-only: id and event
          // logic are unchanged, anatOn=false keeps the detail byte-identical.
          const lastBarMs = confirmed[confirmed.length - 1].time
          const anatTag = anatomyTag(eng.profile?.anatomy ?? null)
          for (const ev of eng.events) {
            if (ev.type !== 'MEGA_UP') continue
            const barTimeSec = Math.floor(ev.time / 1000)
            if (barTimeSec < minBarSec) continue // expired — see minBarSec above
            // id carries barTime in SECONDS — same unit as the barTime column
            // (Bar.time is ms at the engine boundary; the DB stores seconds)
            const id = `${sym.symbolId}|${interval}|${barTimeSec}|MEGA_UP`
            if (!rows.has(id)) {
              rows.set(id, {
                id,
                symbolId: sym.symbolId,
                ticker: sym.ticker,
                interval,
                barTime: barTimeSec,
                type: 'MEGA_UP',
                price: ev.price,
                detail: ev.time === lastBarMs && anatTag ? `${ev.detail} · ${anatTag}` : ev.detail,
              })
            }
          }
          // forming "формируется" row: one per symbol|bar, created once,
          // refreshed (detail/price) on every sweep while it keeps forming.
          // Buyer-feed scope: only the UP side alerts here (a forming seller
          // stays a chart-only hollow red triangle); the row price is the
          // forming bar's CURRENT close — what the trader actually watches —
          // not the triangle's low/high anchor.
          if (eng.formingMega && eng.formingMega.side === 'up' && forming) {
            const fm = eng.formingMega
            const barTimeSec = Math.floor(fm.barTime / 1000)
            const id = `${sym.symbolId}|${interval}|${barTimeSec}|FORMING`
            formingRows.set(id, {
              id,
              symbolId: sym.symbolId,
              ticker: sym.ticker,
              interval,
              barTime: barTimeSec,
              type: 'MEGA_UP_FORMING',
              price: forming.close,
              detail: `${fm.detail} (порог ${fm.thr}x, подтверждается закрытием дня)`,
            })
          }
        } catch {
          // instrument-level failure (empty series, provider down) — skip quietly
        }
      }
    }
  })
  await Promise.all(workers)

  const { db } = await import('@/lib/db')

  // retention prune once an hour — ticks must increment on EVERY sweep,
  // otherwise a quiet market (empty result sets → early skips) never prunes
  state.ticks++
  if (state.ticks % 20 === 0) {
    await db.signalEvent
      .deleteMany({ where: { createdAt: { lt: new Date(Date.now() - KEEP_DAYS * 86_400_000) } } })
      .catch(() => {})
  }

  if (rows.size > 0) {
    const fresh = [...rows.values()]
    // pre-filter existing ids: createMany skipDuplicates is NOT supported by the
    // Prisma SQLite connector (it throws), and per-row create on a duplicate
    // would spam prisma:error logs every sweep — one `id IN (...)` probe keeps
    // the insert conflict-free (sweeps are serialized by the busy-guard)
    const candidateIds = fresh.map((r) => r.id)
    const existing = new Set<string>()
    for (let i = 0; i < candidateIds.length; i += 400) {
      const batch = candidateIds.slice(i, i + 400)
      for (const row of await db.signalEvent.findMany({ where: { id: { in: batch } }, select: { id: true } })) {
        existing.add(row.id)
      }
    }
    const toInsert = fresh.filter((r) => !existing.has(r.id))
    if (toInsert.length > 0) {
      let inserted = toInsert.length
      try {
        const res = await db.signalEvent.createMany({ data: toInsert })
        inserted = res.count
      } catch {
        // a concurrent writer sniped a row between probe and insert — retry the
        // batch per-row (unique-violation creates stay silent-catch'd)
        inserted = 0
        for (const r of toInsert) {
          try {
            await db.signalEvent.create({ data: r })
            inserted++
          } catch {
            // already in the feed
          }
        }
      }
      if (inserted > 0) {
        const sample = toInsert
          .slice(0, 6)
          .map((r) => `${r.ticker}@${r.interval}`)
          .join(', ')
        console.log(`[signal-monitor] MEGA_UP: +${inserted} new (sample: ${sample}${toInsert.length > 6 ? '…' : ''})`)
      }
      // Safety net: if freshly detected rows could NOT be persisted (DB outage),
      // the memo must not remember those keys as done — clear it so the next
      // sweep re-runs every key and re-inserts (ids are idempotent). A partial
      // per-row failure means the DB is broken, not that rows already exist (the
      // `existing` pre-filter above already removed known duplicates).
      if (inserted < toInsert.length) {
        lastProcessed.clear()
        stagedMemo.clear()
      }
    }
  }

  // FORMING rows («формируется»): upsert the live probe state of every symbol
  // processed this sweep. create = first sighting (createdAt sticks → exactly
  // one client toast); update refreshes detail/price as volume accumulates —
  // the client's seen-bookkeeping is keyed by id, so refreshes NEVER re-toast.
  let formingFresh = 0
  if (formingRows.size > 0) {
    const sample: string[] = []
    for (const row of formingRows.values()) {
      try {
        const ex = await db.signalEvent.findUnique({ where: { id: row.id }, select: { detail: true, price: true } })
        if (ex) {
          if (ex.detail !== row.detail || Math.abs(ex.price - row.price) > 1e-9) {
            await db.signalEvent.update({ where: { id: row.id }, data: { detail: row.detail, price: row.price } })
          }
        } else {
          await db.signalEvent.create({ data: row })
          formingFresh++
          if (sample.length < 6) sample.push(`${row.ticker}@${row.interval}`)
        }
      } catch {
        // DB hiccup/outage: forget every key so the next sweep retries (same
        // safety-net rule as the MEGA_UP inserts above)
        lastProcessed.clear()
        stagedMemo.clear()
        break
      }
    }
    if (sample.length > 0) {
      console.log(`[signal-monitor] FORMING: +${formingFresh} new (sample: ${sample.join(', ')})`)
    }
  }

  // Resolution: a processed symbol's forming state is authoritative. Any
  // MEGA_UP_FORMING row of a processed symbol that is NOT in the current
  // forming set is resolved — either the day confirmed (a confirmed MEGA_UP
  // row replaces it) or the gates degraded before the bell and the provisional
  // alert is honestly withdrawn. Unprocessed (memo-hit) symbols keep their
  // rows: their forming data did not change, so their probe verdict is
  // unchanged — deleting their rows would resurrect-retoast on every tick.
  if (processedSymbols.size > 0) {
    await db.signalEvent
      .deleteMany({
        where: {
          type: 'MEGA_UP_FORMING',
          symbolId: { in: [...processedSymbols] },
          id: { notIn: [...formingRows.keys()] },
        },
      })
      .catch(() => {})
  }
  // Все записи свипа прошли успешно — только теперь фиксируем memo
  for (const [k, v] of stagedMemo) lastProcessed.set(k, v)
}

function tick(state: MonitorState): void {
  if (state.busy) return
  state.busy = true
  void (async () => {
    try {
      await sweep(state)
    } catch {
      // never let the monitor crash the process
    } finally {
      state.busy = false
    }
  })()
}

export function ensureSignalMonitor(): void {
  if (g.__moexSignalMonitor) return
  const state: MonitorState = { timer: null, busy: false, ticks: 0, paramsCache: null }
  g.__moexSignalMonitor = state
  state.timer = setInterval(() => tick(state), TICK_MS)
  state.timer.unref?.()
  console.log('[signal-monitor] started: MEGA_UP buyer sweep over the whole universe (1D) every 30s → /api/signals')
  // first sweep after a short warm-up so the boot does not compete with the
  // initial quotes/candles burst
  setTimeout(() => tick(state), 8_000).unref?.()
}
