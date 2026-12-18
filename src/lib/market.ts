// Market data hub — shared types + provider orchestration for the TQBR
// (Moscow Exchange equities) universe.
//
// Provider priority (user directive 2026-12-13: Finam first, MOEX ISS removed):
//   1. Finam Trade API (PRIMARY) — api.finam.ru, session token auth; the only
//      exchange feed reachable in this sandbox (verified live 2026-12-12:
//      quotes, candles 1D/1h/10m, IMOEX index).
//   2. T-Bank Invest API (reserve) — real MOEX data with identical bar-time
//      conventions; takes over when Finam is down (network/token/quota).
// The former MOEX ISS provider (iss.moex.com) is REMOVED from the project —
// no request is ever sent to it anymore; stored bars/labels keep their
// historical 'moex-iss' provenance where they were genuinely ingested by it.
//
// The chain degrades honestly: when every provider is down the caller falls
// to cached REAL bars / last-known-good snapshots — never to fabricated data.

import { Bar } from './types'

const PROVIDER_PAUSE_MS = 5 * 60_000

export type MoexInterval = '1D' | '1h' | '10m'

export function isMoexInterval(v: string): v is MoexInterval {
  return v === '1D' || v === '1h' || v === '10m'
}

// Общее состояние процесса (globalThis): в production standalone у каждого
// route-бандла свой экземпляр модуля — без этого кэш котировок, брейкеры,
// паузы провайдеров и статус-карточка дублировались между маршрутами
interface MarketSharedState {
  finamCandlePausedUntil: number
  tbCandlePausedUntil: number
  tbQuoteFail: QuoteFailClass
  finamQuoteFail: QuoteFailClass
  finamQuotesPausedUntil: number
  tbQuotesPausedUntil: number
  lastFinamOkAt: number | null
  lastFinamFailAt: number | null
  lastTbOkAt: number | null
  lastTbFailAt: number | null
  lastTbOkSource: string
  lastAutoProbeAt: number
  autoProbeFlight: Promise<void> | null
  quotesCache: { at: number; map: Map<string, MoexQuote>; source?: string } | null
  boardProbe: Promise<QuotesResult | null> | null
  singleCache: Map<string, { at: number; quote: MoexQuote | null }>
  indexCache: { at: number; idx: MoexIndex } | null
}
const gMarketState = globalThis as unknown as { __marketSharedState?: MarketSharedState }
const MKT: MarketSharedState = (gMarketState.__marketSharedState ??= {
  finamCandlePausedUntil: 0,
  tbCandlePausedUntil: 0,
  tbQuoteFail: '',
  finamQuoteFail: '',
  finamQuotesPausedUntil: 0,
  tbQuotesPausedUntil: 0,
  lastFinamOkAt: null,
  lastFinamFailAt: null,
  lastTbOkAt: null,
  lastTbFailAt: null,
  lastTbOkSource: '',
  lastAutoProbeAt: 0,
  autoProbeFlight: null,
  quotesCache: null,
  boardProbe: null,
  singleCache: new Map(),
  indexCache: null,
})

// ---------------------------------------------------------------------------
// Candles — Finam (primary) → T-Bank (reserve)
// ---------------------------------------------------------------------------

export interface ProviderCandles {
  bars: Bar[]
  provider: 'finam' | 't-bank'
}


/**
 * Real candles from the first working provider: Finam Trade API (primary)
 * or T-Bank Invest API (reserve). Both are REAL exchange data with identical
 * bar-time conventions, so callers treat them uniformly.
 */
