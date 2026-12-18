// Finam Trade API provider (REST v1 + AsyncAPI WebSocket) — the PRIMARY link
// in the data chain (Finam → T-Bank Invest API reserve). api.finam.ru is
// reachable from the sandbox even when api-invest.tinkoff.ru is TCP-blocked
// (verified 2026-12-12/13), and by user directive (2026-12-13) it serves
// FIRST: the former MOEX ISS provider is removed from the project entirely.
//
// Auth: POST /v1/sessions {"secret": FINAM_API_KEY} → { token } — an opaque
// session token with a 15-minute server TTL, re-authed at 14 min and on any
// 401/403. Docs: https://api.finam.ru/docs/rest/
// Endpoints used (all GET except auth, Bearer session token):
//   /v1/instruments/{TICKER}@MISX/quotes/latest  — last quote per symbol
//   /v1/instruments/{TICKER}@MISX/bars           — candles (chunked backfill)
//   /v1/instruments/IMOEX@MISX/quotes/latest     — IMOEX index chip
//
// Board code: Finam lists MOEX equities (TQBR instruments) under "MISX" —
// their own convention (the ISO 10383 MIC would be XAMS; TQBR/XAMS return
// "Security id doesn't exist"). Verified live 2026-12-12 on 8 tickers incl.
// the low-priced HYDR/SGZH/IRAO (step 0.0001) and prefs SNGSP/TRNFP/SVCB.
//
// Bar-time conventions MUST match the ISS/T-Bank stamps the rest of the
// codebase assumes (splitConfirmedBars "daily at 00:00 MSK of the session
// date"; intraday at the bar-open instant):
//   - 1D: Finam stamps UTC midnight of the trading date → shift −3h so the
//     stamp lands on MSK midnight (Date.parse(date + "T00:00:00+03:00")).
//     Verified against the DB: Finam vol Dec 2 = 15.361M ↔ ISS bar stamped
//     2026-12-01T21:00Z vol = 15.366M — same session, 0.03% feed diff, so
//     upserts COLLIDE 1:1 with the legacy ISS daily series (no migration).
//   - intraday: Finam's UTC open instant as-is (identical semantics to the
//     legacy exchange feeds); the legacy intraday series gets a one-time
//     replacement in ingestProviderBars (legacy stamps carry pre-unified-
//     session hours Finam does not produce).
//
// Volumes are SHARES on Finam (SBER ~20M/day), matching the exchange volume
// unit the volume profile/scanner were tuned against — no lot rescaling.

import { Bar } from './types'
import { fetchText, fetchTextPost } from './http'
import type { MoexInterval, MoexQuote, MoexIndex } from './market'

const API = 'https://api.finam.ru/v1'
const BOARD = 'MISX'

// ---------------------------------------------------------------------------
// Circuit breaker — same shape/thresholds as the ISS breakers in moex.ts:
// after 2 consecutive failures the family fails fast for the cooldown and
// the provider chain moves on without paying network timeouts.
// ---------------------------------------------------------------------------

const BREAKER_THRESHOLD = 2
const BREAKER_COOLDOWN_MS = 30_000

function makeBreaker(threshold: number, cooldownMs: number) {
  let streak = 0
  let openUntil = 0
  return {
    open: () => Date.now() < openUntil,
    fail: () => {
      streak += 1
      if (streak >= threshold) openUntil = Date.now() + cooldownMs
    },
    ok: () => {
      streak = 0
      openUntil = 0
    },
  }
}

// Next.js бандлит src/lib по-маршрутно (и dev-HMR перезагружает модули), поэтому
// модульные let-переменные здесь дублировались бы на каждый route-bundle: у
// каждой копии — своя сессия, свой 30s кеш котировок и свои breakers, и расход
// квоты Финама умножался на число бандлов (инцидент 2026-12-14: окно lastQuote
// 200/min исчерпалось → mass failure 36/41 → пауза проб → UI «Финам недоступен»
// при полностью здоровом API). Всё, что тратит квоту, живёт на globalThis —
// один бюджет на весь процесс.
interface FinamBreaker {
  open: () => boolean
  fail: () => void
  ok: () => void
}

interface FinamSharedState {
  sessionToken: string
  sessionValidUntil: number
  sessionPromise: Promise<string> | null
  candleBreaker: FinamBreaker
  quotesBreaker: FinamBreaker
  indexBreaker: FinamBreaker
  bookBreaker: FinamBreaker
  tradesBreaker: FinamBreaker
  corpBreaker: FinamBreaker
  reportBreaker: FinamBreaker
  newsBreaker: FinamBreaker
  usageBreaker: FinamBreaker
  quotesCache: { at: number; map: Map<string, MoexQuote> } | null
  idxClosesCache: { at: number; data?: { t: number; close: number }[]; error?: Error } | null
  quotesFailKind: '' | 'quota'
  // партия W1: процессный бюджет 429-ретраев (см. quotaRetryAllowed ниже)
  quotaRetry: { at: number; count: number } | null
}

const gFinam = globalThis as unknown as { __finamSharedState?: FinamSharedState }
const S: FinamSharedState = (gFinam.__finamSharedState ??= {
  sessionToken: '',
  sessionValidUntil: 0,
  sessionPromise: null,
  candleBreaker: makeBreaker(BREAKER_THRESHOLD, BREAKER_COOLDOWN_MS),
  quotesBreaker: makeBreaker(BREAKER_THRESHOLD, BREAKER_COOLDOWN_MS),
  indexBreaker: makeBreaker(BREAKER_THRESHOLD, 120_000),
  bookBreaker: makeBreaker(BREAKER_THRESHOLD, BREAKER_COOLDOWN_MS),
  tradesBreaker: makeBreaker(BREAKER_THRESHOLD, BREAKER_COOLDOWN_MS),
  corpBreaker: makeBreaker(BREAKER_THRESHOLD, BREAKER_COOLDOWN_MS),
  reportBreaker: makeBreaker(BREAKER_THRESHOLD, BREAKER_COOLDOWN_MS),
  newsBreaker: makeBreaker(BREAKER_THRESHOLD, BREAKER_COOLDOWN_MS),
  usageBreaker: makeBreaker(BREAKER_THRESHOLD, 120_000),
  quotesCache: null,
  idxClosesCache: null,
  quotesFailKind: '',
  quotaRetry: null,
})

// ---------------------------------------------------------------------------
// Session auth (single-flight, 14-min re-auth, one transparent re-auth per
// request on 401/403 — the token can be revoked or rotated server-side).
// ---------------------------------------------------------------------------

function requireApiKey(): string {
  const key = process.env.FINAM_API_KEY?.trim()
  if (!key) throw new Error('FINAM_API_KEY is not configured')
  return key
}

export function isFinamAuthError(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e)
  return /FINAM_API_KEY is not configured|Finam auth failed/.test(m)
}

