import { Bar, SymbolInfo } from './types'
import { allSymbols, findSymbol } from './universes'
import { corrOfReturns } from './flow-structure'
import { fetchProviderCandles, MoexQuote } from './market'


// ---------------------------------------------------------------------------
// Derived real series: aggregate cached intraday bars into higher timeframes.
// The source bars are REAL provider data already stored in SQLite — re-bucketing
// them yields genuine market history (not simulated), so when the providers
// are unreachable the chart still shows real prices. Derived bars are NEVER
// persisted (anti-poisoning rule: they must not collide with official bars).
// ---------------------------------------------------------------------------

const MSK_MS = 3 * 3600 * 1000
const DAY_MS = 86_400_000

/**
 * Trading-day assignment for a bar timestamp (unix ms): the MOEX daily-candle
 * convention (exchange daily interval; T-Bank/Finam daily bars agree) aggregates ALL trades
 * of a calendar date — the unified session 07:00–23:50 МСК trades the same
 * day into the daily bar stamped 00:00 MSK of that date (the Friday bar
 * closes at 23:50 Friday, exactly as TradingView MOEX daily charts show).
 * The previous "evening >= 19:00 belongs to the NEXT trading day" rule made
 * derived 1D bars diverge from official ISS 1D candles (audit #11).
 */
function tradingDayOf(t: number): number {
  return Math.floor((t + MSK_MS) / DAY_MS)
}

/** Aggregate intraday bars into '1h' (hour buckets, MSK) or '1D' (MOEX trading days). */
export function aggregateBars(bars: Bar[], target: '1h' | '1D'): Bar[] {
  if (bars.length === 0) return []
  const sorted = [...bars].sort((a, b) => a.time - b.time)
  interface Acc {
    time: number
    open: number
    high: number
    low: number
    close: number
    volume: number
    // реальное buy/sell разбиение агрегируется только когда ОН ЕСТЬ у ВСЕХ
    // исходных баров группы — смесь реальных и оценённых баров в один ряд
    // дала бы полуфабрикат вместо честного атрибуции (частичное поле
    // роняется: движок для такого бара честно остаётся на оценке)
    volumeBuy: number | undefined
    volumeSell: number | undefined
  }
  const groups = new Map<number, Acc>()
  for (const b of sorted) {
    const key =
      target === '1h'
        ? Math.floor((b.time + MSK_MS) / 3_600_000) * 3_600_000 - MSK_MS
        : tradingDayOf(b.time) * DAY_MS - MSK_MS // 00:00 MSK of the trading day
    const g = groups.get(key)
    if (!g) {
      groups.set(key, {
        time: key,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
        volumeBuy: b.volumeBuy,
        volumeSell: b.volumeSell,
      })
    } else {
      g.high = Math.max(g.high, b.high)
      g.low = Math.min(g.low, b.low)
      g.close = b.close
      g.volume += b.volume
      g.volumeBuy = g.volumeBuy != null && b.volumeBuy != null ? g.volumeBuy + b.volumeBuy : undefined
      g.volumeSell = g.volumeSell != null && b.volumeSell != null ? g.volumeSell + b.volumeSell : undefined
    }
  }
  return [...groups.values()].map((g) => ({
    time: g.time,
    open: g.open,
    high: g.high,
    low: g.low,
    close: g.close,
    volume: g.volume,
    ...(g.volumeBuy != null && g.volumeSell != null ? { volumeBuy: g.volumeBuy, volumeSell: g.volumeSell } : {}),
  })).sort((a, b) => a.time - b.time)
}

// ---------------------------------------------------------------------------
// Confirmed-bar boundary — Pine barstate.isconfirmed parity (audit, engine §1)
//
// Pine gates every event behind barstate.isconfirmed: breaks, sweeps, touches,
// VFL and Climax/Mega may only fire on a CLOSED bar. Both live providers
// (Finam, T-Bank) append the still-forming bar to the series with partial
// volume — feeding it into the engine made levels vanish EARLIER than in
// TradingView during the session. The forming tail bar is therefore split
// off at every engine boundary; display (chart) keeps it.
// ---------------------------------------------------------------------------

const INTERVAL_MS: Record<string, number> = {
  '1D': DAY_MS,
  '1h': 3_600_000,
  '10m': 600_000,
}

/**
 * Split a provider series into CONFIRMED (closed) bars and the optional
 * still-forming tail bar.
 *
 * Both providers stamp bars at OPEN time (intraday at the bar open, daily at
 * 00:00 MSK of the session date), so `open + interval duration <= now` is a
 * provider-agnostic completeness rule: the bar is confirmed once its END time
 * has passed. For 1D that means the session day is confirmed after midnight
 * MSK — conservative by design, it never processes a partial daily close.
 */