export async function fetchProviderCandles(ticker: string, interval: string): Promise<ProviderCandles> {
  const now = Date.now()
  // 1) Finam — primary live source
  if (now >= MKT.finamCandlePausedUntil) {
    try {
      const { fetchFinamCandles } = await import('./finam')
      const bars = await fetchFinamCandles(ticker, interval)
      return { bars, provider: 'finam' }
    } catch (e) {
      // instrument-level miss (ticker absent on Finam, empty series) —
      // degrade ONLY this symbol: hand over to the next provider WITHOUT the
      // process-wide 5-min pause, otherwise one exotic ticker starves every
      // other symbol of real data
      const { isFinamInstrumentError } = await import('./finam')
      if (!isFinamInstrumentError(e)) MKT.finamCandlePausedUntil = now + PROVIDER_PAUSE_MS
    }
  }
  // 2) T-Bank Invest API — reserve exchange feed
  if (now >= MKT.tbCandlePausedUntil) {
    try {
      const { fetchTinkoffCandles } = await import('./tinkoff')
      const bars = await fetchTinkoffCandles(ticker, interval)
      return { bars, provider: 't-bank' }
    } catch (e) {
      const { isTinkoffInstrumentError } = await import('./tinkoff')
      if (!isTinkoffInstrumentError(e)) MKT.tbCandlePausedUntil = now + PROVIDER_PAUSE_MS
    }
  }
  // 3) both providers are in their probe-pause windows → fail fast so the
  //    caller falls to the cached/derived layers immediately
  throw new Error('No live provider: Finam and T-Bank are both unreachable (paused)')
}

// ---------------------------------------------------------------------------
// Board quotes (last price, day change, OHLC, turnover)
// ---------------------------------------------------------------------------

export interface MoexQuote {
  secid: string
  last: number | null
  prev: number | null
  chgPct: number | null // percent vs previous close
  open: number | null
  high: number | null
  low: number | null
  volume: number | null // shares traded today
  value: number | null // RUB turnover today
  fetchedAt: number
}

export interface QuotesResult {
  map: Map<string, MoexQuote>
  stale: boolean // true = both live providers failed, serving last-known-good snapshot
  ageMs: number // 0 for fresh data; snapshot age otherwise
  error?: string
  source?: string // 'finam' (primary) or 't-bank' (reserve) — which live feed answered
}

// Последняя причина отказа живых котировок — наружу уходит только
// обезличенная причина («ключ не настроен» / «ключ отклонён» / «недоступен»);
// hosts/stacks/token никогда не покидают сервер. Класс запоминается: прерыватель
// (circuit breaker) маскирует исходную ошибку («circuit breaker open»), поэтому
// «other» не затирает более специфичный класс, а успех сбрасывает его.
type QuoteFailClass = '' | 'no-token' | 'auth' | 'other'

// Provider status tracking for the /api/providers endpoint (Setup tab):
// last success/failure timestamps per provider + the current pause windows.
// State is derived from what the LIVE chain actually observed — not a
// synthetic health check — so the badge never lies about the data the
// trader is seeing.
export interface QuoteProviderStatus {
  id: 'finam' | 'tinkoff'
  primary: boolean
  configured: boolean
  state: 'ok' | 'paused' | 'no-token' | 'auth' | 'other' | 'idle'
  detail: string
  lastOkAt: number | null
  lastFailAt: number | null
}

// чем Т-Банк отвечал последний раз (для честного текста карточки)

const SOURCE_LABELS: Record<string, string> = {
  GetLastPrices: 'лента (резерв)',
  GetAccounts: 'auth-проба',
  GetAssetFundamentals: 'фундаментал',
  GetAssetReports: 'отчёты эмитента',
  GetDividends: 'дивиденды',
  GetOrderBook: 'стакан (резерв)',
  GetCandles: 'атрибуция профиля',
  FindInstrument: 'поиск инструмента',
  GetInstrumentBy: 'поиск инструмента',
}

function humanizeMethod(short: string): string {
  return (
    short
      .replace(/^Get/, '')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase() || short
  )
}

// Т-Банк работает не только как резерв ленты: атрибуция объёмного профиля,
// фундаментал, дивиденды, earnings и резерв стакана ходят через postTinkoff
// постоянно. Без слушателя карточка Т-Банка при живом Финаме навсегда висела
// в «ожидании» (пользователь 2026-12-14: «тикон опять ожидание»), хотя сервис
// фактически отвечал. Любой исход вызова обновляет тот же статус, что видит
// Setup — бейдж никогда не врёт о фактической работе провайдера.
void (async () => {
  try {
    const { setTinkoffStatusListener } = await import('./tinkoff')
    setTinkoffStatusListener((u) => {
      if (u.ok) {
        MKT.lastTbOkAt = u.at
        MKT.lastTbFailAt = null
        MKT.tbQuoteFail = ''
        MKT.tbQuotesPausedUntil = 0
        MKT.lastTbOkSource = SOURCE_LABELS[u.detail] ?? humanizeMethod(u.detail)
      } else {
        MKT.lastTbFailAt = u.at
        if (u.failClass !== 'other' || MKT.tbQuoteFail === '') MKT.tbQuoteFail = u.failClass
      }
    })
  } catch {
    // без регистрации статус остаётся резервным (только котировки)
  }
})()

