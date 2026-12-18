// T-Bank (Tinkoff) Invest API — RESERVE provider of REAL Moscow Exchange data.
//
// By user directive (2026-12-13) the data chain is Finam Trade API (primary)
// → T-Bank Invest API (this module, reserve). It takes over only when Finam
// is down (network/token/quota) and serves live TQBR quotes and candles
// (same exchange, different vendor, identical bar-time conventions).
// The former MOEX ISS provider is removed from the project entirely.
//
// REST endpoint (gRPC-JSON transcoding):
//   POST https://invest-public-api.tinkoff.ru/rest/<Service>/<Method>
// Auth: Authorization: Bearer <token> — token from TINKOFF_TOKEN env
//       (user token from the T-Bank brokerage account; read-only is enough).
// TLS: certificate verification is ALWAYS ON by default (audit security fix:
// the Bearer token must never travel over an unverified channel silently).
// The sandbox MITM workaround is now explicit opt-in: set TINKOFF_INSECURE_TLS=1
// to allow the node:https fallback with rejectUnauthorized:false.
//
// Rate limits (per T-Bank docs ~200-300 rpm for market data): this app makes
// ~12 calls/min in the worst case (refresher tick 20s + 45s candle TTL +
// 5s quote TTL) — far below the cap.
//
// Window caps per request (T-Bank error 30014 "maximum request period"):
//   DAY ≥ 1400d, HOUR ≤ 90d, 10MIN ≤ 7d — GetCandles is therefore CHUNKED:
//   each request stays inside the conservative per-request window (the values
//   below), and chunks are stitched back-to-back (newest first) until the
//   2000-bar parity depth is reached. A single 1400d request would only yield
//   ~980 daily bars — far short of the Pine replay depth — and one oversized
//   request that trips 30014 would silently drop the whole T-Bank feed onto
//   the reserve provider (audit: WINDOW_DAYS caps unverified empirically —
//   the sandbox has no T-Bank reachability; chunk sizes stay at the code's
//   own previously-tested caps and every chunk failure is logged distinctly).

import { Bar } from './types'
import type { MoexQuote } from './market'
import { isTlsError, httpsCaOption } from './http'
import https from 'node:https'

const API = 'https://invest-public-api.tinkoff.ru/rest'
const MSK_MS = 3 * 3600 * 1000
const DAY_MS = 86_400_000
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024

// Shared across route bundles / instrumentation (Next.js компилирует src/lib
// по-маршрутно: модульные let/Map дублировались, у каждой копии были свои
// брейкер/кэши/слушатель статуса — как в lib/finam.ts и lib/db.ts)
interface TinkoffSharedState {
  breakerStreak: number
  breakerOpenUntil: number
  authDead: boolean
  noFigi: Map<string, number>
  noCandles: Map<string, number>
  paceTail: Promise<void>
  statusListener: ((u: TinkoffStatusUpdate) => void) | null
  instrumentCache: Map<string, { figi: string; lot: number }>
  figiPending: Map<string, Promise<{ figi: string; lot: number }>>
  quotesCache: Map<string, { at: number; quote: MoexQuote }>
  prevCache: Map<string, { at: number; prev: number | null; today: TodayOhlc | null }>
  fundCache: Map<string, { at: number; fund: TinkoffFundamentals | null }>
  fundInflight: Map<string, Promise<TinkoffFundamentals | null>>
  earnCache: Map<string, { at: number; events: TinkoffEarningsEvent[] }>
}
const gTbState = globalThis as unknown as { __tinkoffSharedState?: TinkoffSharedState }
const TB: TinkoffSharedState = (gTbState.__tinkoffSharedState ??= {
  breakerStreak: 0,
  breakerOpenUntil: 0,
  authDead: false,
  noFigi: new Map(),
  noCandles: new Map(),
  paceTail: Promise.resolve(),
  statusListener: null,
  instrumentCache: new Map(),
  figiPending: new Map(),
  quotesCache: new Map(),
  prevCache: new Map(),
  fundCache: new Map(),
  fundInflight: new Map(),
  earnCache: new Map(),
})

// ---------------------------------------------------------------------------
// Circuit breaker (mirrors lib/finam.ts): 2 consecutive failures → 60s cooldown
// ---------------------------------------------------------------------------

const TB_BREAKER_THRESHOLD = 2
const TB_COOLDOWN_MS = 60_000

function breakerOpen(): boolean {
  return Date.now() < TB.breakerOpenUntil
}
function breakerFail(): void {
  if (++TB.breakerStreak >= TB_BREAKER_THRESHOLD) TB.breakerOpenUntil = Date.now() + TB_COOLDOWN_MS
}
function breakerOk(): void {
  TB.breakerStreak = 0
  TB.breakerOpenUntil = 0
}

// A rejected token must not produce endless 401 retries — mark auth dead for
// the process lifetime (one log line); every call then fails fast and the
// app falls back to the ISS/stale chain as if T-Bank were not configured.

// ---------------------------------------------------------------------------
// Typed per-instrument errors
//
// A ticker absent from T-Bank (e.g. GAZPP — Gazprom preferreds are simply not
// listed there) or an instrument with no candles in the requested window
// (e.g. PIKK 10m, suspended/illiquid) is an INSTRUMENT-level failure: it must
// degrade ONLY that symbol, never the whole provider chain. The previous
// behaviour — any failure pausing T-Bank candles process-wide for 5 min —
// starved unrelated symbols at the tail of the refresher rotation and left
// their charts on the synthetic generator.
// ---------------------------------------------------------------------------

export class TinkoffInstrumentError extends Error {
  readonly instrumentLevel = true as const
}

export function isTinkoffInstrumentError(e: unknown): boolean {
  return e instanceof TinkoffInstrumentError ||
    (e instanceof Error && (e as { instrumentLevel?: boolean }).instrumentLevel === true)
}

// Negative caches so known-absent instruments/series fail fast on every
// rotation instead of paying a network round trip each time.
const NO_FIGI_TTL_MS = 60 * 60_000 // ticker missing on T-Bank — recheck hourly
const NO_CANDLES_TTL_MS = 15 * 60_000 // empty series — recheck every 15 min