async function ensureSession(force = false): Promise<string> {
  if (!force && S.sessionToken && Date.now() < S.sessionValidUntil) return S.sessionToken
  if (S.sessionPromise) return S.sessionPromise
  S.sessionPromise = (async () => {
    const secret = requireApiKey()
    const res = await fetchTextPost(
      `${API}/sessions`,
      JSON.stringify({ secret }),
      undefined,
      8000,
    )
    let parsed: { token?: string; message?: string } | null = null
    try {
      parsed = JSON.parse(res.text) as { token?: string; message?: string }
    } catch {
      parsed = null
    }
    if (res.status !== 200 || !parsed?.token) {
      // 401 + «Api token … empty/invalid» means the KEY itself is rejected —
      // surface it as an auth failure (composeQuoteProblem names it honestly)
      throw new Error(`Finam auth failed: HTTP ${res.status} ${parsed?.message ?? 'no token in response'}`)
    }
    S.sessionToken = parsed.token
    // server TTL is 15 min; refresh at 14 so no request ever rides an
    // expiring token mid-flight
    S.sessionValidUntil = Date.now() + 14 * 60_000
    return S.sessionToken
  })().finally(() => {
    S.sessionPromise = null
  })
  return S.sessionPromise
}

// ---------------------------------------------------------------------------
// Партия W1: транзиентные ретраи с экспоненциальной паузой. Раньше одиночный
// сетевой обрыв/5xx валил всю операцию (чанк свечей → streak брейкера;
// урок партии V: «разовый 429 не должен кешироваться на весь TTL — один
// ретрай»). Политика:
//   - 5xx / сеть (timeout, socket, fetch failed): до 2 дополнительных
//     попыток, экспоненциально 400мс → 1200мс (рост ×3).
//   - 429 (квота): ОДНА дополнительная попытка через 2500мс, но под
//     процессным скользящим окном 60с (макс 5 квота-ретраев) — блинк-429 по
//     всей доске из 41 бумаги не должен удваивать расход уже исчерпанного
//     окна; сверх бюджета 429 возвращается как есть, свою обработку квоты
//     (failKind/pause) делает вызывающий код.
//   - 401/403: здесь НЕ ретраятся (re-auth-once уже внутри finamGetOnce).
// sleep/log инъекционные — scripts/test-party-w.ts тестирует цикл без сети
// и без реальных пауз.
// ---------------------------------------------------------------------------

export interface FinamRetryDeps {
  sleep: (ms: number) => Promise<void>
  log: (msg: string) => void
}

const finamRetryDefaults: FinamRetryDeps = {
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  log: (msg) => console.warn(msg),
}

/** Пауза перед повтором: server/network — 400·3^n (400, 1200); квота — 2500.
 *  attempt — 0-индексированный номер попытки, ПЕРЕД которой ждём. */
export function finamRetryDelayMs(kind: 'server' | 'network' | 'quota', attempt: number): number {
  if (kind === 'quota') return 2500
  return 400 * Math.pow(3, attempt)
}

/** Транзиентный статус? 'quota' — 429 (своя, бюджетированная политика),
 *  'server' — 5xx (общая экспоненциальная). 4xx-валидация НЕ транзиентна. */
export function isFinamTransientStatus(status: number): 'server' | 'quota' | null {
  if (status === 429) return 'quota'
  if (status >= 500) return 'server'
  return null
}

/** Сетевой/таймаутный обрыв (в отличие от HTTP-статуса — fetch бросает):
 *  AbortSignal.timeout, обрыв сокета, DNS/connect-ошибки, «fetch failed». */
export function isFinamNetworkError(e: unknown): boolean {
  const cause = e instanceof Error ? (e as { cause?: { message?: string } }).cause?.message ?? '' : ''
  const m = `${e instanceof Error ? e.message : String(e)} ${cause}`
  return /timeout|socket|network|econn|etimedout|und_err|fetch failed|terminated|aborted/i.test(m)
}

/** Процессный бюджет квота-ретраев: окно 60с, максимум 5 штук — живёт на
 *  globalThis рядом с остальным расходом квоты (см. шапку FinamSharedState:
 *  route-bundle-дублирование модульных let умножало бы бюджет). */
const QUOTA_RETRY_WINDOW_MS = 60_000
const QUOTA_RETRY_MAX_PER_WINDOW = 5

function quotaRetryAllowed(): boolean {
  const q = S.quotaRetry
  if (!q || Date.now() - q.at >= QUOTA_RETRY_WINDOW_MS) {
    S.quotaRetry = { at: Date.now(), count: 1 }
    return true
  }
  if (q.count >= QUOTA_RETRY_MAX_PER_WINDOW) return false
  q.count += 1
  return true
}

/** Обёртка транзиентных ретраев вокруг одного GET-запроса. perform отдаёт
 *  { status, text } без броска на HTTP-статусы (сетевые ошибки бросают). */
export async function withFinamTransientRetry(
  perform: () => Promise<{ status: number; text: string }>,
  deps?: Partial<FinamRetryDeps>,
): Promise<{ status: number; text: string }> {
  const { sleep, log } = { ...finamRetryDefaults, ...deps }
  let attempt = 0
  for (;;) {
    let res: { status: number; text: string }
    try {
      res = await perform()
    } catch (e) {
      if (attempt < 2 && isFinamNetworkError(e)) {
        const delay = finamRetryDelayMs('network', attempt)
        log(`[finam] сетевой обрыв (попытка ${attempt + 1}): ${e instanceof Error ? e.message : String(e)} — повтор через ${delay}мс`)
        await sleep(delay)
        attempt++
        continue
      }
      throw e
    }
    const kind = isFinamTransientStatus(res.status)
    if (kind === 'server' && attempt < 2) {
      const delay = finamRetryDelayMs('server', attempt)
      log(`[finam] HTTP ${res.status} (попытка ${attempt + 1}) — повтор через ${delay}мс`)
      await sleep(delay)
      attempt++
      continue
    }
    if (kind === 'quota' && attempt < 1 && quotaRetryAllowed()) {
      const delay = finamRetryDelayMs('quota', attempt)
      log(`[finam] HTTP 429 (попытка ${attempt + 1}) — один квота-ретрай через ${delay}мс (бюджет ≤${QUOTA_RETRY_MAX_PER_WINDOW}/60с)`)
      await sleep(delay)
      attempt++
      continue
    }
    return res
  }
}

async function finamGetOnce(path: string, timeoutMs: number): Promise<{ status: number; text: string }> {
  const jwt = await ensureSession()
  let res = await fetchText(`${API}${path}`, timeoutMs, { Authorization: `Bearer ${jwt}` })
  if (res.status === 401 || res.status === 403) {
    // token rotated/expired server-side → re-auth once and retry
    const fresh = await ensureSession(true)
    res = await fetchText(`${API}${path}`, timeoutMs, { Authorization: `Bearer ${fresh}` })
  }
  return res
}

async function finamGet(path: string, timeoutMs = 8000): Promise<{ status: number; text: string }> {
  return withFinamTransientRetry(() => finamGetOnce(path, timeoutMs))
}

interface FinamErrorBody {
  code?: number
  message?: string
}

function parseFinamError(text: string): FinamErrorBody | null {
  try {
    return JSON.parse(text) as FinamErrorBody
  } catch {
    return null
  }
}

export function isFinamInstrumentError(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e)
  return /No Finam (bars|quotes) for |Security id doesn't exist|HTTP 404 from api\.finam\.ru/.test(m)
}