function finamFailDetail(): string {
  if (MKT.finamQuoteFail === 'no-token') return 'Финам: ключ FINAM_API_KEY не настроен'
  if (MKT.finamQuoteFail === 'auth') return 'Финам: ключ отклонён (401/403) — проверьте токен'
  return 'Финам недоступен (сеть/квота)'
}

function tbFailDetail(): string {
  if (MKT.tbQuoteFail === 'no-token') return 'Т-Банк: ключ TINKOFF_TOKEN не настроен'
  if (MKT.tbQuoteFail === 'auth') return 'Т-Банк: ключ отклонён (401/403) — проверьте токен'
  return 'Т-Банк недоступен (сеть)'
}

export function getQuoteProviderStatuses(): QuoteProviderStatus[] {
  const now = Date.now()
  const mk = (
    id: 'finam' | 'tinkoff',
    primary: boolean,
    configured: boolean,
    fail: QuoteFailClass,
    lastOkAt: number | null,
    lastFailAt: number | null,
    pausedUntil: number,
    failDetail: () => string,
    okDetail = 'живая лента отвечает',
  ): QuoteProviderStatus => {
    if (lastOkAt != null && (lastFailAt == null || lastOkAt > lastFailAt)) {
      return { id, primary, configured, state: 'ok', detail: okDetail, lastOkAt, lastFailAt }
    }
    if (fail !== '' && lastFailAt != null) {
      return { id, primary, configured, state: fail as QuoteProviderStatus['state'], detail: failDetail(), lastOkAt, lastFailAt }
    }
    if (now < pausedUntil && lastFailAt != null) {
      return { id, primary, configured, state: 'paused', detail: 'пауза после отказов (прерыватель), проба через несколько минут', lastOkAt, lastFailAt }
    }
    return {
      id,
      primary,
      configured,
      state: 'idle',
      detail: 'резерв: в этой сессии ещё не привлекался — статус появится после первого фактического вызова Т-Банка',
      lastOkAt,
      lastFailAt,
    }
  }
  return [
    mk('finam', true, !!process.env.FINAM_API_KEY?.trim(), MKT.finamQuoteFail, MKT.lastFinamOkAt, MKT.lastFinamFailAt, MKT.finamQuotesPausedUntil, finamFailDetail),
    mk(
      'tinkoff',
      false,
      !!process.env.TINKOFF_TOKEN?.trim(),
      MKT.tbQuoteFail,
      MKT.lastTbOkAt,
      MKT.lastTbFailAt,
      MKT.tbQuotesPausedUntil,
      tbFailDetail,
      MKT.lastTbOkSource ? `отвечает (${MKT.lastTbOkSource})` : 'живая лента отвечает',
    ),
  ]
}

/** On-demand light probe for the Setup tab: one cheap call per provider
 *  regardless of pause windows, updating the same status state. Never throws
 *  — failures become honest probe results. */
export async function probeQuoteProviders(): Promise<
  Array<{ id: 'finam' | 'tinkoff'; ok: boolean; ms: number; detail: string }>