export function splitConfirmedBars(
  bars: Bar[],
  interval: string,
  nowMs = Date.now(),
): { confirmed: Bar[]; forming: Bar | null } {
  const ivMs = INTERVAL_MS[interval] ?? 0
  if (bars.length === 0 || ivMs === 0) return { confirmed: bars, forming: null }
  const lastBar = bars[bars.length - 1]
  if (lastBar.time + ivMs > nowMs) {
    return { confirmed: bars.slice(0, -1), forming: lastBar }
  }
  return { confirmed: bars, forming: null }
}

// ---------------------------------------------------------------------------
// Public data service with DB caching (MOEX TQBR equities — Russian market,
// providers: Finam primary → T-Bank reserve)
// ---------------------------------------------------------------------------

export interface CandleSet {
  bars: Bar[]
  source: string
  live: boolean // true = fresh from provider this request
  error?: string
}

const MAX_DB_BARS = 2200

// ---------------------------------------------------------------------------
// Stale-while-revalidate + single-flight provider fetches.
//
// Before this layer every getCandles() call paid the full provider-chain
// latency whenever the live providers stalled (observed: 8-16s blocking
// analysis/scan requests while the providers were unreachable). Now:
//   1. a cached series fresh within SWR_BUDGET_MS is served INSTANTLY and a
//      throttled background fetch keeps it current (one kick per 30s per key);
//   2. a stale cache races the provider fetch against a short blocking cap —
//      on timeout the cache wins and the fetch finishes in the background;
//   3. concurrent fetches for the same symbol@interval share one promise
//      (single-flight) — scanner, refresher and UI probes never duplicate
//      provider work or hammer a struggling feed.
// ---------------------------------------------------------------------------

/** How long a cached series may be served instantly. Bars are stamped at
 * OPEN time, so the budget must cover the bar duration plus the refresher
 * rotation slack (universe size × 20s). */
const SWR_BUDGET_MS: Record<string, number> = {
  '1D': 30 * 3_600_000, // daily bar opens 00:00 MSK; 30h also covers weekends
  '1h': 20 * 3_600_000, // overnight gap (~7h, 23:50→07:00) is served from cache instantly
  '10m': 30 * 60_000, // during the session the refresher keeps bars fresh
}
const SWR_BLOCK_MS = 2_500 // max time a request may wait for a live provider when cache is stale
const SWR_KICK_MS = 30_000 // min gap between background refresh kicks per key

// Trading-session gate for the SWR layer (аудит, приоритет 3.2): bars can only
// change while MOEX is open. Outside the session a stale cache used to pay the
// full SWR_BLOCK_MS race on EVERY request (weekends/nights: each probe waited
// up to 2.5s). Now the stale-cache fast path also applies when no bar could
// possibly have appeared — the background kick keeps the series current.
// Unified MOEX equity schedule (МСК, Mon–Fri): предторговый период 06:00,
// единая сессия 07:00–23:50 (бары печатаются с 07:00, до 06:00 торгов нет);
// a holiday weekday still blocks — acceptable for a freshness heuristic.
const MSK_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Moscow',
  hour: '2-digit',
  minute: '2-digit',
  weekday: 'short',
  hour12: false,
})