function pruneNegative(map: Map<string, number>): void {
  const now = Date.now()
  for (const [k, at] of map) if (now - at > NO_FIGI_TTL_MS * 2) map.delete(k)
}

// ---------------------------------------------------------------------------
// Global pacing: >= 200 ms between CONSECUTIVE T-Bank HTTP requests. Both the
// fetch path and the node:https fallback live inside postTinkoff() below, so
// wrapping its two network call sites is the single choke point for every
// external call (GetCandles, FindInstrument, GetLastPrices, …). Safety valve
// against the documented ~300 rpm cap: back-to-back callers (chunked
// GetCandles, first-run FindInstrument bursts) can no longer fan out
// unbounded. Warm paths are unaffected: the caches (45s candles, 5s quotes,
// persisted FIGI map) absorb the steady state, and a lone request never waits
// (the pace chain is resolved when it arrives).
// ---------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const PACE_MS = 200
function paced<T>(fn: () => Promise<T>): Promise<T> {
  const result = TB.paceTail.then(fn)
  TB.paceTail = result.then(
    () => sleep(PACE_MS),
    () => sleep(PACE_MS),
  )
  return result
}

// ---------------------------------------------------------------------------
// POST JSON with Bearer auth + TLS fallback
// ---------------------------------------------------------------------------