> {
  const out: Array<{ id: 'finam' | 'tinkoff'; ok: boolean; ms: number; detail: string }> = []
  // Finam — one real per-symbol quote (cheapest live method)
  {
    const t0 = Date.now()
    try {
      const { fetchFinamQuoteOne } = await import('./finam')
      const q = await fetchFinamQuoteOne('SBER')
      const ms = Date.now() - t0
      if (q && (q.last != null || q.prev != null)) {
        MKT.lastFinamOkAt = Date.now()
        MKT.lastFinamFailAt = null
        MKT.finamQuoteFail = ''
        MKT.finamQuotesPausedUntil = 0
        out.push({ id: 'finam', ok: true, ms, detail: `SBER ${q.last ?? '—'} ₽` })
      } else {
        MKT.lastFinamFailAt = Date.now()
        MKT.finamQuoteFail = 'other'
        out.push({ id: 'finam', ok: false, ms, detail: 'котировка SBER пустая' })
      }
    } catch (e) {
      const ms = Date.now() - t0
      const msg = e instanceof Error ? e.message : String(e)
      MKT.lastFinamFailAt = Date.now()
      if (/FINAM_API_KEY is not configured/.test(msg)) MKT.finamQuoteFail = 'no-token'
      else if (/Finam auth failed/.test(msg)) MKT.finamQuoteFail = 'auth'
      else MKT.finamQuoteFail = 'other'
      out.push({ id: 'finam', ok: false, ms, detail: msg.slice(0, 160) })
    }
  }
  // T-Bank — GetAccounts (auth check, no market data quota)
  {
    const t0 = Date.now()
    try {
      const { probeTinkoffAuth } = await import('./tinkoff')
      const r = await probeTinkoffAuth()
      const ms = Date.now() - t0
      MKT.lastTbOkAt = Date.now()
      MKT.lastTbFailAt = null
      MKT.tbQuoteFail = ''
      MKT.tbQuotesPausedUntil = 0
      out.push({ id: 'tinkoff', ok: true, ms, detail: `${r.accounts} сч. · ${r.accessLevel}` })
    } catch (e) {
      const ms = Date.now() - t0
      const msg = e instanceof Error ? e.message : String(e)
      MKT.lastTbFailAt = Date.now()
      if (/TINKOFF_TOKEN is not configured/.test(msg)) MKT.tbQuoteFail = 'no-token'
      else if (/401|403|auth|rejected/i.test(msg)) MKT.tbQuoteFail = 'auth'
      else MKT.tbQuoteFail = 'other'
      out.push({ id: 'tinkoff', ok: false, ms, detail: msg.slice(0, 160) })
    }
  }
  return out
}


/** Честное исполнение обещания «фоновый опрос» с карточки провайдеров: пока
 * хоть один провайдер в 'idle' (не привлекался в этой сессии), раз в maxAgeMs
 * делается лёгкая реальная проба (Finam — одна котировка SBER, Т-Банк —
 * GetAccounts auth-проверка без расхода рыночной квоты). Результаты пишутся
 * в тот же статус, который читает карточка. Никогда не бросает. */
export async function ensureProvidersProbed(maxAgeMs = 60_000): Promise<void> {
  const needs = getQuoteProviderStatuses().some((p) => p.state === 'idle')
  if (!needs || Date.now() - MKT.lastAutoProbeAt < maxAgeMs) return
  if (MKT.autoProbeFlight) return MKT.autoProbeFlight
  MKT.autoProbeFlight = probeQuoteProviders()
    .then(() => undefined)
    .catch(() => undefined)
    .finally(() => {
      MKT.lastAutoProbeAt = Date.now()
      MKT.autoProbeFlight = null
    })
  await MKT.autoProbeFlight
}

function classifyTbQuoteError(msg: string): QuoteFailClass {
  if (msg.includes('TINKOFF_TOKEN is not configured')) return 'no-token'
  if (msg.includes('auth') || msg.includes('rejected')) return 'auth'
  return 'other'
}

function classifyFinamQuoteError(msg: string): QuoteFailClass {
  if (msg.includes('FINAM_API_KEY is not configured')) return 'no-token'
  if (msg.includes('Finam auth failed')) return 'auth'
  return 'other'
}

function composeQuoteProblem(): string {
  let finam = 'Финам недоступен'
  if (MKT.finamQuoteFail === 'no-token') finam = 'Финам: ключ FINAM_API_KEY не настроен'
  else if (MKT.finamQuoteFail === 'auth') finam = 'Финам: ключ отклонён (401/403) — проверьте токен'
  let tb = 'Т-Банк недоступен'
  if (MKT.tbQuoteFail === 'no-token') tb = 'Т-Банк: ключ TINKOFF_TOKEN не настроен'
  else if (MKT.tbQuoteFail === 'auth') tb = 'Т-Банк: ключ отклонён (401/403) — проверьте токен'
  else if (MKT.tbQuoteFail === '') tb = 'Т-Банк: резерв не привлекался в этой сессии'
  return `${finam}, ${tb}`
}