export function isMoexSessionLikelyOpen(now = Date.now()): boolean {
  try {
    const parts = MSK_FMT.formatToParts(now)
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
    const wd = get('weekday')
    if (wd === 'Sat' || wd === 'Sun') return false
    const mins = Number(get('hour')) * 60 + Number(get('minute'))
    if (!Number.isFinite(mins)) return true
    // 07:00 — открытие единой сессии (предторговый период с 06:00 сделок не
    // печатает); 23:55 — запас после конца торгов в 23:50
    return mins >= 7 * 60 && mins <= 23 * 60 + 55
  } catch {
    return true // Intl unavailable → прежнее поведение (без допущений)
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface ProviderFetch {
  bars: Bar[]
  provider: string
}

const inflight = new Map<string, Promise<ProviderFetch | null>>()

/**
 * Fetch fresh bars from the provider chain (Finam primary → T-Bank reserve) and
 * persist them. Joins an already-running fetch for the same key instead of
 * duplicating it; NEVER rejects — failures resolve to null so callers can
 * fall down the chain (cache → derived → honest degradation).
 */
function fetchAndIngest(symbolId: string, interval: string): Promise<ProviderFetch | null> {
  const key = `${symbolId}@${interval}`
  const running = inflight.get(key)
  if (running) return running
  const p: Promise<ProviderFetch | null> = (async () => {
    try {
      const sym = findSymbol(symbolId)
      if (!sym) return null
      const res = await fetchProviderCandles(sym.ticker, interval)
      const { db } = await import('@/lib/db')
      await ingestProviderBars(db, sym, interval, res.bars, res.provider)
      // REAL buy/sell attribution enrich (T-Bank) — background, best-effort:
      // Финам (первичный) разбиение не даёт, а Т-Банк свечи содержат
      // volumeBuy/volumeSell. Без этого прохода при живом Финаме Т-Банк
      // вообще не вызывался бы и профиль остался бы на оценке навсегда.
      void enrichAttribution(symbolId, interval).catch(() => {})
      return { bars: res.bars, provider: res.provider }
    } catch {
      return null
    }
  })()
  inflight.set(key, p)
  void p.finally(() => {
    if (inflight.get(key) === p) inflight.delete(key)
  }).catch(() => {})
  return p
}

const lastKickAt = new Map<string, number>()

/** Throttled fire-and-forget refresh for the SWR fast path (cache was fresh,
 * no need to block, just keep the series current). */
function kickBackgroundRefresh(symbolId: string, interval: string): void {
  const key = `${symbolId}@${interval}`
  const now = Date.now()
  if (now - (lastKickAt.get(key) ?? 0) < SWR_KICK_MS) return
  lastKickAt.set(key, now)
  void fetchAndIngest(symbolId, interval).catch(() => {})
}

interface CachedSeries {
  bars: Bar[]
  lastSec: number
  provLabel: string
}

/** Honest provider label from a stored symbolMeta.source value: known real
 * providers pass through — incl. the LEGACY 'moex-iss' (the ISS provider is
 * removed from the project, but bars genuinely ingested by it back in the
 * day keep their honest provenance label; no request ever goes to it now).
 * A LEGACY 'synthetic' poison row must stay labeled synthetic — relabeling
 * it a real provider would defeat the analysis/scan/HTF synthetic guards
 * and let the engine compute on fabricated bars (audit, data §5).
 * Absent/unknown meta (real legacy bars without a meta row) degrades to the
 * legacy reserve label instead of impersonating a live provider. */
function providerLabelOf(src: string | null | undefined): string {
  if (src === 't-bank' || src === 'moex-iss' || src === 'finam') return src
  if (src && src.toLowerCase().includes('synthetic')) return `synthetic-legacy (${src})`
  return 'moex-iss'
}

/** Cached REAL bars for one interval key + the honest provider label of who
 * produced them. Provenance is stored PER-INTERVAL as a SymbolMeta row with
 * id = "moex:SBER@1D" (audit #7): the old per-symbol-only label mixed the
 * timeframes — one interval's ingest overwrote the label every other interval
 * displayed. The legacy per-symbol row (id = "moex:SBER") is the fallback for
 * caches written before this fix. */
async function loadCachedSeries(
  db: import('@prisma/client').PrismaClient,
  symbolId: string,
  dbKey: string,
  lim: number,
): Promise<CachedSeries | null> {
  const count = await db.candle.count({ where: { symbolId: dbKey } })
  if (count === 0) return null
  const [metaIv, metaSym] = await Promise.all([
    db.symbolMeta.findUnique({ where: { id: dbKey }, select: { source: true } }),
    db.symbolMeta.findUnique({ where: { id: symbolId }, select: { source: true } }),
  ])
  const provLabel = providerLabelOf(metaIv?.source ?? metaSym?.source)
  const tail = await db.candle.findMany({
    where: { symbolId: dbKey },
    orderBy: { time: 'asc' },
    skip: Math.max(0, count - lim),
    // volumeBuy/volumeSell: реальное buy/sell разбиение T-Bank — парой NULL
    // или парой заполнены; маппинг ниже не выпускает половинные пары в Bar
    select: { time: true, open: true, high: true, low: true, close: true, volume: true, volumeBuy: true, volumeSell: true },
  })
  const bars = tail.map((c) => ({
    time: c.time * 1000,
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    volume: c.volume,
    // колонки BigInt (SQLite BIGINT): объёмы высокооборотных бумаг (SGZH ~4,3 млрд
    // акций/день) превышают Int32 — на границе БД→Bar конвертируем в number (объёмы
    // всегда ≪ 2^53, точность целого сохраняется)
    ...(c.volumeBuy != null && c.volumeSell != null
      ? { volumeBuy: Number(c.volumeBuy), volumeSell: Number(c.volumeSell) }
      : {}),
  }))
  return { bars, lastSec: tail[tail.length - 1]?.time ?? 0, provLabel }
}

export async function getCandles(symbolId: string, interval: string, limit: number): Promise<CandleSet> {
  const sym = findSymbol(symbolId)
  if (!sym) throw new Error(`Unknown symbol ${symbolId}`)
  const reqLimit = Number.isFinite(limit) ? limit : 500
  const lim = Math.max(120, Math.min(2000, reqLimit)) // 2000 = Pine replay depth
  const { db } = await import('@/lib/db')
  // interval-scoped cache key: "moex:SBER@1D" — daily and intraday bars live side by side
  const dbKey = `${symbolId}@${interval}`

  // 1) cached REAL bars for this interval key (SWR layer)
  const cached = await loadCachedSeries(db, symbolId, dbKey, lim)

  // 2) fresh-enough cache → serve instantly; a throttled background refresh
  //    keeps the series current without blocking the request
  const budget = SWR_BUDGET_MS[interval] ?? 0
  if (cached && Date.now() - cached.lastSec * 1000 <= budget) {
    kickBackgroundRefresh(symbolId, interval)
    return { bars: cached.bars, source: `${cached.provLabel} (cached)`, live: false }
  }

  // 2b) вне торговой сессии новый бар не может появиться (аудит): устаревший
  //     кэш отдаётся мгновенно, обновление уходит в фон — запрос больше не
  //     платит до 2.5 с за блокирующую гонку с провайдером
  if (cached && !isMoexSessionLikelyOpen()) {
    kickBackgroundRefresh(symbolId, interval)
    return { bars: cached.bars, source: `${cached.provLabel} (cached)`, live: false }
  }

  // 3) stale or empty cache → race the provider chain against a short blocking
  //    cap: on timeout the cached series wins and the fetch finishes in the
  //    background (single-flight keeps it alive for the next request)
  const raced = await Promise.race([
    fetchAndIngest(symbolId, interval),
    sleep(SWR_BLOCK_MS).then(() => null),
  ])
  if (raced && raced.bars.length > 0) {
    return { bars: raced.bars.slice(-lim), source: raced.provider, live: true }
  }
  if (cached) {
    return {
      bars: cached.bars,
      source: `${cached.provLabel} (cached)`,
      live: false,
      error: 'Live providers unreachable or slow — serving cache, refresh continues in background',
    }
  }

  // 4) cold path (no cache at all): wait out the single-flight fetch fully —
  //    real data is required before derived/synthetic fallbacks may apply
  const full = await fetchAndIngest(symbolId, interval)
  if (full && full.bars.length > 0) {
    return { bars: full.bars.slice(-lim), source: full.provider, live: true }
  }

  // derived real series: re-bucket cached intraday bars into the requested
  // timeframe (1h→1D / 10m→1h / 10m→1D). The bars are genuine MOEX market
  // data already in SQLite — aggregating them is the last REAL-data layer
  // before the honest empty degradation below.
  if (interval === '1D' || interval === '1h') {
    const srcIntervals = interval === '1D' ? ['1h', '10m'] : ['10m']
    for (const srcIv of srcIntervals) {
      const srcKey = `${symbolId}@${srcIv}`
      const srcCount = await db.candle.count({ where: { symbolId: srcKey } })
      if (srcCount < 30) continue
      // provenance of the DERIVED series = provenance of the SOURCE interval's
      // cache (per-interval row first, legacy per-symbol row as fallback)
      const metaSrc =
        (await db.symbolMeta.findUnique({ where: { id: srcKey }, select: { source: true } })) ??
        (await db.symbolMeta.findUnique({ where: { id: symbolId }, select: { source: true } }))
      const provLabel = providerLabelOf(metaSrc?.source)
      const tail = await db.candle.findMany({
        where: { symbolId: srcKey },
        orderBy: { time: 'asc' },
        skip: Math.max(0, srcCount - MAX_DB_BARS),
      })
      const srcBars: Bar[] = tail.map((c) => ({ time: c.time * 1000, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume }))
      const agg = aggregateBars(srcBars, interval)
      if (agg.length >= 30) {
        return {
          bars: agg.slice(-lim),
          source: `${provLabel} (cached, ${srcIv}→${interval})`,
          live: false,
          error: 'Live providers unreachable — serving derived series from cached intraday bars',
        }
      }
    }
  }

  // last resort: HONEST EMPTY degradation — no synthetic data is ever served
  // (project doctrine: fabricated bars would poison levels/ATR and deceive the
  // trader). An intraday request must never receive the DAILY series
  // re-labelled as 1h/10m: wrong time axis, wrong ATR/levels and one-day
  // holes on an intraday chart (audit #2).
  return {
    bars: [],
    source: 'none',
    live: false,
    error:
      interval === '1D'
        ? 'Нет реальных данных: провайдеры (Финам, Т-Банк) недоступны и кеш пуст'
        : 'Нет реальных данных для интрадей-интервала: провайдеры недоступны и кеш пуст',
  }
}

/**
 * Persist REAL provider bars and refresh the symbol metadata (source label,
 * last fetch/bar time). Used by both the request path (getCandles) and the
 * background refresher — synthetic/derived bars never go through here.
 */
async function ingestProviderBars(
  db: import('@prisma/client').PrismaClient,
  sym: SymbolInfo,
  interval: string,
  bars: Bar[],
  provider: string,
): Promise<void> {
  const dbKey = `${sym.symbolId}@${interval}`
  // One-time intraday convention migration (Finam integration 2026-12-12):
  // the legacy ISS/T-Bank intraday series carries pre-unified-session stamps
  // (MSK 06:00 bars, an occasional 02:00 MSK orphan) that Finam does not
  // produce — a plain merge would interleave phantom bars into the volume
  // profile/ATR. On the FIRST Finam ingest of a key drop the stale legacy
  // series and let the full Finam backfill replace it. 1D needs NO migration:
  // Finam daily stamps collide 1:1 with the ISS 00:00-MSK convention
  // (volumes verified same-session, 0.03% feed diff).
  if (provider === 'finam' && interval !== '1D') {
    const [legacy, legacyCount] = await Promise.all([
      db.symbolMeta.findUnique({ where: { id: dbKey }, select: { source: true } }),
      db.candle.count({ where: { symbolId: dbKey } }),
    ])
    const legacySrc = legacy?.source ?? ''
    // replace when ANY legacy series exists: a non-finam meta row, OR rows
    // without a per-interval meta row at all (the 74d7abc restore carried
    // only the per-symbol row — the SBER@1h merge slipped past the first
    // version of this guard and interleaved phantom pre-session stamps)
    if (legacyCount > 0 && legacySrc !== 'finam') {
      await db.candle.deleteMany({ where: { symbolId: dbKey } })
      console.log(`[finam] ${dbKey}: legacy ${legacySrc || 'без meta-строки'} intraday series replaced with the Finam backfill (bar-stamp convention)`)
    }
  }
  await persistBars(db, dbKey, bars)
  const lastBarSec = Math.floor((bars[bars.length - 1]?.time ?? 0) / 1000)
  await db.symbolMeta.upsert({
    where: { id: sym.symbolId },
    create: {
      id: sym.symbolId,
      universe: sym.universe,
      ticker: sym.ticker,
      name: sym.name,
      currency: sym.currency,
      priceStep: sym.priceStep,
      source: provider,
      lastFetchAt: new Date(),
      lastBarTime: lastBarSec,
    },
    update: {
      lastFetchAt: new Date(),
      lastBarTime: lastBarSec,
      // the honest provider label must track WHO produced the latest bars —
      // leaving the create-time value froze the DB at moex-iss forever, even
      // after the feed had switched to T-Bank (audit, data §2.3)
      source: provider,
    },
  })
  // per-interval provenance (audit #7): the cached series under this exact
  // "symbolId@interval" key remembers its own producer — the per-symbol row
  // above is overwritten by whichever interval was ingested last and cannot
  // be trusted for a specific series
  await db.symbolMeta.upsert({
    where: { id: dbKey },
    create: {
      id: dbKey,
      universe: sym.universe,
      ticker: sym.ticker,
      name: sym.name,
      currency: sym.currency,
      priceStep: sym.priceStep,
      source: provider,
      lastFetchAt: new Date(),
      lastBarTime: lastBarSec,
    },
    update: { lastFetchAt: new Date(), lastBarTime: lastBarSec, source: provider },
  })
}

async function persistBars(db: import('@prisma/client').PrismaClient, dbKey: string, bars: Bar[]): Promise<void> {
  if (bars.length === 0) return
  // dedupe within the batch (unique [symbolId,time] constraint)
  const byTime = new Map<number, Bar>()
  for (const b of bars) byTime.set(Math.floor(b.time / 1000), b)
  const unique = [...byTime.entries()].map(([time, b]) => ({ b, time }))
  // Fetch existing rows WITH their values: the newest candle keeps mutating
  // (Close/High/Low/Volume change until the bar closes), so cached rows must
  // be UPDATED, not just skipped — insert-only left stale last bars in the
  // cache and corrupted intraday aggregation (audit, problem №1).
  const existing = await db.candle.findMany({
    where: { symbolId: dbKey, time: { in: unique.map((u) => u.time) } },
    select: { time: true, open: true, high: true, low: true, close: true, volume: true, volumeBuy: true, volumeSell: true },
  })
  const have = new Map(existing.map((e) => [e.time, e]))
  const freshRows: Array<{
    symbolId: string
    time: number
    open: number
    high: number
    low: number
    close: number
    volume: number
    volumeBuy: bigint | null
    volumeSell: bigint | null
  }> = []
  const staleRows: Array<{ time: number; b: Bar }> = []
  const dbAttr = (b: Bar): { volumeBuy: bigint | null; volumeSell: bigint | null } => ({
    // половинная пара в NULL целиком: движок честно остаётся на оценке.
    // Колонки BigInt — значения >= 2^31 (SGZH) законны, пишем BigInt
    volumeBuy: b.volumeBuy != null && b.volumeSell != null ? BigInt(Math.round(b.volumeBuy)) : null,
    volumeSell: b.volumeBuy != null && b.volumeSell != null ? BigInt(Math.round(b.volumeSell)) : null,
  })
  for (const u of unique) {
    const ex = have.get(u.time)
    const attr = dbAttr(u.b)
    if (!ex) {
      freshRows.push({
        symbolId: dbKey,
        time: u.time,
        open: u.b.open,
        high: u.b.high,
        low: u.b.low,
        close: u.b.close,
        volume: u.b.volume,
        volumeBuy: attr.volumeBuy,
        volumeSell: attr.volumeSell,
      })
    } else {
      // сравнение пар строго в BigInt (аудит 2026-12-15): `5n !== 5` всегда
      // истинно, из-за чего каждая строка с парой считалась «stale» и
      // перезаписывалась при каждом рефреше (~2000 updateMany впустую)
      const exBuy = ex.volumeBuy != null ? BigInt(ex.volumeBuy) : null
      const exSell = ex.volumeSell != null ? BigInt(ex.volumeSell) : null
      const ohlcvChanged =
        ex.open !== u.b.open ||
        ex.high !== u.b.high ||
        ex.low !== u.b.low ||
        ex.close !== u.b.close ||
        ex.volume !== u.b.volume
      const incomingHasPair = u.b.volumeBuy != null && u.b.volumeSell != null
      const attrChanged = exBuy !== attr.volumeBuy || exSell !== attr.volumeSell
      // Ряд переписывается только при реальном изменении OHLCV или когда вход
      // несёт ВАЛИДНУЮ пару. Финам-рефреш с неизменным OHLCV и без пары не
      // стирает реальное разбиение T-Bank (аудит 2026-12-15: «stale» срабатывал
      // на каждом обогащённом баре — пары жили ~1 минуту до следующего
      // Finam-инжеста, плюс ~2000 лишних updateMany за проход).
      if (ohlcvChanged || (attrChanged && incomingHasPair)) staleRows.push({ time: u.time, b: u.b })
    }
  }
  if (freshRows.length > 0) {
    await db.candle.createMany({ data: freshRows })
  }
  // upsert semantics for the mutated (usually still-forming) bars — typically
  // just the last one or two rows per refresh; batched in one transaction so
  // a mass backfill is a single commit, not N sequential round-trips (audit #11)
  if (staleRows.length > 0) {
    await db.$transaction(
      staleRows.map((s) => {
        const attr = dbAttr(s.b)
        return db.candle.updateMany({
          where: { symbolId: dbKey, time: s.time },
          data: {
            open: s.b.open,
            high: s.b.high,
            low: s.b.low,
            close: s.b.close,
            volume: s.b.volume,
            // Finam-обновление существующего ряда должно РОНЯТЬ старое
            // разбиение T-Bank, а не оставлять его с новыми OHLCV
            volumeBuy: attr.volumeBuy,
            volumeSell: attr.volumeSell,
          },
        })
      }),
    )
  }
  // prune old bars beyond cap
  const count = await db.candle.count({ where: { symbolId: dbKey } })
  if (count > MAX_DB_BARS + 200) {
    const oldest = await db.candle.findMany({ where: { symbolId: dbKey }, orderBy: { time: 'asc' }, take: count - MAX_DB_BARS, select: { id: true } })
    await db.candle.deleteMany({ where: { id: { in: oldest.map((o) => o.id) } } })
  }
}

// ---------------------------------------------------------------------------
// REAL buy/sell attribution enrichment (T-Bank GetCandles volumeBuy/volumeSell)
//
// Finam — ПЕРВИЧНЫЙ candle-провайдер, и его bars API не несёт buy/sell
// разбиения, тогда как T-Bank GetCandles отдаёт volumeBuy/volumeSell (введено
// 2026-12-13 «реальный attribution»). В устойчивом состоянии Финам отвечает,
// резерв Т-Банка не срабатывает, и объёмный профиль остался бы на оценке
// навсегда. Этот фоновый проход мёржит ТОЛЬКО пару volumeBuy/volumeSell в
// уже лежащие в БД бары (OHLCV не трогается — пара используется как доля
// buy/(buy+sell), расхождения объёмов фидов на неё не влияют). Кулдаун на
// ключ 30 мин делает проход практически бесплатным; сбои молчаливы
// (best-effort) — бары без пары честно остаются на оценке profAttr.
// ---------------------------------------------------------------------------
const ATTR_ENRICH_COOLDOWN_MS = 30 * 60_000
const attrEnrichAt = new Map<string, number>()

async function enrichAttribution(symbolId: string, interval: string): Promise<void> {
  const key = `${symbolId}@${interval}`
  const now = Date.now()
  if (now - (attrEnrichAt.get(key) ?? 0) < ATTR_ENRICH_COOLDOWN_MS) return
  if (!process.env.TINKOFF_TOKEN?.trim()) return
  attrEnrichAt.set(key, now) // одна попытка на кулдаун (успешная или нет)
  try {
    const { fetchTinkoffCandles, isTinkoffInstrumentError } = await import('./tinkoff')
    let tbBars: Bar[]
    try {
      tbBars = await fetchTinkoffCandles(symbolId.slice('moex:'.length), interval)
    } catch (e) {
      // бумаг нет на Т-Банке (GAZPP) — известный пустой ряд, не шумим в лог
      if (isTinkoffInstrumentError(e)) return
      throw e
    }
    const attr = new Map<number, { volumeBuy: number; volumeSell: number }>()
    for (const b of tbBars) {
      if (b.volumeBuy != null && b.volumeSell != null) {
        attr.set(Math.floor(b.time / 1000), { volumeBuy: b.volumeBuy, volumeSell: b.volumeSell })
      }
    }
    if (attr.size === 0) return
    const { db } = await import('@/lib/db')
    // только ряды БЕЗ разбиения: уже обогащённые не переписываем
    const rows = await db.candle.findMany({
      where: { symbolId: key, volumeBuy: null },
      select: { id: true, time: true },
      orderBy: { time: 'desc' },
      take: 2200,
    })
    const updates = rows
      .filter((r) => attr.has(r.time))
      .map((r) => {
        const a = attr.get(r.time)!
        return db.candle.update({ where: { id: r.id }, data: { volumeBuy: BigInt(a.volumeBuy), volumeSell: BigInt(a.volumeSell) } })
      })
    // чанкованные транзакции: до ~2000 одиночных обновлений — одним коммитом
    // на 500 стейтментов; SQLite в фоновом темпе это выдерживает спокойно
    for (let i = 0; i < updates.length; i += 500) {
      await db.$transaction(updates.slice(i, i + 500))
    }
    if (updates.length > 0) {
      console.log(`[attr] ${key}: +${updates.length} bars enriched with real buy/sell (T-Bank)`)
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (!msg.includes('circuit breaker') && !msg.includes('auth failed') && !msg.includes('token')) {
      console.warn(`[attr] ${key} enrich skipped: ${msg.slice(0, 160)}`)
    }
  }
}

// ---------------------------------------------------------------------------
// Background maintenance helpers (used by the refresher, see lib/refresher)
// ---------------------------------------------------------------------------

/**
 * Try to fetch fresh bars for one symbol/interval via the provider chain
 * (Finam Trade API primary → T-Bank Invest API reserve) and persist them.
 * Returns the bar count on success, null on any failure (breaker, network).
 * Persists ONLY real provider data — synthetic never reaches the DB.
 * Goes through the shared single-flight wrapper, so a refresher tick never
 * duplicates an already-running request-path fetch for the same key.
 */
export async function refreshSymbolCandles(symbolId: string, interval: string): Promise<number | null> {
  if (!findSymbol(symbolId)) return null
  const res = await fetchAndIngest(symbolId, interval)
  return res ? res.bars.length : null
}

/**
 * Last-resort header quote: derive the last price from cached REAL candles
 * when both live providers (Finam, T-Bank) are unreachable.
 * Prev close = last bar of the previous MSK calendar day (approximation of
 * the official previous close; good enough for a degraded-mode badge).
 */
export async function deriveQuoteFromCandles(symbolId: string): Promise<MoexQuote | null> {
  const sym = findSymbol(symbolId)
  if (!sym) return null
  const { db } = await import('@/lib/db')
  for (const iv of ['1h', '10m', '1D']) {
    const key = `${sym.symbolId}@${iv}`
    const count = await db.candle.count({ where: { symbolId: key } })
    if (count < 2) continue
    const take = iv === '1D' ? 30 : 200
    const tail = await db.candle.findMany({ where: { symbolId: key }, orderBy: { time: 'desc' }, take })
    const bars: Bar[] = tail
      .reverse()
      .map((c) => ({ time: c.time * 1000, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume }))
    const last = bars[bars.length - 1]
    const mskDay = (t: number) => Math.floor((t + MSK_MS) / DAY_MS)
    let prevClose: number | null = null
    for (let i = bars.length - 2; i >= 0; i--) {
      if (mskDay(bars[i].time) !== mskDay(last.time)) {
        prevClose = bars[i].close
        break
      }
    }
    if (prevClose == null) prevClose = bars[0].open
    const chgPct = prevClose > 0 ? ((last.close - prevClose) / prevClose) * 100 : null
    // day OHLC for the last calendar day present in the series
    let open = last.open
    let high = last.high
    let low = last.low
    let volume = last.volume
    for (let i = bars.length - 2; i >= 0; i--) {
      if (mskDay(bars[i].time) !== mskDay(last.time)) break
      open = bars[i].open
      high = Math.max(high, bars[i].high)
      low = Math.min(low, bars[i].low)
      volume += bars[i].volume
    }
    return {
      secid: sym.ticker,
      last: last.close,
      prev: prevClose,
      chgPct,
      open,
      high,
      low,
      volume,
      value: null,
      fetchedAt: last.time,
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Партия Y1 (tv-research 2026-12-16): выбор партнёра для парного спреда.
// Партнёр — самая коррелированная бумага вселенной по ДНЕВНЫМ доходностям
// общих торговых дней (та же математика corrOfReturns, что у корреляций
// сканера Q1: окно 60, порог связности corrGate, минимум общих дней).
// Отбор идёт по дневным закрытиям из SQLite-кэша — НОЛЬ провайдерских
// вызовов на перебор кандидатов (квота Финама не расходуется); свежая
// серия выбранного партнёра догружается вызывающим кодом одним штатным
// getCandles (SWR-кэш). Снимок вселенной кешируется процессно 5 минут:
// /api/analysis кешируется блобом целиком, отбор нужен только на промахе.
// ---------------------------------------------------------------------------

const SPREAD_PARTNER_TTL_MS = 5 * 60_000
const SPREAD_PARTNER_BARS = 130 // 60-барное окно доходностей + запас
let spreadPartnerCache: { at: number; closes: Map<string, { t: number; c: number }[]> } | null = null

/** Топ-коррелированный сосед цели (symbolId) по дневным доходностям общих
 *  торговых дней. Возвращает null: цель не во вселенной, короткая серия
 *  цели, нет кандидата с corr ≥ corrGate (пары без устойчивой связи не
 *  выдаются за «пару» — честный прочерк, карточка не рисуется). */
export async function selectSpreadPartner(
  targetSymbolId: string,
  targetBars: Bar[],
  opts?: { minCommon?: number; corrGate?: number },
): Promise<{ symbolId: string; ticker: string; corr: number } | null> {
  const minCommon = opts?.minCommon ?? 50
  const corrGate = opts?.corrGate ?? 0.5
  const target = findSymbol(targetSymbolId)
  if (!target || targetBars.length < minCommon + 2) return null
  const now = Date.now()
  if (!spreadPartnerCache || now - spreadPartnerCache.at > SPREAD_PARTNER_TTL_MS) {
    const { db } = await import('@/lib/db')
    const closes = new Map<string, { t: number; c: number }[]>()
    for (const s of allSymbols()) {
      try {
        const rows = await db.candle.findMany({
          where: { symbolId: `${s.symbolId}@1D` },
          orderBy: { time: 'desc' },
          select: { time: true, close: true },
          take: SPREAD_PARTNER_BARS,
        })
        if (rows.length >= minCommon + 2) {
          closes.set(
            s.symbolId,
            rows.reverse().map((r) => ({ t: r.time * 1000, c: r.close })),
          )
        }
      } catch {
        // нечитаемый ряд кандидата — бумага просто не участвует в отборе
      }
    }
    spreadPartnerCache = { at: now, closes }
  }
  // доходности цели по времени бара (ключ — время бара, как в corrOfReturns)
  const targetRets = new Map<number, number>()
  for (let i = 1; i < targetBars.length; i++) {
    const pc = targetBars[i - 1].close
    if (pc > 0 && targetBars[i].close > 0) targetRets.set(targetBars[i].time, targetBars[i].close / pc - 1)
  }
  let best: { symbolId: string; ticker: string; corr: number } | null = null
  for (const [id, ser] of spreadPartnerCache.closes) {
    // цель исключается ЗДЕСЬ: кэш общий для всех тикеров, и исключение только
    // при сборке кэша позволяло следующему тикеру выбрать... самого себя (corr=1)
    if (id === targetSymbolId) continue
    const rets = new Map<number, number>()
    for (let i = 1; i < ser.length; i++) {
      const pc = ser[i - 1].c
      if (pc > 0 && ser[i].c > 0) rets.set(ser[i].t, ser[i].c / pc - 1)
    }
    const r = corrOfReturns(targetRets, rets, minCommon)
    if (r === null || r < corrGate) continue
    if (!best || r > best.corr) best = { symbolId: id, ticker: findSymbol(id)?.ticker ?? id, corr: r }
  }
  return best
}