// ---------------------------------------------------------------------------
// Quotes — per-symbol /quotes/latest, no batch endpoint on Finam; a
// concurrency pool keeps the poll inside Finam's per-method quota
// (measured live 2026-12-13: limit=200 per ROLLING ~60s window per method —
// the first boot burst exhausted it and probes failed 40/41 until reset).
// A module-level 30s cache caps the board probe at ≤2/min (≤164 req/min on
// bad retry passes) — safely inside the 200/min budget alongside the
// ~42/min the candle rotation spends from its own quota.
// ---------------------------------------------------------------------------

interface FinamQuoteResp {
  symbol?: string
  quote?: {
    timestamp?: string
    last?: { value?: string }
    open?: { value?: string }
    high?: { value?: string }
    low?: { value?: string }
    close?: { value?: string } // PREVIOUS session close
    change?: { value?: string } // last − prev close
    volume?: { value?: string }
    turnover?: { value?: string } // RUB
  }
  code?: number
  message?: string
}

function num(v: string | undefined | null): number | null {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

export async function fetchFinamQuoteOne(ticker: string): Promise<MoexQuote | null> {
  const path = `/instruments/${encodeURIComponent(ticker)}@${BOARD}/quotes/latest`
  const res = await finamGet(path, 6000)
  if (res.status === 404) return null // instrument absent on Finam — carry-over fills it
  const body = parseFinamError(res.text)
  const q = (body as FinamQuoteResp | null)?.quote
  if (res.status !== 200 || !q) {
    const msg = body?.message ?? `HTTP ${res.status}`
    if (res.status !== 200 && /Security id doesn't exist/i.test(msg)) return null
    throw new Error(`Finam quotes: ${msg}`)
  }
  const last = num(q.last?.value)
  const prev = num(q.close?.value)
  let chgPct = num(q.change?.value)
  if (chgPct == null && last != null && prev && prev > 0) chgPct = ((last - prev) / prev) * 100
  return {
    secid: ticker,
    last,
    prev,
    chgPct,
    open: num(q.open?.value),
    high: num(q.high?.value),
    low: num(q.low?.value),
    volume: num(q.volume?.value),
    value: num(q.turnover?.value),
    fetchedAt: Date.now(),
  }
}

const FINAM_QUOTES_TTL_MS = 30_000

export async function fetchFinamQuotes(tickers: string[], opts?: { force?: boolean }): Promise<Map<string, MoexQuote>> {
  const map = new Map<string, MoexQuote>()
  if (tickers.length === 0) return map
  // the board probe is expensive (41 requests) — a fresh snapshot serves any
  // caller (UI header poll every 5s, refresher every 20s) without re-spending
  // the per-minute quota
  if (!opts?.force && S.quotesCache && Date.now() - S.quotesCache.at < FINAM_QUOTES_TTL_MS) {
    return S.quotesCache.map
  }
  if (S.quotesBreaker.open()) throw new Error('Finam quotes unreachable (circuit breaker open, fallback chain active)')

  const CONCURRENCY = 6
  // причины отдельных отказов обычно невидимы (per-symbol catch) — храню первые
  // несколько, чтобы mass failure отвечал ПОЧЕМУ (429-квота vs таймаут vs 401)
  const failSamples: string[] = []
  const fetchSet = async (list: string[]): Promise<{ ok: Map<string, MoexQuote>; failed: string[] }> => {
    const ok = new Map<string, MoexQuote>()
    const failed: string[] = []
    let idx = 0
    const worker = async (): Promise<void> => {
      while (idx < list.length) {
        const t = list[idx++]
        try {
          const q = await fetchFinamQuoteOne(t)
          if (q) ok.set(t, q)
        } catch (e) {
          failed.push(t)
          if (failSamples.length < 3) failSamples.push(`${t}: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, list.length) }, worker))
    return { ok, failed }
  }

  try {
    // rate-limit resilient: a mass candle backfill (first boot, scan burst)
    // can push individual quotes into Finam throttling — the failed tail is
    // retried ONCE after a short pause before the mass-failure verdict
    const pass1 = await fetchSet(tickers)
    let final = pass1
    if (pass1.failed.length > 0) {
      await new Promise((r) => setTimeout(r, 600))
      const pass2 = await fetchSet(pass1.failed)
      final = { ok: pass2.ok, failed: pass2.failed }
      for (const [k, v] of pass1.ok) final.ok.set(k, v)
    }
    for (const [k, v] of final.ok) map.set(k, v)
    if (final.failed.length > tickers.length / 2) {
      const quota = failSamples.some((m) => /\b429\b|quota|rate limit|too many/i.test(m))
      S.quotesFailKind = quota ? 'quota' : ''
      throw new Error(
        `Finam quotes: mass failure (${final.failed.length}/${tickers.length})` +
          (failSamples.length > 0 ? ` — например: ${failSamples.join(' | ')}` : ''),
      )
    }
    if (map.size === 0) throw new Error('Finam quotes: no instruments resolved')
    S.quotesBreaker.ok()
    S.quotesFailKind = ''
    S.quotesCache = { at: Date.now(), map }
  } catch (e) {
    S.quotesBreaker.fail()
    throw e
  }
  return map
}

/** Подсказка паузы для слоя котировок в market.ts: отказ класса «квота» (429)
 * гаснет сам вместе со сбросом скользящего ~60s окна Финама — короткая пауза
 * проб вместо генеральной 5-минутной (иначе при квотном всплеске UI на 5 минут
 * видит «Финам недоступен» при здоровом API). */
export function finamQuotesPauseMs(fallbackMs: number): number {
  return S.quotesFailKind === 'quota' ? 70_000 : fallbackMs
}

// ---------------------------------------------------------------------------
// Candles — chunked backfill from a fixed start date, ascending; the total
// series is bounded by Finam's own history depth (probed: 1D data exists
// from early 2023). 10m has no native timeframe on Finam → aggregated from
// TIME_FRAME_M5 (202 bars/session, aligned :00/:10/… buckets).
// ---------------------------------------------------------------------------

const FINAM_TIMEFRAME: Record<MoexInterval, string> = {
  '1D': 'TIME_FRAME_D',
  '1h': 'TIME_FRAME_H1',
  '10m': 'TIME_FRAME_M5',
}

// range caps probed live 2026-12-12: 22d of M5 (3777 bars) and 1y of 1D
// (333 bars) answer 200; wider windows return 400 INVALID_ARGUMENT —
// chunks stay safely below every observed failure point
const CHUNK_DAYS: Record<MoexInterval, number> = {
  '1D': 300,
  '1h': 28,
  '10m': 10,
}

// how much history the terminal needs per interval (Pine parity ~2000 bars;
// 10m aggregates 2×M5 so it pulls double raw bars)
const TARGET_BARS: Record<MoexInterval, number> = {
  '1D': 2000,
  '1h': 2000,
  '10m': 2000, // aggregated 10m bars (raw M5 needed ≈ 2×)
}

// Finam's MOEX equities daily history starts at the 2023-01-09 session
// (probed: Jan–Mar 2023 returns a normal series; the synthetic generator's
// GENESIS was chosen as the same date back when ISS data began there)
const FINAM_HISTORY_START = '2023-01-01T00:00:00Z'

interface FinamBar {
  timestamp?: string
  open?: { value?: string }
  high?: { value?: string }
  low?: { value?: string }
  close?: { value?: string }
  volume?: { value?: string }
}

const candleCache = new Map<string, { at: number; bars: Bar[] }>()
const CANDLE_TTL_MS = 45_000
const CANDLE_DEADLINE_MS = 15_000 // per-interval total budget, like the ISS path
const CHUNK_GAP_MS = 120 // polite pacing between chunk requests

function toBarTime(finamTs: string, interval: MoexInterval): number {
  if (interval === '1D') {
    // "2026-12-02T00:00:00Z" = trading day Dec 2 → MSK midnight Dec 2
    // (= 2026-12-01T21:00Z) — collides 1:1 with the legacy ISS stamps
    return Date.parse(`${finamTs.slice(0, 10)}T00:00:00+03:00`)
  }
  return Date.parse(finamTs)
}

/** M5 → 10m aggregation: bucket by floor(ts/10min) (whole-minute offset makes
 *  plain flooring safe), sum volume, first open / last close / extremes. */
function aggregateM5To10m(bars: Bar[]): Bar[] {
  const out: Bar[] = []
  let cur: Bar | null = null
  for (const b of bars) {
    const bucket = Math.floor(b.time / 600_000) * 600_000
    if (!cur || cur.time !== bucket) {
      if (cur) out.push(cur)
      cur = { time: bucket, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }
    } else {
      cur.high = Math.max(cur.high, b.high)
      cur.low = Math.min(cur.low, b.low)
      cur.close = b.close
      cur.volume += b.volume
    }
  }
  if (cur) out.push(cur)
  return out
}

export async function fetchFinamCandles(ticker: string, interval: string): Promise<Bar[]> {
  if (interval !== '1D' && interval !== '1h' && interval !== '10m') {
    throw new Error(`Unsupported Finam interval: ${interval}`)
  }
  const iv = interval
  const cacheKey = `${ticker}:${iv}`
  const hit = candleCache.get(cacheKey)
  if (hit && Date.now() - hit.at < CANDLE_TTL_MS) return hit.bars
  if (S.candleBreaker.open()) throw new Error('Finam candles unreachable (circuit breaker open, fallback chain active)')

  const symbol = `${encodeURIComponent(ticker)}@${BOARD}`
  const tf = FINAM_TIMEFRAME[iv]
  const raw: Bar[] = []

  // window: from the data-history start (or the target-bar horizon, whichever
  // is LATER — no point requesting years the feed does not have) to now.
  // CAL_FACTOR — календарный запас на торговые часы/выходные: 2000 баров 10m
  // при 12.5 календарных днях (старый 0.9) физически не набирались; 1h с 1.75
  // давал ~900–1200 баров вместо 2000. Живой замер Finam (2026-12-18): 3.5/4.5
  // давали 4183/5231 бара — с запасом под 2000, но лишние чанки и 429-ретраи;
  // 2.1/2.2 дают ~2500 баров (2000 + запас) при меньшем расходе квоты.
  const nowMs = Date.now()
  const CAL_FACTOR: Record<MoexInterval, number> = { '1D': 1.4, '1h': 2.1, '10m': 2.2 }
  const barMs = iv === '10m' ? 600_000 : iv === '1h' ? 3_600_000 : 86_400_000
  const targetSpanMs = TARGET_BARS[iv] * CAL_FACTOR[iv] * barMs
  const fromMs = Math.max(Date.parse(FINAM_HISTORY_START), nowMs - targetSpanMs)
  const deadline = Date.now() + CANDLE_DEADLINE_MS
  const chunkMs = CHUNK_DAYS[iv] * 86_400_000

  try {
    // Новые чанки ПЕРВЫМИ (от nowMs назад): прежний цикл шёл от fromMs к nowMs,
    // и при срабатывании deadline возвращался устаревший хвост без свежих баров
    for (let chunkEnd = nowMs; chunkEnd > fromMs; chunkEnd -= chunkMs) {
      if (raw.length > 0 && Date.now() > deadline) break
      const chunkStart = Math.max(fromMs, chunkEnd - chunkMs)
      const from = new Date(chunkStart).toISOString().slice(0, 19) + 'Z'
      const to = new Date(Math.min(chunkEnd - 1, nowMs)).toISOString().slice(0, 19) + 'Z'
      const res = await finamGet(`/instruments/${symbol}/bars?timeframe=${tf}&interval.start_time=${from}&interval.end_time=${to}`, 8000)
      const body = parseFinamError(res.text) as (FinamErrorBody & { bars?: FinamBar[] }) | null
      if (res.status !== 200) {
        const msg = body?.message ?? `HTTP ${res.status}`
        if (/Security id doesn't exist/i.test(msg)) {
          throw new Error(`No Finam bars for ${ticker} (${iv}): instrument missing on ${BOARD}`)
        }
        if (/Invalid date range/i.test(msg)) continue // over-cap window → skip the chunk, keep the rest
        throw new Error(`Finam bars ${ticker} ${iv}: ${msg}`)
      }
      for (const b of body?.bars ?? []) {
        if (!b.timestamp) continue
        const o = num(b.open?.value)
        const h = num(b.high?.value)
        const l = num(b.low?.value)
        const c = num(b.close?.value)
        // a bar with a null in OHLC must be DROPPED, not zero-filled — zeros
        // stretch the volume profile down to 0 and corrupt pivots/ATR (same
        // rule as the ISS path)
        if (o == null || h == null || l == null || c == null) continue
        raw.push({ time: toBarTime(b.timestamp, iv), open: o, high: h, low: l, close: c, volume: num(b.volume?.value) ?? 0 })
      }
      if (res.status === 200) await new Promise((r) => setTimeout(r, CHUNK_GAP_MS))
    }
    S.candleBreaker.ok()
  } catch (e) {
    S.candleBreaker.fail()
    throw e
  }

  let bars = raw
  if (iv === '10m') bars = aggregateM5To10m(raw)

  bars.sort((a, b) => a.time - b.time)
  const dedup: Bar[] = []
  for (let i = 0; i < bars.length; i++) {
    if (i > 0 && bars[i].time === bars[i - 1].time) continue
    dedup.push(bars[i])
  }
  if (dedup.length === 0) throw new Error(`No Finam bars for ${ticker} (${iv})`)
  candleCache.set(cacheKey, { at: Date.now(), bars: dedup })
  return dedup
}

// ---------------------------------------------------------------------------
// IMOEX index — the header chip's live source while ISS is unreachable
// (Finam lists the index as IMOEX@MISX; the quote carries last/OHLC, the
// previous close is derived from the daily bars — see fetchFinamIndex).
// ---------------------------------------------------------------------------

export async function fetchFinamIndex(): Promise<MoexIndex> {
  if (S.indexBreaker.open()) throw new Error('Finam index unreachable (circuit breaker open)')
  const res = await finamGet('/instruments/IMOEX@MISX/quotes/latest', 6000)
  const body = parseFinamError(res.text) as (FinamErrorBody & FinamQuoteResp) | null
  const q = body?.quote
  if (res.status !== 200 || !q) {
    S.indexBreaker.fail()
    throw new Error(`Finam index: ${body?.message ?? `HTTP ${res.status}`}`)
  }
  const value = num(q.last?.value)
  if (value == null || value <= 0) {
    S.indexBreaker.fail()
    throw new Error('Finam index: no value in response')
  }
  // Finam's INDEX quote is shaped differently from the shares quote:
  // `close` mirrors the current value (2212.07 = last) and `change` (8.8)
  // does not reference the previous session — the honest previous close
  // comes from the daily bars (prev = the close BEFORE the forming bar:
  // Dec-11 close 2219.72 → chgPct −0.34%). Without bars chgPct stays null
  // (the UI draws an honest dash — same doctrine as the breadth chips).
  let prev: number | null = null
  let chgPct: number | null = null
  try {
    const from = new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 19) + 'Z'
    const to = new Date(Date.now()).toISOString().slice(0, 19) + 'Z'
    const bres = await finamGet(`/instruments/IMOEX@MISX/bars?timeframe=TIME_FRAME_D&interval.start_time=${from}&interval.end_time=${to}`, 6000)
    const bbody = parseFinamError(bres.text) as (FinamErrorBody & { bars?: FinamBar[] }) | null
    if (bres.status === 200 && bbody?.bars) {
      const closes = bbody.bars.map((b) => num(b.close?.value)).filter((c): c is number => c != null)
      if (closes.length >= 2) {
        prev = closes[closes.length - 1] === value ? closes[closes.length - 2] : closes[closes.length - 1]
        if (prev && prev > 0) chgPct = ((value - prev) / prev) * 100
      }
    }
  } catch {
    // bars unavailable → chgPct stays null; the value itself is still live
  }
  S.indexBreaker.ok()
  const idx: MoexIndex = {
    value,
    chgPct,
    prev,
    high: num(q.high?.value),
    low: num(q.low?.value),
    name: 'Индекс МосБиржи',
    fetchedAt: Date.now(),
    stale: false,
  }
  return idx
}

// V2 (tv-research 2026-12-13): ДНЕВНАЯ серия закрытий IMOEX — для рыночного
// SMT в /api/scan (дивергенция «индекс делает новый максимум, широта — нет»).
// ЛОКАЛЬНЫЙ кеш (не withPathCache): успех 10 минут (серия меняется раз в день,
// тратить квоту Финама на каждый пересчёт скана нет смысла), ошибка — 30 с
// (разовый 429 на общей квоте bars не должен убивать SMT на 10 минут —
// честный null в UI хуже, чем повторная вежливая попытка). Один ретрай на 429
// с паузой 1.2 с. t — та же конвенция, что у Bar.time (MSK-полночь торгового
// дня, unix-МС); формирующийся день НЕ отрезается здесь — это делает
// вызывающий код по сегодняшней MSK-дате.
const IDX_CLOSES_OK_TTL_MS = 600_000
const IDX_CLOSES_ERR_TTL_MS = 30_000

export async function fetchFinamIndexCloses(days = 110): Promise<{ t: number; close: number }[]> {
  const hit = S.idxClosesCache
  if (hit) {
    const ttl = hit.error ? IDX_CLOSES_ERR_TTL_MS : IDX_CLOSES_OK_TTL_MS
    if (Date.now() - hit.at < ttl) {
      if (hit.error) throw hit.error
      return hit.data ?? []
    }
  }
  const load = async (): Promise<{ t: number; close: number }[]> => {
    const from = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 19) + 'Z'
    const to = new Date(Date.now()).toISOString().slice(0, 19) + 'Z'
    const path = `/instruments/IMOEX@MISX/bars?timeframe=TIME_FRAME_D&interval.start_time=${from}&interval.end_time=${to}`
    const res = await finamGet(path, 8000)
    const body = parseFinamError(res.text) as (FinamErrorBody & { bars?: FinamBar[] }) | null
    if (res.status === 429) throw new Error('Finam index closes: Too Many Requests (bars quota)')
    if (res.status !== 200 || !body?.bars) {
      throw new Error(`Finam index closes: ${body?.message ?? `HTTP ${res.status}`}`)
    }
    const out: { t: number; close: number }[] = []
    for (const b of body.bars) {
      if (!b.timestamp) continue
      const c = num(b.close?.value)
      if (c == null || c <= 0) continue
      // как fetchFinamCandles 1D: штамп торгового дня → MSK-полночь (мс, конвенция Bar.time)
      const tMs = Date.parse(`${b.timestamp.slice(0, 10)}T00:00:00+03:00`)
      if (Number.isFinite(tMs)) out.push({ t: tMs, close: c })
    }
    if (out.length === 0) throw new Error('Finam index closes: пустой ответ')
    return out
  }
  try {
    // Партия W: отдельный 429-ретрай здесь больше не нужен — finamGet уже
    // делает ОДИН бюджетированный квота-ретрай (≤5/60с на процесс). Раньше
    // внешний ретрай поверх него давал до 4 upstream-вызовов за вызов
    // (аудит 2026-12-15), после — честная деградация.
    const data = await load()
    S.idxClosesCache = { at: Date.now(), data }
    return data
  } catch (e) {
    const err = e instanceof Error ? e : new Error(String(e))
    S.idxClosesCache = { at: Date.now(), error: err }
    throw err
  }
}

// ===========================================================================
// EXTENDED DATA (2026-12-13, live-probed against api.finam.ru):
//   стакан L2 (/orderbook), лента сделок (/trades/latest, side BUY/SELL),
//   дивиденды прошлые/будущие (/past-dividends, /future-dividends), сплиты
//   (/splits/past|future), календарь облигаций — купоны/амортизация/оферы
//   (/bonds/past|future), цепочка опционов (/assets/{symbol}/options),
//   новости (/news/history — документирован, но сегодня 404 на стороне
//   Финама; /news/sources отвечает), квоты (/usage), права сессии
//   (/sessions/details), брокерские отчёты (/v1/report).
// Каждый семейственный вызов — свой circuit breaker и короткий TTL-кеш:
// квота Финама 200 запросов/мин НА МЕТОД (измерено живьём 2026-12-13,
// /usage показывает remaining/reset_time по каждому методу).
// ===========================================================================

function finamGetJson<T>(path: string, breaker: { open: () => boolean; fail: () => void; ok: () => void }, ttlMs: number, timeoutMs = 8000): Promise<T> {
  // single-flight + TTL через общий кеш ниже (per-path)
  return withPathCache(path, ttlMs, async () => {
    if (breaker.open()) throw new Error('Finam: circuit breaker open (family paused)')
    try {
      const res = await finamGet(path, timeoutMs)
      const body = parseFinamError(res.text) as (FinamErrorBody & T) | null
      if (res.status !== 200) {
        // портал api.finam.ru отвечает САЙТОВОЙ 404-страницей на незарегистрированные
        // маршруты — отличаем это от API-ошибок с JSON-телом (news/history сегодня)
        if (res.status === 404 && !body?.message && /<!DOCTYPE/i.test(res.text)) {
          throw new Error('Finam: метод не зарегистрирован на стороне API (404, html)')
        }
        throw new Error(`Finam: HTTP ${res.status} ${body?.message ?? ''}`.trim())
      }
      if (!body) throw new Error('Finam: пустой/нечитаемый ответ')
      breaker.ok()
      return body as T
    } catch (e) {
      breaker.fail()
      throw e
    }
  })
}

// generic per-path TTL cache with single-flight + bounded size
const pathCache = new Map<string, { at: number; value: unknown; error?: Error }>()
const pathInflight = new Map<string, Promise<unknown>>()
const PATH_CACHE_MAX = 256
const NEG_CACHE_MS = 30_000 // короткий кулдаун для «окончательных» ошибок (нет инструмента)

/** Транзиентные ошибки (circuit breaker, сеть, 5xx, 429) НЕ кэшируем на TTL:
 *  иначе 30-секундная пауза брейкера превращалась в 6-часовой «нет данных». */
function isTransientCacheError(e: Error): boolean {
  return /circuit breaker|timeout|network|fetch failed|socket|abort|HTTP 5\d\d|HTTP 429|too many/i.test(e.message)
}

function putPathCache(key: string, entry: { at: number; value: unknown; error?: Error }): void {
  if (!pathCache.has(key) && pathCache.size >= PATH_CACHE_MAX) {
    // opportunistic prune of the stalest entries (user-driven secids)
    let oldestKey = ''
    let oldestAt = Infinity
    for (const [k, v] of pathCache) if (v.at < oldestAt) { oldestAt = v.at; oldestKey = k }
    if (oldestKey) pathCache.delete(oldestKey)
  }
  pathCache.set(key, entry)
}

async function withPathCache<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
  const now = Date.now()
  const hit = pathCache.get(key)
  const ttl = hit?.error ? Math.min(ttlMs, NEG_CACHE_MS) : ttlMs
  if (hit && now - hit.at < ttl) {
    if (hit.error) throw hit.error
    return hit.value as T
  }
  const running = pathInflight.get(key)
  if (running) return running as Promise<T>
  const p = (async () => {
    try {
      const value = await loader()
      putPathCache(key, { at: Date.now(), value })
      return value
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e))
      if (isTransientCacheError(err)) {
        // не кэшируем вовсе (и убираем возможный старый негативный вход)
        pathCache.delete(key)
      } else {
        putPathCache(key, { at: Date.now(), value: null as unknown, error: err })
      }
      throw err
    } finally {
      pathInflight.delete(key)
    }
  })()
  pathInflight.set(key, p)
  return p as Promise<T>
}

/* ─────────────────────── стакан L2 (orderbook) ─────────────────────── */

export interface FinamOrderbookRow {
  price: number
  sellSize: number // предложения (ask) на этой цене
  buySize: number // спрос (bid) на этой цене
}

export interface FinamOrderbook {
  symbol: string
  rows: FinamOrderbookRow[]
  fetchedAt: number
}

interface FinamOrderbookResp {
  symbol?: string
  orderbook?: { rows?: Array<{ price?: { value?: string }; sell_size?: { value?: string }; buy_size?: { value?: string }; action?: string }> }
  code?: number
  message?: string
}

export async function fetchFinamOrderbook(ticker: string): Promise<FinamOrderbook> {
  const sym = `${encodeURIComponent(ticker)}@${BOARD}`
  const body = await finamGetJson<FinamOrderbookResp>(`/instruments/${sym}/orderbook`, S.bookBreaker, 3_000, 6000)
  const rows: FinamOrderbookRow[] = []
  for (const r of body.orderbook?.rows ?? []) {
    const price = num(r.price?.value)
    if (price == null) continue
    rows.push({
      price,
      sellSize: num(r.sell_size?.value) ?? 0,
      buySize: num(r.buy_size?.value) ?? 0,
    })
  }
  return { symbol: `${ticker}@${BOARD}`, rows, fetchedAt: Date.now() }
}

/* ─────────────────────── лента сделок (side BUY/SELL) ─────────────────────── */

export interface FinamTrade {
  tradeId: string
  ts: number // epoch ms
  price: number
  size: number // штуки (shares)
  side: 'BUY' | 'SELL' | 'UNKNOWN'
}

interface FinamTradesResp {
  symbol?: string
  trades?: Array<{ trade_id?: string; timestamp?: string; price?: { value?: string }; size?: { value?: string }; side?: string; is_data_snapshot?: boolean }>
  code?: number
  message?: string
}

export async function fetchFinamTrades(ticker: string, cap = 100): Promise<{ symbol: string; trades: FinamTrade[]; snapshot: boolean; fetchedAt: number }> {
  const sym = `${encodeURIComponent(ticker)}@${BOARD}`
  const body = await finamGetJson<FinamTradesResp>(`/instruments/${sym}/trades/latest`, S.tradesBreaker, 3_000, 6000)
  const trades: FinamTrade[] = []
  let snapshot = false
  for (const t of body.trades ?? []) {
    const price = num(t.price?.value)
    if (price == null) continue
    const ts = t.timestamp ? Date.parse(t.timestamp) : NaN
    trades.push({
      tradeId: t.trade_id ?? '',
      ts: Number.isFinite(ts) ? ts : Date.now(),
      price,
      size: num(t.size?.value) ?? 0,
      side: t.side === 'SIDE_BUY' ? 'BUY' : t.side === 'SIDE_SELL' ? 'SELL' : 'UNKNOWN',
    })
    if (t.is_data_snapshot) snapshot = true
  }
  // лента приходит от свежих к старым — отрезаем хвост
  return { symbol: `${ticker}@${BOARD}`, trades: trades.slice(0, cap), snapshot, fetchedAt: Date.now() }
}

/* ─────────────── дивиденды прошлые/будущие (CorporateActionsService) ─────────────── */

export interface FinamDividend {
  /** 'YYYY-MM-DD' — дата закрытия реестра (сверено с T-Bank recordDate 1:1:
   *  SBER 2026-07-20/37.64₽, MTSS 2027-01-18/7₽ — live probe 2026-12-13) */
  recordDate: string
  value: number
  currency: string
}

interface FinamDividendsResp {
  pagination?: { total?: number; has_next?: boolean }
  dividends?: Array<{ date?: { year?: number; month?: number; day?: number }; amount?: { value?: string }; currency?: string }>
  code?: number
  message?: string
}

function dateObjToIso(d: { year?: number; month?: number; day?: number } | undefined): string | null {
  if (!d?.year || !d?.month || !d?.day) return null
  return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`
}

/** Полная история выплат по инструменту (Финам отдаёт с 2008-го; сортировка
 *  DESC по дате реестра). Без date-фильтров: date_from.year без month/day
 *  отвечал HTTP 500 в живой пробе — минимальный запрос стабилен. */
export async function fetchFinamDividendsPast(ticker: string, limit = 100): Promise<FinamDividend[]> {
  const sym = `${encodeURIComponent(ticker)}@${BOARD}`
  const body = await finamGetJson<FinamDividendsResp>(`/past-dividends?symbol=${sym}&sort_direction=DESC&limit=${limit}`, S.corpBreaker, 6 * 3600_000)
  const out: FinamDividend[] = []
  for (const d of body.dividends ?? []) {
    const iso = dateObjToIso(d.date)
    const value = num(d.amount?.value)
    if (!iso || value == null) continue
    out.push({ recordDate: iso, value, currency: d.currency || 'RUB' })
  }
  return out
}

/** Объявленные будущие выплаты (пустой список — не ошибка). */
export async function fetchFinamDividendsFuture(ticker: string, limit = 20): Promise<FinamDividend[]> {
  const sym = `${encodeURIComponent(ticker)}@${BOARD}`
  const body = await finamGetJson<FinamDividendsResp>(`/future-dividends?symbol=${sym}&sort_direction=ASC&limit=${limit}`, S.corpBreaker, 6 * 3600_000)
  const out: FinamDividend[] = []
  for (const d of body.dividends ?? []) {
    const iso = dateObjToIso(d.date)
    const value = num(d.amount?.value)
    if (!iso || value == null) continue
    out.push({ recordDate: iso, value, currency: d.currency || 'RUB' })
  }
  return out
}

/* ─────────────── сплиты + календарь облигаций + опционы ─────────────── */

export interface FinamSplit {
  execDate: string
  oldRatio: number
  newRatio: number
  newLot: number | null
  convertType: string
}

interface FinamSplitsResp {
  splits?: Array<{ exec_date?: { year?: number; month?: number; day?: number }; old_ratio?: { value?: string }; new_ratio?: { value?: string }; new_lot?: { value?: string }; convertation_type?: string }>
  code?: number
  message?: string
}

export async function fetchFinamSplits(ticker: string): Promise<FinamSplit[]> {
  const sym = `${encodeURIComponent(ticker)}@${BOARD}`
  const body = await finamGetJson<FinamSplitsResp>(`/splits/past?symbol=${sym}&sort_direction=DESC&limit=20`, S.corpBreaker, 6 * 3600_000)
  const out: FinamSplit[] = []
  for (const s of body.splits ?? []) {
    const iso = dateObjToIso(s.exec_date)
    if (!iso) continue
    out.push({
      execDate: iso,
      oldRatio: num(s.old_ratio?.value) ?? 0,
      newRatio: num(s.new_ratio?.value) ?? 0,
      newLot: num(s.new_lot?.value),
      convertType: s.convertation_type ?? 'CONVTYPE_UNKNOWN',
    })
  }
  return out
}

export interface FinamBondEvent {
  date: string
  type: 'COUPON' | 'AMORTIZATION' | 'OFFER' | 'UNSPECIFIED'
  value: number
  currency: string
  recordDate: string | null
  faceValue: number | null
  valuePercent: number | null
}

interface FinamBondsResp {
  events?: Array<{
    date?: { year?: number; month?: number; day?: number }
    type?: string
    value?: { value?: string }
    currency?: string
    coupon_details?: { record_date?: { year?: number; month?: number; day?: number }; face_value?: { value?: string }; value_percent?: { value?: string } }
    amortization_details?: { new_face_value?: { value?: string } }
  }>
  code?: number
  message?: string
}

export async function fetchFinamBondEvents(ticker: string, kind: 'past' | 'future'): Promise<FinamBondEvent[]> {
  const sym = `${encodeURIComponent(ticker)}@${BOARD}`
  const body = await finamGetJson<FinamBondsResp>(`/bonds/${kind}?symbol=${sym}&sort_direction=ASC&limit=30`, S.corpBreaker, 6 * 3600_000)
  const out: FinamBondEvent[] = []
  for (const ev of body.events ?? []) {
    const iso = dateObjToIso(ev.date)
    if (!iso) continue
    const type = ev.type === 'COUPON' || ev.type === 'AMORTIZATION' || ev.type === 'OFFER' ? ev.type : 'UNSPECIFIED'
    const coupon = ev.coupon_details
    out.push({
      date: iso,
      type,
      value: num(ev.value?.value) ?? 0,
      currency: ev.currency || 'RUB',
      recordDate: coupon ? dateObjToIso(coupon.record_date) : null,
      faceValue: coupon ? num(coupon.face_value?.value) : null,
      valuePercent: coupon ? num(coupon.value_percent?.value) : null,
    })
  }
  return out
}

export interface FinamOption {
  symbol: string
  type: 'CALL' | 'PUT' | 'UNKNOWN'
  strike: number
  contractSize: number | null
  tradeLastDay: string | null
  expirationLastDay: string | null
}

interface FinamOptionsResp {
  options?: Array<{ symbol?: string; type?: string; strike?: { value?: string }; contract_size?: { value?: string }; trade_last_day?: { year?: number; month?: number; day?: number }; expiration_last_day?: { year?: number; month?: number; day?: number } }>
  code?: number
  message?: string
}

export async function fetchFinamOptions(ticker: string): Promise<FinamOption[]> {
  const sym = `${encodeURIComponent(ticker)}@${BOARD}`
  const body = await finamGetJson<FinamOptionsResp>(`/assets/${sym}/options`, S.corpBreaker, 3600_000)
  const out: FinamOption[] = []
  // Finam отдаёт каждую серию дважды (проверено живьём 2026-12-13: 34 строки,
  // 17 уникальных страйков SBER) — symbol однозначно identifies серию, дубль
  // отбрасываем, иначе опционная цепочка рендерится с повторами строк.
  const seen = new Set<string>()
  for (const o of body.options ?? []) {
    if (!o.symbol || seen.has(o.symbol)) continue
    seen.add(o.symbol)
    out.push({
      symbol: o.symbol,
      type: o.type === 'TYPE_CALL' ? 'CALL' : o.type === 'TYPE_PUT' ? 'PUT' : 'UNKNOWN',
      strike: num(o.strike?.value) ?? 0,
      contractSize: num(o.contract_size?.value),
      tradeLastDay: dateObjToIso(o.trade_last_day),
      expirationLastDay: dateObjToIso(o.expiration_last_day),
    })
  }
  return out
}

/* ─────────────── новости (NewsService) ─────────────── */

export interface FinamNewsItem {
  id: string
  source: string
  title: string
  text: string
  publishedAt: number
  url: string
  symbols: string[]
}

interface FinamNewsResp {
  items?: Array<{ id?: string; version?: string; source?: string; title?: string; text?: string; published_at?: string; url?: string; symbols?: string[] }>
  code?: number
  message?: string
}

export async function fetchFinamNewsSources(): Promise<Array<{ id: string; name: string }>> {
  const body = await finamGetJson<{ sources?: Array<{ id?: string; name?: string }> }>(`/news/sources`, S.newsBreaker, 3600_000)
  return (body.sources ?? []).filter((s): s is { id: string; name: string } => !!s.id).map((s) => ({ id: s.id, name: s.name ?? s.id }))
}

/** Лента новостей по инструменту. Сегодня (2026-12-13) /news/history отдаёт
 *  портальную 404 — метод задокументирован, но не включён на стороне Финама;
 *  ошибка уходит наружу с точной причиной, а не молчаливым пустым списком. */
export async function fetchFinamNews(ticker: string, limit = 12): Promise<FinamNewsItem[]> {
  const sym = `${encodeURIComponent(ticker)}@${BOARD}`
  const body = await finamGetJson<FinamNewsResp>(
    `/news/history?filter.symbols=${sym}&limit=${limit}`,
    S.newsBreaker,
    60_000,
  )
  const out: FinamNewsItem[] = []
  for (const n of body.items ?? []) {
    if (!n.id || !n.title) continue
    const ts = n.published_at ? Date.parse(n.published_at) : NaN
    out.push({
      id: n.id,
      source: n.source ?? 'finam',
      title: n.title,
      text: (n.text ?? '').slice(0, 600),
      publishedAt: Number.isFinite(ts) ? ts : Date.now(),
      url: n.url ?? '',
      symbols: Array.isArray(n.symbols) ? n.symbols : [],
    })
  }
  return out
}

/* ─────────────── квоты (/usage) + права сессии (/sessions/details) ─────────────── */

export interface FinamQuota {
  name: string
  limit: number
  remaining: number
  resetTime: string | null // 'YYYY-MM-DDTHH:MM:SSZ' начала нового окна
}

export async function fetchFinamUsage(): Promise<FinamQuota[]> {
  const body = await finamGetJson<{ quotas?: Array<{ name?: string; limit?: string; remaining?: string; reset_time?: string }> }>(
    `/usage`,
    S.usageBreaker,
    30_000,
  )
  const out: FinamQuota[] = []
  for (const q of body.quotas ?? []) {
    if (!q.name) continue
    out.push({
      name: q.name,
      limit: num(q.limit) ?? 0,
      remaining: num(q.remaining) ?? 0,
      resetTime: q.reset_time ?? null,
    })
  }
  return out
}

export interface FinamSessionInfo {
  createdAt: string
  expiresAt: string
  readonly: boolean
  accountIds: string[]
  /** права рыночных данных по интересующим MIC — вершина списка */
  permissions: Array<{ mic: string; quoteLevel: string; delayMinutes: number }>
}

/** POST /sessions/details — токен в ТЕЛЕ, Authorization-заголовок не нужен
 *  (с заголовком отвечал 400 в живой пробе 2026-12-13), поэтому здесь ПРЯМОЙ
 *  fetchTextPost вместо finamGet/finamGetJson. */
export async function fetchFinamSessionInfo(): Promise<FinamSessionInfo> {
  return withPathCache('/sessions/details', 60_000, async () => {
    if (S.usageBreaker.open()) throw new Error('Finam: circuit breaker open (family paused)')
    try {
      const jwt = await ensureSession()
      const res = await fetchTextPost(`${API}/sessions/details`, JSON.stringify({ token: jwt }), undefined, 8000)
      const body = parseFinamError(res.text) as (FinamErrorBody & {
        created_at?: string
        expires_at?: string
        readonly?: boolean
        account_ids?: string[]
        md_permissions?: Array<{ quote_level?: string; delay_minutes?: number; mic?: string }>
      }) | null
      if (res.status !== 200 || !body || body.code != null) {
        throw new Error(`Finam session details: HTTP ${res.status} ${body?.message ?? ''}`.trim())
      }
      const wanted = new Set(['MISX', 'RTSX', 'XAMS'])
      const permissions = (body.md_permissions ?? [])
        .filter((p): p is { quote_level: string; delay_minutes: number; mic: string } => !!p.mic)
        .map((p) => ({
          mic: p.mic,
          quoteLevel: p.quote_level ?? 'QUOTE_LEVEL_UNSPECIFIED',
          delayMinutes: typeof p.delay_minutes === 'number' ? p.delay_minutes : 0,
        }))
        .sort((a, b) => {
          const wa = wanted.has(a.mic) ? 0 : 1
          const wb = wanted.has(b.mic) ? 0 : 1
          return wa - wb || a.mic.localeCompare(b.mic)
        })
        .slice(0, 12)
      S.usageBreaker.ok()
      return {
        createdAt: body.created_at ?? '',
        expiresAt: body.expires_at ?? '',
        readonly: !!body.readonly,
        accountIds: Array.isArray(body.account_ids) ? body.account_ids : [],
        permissions,
      } satisfies FinamSessionInfo
    } catch (e) {
      S.usageBreaker.fail()
      throw e
    }
  })
}

/* ─────────────── брокерские отчёты (/report) ─────────────── */

export interface FinamReportInfo {
  reportId: string
  status: 'NOT_FOUND' | 'PENDING' | 'IN_PROGRESS' | 'SUCCESS' | 'ERROR' | 'UNKNOWN'
  dateBegin: string | null
  dateEnd: string | null
  accountId: string
  url: string
}

interface FinamReportInfoResp {
  info?: { report_id?: string; status?: string; date_range?: { date_begin?: string; date_end?: string }; account_id?: string; url?: string }
  code?: number
  message?: string
}

export async function fetchFinamReportInfo(reportId: string): Promise<FinamReportInfo> {
  const body = await finamGetJson<FinamReportInfoResp>(
    `/report/${encodeURIComponent(reportId)}/info`,
    S.usageBreaker,
    0, // отчёт генерируется асинхронно — статус не кешируем
  )
  const info = body.info
  if (!info?.report_id) throw new Error('Finam report: пустой ответ info')
  const st = info.status
  return {
    reportId: info.report_id,
    status: st === 'PENDING' || st === 'IN_PROGRESS' || st === 'SUCCESS' || st === 'ERROR' ? st : 'UNKNOWN',
    dateBegin: info.date_range?.date_begin ?? null,
    dateEnd: info.date_range?.date_end ?? null,
    accountId: info.account_id ?? '',
    url: info.url ?? '',
  }
}

/** Запуск генерации брокерского отчёта по счёту за период (макс. 92 дня).
 *  Требует trading-аккаунт в токене: при отсутствии счетов бросает честную
 *  ошибку «в токене нет торговых счетов». Финам ждёт google.protobuf.Timestamp:
 *  голая дата 'YYYY-MM-DD' отвечала HTTP 400 «Illegal timestamp format; must
 *  end with 'Z'» (live probe 2026-12-13) — нормализуем в RFC3339. */
export async function fetchFinamReportStart(accountId: string, dateBegin: string, dateEnd: string): Promise<string> {
  const toProto = (d: string): string =>
    /^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T00:00:00Z` : d
  // Отдельный брейкер: раньше сбой запуска отчёта открывал corpBreaker и на
  // 30с глушил дивиденды/сплиты/корпоративные события (общий finamGetJson)
  if (S.reportBreaker.open()) throw new Error('Finam: report circuit breaker open')
  try {
    const payload = JSON.stringify({ account_id: accountId, date_range: { date_begin: toProto(dateBegin), date_end: toProto(dateEnd) } })
    let jwt = await ensureSession()
    let res = await fetchTextPost(`${API}/report`, payload, { Authorization: `Bearer ${jwt}` }, 8000)
    if (res.status === 401 || res.status === 403) {
      // ротация токена на сервере: один прозрачный re-auth, как в finamGetOnce
      jwt = await ensureSession(true)
      res = await fetchTextPost(`${API}/report`, payload, { Authorization: `Bearer ${jwt}` }, 8000)
    }
    const body = parseFinamError(res.text) as (FinamErrorBody & { report_id?: string }) | null
    if (res.status !== 200 || !body?.report_id) {
      throw new Error(`Finam report start: HTTP ${res.status} ${body?.message ?? 'no report_id'}`)
    }
    S.reportBreaker.ok()
    return body.report_id
  } catch (e) {
    S.reportBreaker.fail()
    throw e
  }
}