const QUOTES_BLOCK_MS = 2_500
const QUOTES_TTL_MS = 5_000
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))


/** carry-over: tickers a provider does not list (e.g. GAZPP on T-Bank) keep
 *  their last known quote instead of vanishing from the header every 5s poll */
async function carryOverMissing(map: Map<string, MoexQuote>): Promise<void> {
  const { allSymbols } = await import('./universes')
  const known = [...(MKT.quotesCache?.map ?? (await loadPersistedQuotes().catch(() => null))?.map ?? new Map<string, MoexQuote>())]
  for (const s of allSymbols()) {
    if (!map.has(s.ticker)) {
      const old = known.find(([t]) => t === s.ticker)?.[1]
      if (old) map.set(s.ticker, old)
    }
  }
}

/**
 * PRIMARY live quotes: Finam Trade API per-symbol batch (concurrency pool
 * inside lib/finam.ts — no batch endpoint exists). Returns null when Finam
 * is unavailable, so the caller continues to the reserve.
 */
async function tryFinamQuotes(): Promise<Map<string, MoexQuote> | null> {
  try {
    const { allSymbols } = await import('./universes')
    const { fetchFinamQuotes } = await import('./finam')
    const fm = await fetchFinamQuotes(allSymbols().map((s) => s.ticker))
    if (fm.size === 0) {
      MKT.finamQuoteFail = 'other'
      return null
    }
    await carryOverMissing(fm)
    if (!MKT.quotesCache || Date.now() - MKT.quotesCache.at > 30_000) {
      void persistQuotes([...fm.values()], 'finam').catch(() => {})
    }
    MKT.quotesCache = { at: Date.now(), map: fm, source: 'finam' }
    MKT.finamQuoteFail = ''
    MKT.lastFinamOkAt = Date.now()
    MKT.lastFinamFailAt = null
    return fm
  } catch (e) {
    // диагностика в серверный лог, наружу — обезличенный класс
    console.warn('[finam quotes]', e instanceof Error ? e.message : String(e))
    MKT.lastFinamFailAt = Date.now()
    const c = classifyFinamQuoteError(e instanceof Error ? e.message : String(e))
    if (c !== 'other' || MKT.finamQuoteFail === '') MKT.finamQuoteFail = c
    return null
  }
}

/**
 * RESERVE live quotes: the T-Bank Invest API batch (GetLastPrices for the
 * whole universe). Returns null when T-Bank is unavailable.
 */
async function tryTinkoffQuotes(): Promise<Map<string, MoexQuote> | null> {
  try {
    const { allSymbols } = await import('./universes')
    const { fetchTinkoffQuotes } = await import('./tinkoff')
    const tb = await fetchTinkoffQuotes(allSymbols().map((s) => s.ticker))
    if (tb.size === 0) {
      MKT.tbQuoteFail = 'other'
      return null
    }
    await carryOverMissing(tb)
    if (!MKT.quotesCache || Date.now() - MKT.quotesCache.at > 30_000) {
      void persistQuotes([...tb.values()], 't-bank').catch(() => {})
    }
    MKT.quotesCache = { at: Date.now(), map: tb, source: 't-bank' }
    MKT.tbQuoteFail = ''
    MKT.lastTbOkAt = Date.now()
    MKT.lastTbFailAt = null
    return tb
  } catch (e) {
    // диагностический лог: класс ошибки уходит наружу обезличенно (composeQuoteProblem),
    // но реальная причина должна оставаться в серверном логе — иначе клин
    // котировок недиагностируем (инцидент 2026-12-11)
    console.warn('[t-bank quotes]', e instanceof Error ? e.message : String(e))
    MKT.lastTbFailAt = Date.now()
    const c = classifyTbQuoteError(e instanceof Error ? e.message : String(e))
    if (c !== 'other' || MKT.tbQuoteFail === '') MKT.tbQuoteFail = c
    return null
  }
}