function postHttpsFallback(
  url: URL,
  body: string,
  token: string,
  timeoutMs: number,
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    // Russian Trusted CA (Минцифры): T-Bank's TLS chain terminates in the
    // national CA missing from the default store — the shared bundle from
    // lib/http.ts keeps verification ON and still validates the chain
    const ca = httpsCaOption()
    const req = https.request(
      {
        hostname: url.hostname,
        port: 443,
        path: url.pathname,
        method: 'POST',
        // SECURITY (audit): certificate verification is ON unless the operator
        // explicitly opts into the sandbox MITM workaround via
        // TINKOFF_INSECURE_TLS=1 — the Bearer token is never sent over an
        // unverified channel by default
        rejectUnauthorized: process.env.TINKOFF_INSECURE_TLS !== '1',
        ...(ca ? { ca } : {}),
        timeout: timeoutMs,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'User-Agent': '4CEngineWeb/1.0',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (c: Buffer) => {
          size += c.length
          if (size <= MAX_RESPONSE_BYTES) chunks.push(c)
        })
        // обрыв сокета после заголовков эмитит 'error' на IncomingMessage —
        // без слушателя это неперехваченное исключение (аудит 2026-12-15,
        // зеркально lib/http.ts «аудит 2-b»)
        res.on('error', reject)
        res.on('end', () => resolve({ status, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('timeout', () => req.destroy(new Error(`timeout after ${timeoutMs}ms`)))
    req.on('error', reject)
    req.write(body)
    req.end()
  })
}

interface TinkoffError {
  code?: number
  message?: string
  description?: string
}

// Статус-трекер для карточки провайдеров (Setup): ЛЮБОЙ исход T-Bank-вызова
// (фундаментал, атрибуция профиля, дивиденды, earnings, резерв стакана/ленты)
// уведомляет слушателя из market.ts. Без этого при живом Финаме резерв ленты
// не опрашивается и карточка навсегда висит в «ожидании», хотя Т-Банк
// фактически отвечает (инцидент 2026-12-14).
export type TinkoffFailClass = 'no-token' | 'auth' | 'other' | ''
export interface TinkoffStatusUpdate {
  ok: boolean
  at: number
  failClass: TinkoffFailClass
  detail: string
}
export function setTinkoffStatusListener(fn: (u: TinkoffStatusUpdate) => void): void {
  TB.statusListener = fn
}
function notifyStatus(ok: boolean, failClass: TinkoffFailClass, detail: string): void {
  try {
    TB.statusListener?.({ ok, at: Date.now(), failClass, detail })
  } catch {
    // слушатель не должен влиять на поток запросов
  }
}

async function postTinkoff<T>(method: string, body: unknown, timeoutMs = 9000): Promise<T> {
  if (TB.authDead) {
    notifyStatus(false, 'auth', 'token rejected earlier in this process')
    throw new Error('T-Bank token rejected earlier (auth dead for this process)')
  }
  if (breakerOpen()) {
    notifyStatus(false, 'other', 'circuit breaker open')
    throw new Error('T-Bank API unreachable (circuit breaker open)')
  }
  const token = process.env.TINKOFF_TOKEN?.trim()
  if (!token) {
    notifyStatus(false, 'no-token', 'TINKOFF_TOKEN is not configured')
    throw new Error('TINKOFF_TOKEN is not configured')
  }
  const url = new URL(`${API}/${method}`)
  const payload = JSON.stringify(body)
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': '4CEngineWeb/1.0',
  }
  // one retry for TRANSIENT failures only (429/5xx, network error, timeout):
  // a single blip used to fail the whole chunk fetch and pause the primary
  // candle feed for 5 minutes via the caller's pause logic (consilium 2-a #3).
  // Auth errors (401/403) and 4xx validation errors are NOT retried.
  let status = 0
  let text = ''
  for (let attempt = 0; attempt < 2; attempt++) {
    let transient = false
    try {
      const res = await paced(() =>
        fetch(url, {
          method: 'POST',
          signal: AbortSignal.timeout(timeoutMs),
          headers,
          body: payload,
        }),
      )
      status = res.status
      text = await res.text()
      transient = status === 429 || status >= 500
    } catch (err) {
      if (!isTlsError(err)) {
        if (attempt === 0) transient = true
        else {
          breakerFail()
          throw err
        }
      } else {
        // sandbox TLS interception → retry over node:https (verification stays ON
        // unless TINKOFF_INSECURE_TLS=1 opts the deployment into the workaround)
        try {
          ;({ status, text } = await paced(() => postHttpsFallback(url, payload, token, timeoutMs)))
          transient = status === 429 || status >= 500
        } catch (err2) {
          if (attempt === 0) transient = true
          else {
            breakerFail()
            throw err2
          }
        }
      }
    }
    if (!transient || attempt === 1) break
    // партия W1: пауза экспоненциальная (1200·3^attempt — сегодня доходит
    // только 1200, форма ×3 на случай роста числа попыток) — унифицировано
    // с политикой Финама (сеть/5xx: 400·3^n)
    await new Promise((r) => setTimeout(r, 1200 * Math.pow(3, attempt)))
  }
  if (status === 401 || status === 403) {
    TB.authDead = true
    notifyStatus(false, 'auth', `HTTP ${status}`)
    console.warn(`[t-bank] token rejected (HTTP ${status}) — T-Bank fallback disabled for this process`)
    throw new Error(`T-Bank auth failed (HTTP ${status})`)
  }
  if (status !== 200) {
    breakerFail()
    notifyStatus(false, 'other', `HTTP ${status} ${method.split('/').pop() ?? ''}`)
    throw new Error(`T-Bank HTTP ${status} from ${method}`)
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    breakerFail()
    notifyStatus(false, 'other', `bad JSON ${method.split('/').pop() ?? ''}`)
    throw new Error(`Bad JSON from T-Bank ${method}`)
  }
  const errBody = json as TinkoffError & Record<string, unknown>
  // Error bodies look like { code, message, description } — message может быть
  // null/отсутствовать (раньше пара code+string message пропускала такую
  // ошибку как успех: ложный ok/пустой кэш инструментов). Успешный payload
  // всегда несёт свой ключ и НЕ несёт code/description.
  const TB_PAYLOAD_KEYS = [
    'candles',
    'lastPrices',
    'instruments',
    'dividends',
    'accounts',
    'lastTrades',
    'orderBook',
    'bids',
    'asks',
    'instrument',
    'fundamentals',
    'events',
  ]
  const hasPayload = TB_PAYLOAD_KEYS.some((k) => k in errBody)
  const looksLikeError =
    typeof errBody.code === 'number' ||
    typeof errBody.description === 'string' ||
    typeof errBody.message === 'string'
  if (looksLikeError && !hasPayload) {
    breakerFail()
    const errText = String(errBody.message ?? errBody.description ?? 'error')
    notifyStatus(false, 'other', `${method.split('/').pop() ?? ''}: ${errText.slice(0, 80)}`)
    throw new Error(`T-Bank ${method}: ${errText}`)
  }
  breakerOk()
  notifyStatus(true, '', method.includes('/') ? (method.split('/').pop() ?? '') : method)
  return json as T
}

// ---------------------------------------------------------------------------
// Instrument mapping ticker (SECID) → FIGI, cached for the process lifetime
// ---------------------------------------------------------------------------

interface TinkoffInstrument {
  ticker: string
  figi: string
  classCode: string
  instrumentType: string
  lot?: number
  name?: string
}


/**
 * Persisted mapping layer: the ticker→FIGI resolve costs one FindInstrument
 * round trip per ticker per process — trivial for 2 tickers, a rate-limit
 * flirting burst for 41 (fresh dev-server restarts re-evaluate modules and
 * wipe the in-memory cache). SymbolMeta.figi/lot keeps the mapping across
 * restarts; seeding is done by scripts/seed-universe.ts and every successful
 * runtime resolve below. Best-effort only: a broken/unavailable DB must not
 * break the network path.
 */
async function loadPersistedInstrument(ticker: string): Promise<{ figi: string; lot: number } | null> {
  try {
    const { db } = await import('@/lib/db')
    const row = await db.symbolMeta.findUnique({ where: { id: `moex:${ticker}` }, select: { figi: true, lot: true } })
    if (row?.figi) return { figi: row.figi, lot: row.lot > 0 ? row.lot : 1 }
  } catch {
    // fall through to the network resolve
  }
  return null
}

async function persistInstrument(ticker: string, inst: { figi: string; lot: number }): Promise<void> {
  try {
    const { db } = await import('@/lib/db')
    const { allSymbols } = await import('@/lib/universes')
    // SymbolMeta rows were wiped by the 2026-12-10 DB incident, so the plain
    // update() used to fail on every resolve (prisma:error spam in dev.log)
    // and the FIGI mapping never survived a restart. Upsert recreates the row
    // from the frozen universe when it is missing.
    const sym = allSymbols().find((s) => s.ticker === ticker)
    await db.symbolMeta.upsert({
      where: { id: `moex:${ticker}` },
      create: {
        id: `moex:${ticker}`,
        universe: 'moex',
        ticker,
        name: sym?.name ?? ticker,
        currency: sym?.currency ?? 'RUB',
        priceStep: sym?.priceStep ?? 0.01,
        source: 't-bank',
        figi: inst.figi,
        lot: inst.lot,
      },
      update: { figi: inst.figi, lot: inst.lot },
    })
  } catch {
    // best-effort only: a broken/unavailable DB must not break the network path
  }
}

async function resolveInstrument(tickerRaw: string): Promise<{ figi: string; lot: number }> {
  const ticker = tickerRaw.trim().toUpperCase()
  const cached = TB.instrumentCache.get(ticker)
  if (cached) return cached
  const persisted = await loadPersistedInstrument(ticker)
  if (persisted) {
    TB.instrumentCache.set(ticker, persisted)
    return persisted
  }
  pruneNegative(TB.noFigi)
  const absentAt = TB.noFigi.get(ticker)
  if (absentAt && Date.now() - absentAt < NO_FIGI_TTL_MS) {
    throw new TinkoffInstrumentError(`No T-Bank instrument mapped for ${ticker} (known absent)`)
  }
  const pending = TB.figiPending.get(ticker)
  if (pending) return pending
  const p = (async () => {
    try {
      const resp = await postTinkoff<{ instruments: TinkoffInstrument[] }>(
        'tinkoff.public.invest.api.contract.v1.InstrumentsService/FindInstrument',
        { query: ticker, instrumentKind: 'INSTRUMENT_TYPE_SHARE', instrumentStatus: 'INSTRUMENT_STATUS_BASE' },
        8000,
      )
      const list = resp.instruments ?? []
      // exact TQBR share (MOEX equities board) — the exchange we serve
      const match =
        list.find((i) => i.ticker === ticker && i.classCode === 'TQBR') ??
        list.find((i) => i.ticker === ticker && i.classCode !== 'TQCB')
      if (!match) {
        // remember per-symbol: absent tickers (GAZPP) must not poison the chain
        TB.noFigi.set(ticker, Date.now())
        throw new TinkoffInstrumentError(`No TQBR instrument mapped on T-Bank for ${ticker}`)
      }
      const inst = { figi: match.figi, lot: match.lot && match.lot > 0 ? match.lot : 1 }
      TB.instrumentCache.set(ticker, inst)
      void persistInstrument(ticker, inst)
      return inst
    } finally {
      TB.figiPending.delete(ticker)
    }
  })()
  TB.figiPending.set(ticker, p)
  return p
}

// ---------------------------------------------------------------------------
// Dividends — InstrumentsService/GetDividends: payout events (declared,
// upcoming AND past) for one instrument: amount, last buy date (cum-dividend
// cutoff), record date, payment date, yield. Feeds the dividend calendar and
// the on-chart dividend markers (lib/dividends.ts).
// ---------------------------------------------------------------------------

export interface TinkoffDividend {
  /** YYYY-MM-DD — последний день покупки с дивидендом (после него гэп) */
  lastBuyDate: string
  /** YYYY-MM-DD — дата закрытия реестра */
  recordDate: string | null
  declaredDate: string | null
  paymentDate: string | null
  /** ₽ за акцию (dividendNet) */
  value: number
  currency: string
  /** доходность к цене отсечки, % (yieldValue от Т-Банка) */
  yieldPct: number | null
  regularity: string
}

interface TinkoffDividendRaw {
  // GetDividends quotations carry their own currency tag (unlike candles)
  dividendNet?: TinkoffQuotation & { currency?: string }
  paymentDate?: string
  declaredDate?: string
  lastBuyDate?: string
  recordDate?: string
  yieldValue?: TinkoffQuotation
  regularity?: string
  dividendType?: string
}

function isoDate(v: string | undefined | null): string | null {
  // '2026-07-17T00:00:00Z' → '2026-07-17' (the event date itself, no TZ math)
  if (typeof v !== 'string' || v.length < 10) return null
  const s = v.slice(0, 10)
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null
}

/**
 * Dividend payout events for one ticker in [fromIso, toIso) — both history
 * and declared future events (T-Bank keeps the whole approved calendar).
 * Empty list is a NORMAL answer (issuer does not pay / nothing declared).
 */
export async function fetchTinkoffDividends(
  tickerRaw: string,
  fromIso: string,
  toIso: string,
): Promise<TinkoffDividend[]> {
  const ticker = tickerRaw.trim().toUpperCase()
  const { figi } = await resolveInstrument(ticker)
  const resp = await postTinkoff<{ dividends?: TinkoffDividendRaw[] }>(
    'tinkoff.public.invest.api.contract.v1.InstrumentsService/GetDividends',
    { instrumentId: figi, from: fromIso, to: toIso },
    9000,
  )
  // error bodies with message:null slip past the postTinkoff guard — a missing
  // array means an upstream error, NOT "no dividends" (that would poison the
  // 12h cache with an empty feed)
  if (!Array.isArray(resp?.dividends)) {
    throw new Error('T-Bank GetDividends: unexpected payload (no dividends array)')
  }
  const raw = resp.dividends
  const out: TinkoffDividend[] = []
  for (const d of raw) {
    const lastBuy = isoDate(d.lastBuyDate)
    const value = quo(d.dividendNet)
    if (!lastBuy || !(value > 0)) continue
    const y = d.yieldValue ? quo(d.yieldValue) : 0
    out.push({
      lastBuyDate: lastBuy,
      recordDate: isoDate(d.recordDate),
      declaredDate: isoDate(d.declaredDate),
      paymentDate: isoDate(d.paymentDate),
      value,
      currency: (d.dividendNet?.currency ?? 'rub').toUpperCase(),
      yieldPct: y > 0 ? y : null,
      regularity: d.regularity ?? '',
    })
  }
  out.sort((a, b) => a.lastBuyDate.localeCompare(b.lastBuyDate))
  return out
}

// ---------------------------------------------------------------------------
// Candles — GetCandles, chunked per interval (each chunk stays within the
// "maximum request period" caps; chunks stitch up to the 2000-bar parity depth)
// ---------------------------------------------------------------------------

export type TinkoffInterval = '1D' | '1h' | '10m'

const TB_INTERVAL: Record<TinkoffInterval, string> = {
  '1D': 'CANDLE_INTERVAL_DAY',
  '1h': 'CANDLE_INTERVAL_HOUR',
  '10m': 'CANDLE_INTERVAL_10_MIN',
}

/** Max CALENDAR span of ONE GetCandles request (inside the documented caps).
 *  The fetch is chunked over this step to reach the parity depth. */
const WINDOW_DAYS: Record<TinkoffInterval, number> = { '1D': 1400, '1h': 60, '10m': 7 }

/** Pine replay depth — the engine computes on ~2000 bars (calc_bars_count). */
const PARITY_BARS = 2000
/** Approximate intraday bars per trading day (main + evening session). */
const BARS_PER_DAY_EST: Record<TinkoffInterval, number> = { '1D': 1, '1h': 14, '10m': 84 }
/** Calendar-day factor covering weekends/holidays + safety margin. */
const CAL_FACTOR = 1.75

export function isTinkoffInterval(v: string): v is TinkoffInterval {
  return v === '1D' || v === '1h' || v === '10m'
}

interface TinkoffQuotation {
  units: string | number
  nano: number
}

function quo(v: TinkoffQuotation | undefined | null): number {
  if (!v) return 0
  // NaN-guard (audit): non-numeric/Infinite units must read as 0 — same as
  // the null path — otherwise one malformed quotation poisons OHLC and the
  // engine's ATR/POC downstream (Infinity survives JSON round-trips as null
  // only after serialization; before that it spreads NaN through every
  // derived series)
  const units = Number(v.units ?? 0)
  const nano = Number(v.nano ?? 0)
  if (!Number.isFinite(units) || !Number.isFinite(nano)) return 0
  return units + nano / 1e9
}

interface TinkoffCandle {
  time: string
  open: TinkoffQuotation
  high: TinkoffQuotation
  low: TinkoffQuotation
  close: TinkoffQuotation
  volume: string | number
  isComplete?: boolean
  /** РЕАЛЬНОЕ buy/sell разбиение бара в ЛОТАХ (введено 2026-12-13) */
  volumeBuy?: string | number
  volumeSell?: string | number
  // NOTE (audit): isComplete is intentionally NOT filtered here. The engine
  // boundary (analysis/scan routes) drops the still-forming tail bar via the
  // provider-agnostic time rule in data.ts splitConfirmedBars(), while the
  // display layer keeps it. Filtering inside this provider would desync the
  // T-Bank feed from the ISS fallback (which exposes no such flag).
}

const candleCache = new Map<string, { at: number; bars: Bar[] }>()
const CANDLE_TTL_MS = 45_000

export async function fetchTinkoffCandles(ticker: string, interval: string): Promise<Bar[]> {
  if (!isTinkoffInterval(interval)) throw new Error(`Unsupported T-Bank interval: ${interval}`)
  const cacheKey = `${ticker}:${interval}`
  const hit = candleCache.get(cacheKey)
  if (hit && Date.now() - hit.at < CANDLE_TTL_MS) return hit.bars
  pruneNegative(TB.noCandles)
  const absentAt = TB.noCandles.get(cacheKey)
  if (absentAt && Date.now() - absentAt < NO_CANDLES_TTL_MS) {
    throw new TinkoffInstrumentError(`No T-Bank candles for ${ticker} (${interval}) — known empty series`)
  }
  const { figi, lot } = await resolveInstrument(ticker)

  // Chunked GetCandles: every request stays inside the per-request window
  // cap (see WINDOW_DAYS); chunks walk BACKWARD from now (newest first) so
  // an early stop / deadline cut still yields the freshest bars, and the
  // loop halts as soon as the parity depth is collected.
  const chunkDays = WINDOW_DAYS[interval]
  const spanDays = Math.ceil((PARITY_BARS / BARS_PER_DAY_EST[interval]) * CAL_FACTOR) + 4
  const totalChunks = Math.ceil(spanDays / chunkDays)
  const deadline = Date.now() + 20_000
  const bars: Bar[] = []
  for (let c = 0; c < totalChunks; c++) {
    if (c > 0 && Date.now() > deadline) break
    const toMs = Date.now() - c * chunkDays * DAY_MS
    const fromMs = Date.now() - Math.min(spanDays, (c + 1) * chunkDays) * DAY_MS
    let resp: { candles: TinkoffCandle[] }
    try {
      resp = await postTinkoff<{ candles: TinkoffCandle[] }>(
        'tinkoff.public.invest.api.contract.v1.MarketDataService/GetCandles',
        {
          interval: TB_INTERVAL[interval],
          from: new Date(fromMs).toISOString(),
          to: new Date(toMs).toISOString(),
          instrumentId: figi,
        },
        10_000,
      )
    } catch (e) {
      // audit: window-cap rejections (30014-family) must be VISIBLE in the
      // logs — previously a rejected request silently demoted the whole feed
      // to the reserve provider. Breaker/auth noise stays silent (cooldown).
      const msg = e instanceof Error ? e.message : String(e)
      if (!msg.includes('circuit breaker') && !msg.includes('auth failed')) {
        console.warn(`[t-bank] GetCandles chunk ${c}/${totalChunks} failed for ${ticker} (${interval}): ${msg}`)
      }
      throw e
    }
    for (const cd of resp.candles ?? []) {
      const t = Date.parse(cd.time)
      if (!Number.isFinite(t)) continue
      const open = quo(cd.open)
      const high = quo(cd.high)
      const low = quo(cd.low)
      const close = quo(cd.close)
      const volume = Number(cd.volume)
      // STRICT OHLC symmetry with the ISS path (moex.ts drops a bar when ANY
      // of OHLC is null): a bar with ANY non-finite or non-positive o/h/l/c is
      // DROPPED, not zero-filled — the old `open <= 0 && close <= 0` (AND) let
      // high=0/low=0/NaN bars through, stretching the volume profile down to 0
      // and corrupting pivots/ATR. Volume: 0 is legitimate, non-finite is not.
      if (
        ![open, high, low, close].every((v) => Number.isFinite(v) && v > 0) ||
        !Number.isFinite(volume) ||
        volume < 0
      ) {
        continue
      }
      // REAL buy/sell attribution (введено по запросу «реальный attribution»):
      // GetCandles отдаёт volumeBuy/volumeSell в ЛОТАХ — умножаем на лот
      // вместе с общим объёмом, чтобы обе стороны пары оставались в акциях.
      // Пара берётся только ЦЕЛИКОМ валидной (оба конечны, ≥0, сумма > 0):
      // половинные/битые пары не попадают в Bar — движок для такого бара
      // честно остаётся на оценке profAttr, а не считает по обрывку.
      const volBuy = Number(cd.volumeBuy)
      const volSell = Number(cd.volumeSell)
      const attrValid =
        Number.isFinite(volBuy) &&
        Number.isFinite(volSell) &&
        volBuy >= 0 &&
        volSell >= 0 &&
        volBuy + volSell > 0
      bars.push({
        // T-Bank stamps daily candles 00:00 UTC of the session date; the rest of
        // the app (ISS, derived aggregation, synthetic) stamps daily bars at
        // 00:00 MSK. Normalize so the same trading day is ONE row in the cache —
        // otherwise the ISS recovery would create a second bar per day.
        time: interval === '1D' ? t - MSK_MS : t,
        open,
        high,
        low,
        close,
        // T-Invest candle volume is in LOTS (SBER lot = 10) while ISS reports
        // SHARES — multiply by the instrument lot so both providers produce
        // comparable share volumes in the shared cache (audit, data §2.5)
        volume: Math.round(volume * lot),
        ...(attrValid ? { volumeBuy: Math.round(volBuy * lot), volumeSell: Math.round(volSell * lot) } : {}),
      })
    }
    if (bars.length >= PARITY_BARS) break
    if ((resp.candles ?? []).length === 0) break // end of history
  }
  bars.sort((a, b) => a.time - b.time)
  const dedup: Bar[] = []
  for (let i = 0; i < bars.length; i++) {
    if (i > 0 && bars[i].time === bars[i - 1].time) continue
    dedup.push(bars[i])
  }
  if (dedup.length === 0) {
    // suspended / illiquid in this window (e.g. PIKK 10m) — per-symbol
    // degradation with a TTL, never a process-wide provider pause
    TB.noCandles.set(cacheKey, Date.now())
    throw new TinkoffInstrumentError(`No T-Bank candles for ${ticker} (${interval})`)
  }
  candleCache.set(cacheKey, { at: Date.now(), bars: dedup })
  return dedup
}

// ---------------------------------------------------------------------------
// Quotes — GetLastPrices (batch) + prev close / day OHLC from the cached REAL
// daily candles in SQLite (moex:XXX@1D, maintained by the refresher)
// ---------------------------------------------------------------------------

interface TodayOhlc {
  open: number
  high: number
  low: number
  volume: number
}

const QUOTE_TTL_MS = 5_000
const PREV_TTL_MS = 60_000

async function loadPrevClose(ticker: string): Promise<{ prev: number | null; today: TodayOhlc | null }> {
  const hit = TB.prevCache.get(ticker)
  if (hit && Date.now() - hit.at < PREV_TTL_MS) return { prev: hit.prev, today: hit.today }
  let prev: number | null = null
  let today: TodayOhlc | null = null
  try {
    const { db } = await import('@/lib/db')
    const key = `moex:${ticker}@1D`
    // 00:00 MSK of the current calendar day, in seconds (DB stores unix sec)
    const todayStartSec = Math.floor((Date.now() + MSK_MS) / DAY_MS) * DAY_MS / 1000 - MSK_MS / 1000
    const todayRow = await db.candle.findFirst({ where: { symbolId: key, time: { gte: todayStartSec } }, orderBy: { time: 'desc' } })
    if (todayRow) {
      const prevRow = await db.candle.findFirst({ where: { symbolId: key, time: { lt: todayRow.time } }, orderBy: { time: 'desc' } })
      prev = prevRow ? prevRow.close : null
      today = { open: todayRow.open, high: todayRow.high, low: todayRow.low, volume: todayRow.volume }
    } else {
      // No bar for today (weekend / holiday / pre-open). The old code took
      // prev from the LAST session, so on a Saturday last == prev and the
      // header showed 0.00% — while the ISS board (LASTTOPREVPRICE) shows the
      // change of the most recent COMPLETED session. Mirror that: day OHLC
      // from the last session's bar, prev = the session before it.
      const lastRow = await db.candle.findFirst({ where: { symbolId: key }, orderBy: { time: 'desc' } })
      if (lastRow) {
        const prevRow = await db.candle.findFirst({ where: { symbolId: key, time: { lt: lastRow.time } }, orderBy: { time: 'desc' } })
        prev = prevRow ? prevRow.close : null
        today = { open: lastRow.open, high: lastRow.high, low: lastRow.low, volume: lastRow.volume }
      }
    }
  } catch {
    // DB unavailable — the quote still serves the live last price
  }
  TB.prevCache.set(ticker, { at: Date.now(), prev, today })
  return { prev, today }
}

/** Light auth probe for the /api/providers status card (Setup tab): one
 *  GetAccounts call, no market-data quota. Throws with the classified error
 *  (no-token / auth / network) — the caller turns it into an honest badge. */
export async function probeTinkoffAuth(timeoutMs = 8000): Promise<{ accounts: number; accessLevel: string }> {
  const resp = await postTinkoff<{ accounts?: Array<{ accessLevel?: string; type?: string }> }>(
    'tinkoff.public.invest.api.contract.v1.UsersService/GetAccounts',
    {},
    timeoutMs,
  )
  const accounts = resp.accounts ?? []
  const first = accounts[0]
  return {
    accounts: accounts.length,
    accessLevel: (first?.accessLevel ?? 'unknown').replace('ACCOUNT_ACCESS_LEVEL_', '').toLowerCase(),
  }
}

export async function fetchTinkoffQuotes(tickers: string[]): Promise<Map<string, MoexQuote>> {
  const uniq = [...new Set(tickers.map((t) => t.trim().toUpperCase()).filter(Boolean))]
  const now = Date.now()
  const out = new Map<string, MoexQuote>()
  const need: string[] = []
  for (const t of uniq) {
    const hit = TB.quotesCache.get(t)
    if (hit && now - hit.at < QUOTE_TTL_MS) out.set(t, hit.quote)
    else need.push(t)
  }
  if (need.length === 0) return out

  // fail fast with the EXACT root cause before the per-ticker FIGI resolution:
  // resolveInstrument() swallows postTinkoff errors per ticker, so a missing
  // token used to surface as a generic «no instruments resolved» instead of
  // «ключ не настроен» in the composed quotes message (2026-12-10)
  if (!process.env.TINKOFF_TOKEN?.trim()) throw new Error('TINKOFF_TOKEN is not configured')

  // resolve FIGIs with a small pool (first call per process: ~41 requests)
  const figiByTicker = new Map<string, string>()
  const queue = [...need]
  const workers = Array.from({ length: Math.min(8, queue.length) }, async () => {
    for (;;) {
      const t = queue.shift()
      if (!t) break
      const f = (await resolveInstrument(t).catch(() => null))?.figi ?? null
      if (f) figiByTicker.set(t, f)
    }
  })
  await Promise.all(workers)
  if (figiByTicker.size === 0) throw new Error('T-Bank: no instruments resolved')

  const resp = await postTinkoff<{
    lastPrices: Array<{ figi: string; price: TinkoffQuotation; time: string; ticker?: string; classCode?: string }>
  }>(
    'tinkoff.public.invest.api.contract.v1.MarketDataService/GetLastPrices',
    { instrumentId: [...figiByTicker.values()] },
    9000,
  )

  interface LiveTick {
    ticker: string
    last: number
    fetchedAt: number
  }
  const live: LiveTick[] = []
  for (const lp of resp.lastPrices ?? []) {
    const ticker =
      (lp.ticker && lp.classCode === 'TQBR' ? lp.ticker.toUpperCase() : null) ??
      [...figiByTicker.entries()].find(([, f]) => f === lp.figi)?.[0]
    if (!ticker) continue
    const last = quo(lp.price)
    if (last <= 0) continue
    live.push({ ticker, last, fetchedAt: Date.parse(lp.time) || Date.now() })
  }
  // prev close / day OHLC for ALL tickers in ONE parallel pass — sequential
  // per-ticker awaits used to serialize a SQLite read per symbol (40+ rows ≈
  // dead latency on the quotes route, audit). loadPrevClose keeps its own
  // 60s cache and fallback semantics; only the fan-out is parallel.
  const prevClose = await Promise.all(live.map((l) => loadPrevClose(l.ticker)))
  for (let i = 0; i < live.length; i++) {
    const { prev, today } = prevClose[i]
    const { ticker, last, fetchedAt } = live[i]
    const quote: MoexQuote = {
      secid: ticker,
      last,
      prev,
      chgPct: prev && prev > 0 ? ((last - prev) / prev) * 100 : null,
      open: today?.open ?? null,
      high: today?.high ?? null,
      low: today?.low ?? null,
      volume: today?.volume ?? null,
      value: null, // RUB turnover is not exposed by GetLastPrices
      fetchedAt,
    }
    TB.quotesCache.set(ticker, { at: now, quote })
    out.set(ticker, quote)
  }
  return out
}

// ---------------------------------------------------------------------------
// Fundamentals — InstrumentsService/GetAssetFundamentals (введено 2026-12-13
// по запросу «фундаментал-блок PE/ROE/beta/freeFloat/капитализация»). gRPC-JSON
// transcoding; body { assets: string[] } — до 100 идентификаторов АКТИВОВ
// (assetUid). Живая проба 2026-12-13: figi в assets даёт ПУСТОЙ массив
// (fundamentals: []) — метод принимает только assetUid, который резолвится
// отдельным GetInstrumentBy(idType=FIGI) из поля instrument.assetUid и кешится
// на жизнь процесса рядом с figi. Ответ — 40+ полей StatisticResponse; выносим
// трейдерский минимум + запас для UI. Фундаментал меняется медленно → кеш 12ч
// на тикер + отрицательный TTL для пустых ответов (не все бумаги заполнены).
// ---------------------------------------------------------------------------

export interface TinkoffFundamentals {
  assetUid: string
  currency: string
  /** рыночная капитализация (валюта ответа, RUB для TQBR) */
  marketCapitalization: number | null
  beta: number | null
  /** доля акций в свободном обращении (0..1) */
  freeFloat: number | null
  /** P/E TTM */
  peRatioTtm: number | null
  /** рентабельность собственного капитала, % */
  roe: number | null
  roa: number | null
  epsTtm: number | null
  /** дивидендная доходность TTM, % */
  dividendYieldTtm: number | null
  forwardDividendYield: number | null
  sharesOutstanding: number | null
  high52: number | null
  low52: number | null
  /** Net Debt / EBITDA */
  netDebtToEbitda: number | null
  evToEbitda: number | null
}

interface TinkoffFundamentalsRaw {
  assetUid?: string
  currency?: string
  marketCapitalization?: number
  beta?: number
  freeFloat?: number
  peRatioTtm?: number
  roe?: number
  roa?: number
  epsTtm?: number
  dividendYieldDailyTtm?: number
  forwardAnnualDividendYield?: number
  sharesOutstanding?: number
  highPriceLast52Weeks?: number
  lowPriceLast52Weeks?: number
  netDebtToEbitda?: number
  evToEbitdaMrq?: number
}

const FUND_TTL_MS = 12 * 3600_000
const FUND_EMPTY_TTL_MS = 30 * 60_000

const numOrNull = (v: number | undefined | null): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null

// assetUid-резолв (процесс-лайфтайм, рядом с TB.instrumentCache): GetAssetFundamentals
// принимает ТОЛЬКО assetUid — figi даёт пустой fundamentals-массив (проба 2026-12-13)
const assetUidCache = new Map<string, string>()

async function resolveAssetUid(ticker: string): Promise<string> {
  const cached = assetUidCache.get(ticker)
  if (cached) return cached
  const { figi } = await resolveInstrument(ticker)
  const resp = await postTinkoff<{ instrument?: { assetUid?: string } }>(
    'tinkoff.public.invest.api.contract.v1.InstrumentsService/GetInstrumentBy',
    { idType: 'INSTRUMENT_ID_TYPE_FIGI', id: figi },
    8000,
  )
  const uid = resp.instrument?.assetUid?.trim()
  if (!uid) throw new Error(`T-Bank GetInstrumentBy: no assetUid for ${ticker}`)
  assetUidCache.set(ticker, uid)
  return uid
}

/**
 * Фундаментальные показатели одного тикера. Пустой ответ Т-Банка — НЕ ошибка
 * (бумага не заполнена в их базе): null с коротким отрицательным TTL. Сетевые
 * и auth-сбои пробрасываются — вызывающий маршрут отвечает честным 502.
 */
export async function fetchTinkoffFundamentals(tickerRaw: string): Promise<TinkoffFundamentals | null> {
  const ticker = tickerRaw.trim().toUpperCase()
  const hit = TB.fundCache.get(ticker)
  if (hit && Date.now() - hit.at < (hit.fund ? FUND_TTL_MS : FUND_EMPTY_TTL_MS)) return hit.fund
  const pending = TB.fundInflight.get(ticker)
  if (pending) return pending
  const p = (async (): Promise<TinkoffFundamentals | null> => {
    try {
      const assetUid = await resolveAssetUid(ticker)
      const resp = await postTinkoff<{ fundamentals?: TinkoffFundamentalsRaw[] }>(
        'tinkoff.public.invest.api.contract.v1.InstrumentsService/GetAssetFundamentals',
        { assets: [assetUid] },
        9000,
      )
      const raw = resp.fundamentals?.[0]
      const fund: TinkoffFundamentals | null = raw
        ? {
            assetUid: raw.assetUid ?? '',
            currency: (raw.currency ?? 'rub').toUpperCase(),
            marketCapitalization: numOrNull(raw.marketCapitalization),
            beta: numOrNull(raw.beta),
            // 0..1 доля по докам; > 1 приходит как процент у части бумаг —
            // приводим к доле только когда значение выглядит как процент
            freeFloat: raw.freeFloat != null && Number.isFinite(raw.freeFloat)
              ? raw.freeFloat > 1
                ? raw.freeFloat / 100
                : raw.freeFloat
              : null,
            peRatioTtm: numOrNull(raw.peRatioTtm),
            roe: numOrNull(raw.roe),
            roa: numOrNull(raw.roa),
            epsTtm: numOrNull(raw.epsTtm),
            dividendYieldTtm: numOrNull(raw.dividendYieldDailyTtm),
            forwardDividendYield: numOrNull(raw.forwardAnnualDividendYield),
            sharesOutstanding: numOrNull(raw.sharesOutstanding),
            high52: numOrNull(raw.highPriceLast52Weeks),
            low52: numOrNull(raw.lowPriceLast52Weeks),
            netDebtToEbitda: numOrNull(raw.netDebtToEbitda),
            evToEbitda: numOrNull(raw.evToEbitdaMrq),
          }
        : null
      TB.fundCache.set(ticker, { at: Date.now(), fund })
      return fund
    } finally {
      TB.fundInflight.delete(ticker)
    }
  })()
  TB.fundInflight.set(ticker, p)
  return p
}

// ---------------------------------------------------------------------------
// Earnings — InstrumentsService/GetAssetReports (маркеры отчётов эмитента
// поверх графика, рядом с дивидендными). Т-Банк на период может отдавать
// ДВЕ даты (плановая и уточнённая) — для маркера берём первую запланированную
// дату периода (дедуп по periodYear+periodNum+periodType, минимум reportDate).
// ---------------------------------------------------------------------------

export interface TinkoffEarningsEvent {
  /** YYYY-MM-DD — дата публикации отчёта (календарная) */
  dateISO: string
  periodYear: number
  periodNum: number
  /** QUARTER | SEMIANNUAL | ANNUAL */
  periodType: string
}

interface TinkoffReportRaw {
  reportDate?: string
  periodYear?: number
  periodNum?: number
  periodType?: string
}

const EARN_TTL_MS = 12 * 3600_000

export async function fetchTinkoffEarnings(tickerRaw: string, fromIso: string, toIso: string): Promise<TinkoffEarningsEvent[]> {
  const ticker = tickerRaw.trim().toUpperCase()
  // окно дат входит в ключ: прежде кэш только по тикеру возвращал чужой срез
  // (другой from/to) в течение 12 часов
  const cacheKey = `${ticker}|${fromIso}|${toIso}`
  const hit = TB.earnCache.get(cacheKey)
  if (hit && Date.now() - hit.at < EARN_TTL_MS) return hit.events
  const { figi } = await resolveInstrument(ticker)
  const resp = await postTinkoff<{ events?: TinkoffReportRaw[] }>(
    'tinkoff.public.invest.api.contract.v1.InstrumentsService/GetAssetReports',
    { instrumentId: figi, from: fromIso, to: toIso },
    9000,
  )
  if (!Array.isArray(resp?.events)) {
    throw new Error('T-Bank GetAssetReports: unexpected payload (no events array)')
  }
  // дедуп по периоду: две даты одного периода (план/уточнение) → первая
  const best = new Map<string, TinkoffEarningsEvent>()
  for (const e of resp.events) {
    const date = isoDate(e.reportDate)
    if (!date || !e.periodYear || !e.periodNum) continue
    const type = (e.periodType ?? '').replace('PERIOD_TYPE_', '')
    const key = `${e.periodYear}:${e.periodNum}:${type}`
    const ev: TinkoffEarningsEvent = {
      dateISO: date,
      periodYear: e.periodYear,
      periodNum: e.periodNum,
      periodType: type || 'QUARTER',
    }
    const cur = best.get(key)
    if (!cur || ev.dateISO < cur.dateISO) best.set(key, ev)
  }
  const events = [...best.values()].sort((a, b) => a.dateISO.localeCompare(b.dateISO))
  TB.earnCache.set(cacheKey, { at: Date.now(), events })
  return events
}

// ---------------------------------------------------------------------------
// Orderbook — MarketDataService/GetOrderBook depth≤50 (резерв стакана: Финам
// первичен, Т-Банк вторичен — цепочка Finam → T-Bank соблюдена). quantity в
// ЛОТАХ → умножаем на лот прибора (та же конвенция, что у свечей) — ответ
// структурно совместим с FinamOrderbook, но rows унифицированы: у bid-уровня
// заполнен buySize, у ask-уровня sellSize.
// ---------------------------------------------------------------------------

export interface TinkoffOrderbookRow {
  price: number
  buySize: number // спрос (bid) на этой цене, акции; 0 у ask-уровня
  sellSize: number // предложение (ask) на этой цене, акции; 0 у bid-уровня
}

export interface TinkoffOrderbook {
  symbol: string
  rows: TinkoffOrderbookRow[]
  fetchedAt: number
  /** заявленная глубина Т-Банка (обычно 50) */
  depth: number
}

interface TinkOrderbookRaw {
  depth?: number
  bids?: Array<{ price?: TinkoffQuotation; quantity?: string | number }>
  asks?: Array<{ price?: TinkoffQuotation; quantity?: string | number }>
}

export async function fetchTinkoffOrderbook(tickerRaw: string, depth = 50): Promise<TinkoffOrderbook> {
  const ticker = tickerRaw.trim().toUpperCase()
  const { figi, lot } = await resolveInstrument(ticker)
  const resp = await postTinkoff<TinkOrderbookRaw>(
    'tinkoff.public.invest.api.contract.v1.MarketDataService/GetOrderBook',
    { instrumentId: figi, depth: Math.min(Math.max(1, depth), 50) },
    8000,
  )
  const rows: TinkoffOrderbookRow[] = []
  for (const b of resp.bids ?? []) {
    const price = quo(b.price)
    const qty = Number(b.quantity)
    if (!(price > 0) || !Number.isFinite(qty) || qty <= 0) continue
    rows.push({ price, buySize: Math.round(qty * lot), sellSize: 0 })
  }
  for (const a of resp.asks ?? []) {
    const price = quo(a.price)
    const qty = Number(a.quantity)
    if (!(price > 0) || !Number.isFinite(qty) || qty <= 0) continue
    rows.push({ price, buySize: 0, sellSize: Math.round(qty * lot) })
  }
  return { symbol: ticker, rows, fetchedAt: Date.now(), depth: resp.depth ?? 0 }
}