/**
 * Fetch the whole TQBR board snapshot. Server-cached 5s; provider chain:
 *   Finam Trade API (PRIMARY) → T-Bank Invest API (reserve) → last-known-good
 *   snapshot from memory / DB (survives restarts).
 * The live probe is raced against a short blocking cap (same stale-while-
 * revalidate pattern as the candle layer in lib/data.ts): when both feeds
 * are slow/unreachable, the request does NOT pay their full timeouts — the
 * last-known-good snapshot is served immediately and the probe keeps running
 * in the background (single-flight: header poll, scanner and refresher share
 * one probe instead of stacking parallel board requests).
 */
export async function fetchMoexQuotes(ttlMs = QUOTES_TTL_MS): Promise<QuotesResult> {
  const now = Date.now()
  if (MKT.quotesCache && now - MKT.quotesCache.at < ttlMs) {
    return { map: MKT.quotesCache.map, stale: false, ageMs: 0, source: MKT.quotesCache.source ?? 'finam' }
  }

  // live probe: Finam first, T-Bank reserve; null when both are unavailable/paused
  const probeBoard = (): Promise<QuotesResult | null> => {
    if (MKT.boardProbe) return MKT.boardProbe
    const p = (async (): Promise<QuotesResult | null> => {
      if (now >= MKT.finamQuotesPausedUntil) {
        const finam = await tryFinamQuotes()
        if (finam) return { map: finam, stale: false, ageMs: 0, source: 'finam' }
        // квотный отказ (429) гаснет со сбросом скользящего окна Финама —
        // короткая пауза проб вместо генеральной 5-минутной (finamQuotesPauseMs)
        const { finamQuotesPauseMs } = await import('./finam')
        MKT.finamQuotesPausedUntil = now + finamQuotesPauseMs(PROVIDER_PAUSE_MS)
      }
      if (now >= MKT.tbQuotesPausedUntil) {
        const tb = await tryTinkoffQuotes()
        if (tb) return { map: tb, stale: false, ageMs: 0, source: 't-bank' }
        MKT.tbQuotesPausedUntil = now + PROVIDER_PAUSE_MS
      }
      return null
    })()
    MKT.boardProbe = p
    void p.finally(() => {
      if (MKT.boardProbe === p) MKT.boardProbe = null
    }).catch(() => {})
    return p
  }

  const raced = await Promise.race([probeBoard(), sleep(QUOTES_BLOCK_MS).then(() => null)])
  if (raced) return raced

  // blocking cap expired (or both providers failed fast) → stale-while-error:
  // last successful snapshot in this process; the background probe keeps
  // running and the next request will see fresh data. The message names the
  // actual reason per provider (no token / rejected token / network) instead
  // of a generic «unreachable» (2026-12-10).
  const staleError = `Котировки недоступны: ${composeQuoteProblem()} — отдаём последний известный снапшот`
  if (MKT.quotesCache) {
    return {
      map: MKT.quotesCache.map,
      stale: true,
      ageMs: Date.now() - MKT.quotesCache.at,
      error: `${staleError} (источник данных снапшота: ${MKT.quotesCache.source ?? 'резерв'})`,
    }
  }
  // persisted snapshot from a previous process (up to 6h old); the writer's
  // source is carried through — a snapshot is not presented as another
  // provider's data after a restart (audit, data §4)
  const persisted = await loadPersistedQuotes().catch(() => null)
  if (persisted) {
    MKT.quotesCache = { at: persisted.at, map: persisted.map, source: persisted.source ?? 'finam' }
    return {
      map: MKT.quotesCache.map,
      stale: true,
      ageMs: Date.now() - persisted.at,
      error: `${staleError} (источник данных снапшота: ${persisted.source ?? 'резерв'})`,
    }
  }
  // nothing stale to serve: wait out the probe fully rather than fail
  const waited = await probeBoard()
  if (waited) return waited
  throw new Error(`Котировки недоступны: ${composeQuoteProblem()}, кеш пуст`)
}

const QUOTE_SNAPSHOT_MAX_AGE_MS = 6 * 3600 * 1000

async function persistQuotes(values: MoexQuote[], source: 't-bank' | 'finam' | 'iss'): Promise<void> {
  const { db } = await import('@/lib/db')
  // merge: a provider batch omits tickers it does not list (GAZPP) — keep their
  // previous snapshot rows so a restart-proof quote survives provider swaps
  const existing = await db.quoteSnapshot.findUnique({ where: { id: 'tqbr-board' } })
  const merged = new Map<string, MoexQuote>()
  if (existing) {
    try {
      const prevRows = parsePersistedQuotes(existing.quotes).map
      for (const q of prevRows.values()) merged.set(q.secid, q)
    } catch {
      // corrupt row — start clean
    }
  }
  for (const q of values) merged.set(q.secid, q)
  // v2 payload carries the SOURCE of the writer: a snapshot written by the
  // reserve must not be relabeled 'finam' after a restart (audit, data §4).
  // 'iss' remains a valid LEGACY source value — snapshots written before the
  // ISS removal keep their honest provenance.
  const payload = JSON.stringify({ v: 2, source, quotes: [...merged.values()] })
  await db.quoteSnapshot.upsert({
    where: { id: 'tqbr-board' },
    create: { id: 'tqbr-board', quotes: payload },
    update: { quotes: payload },
  })
}

function parsePersistedQuotes(raw: string): { map: Map<string, MoexQuote>; source: string | null } {
  let source: string | null = null
  let arr: MoexQuote[] = []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (Array.isArray(parsed)) {
      arr = parsed as MoexQuote[] // legacy v1 payload (no source recorded)
    } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { quotes?: unknown }).quotes)) {
      const obj = parsed as { source?: string; quotes: MoexQuote[] }
      source = typeof obj.source === 'string' ? obj.source : null
      arr = obj.quotes
    }
  } catch {
    return { map: new Map(), source: null }
  }
  const map = new Map<string, MoexQuote>()
  for (const q of arr) if (q && typeof q.secid === 'string') map.set(q.secid, q)
  return { map, source }
}

async function loadPersistedQuotes(): Promise<{ at: number; map: Map<string, MoexQuote>; source: string | null } | null> {
  const { db } = await import('@/lib/db')
  const row = await db.quoteSnapshot.findUnique({ where: { id: 'tqbr-board' } })
  if (!row) return null
  const at = row.updatedAt.getTime()
  if (Date.now() - at > QUOTE_SNAPSHOT_MAX_AGE_MS) return null // too old to be honest
  const { map, source } = parsePersistedQuotes(row.quotes)
  return { at, map, source }
}

// ---------------------------------------------------------------------------
// Single-security quote: Finam per-symbol endpoint (light call for ?secid=
// polling when the board probe is paused). Own mini-cache.
// ---------------------------------------------------------------------------

const SINGLE_TTL_MS = 5_000
// opportunistic prune: the cache is keyed by user-controlled secids from the
// quotes route — without pruning, random secids grow the Map without bound
// (audit, data §3). Entries older than 10× TTL are dropped on every call.
function pruneSingleCache(): void {
  const now = Date.now()
  for (const [k, v] of MKT.singleCache) {
    if (now - v.at > SINGLE_TTL_MS * 10) MKT.singleCache.delete(k)
  }
}

export async function fetchMoexQuoteSingle(secidRaw: string): Promise<MoexQuote | null> {
  const secid = secidRaw.trim().toUpperCase()
  if (!secid) return null
  pruneSingleCache()
  const hit = MKT.singleCache.get(secid)
  if (hit && Date.now() - hit.at < SINGLE_TTL_MS) return hit.quote
  const { fetchFinamQuoteOne } = await import('./finam')
  const quote = await fetchFinamQuoteOne(secid)
  MKT.singleCache.set(secid, { at: Date.now(), quote })
  return quote
}

// ---------------------------------------------------------------------------
// IMOEX index (Индекс МосБиржи) — market benchmark for the universe.
// Serves the header chip: lets the trader instantly judge a stock move
// against the whole market (SBER -1.2% while IMOEX +0.4% = symbol-specific
// weakness, SBER -1.2% while IMOEX -1.5% = market-wide beta move).
// Chain: live Finam (IMOEX@MISX) → in-memory last-known (stale flag) →
// persisted snapshot → null (the UI simply hides the chip).
// ---------------------------------------------------------------------------

export interface MoexIndex {
  value: number
  chgPct: number | null // % vs previous session close
  prev: number | null
  high: number | null
  low: number | null
  name: string
  fetchedAt: number
  stale: boolean
}

const INDEX_TTL_MS = 60_000 // index updates are slower than tick-by-tick quotes
const INDEX_STALE_MAX_MS = 6 * 3600 * 1000 // hide the chip beyond this

// Persisted fallback (SCHEMA UNTOUCHED): the EXISTING QuoteSnapshot row
// id='imoex' REUSES its `quotes` JSON column for the INDEX snapshot — a
// single MoexIndex object (NOT the TQBR quotes array stored under
// id='tqbr-board'). Unlike MKT.indexCache it survives process restarts, so the
// header chip stays alive across a deploy even while Finam is unreachable.
const INDEX_SNAPSHOT_ID = 'imoex'
const INDEX_SNAPSHOT_MAX_AGE_MS = 24 * 3600 * 1000 // older than 24h → not honest, hide the chip

async function persistIndexSnapshot(idx: MoexIndex): Promise<void> {
  try {
    const { db } = await import('@/lib/db')
    const payload = JSON.stringify(idx) // MoexIndex into the reused `quotes` column
    await db.quoteSnapshot.upsert({
      where: { id: INDEX_SNAPSHOT_ID },
      create: { id: INDEX_SNAPSHOT_ID, quotes: payload },
      update: { quotes: payload },
    })
  } catch {
    // best-effort: DB unavailable must never break the live index
  }
}

async function loadPersistedIndexSnapshot(): Promise<MoexIndex | null> {
  try {
    const { db } = await import('@/lib/db')
    const row = await db.quoteSnapshot.findUnique({ where: { id: INDEX_SNAPSHOT_ID } })
    if (!row) return null
    if (Date.now() - row.updatedAt.getTime() > INDEX_SNAPSHOT_MAX_AGE_MS) return null // too old to be honest
    // corrupted JSON → null (chip hides, no 5xx ever leaves this module)
    const parsed = JSON.parse(row.quotes) as MoexIndex | null
    if (parsed && typeof parsed === 'object' && Number.isFinite(parsed.value) && parsed.value > 0) {
      // persisted-снимок всегда несвежий (живой источник — только Finam);
      // stale:false вводил UI в заблуждение и кэшировался на 60с как «живой»
      return { ...parsed, stale: true }
    }
    return null
  } catch {
    return null
  }
}

/** last-known-good snapshot (in-process, up to 6h old) or null → UI hides the chip */
function serveStaleIndex(now: number): MoexIndex | null {
  if (MKT.indexCache && now - MKT.indexCache.at <= INDEX_STALE_MAX_MS) {
    return { ...MKT.indexCache.idx, stale: true }
  }
  return null
}

/** in-memory stale snapshot → persisted QuoteSnapshot (≤24h old) → null */
async function serveStaleOrPersistedIndex(now: number): Promise<MoexIndex | null> {
  const stale = serveStaleIndex(now)
  if (stale) return stale
  const persisted = await loadPersistedIndexSnapshot()
  if (persisted) {
    // warm the in-process cache: the next polls (60s TTL, then the stale
    // chain) serve from memory instead of re-reading the DB every time
    MKT.indexCache = { at: now, idx: persisted }
  }
  return persisted
}

export async function fetchMoexIndex(): Promise<MoexIndex | null> {
  const now = Date.now()
  if (MKT.indexCache && now - MKT.indexCache.at < INDEX_TTL_MS) return MKT.indexCache.idx

  try {
    const { fetchFinamIndex } = await import('./finam')
    const idx = await fetchFinamIndex()
    MKT.indexCache = { at: now, idx }
    // best-effort persist (fire-and-forget): the snapshot is what revives the
    // chip after a process restart during a Finam outage
    void persistIndexSnapshot(idx)
    return idx
  } catch (e) {
    console.warn('[finam index]', e instanceof Error ? e.message : String(e))
    return serveStaleOrPersistedIndex(now)
  }
}
