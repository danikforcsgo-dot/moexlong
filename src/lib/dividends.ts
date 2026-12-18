// Dividend calendar provider (server-side only).
//
// Chain (first working layer wins, user directive 2026-12-13: Finam first):
//   1. Finam CorporateActionsService (/past-dividends + /future-dividends)
//      — PRIMARY: full payout history (since 2008) + declared future events.
//      Finam gives ONLY the record (registry) date + amount — verified 1:1
//      against the T-Bank seed (SBER 2026-07-20/37.64₽, MTSS 2027-01-18/7₽,
//      live probe 2026-12-13). The actionable отсечка (last-buy day) is
//      DERIVED as the previous MOEX TRADING day before the registry date
//      from our own stored 1D bars (real exchange calendar, no guessing);
//      declared/payment dates and yield are enriched from the LIVE T-Bank
//      GetDividends (2026-12-13: declaredDate/paymentDate moved from the
//      seed snapshot to T-Bank; seed is now the LAST fallback).
//   2. T-Bank InstrumentsService/GetDividends — reserve: the whole approved
//      calendar with amounts, last-buy/record/payment dates and yield.
//   3. Seed snapshot src/data/dividends-seed.json — committed offline copy
//      generated from layer 2; served with an honest degraded flag.
//
// The former MOEX ISS dividends endpoint (/iss/securities/{SECID}/dividends)
// is REMOVED from the project (user directive 2026-12-13) — no request is
// ever sent to iss.moex.com anymore.
//
// In-memory cache (12h) + negative cooldown (10min) + per-symbol single-flight.
// DB is read-only here: the trading calendar comes from the EXISTING 1D
// candles (no schema pushes, protected custom.db stays untouched).
//
// Date semantics (all 'YYYY-MM-DD' in the ISSUER's calendar = MSK dates):
//   lastBuyDate  — последний день покупки с дивидендом; на следующем торговом
//                  дне акция торгуется уже без дивиденда (виден гэп). This is
//                  the actionable "отсечка" a trader cares about.
//   recordDate   — дата закрытия реестра (usually lastBuyDate + 1 trade day).
//   paymentDate  — дата выплаты на счёт.

import { fetchFinamDividendsFuture, fetchFinamDividendsPast } from './finam'
import { fetchTinkoffDividends, TinkoffDividend as TinkoffDividendTb } from './tinkoff'
import { allSymbols, findSymbol } from './universes'
import seedJson from '@/data/dividends-seed.json'

export type DividendSource = 'finam' | 't-bank' | 'seed' | 'none'

export interface DividendEvent {
  /** YYYY-MM-DD — последний день покупки с дивидендом (после него гэп) */
  lastBuyDate: string
  /** YYYY-MM-DD — дата закрытия реестра (если источник даёт) */
  recordDate: string | null
  declaredDate: string | null
  paymentDate: string | null
  /** ₽ за акцию */
  value: number
  currency: string
  /** доходность к цене отсечки, % (когда источник даёт) */
  yieldPct: number | null
  source: DividendSource
}

export interface DividendFeed {
  symbolId: string
  ticker: string
  events: DividendEvent[] // asc by lastBuyDate
  source: DividendSource
  fetchedAt: number // epoch ms of the LIVE fetch (seed keeps its own date)
  /** true — данные из офлайн-снимка (провайдеры недоступны) */
  degraded?: boolean
}

export interface DividendCalendarItem {
  symbolId: string
  ticker: string
  name: string
  events: DividendEvent[]
  /** ближайшая отсечка (lastBuyDate >= сегодня, MSK) — null, если объявленных нет */
  next: DividendEvent | null
  /** последняя прошедшая выплата — null, если не платил в окне истории */
  last: DividendEvent | null
  source: DividendSource
  degraded?: boolean
}

interface SeedEvent {
  lastBuyDate: string
  recordDate: string | null
  declaredDate: string | null
  paymentDate: string | null
  value: number
  currency: string
  yieldPct: number | null
  regularity: string
}

interface SeedFile {
  generatedAt: string
  source: string
  bySymbol: Record<string, SeedEvent[]>
}

const SEED = seedJson as unknown as SeedFile

/* ──────────────────────── MSK date helpers ──────────────────────────── */

/** 'YYYY-MM-DD' текущей даты в таймзоне биржи (Europe/Moscow). */
export function mskTodayIso(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date())
}

function mskDateIso(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(d)
}

/** Целые календарные дни до события (последний день покупки). */
export function daysUntil(dateIso: string): number {
  const toUtc = (s: string): number => {
    const [y, m, d] = s.split('-').map(Number)
    return Date.UTC(y, (m ?? 1) - 1, d ?? 1)
  }
  return Math.round((toUtc(dateIso) - toUtc(mskTodayIso())) / 86_400_000)
}

/* ──────────────────────── cache ─────────────────────────────────────── */

const TTL_MS = 12 * 3600_000
const FAIL_COOLDOWN_MS = 10 * 60_000

interface CacheEntry {
  feed: DividendFeed
  expiresAt: number
}

const cache = new Map<string, CacheEntry>()
const liveFailUntil = new Map<string, number>()
const inflight = new Map<string, Promise<DividendFeed>>()

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Партия L («скорость API»): лимит ожидания живого fetch для холодного запроса.
 *  Перезапуск/dev-перекомпиляция сбрасывает кэш в памяти; когда внешний провайдер
 *  медленный (в песочнице прогрев 41 бумаг занимал 2.5–3 минуты), первый запрос
 *  пользователя не должен платить за весь прогрев: после капа отдаём офлайн-снимок
 *  (честный source='seed', degraded=true), живая загрузка греет кэш в фоне —
 *  следующий запрос уже получит живые данные. */
const LIVE_WAIT_CAP_MS = 5_000

/* ──────────────────────── seed layer ────────────────────────────────── */

function seedFeed(symbolId: string, ticker: string): DividendFeed | null {
  const rows = SEED.bySymbol[symbolId]
  if (!Array.isArray(rows)) return null
  return {
    symbolId,
    ticker,
    events: rows
      .filter((r) => typeof r.lastBuyDate === 'string' && r.value > 0)
      .sort((a, b) => a.lastBuyDate.localeCompare(b.lastBuyDate))
      .map((r) => ({
        lastBuyDate: r.lastBuyDate,
        recordDate: r.recordDate ?? null,
        declaredDate: r.declaredDate ?? null,
        paymentDate: r.paymentDate ?? null,
        value: r.value,
        currency: r.currency || 'RUB',
        yieldPct: r.yieldPct ?? null,
        source: 'seed' as const,
      })),
    source: 'seed',
    fetchedAt: Date.parse(SEED.generatedAt) || 0,
    degraded: true,
  }
}

/* ──────────────────────── live layers ───────────────────────────────── */

/* ── торговый календарь для вывода отсечки из даты реестра Финама ────────
 * 1D-бары в БД штампуются МСК-полуночью СЕССИОННОЙ даты (см. finam.ts),
 * т.е. список time-ов — реальный календарь торговых дней МосБиржи по самой
 * бумаге. Отсечка = последний торговый день СТРОГО перед датой закрытия
 * реестра (на МосБирже реестр обычно T+1 от отсечки; сверено с T-Bank
 * seed: SBER отсечка 2026-07-17 (пт) / реестр 2026-07-20 (пн), MTSS
 * отсечка 2027-01-15 (пт) / реестр 2027-01-18 (пн)). */

const CAL_TTL_MS = 12 * 3600_000
const tradingCalendarCache = new Map<string, { at: number; times: number[] }>()

async function getTradingCalendar(ticker: string): Promise<number[] | null> {
  const hit = tradingCalendarCache.get(ticker)
  if (hit && Date.now() - hit.at < CAL_TTL_MS) return hit.times
  try {
    const { db } = await import('@/lib/db')
    const rows = await db.candle.findMany({
      where: { symbolId: `moex:${ticker}@1D` },
      orderBy: { time: 'asc' },
      select: { time: true },
    })
    if (rows.length === 0) return null
    const times = rows.map((r) => r.time * 1000)
    tradingCalendarCache.set(ticker, { at: Date.now(), times })
    return times
  } catch {
    return null
  }
}

function mskIsoOf(ms: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(new Date(ms))
}

/** Последний торговый день строго перед датой реестра (или null, если
 *  календарь недоступен). */
async function lastTradingDayBefore(ticker: string, recordIso: string): Promise<string | null> {
  const times = await getTradingCalendar(ticker)
  if (!times || times.length === 0) return null
  const recMs = Date.parse(`${recordIso}T00:00:00+03:00`)
  for (let i = times.length - 1; i >= 0; i--) {
    if (times[i] < recMs) return mskIsoOf(times[i])
  }
  return null
}

/** Индекс офлайн-снимка по дате реестра И по отсечке — им дополняются
 *  служебные поля (объявление/выплата/доходность), которых Финам не даёт. */
function seedIndexFor(symbolId: string): Map<string, SeedEvent> {
  const idx = new Map<string, SeedEvent>()
  const rows = SEED.bySymbol[symbolId]
  if (!Array.isArray(rows)) return idx
  for (const r of rows) {
    if (r.recordDate && !idx.has(r.recordDate)) idx.set(r.recordDate, r)
    if (r.lastBuyDate && !idx.has(r.lastBuyDate)) idx.set(r.lastBuyDate, r)
  }
  return idx
}

interface FinamDividendRow {
  recordDate: string
  value: number
  currency: string
}

async function fetchLiveFeed(ticker: string, symbolId: string): Promise<DividendFeed> {
  // LAYER 1 — Финам (PRIMARY): история с 2008-го + объявленные; отсечка
  // выводится из реального торгового календаря БД, служебные поля
  // (объявление/выплата/доходность) берутся из ЖИВОГО Т-Банка
  // (GetDividends — declaredDate/paymentDate/yieldPct, директива 2026-12-13:
  // «перейти на Т-Банк для declaredDate/paymentDate вместо seed-обогащения»);
  // seed остаётся последним фолбэком, когда Т-Банк события не содержит.
  try {
    // allSettled: сбой одного эндпоинта (future менее стабилен) не должен
    // выбрасывать успешную историю past — деградируем только недостающую часть
    const [pastRes, futureRes] = await Promise.allSettled([
      fetchFinamDividendsPast(ticker),
      fetchFinamDividendsFuture(ticker),
    ])
    if (pastRes.status === 'rejected') {
      console.warn('[dividends finam past]', pastRes.reason instanceof Error ? pastRes.reason.message : String(pastRes.reason))
    }
    if (futureRes.status === 'rejected') {
      console.warn('[dividends finam future]', futureRes.reason instanceof Error ? futureRes.reason.message : String(futureRes.reason))
    }
    const past = pastRes.status === 'fulfilled' ? pastRes.value : []
    const future = futureRes.status === 'fulfilled' ? futureRes.value : []
    // дедуп по дате реестра: объявленная выплата после закрытия реестра
    // уезжает из future в past — не должно задваиваться
    const byRecord = new Map<string, FinamDividendRow>()
    for (const d of [...past, ...future]) byRecord.set(d.recordDate, d)
    const raw = [...byRecord.values()]
    // один из источников упал и итог пуст — это НЕ «не платит», а неполные
    // данные: уходим в резервный T-Bank/seed вместо ложного пустого ответа
    if (raw.length === 0 && (pastRes.status === 'rejected' || futureRes.status === 'rejected')) {
      throw (pastRes.status === 'rejected' ? pastRes.reason : (futureRes as PromiseRejectedResult).reason)
    }
    if (raw.length > 0) {
      // ЖИВОЙ Т-Банк: даты объявления/выплаты + доходность. Лучше носителя
      // (до этого из офлайн-снимка). Best-effort: недоступен — падаем в seed.
      const [seedIdx, tbEvents] = await Promise.all([
        Promise.resolve(seedIndexFor(symbolId)),
        fetchTinkoffDividends(ticker, `${mskDateIso(-5 * 365)}T00:00:00Z`, `${mskDateIso(3 * 365)}T00:00:00Z`).catch(
          (err) => {
            console.warn('[dividends t-bank enrich]', ticker, err instanceof Error ? err.message : String(err))
            return null
          },
        ),
      ])
      // индексы Т-Банка по дате реестра И по отсечке (Финам даёт только реестр,
      // отсечка у Т-Банка своя — прямая, без вывода из календаря)
      const tbIdx = new Map<string, TinkoffDividendTb>()
      for (const tb of tbEvents ?? []) {
        if (tb.recordDate && !tbIdx.has(tb.recordDate)) tbIdx.set(tb.recordDate, tb)
        if (tb.lastBuyDate && !tbIdx.has(tb.lastBuyDate)) tbIdx.set(tb.lastBuyDate, tb)
      }
      const events: DividendEvent[] = []
      for (const d of raw) {
        const derivedLastBuy = await lastTradingDayBefore(ticker, d.recordDate)
        const seedEv = seedIdx.get(d.recordDate) ?? (derivedLastBuy ? seedIdx.get(derivedLastBuy) : undefined)
        // сопоставление Т-Банка: сначала реестр, потом выведенная отсечка —
        // т.о. живые declaredDate/paymentDate перекрывают seed, seed перекрывает null
        const tbEv = tbIdx.get(d.recordDate) ?? (derivedLastBuy ? tbIdx.get(derivedLastBuy) : undefined)
        events.push({
          // Отсечка: ПРЯМАЯ дата Т-Банка приоритетна. Календарный вывод
          // (последний торговый день перед реестром) сломался на weekend-
          // сессиях МосБиржи: DB-календарь содержит воскресные бары (SBER
          // 2026-07-19), но реестр-календарь эмитента их не учитывает —
          // реальная отсечка SBER 2026-07-17 (пт), а выведенная — 07-19 (вс).
          // Т-Банк даёт официальную отсечку эмитента — она и есть гэп-день.
          // Фолбэки: календарный вывод → дата реестра (честный сдвиг).
          lastBuyDate: tbEv?.lastBuyDate ?? derivedLastBuy ?? d.recordDate,
          recordDate: d.recordDate,
          declaredDate: tbEv?.declaredDate ?? seedEv?.declaredDate ?? null,
          paymentDate: tbEv?.paymentDate ?? seedEv?.paymentDate ?? null,
          value: d.value,
          currency: d.currency,
          yieldPct: tbEv?.yieldPct ?? seedEv?.yieldPct ?? null,
          source: 'finam' as const,
        })
      }
      events.sort((a, b) => a.lastBuyDate.localeCompare(b.lastBuyDate))
      return { symbolId, ticker, events, source: 'finam', fetchedAt: Date.now() }
    }
    // Финам ответил ПУСТОЙ историей — настоящий «не платит» (история Финама
    // полнее seed-а: с 2008-го); к T-Bank в этом случае не падаем.
    return { symbolId, ticker, events: [], source: 'finam', fetchedAt: Date.now() }
  } catch (finErr) {
    console.warn('[dividends finam]', finErr instanceof Error ? finErr.message : String(finErr))
  }
  // LAYER 2 — T-Bank (резерв, в песочнице TCP-блокирован)
  const fromIso = `${mskDateIso(-5 * 365)}T00:00:00Z`
  const toIso = `${mskDateIso(3 * 365)}T00:00:00Z`
  try {
    const raw = await fetchTinkoffDividends(ticker, fromIso, toIso)
    return {
      symbolId,
      ticker,
      events: raw.map((r) => ({
        lastBuyDate: r.lastBuyDate,
        recordDate: r.recordDate,
        declaredDate: r.declaredDate,
        paymentDate: r.paymentDate,
        value: r.value,
        currency: r.currency,
        yieldPct: r.yieldPct,
        source: 't-bank' as const,
      })),
      source: 't-bank',
      fetchedAt: Date.now(),
    }
  } catch (tErr) {
    throw new Error(`Dividend provider failed: finam + t-bank (${(tErr as Error).message})`)
  }
}

/* ──────────────────────── public API ────────────────────────────────── */

/**
 * Dividend feed for one symbol. Never returns an unlabelled mix: the source
 * flag tells exactly which layer answered (finam | t-bank | seed).
 * Throws only when every layer failed AND no seed exists for the symbol.
 */
export async function getDividends(symbolId: string): Promise<DividendFeed> {
  const sym = findSymbol(symbolId)
  if (!sym) throw new Error(`Unknown symbolId: ${symbolId}`)
  const key = sym.symbolId

  const hit = cache.get(key)
  if (hit && Date.now() < hit.expiresAt) return hit.feed

  const pending = inflight.get(key)
  if (pending) {
    // второй клиент в момент холодного прогрева: тот же кап, тот же снимок
    const seedJ = seedFeed(key, sym.ticker)
    if (!seedJ) return pending
    const shared = await Promise.race([pending, sleep(LIVE_WAIT_CAP_MS).then(() => null)])
    return shared ?? seedJ
  }

  const task = (async (): Promise<DividendFeed> => {
    const liveDown = Date.now() < (liveFailUntil.get(key) ?? 0)
    if (liveDown) {
      const stale = cache.get(key)
      if (stale) return stale.feed
      const seedF = seedFeed(key, sym.ticker)
      if (seedF) return seedF
      throw new Error('Dividend providers unavailable (cooldown) and no seed snapshot')
    }
    try {
      const feed = await fetchLiveFeed(sym.ticker, key)
      cache.set(key, { feed, expiresAt: Date.now() + TTL_MS })
      liveFailUntil.delete(key)
      return feed
    } catch (err) {
      liveFailUntil.set(key, Date.now() + FAIL_COOLDOWN_MS)
      // stale-while-error: keep serving the last good feed for this symbol
      const stale = cache.get(key)
      if (stale) return stale.feed
      const seedF = seedFeed(key, sym.ticker)
      if (seedF) return seedF
      throw err
    }
  })()

  // single-flight живой задачи удерживается до её ЗАВЕРШЕНИЯ (а не до раннего
  // возврата снимка ниже) — конкурентные запросы делят одну живую загрузку
  inflight.set(key, task)
  void task
    .finally(() => {
      if (inflight.get(key) === task) inflight.delete(key)
    })
    .catch(() => {})

  const seedF = seedFeed(key, sym.ticker)
  if (!seedF) {
    try {
      return await task
    } finally {
      if (inflight.get(key) === task) inflight.delete(key)
    }
  }
  // Партия L: холодный первый запрос не платит за медленный живой fetch —
  // после капа отдаём снимок (source='seed', degraded=true помечены честно),
  // живая задача продолжается в фоне и греет кэш. Внутренний catch задачи сам
  // возвращает stale/seed при ошибке, поэтому в этой ветке она не реджектится.
  const capped = await Promise.race([task, sleep(LIVE_WAIT_CAP_MS).then(() => null)])
  return capped ?? seedF
}

export interface DividendCalendar {
  updatedAt: number
  items: DividendCalendarItem[]
}

let calendarInflight: Promise<DividendCalendar> | null = null
let calendarCache: { value: DividendCalendar; expiresAt: number } | null = null

// Background warm-up: the very first calendar assembly pays 41 paced T-Bank
// round trips (~15-20s in steady state, more while the boot refresher queue
// drains) — doing it lazily on the first user request means a long skeleton.
// Warming at module load + a 6h re-warm keeps both the per-symbol (12h) and
// the calendar (5min) caches hot, so the Дивы tab opens instantly. The
// globalThis flag guards against duplicate timers across dev HMR reloads.
const globalForDivWarm = globalThis as { __dividendWarmTimers?: boolean }
if (!globalForDivWarm.__dividendWarmTimers) {
  globalForDivWarm.__dividendWarmTimers = true
  setTimeout(() => {
    void getUniverseCalendar().catch(() => {})
  }, 20_000).unref?.()
  setInterval(() => {
    void getUniverseCalendar().catch(() => {})
  }, 6 * 3600_000).unref?.()
}

/** Whole-universe calendar (41 frozen tickers). Empty events are legal —
 *  some issuers simply do not pay (SPBE, VKCO, FESH, MTLR in the seed). */
export async function getUniverseCalendar(): Promise<DividendCalendar> {
  const now = Date.now()
  if (calendarCache && now < calendarCache.expiresAt) return calendarCache.value
  if (calendarInflight) return calendarInflight
  calendarInflight = (async () => {
    // авторитетный источник списка — замороженная вселенная (universes.ts);
    // здесь нет и не может быть своей копии списка тикеров
    const syms = allSymbols()
    const feeds = await Promise.all(
      syms.map(async (sym) => {
        try {
          const feed = await getDividends(sym.symbolId)
          return { sym, feed }
        } catch {
          // per-symbol degradation: no seed and both live layers failed
          return { sym, feed: null as DividendFeed | null }
        }
      }),
    )
    const today = mskTodayIso()
    const items: DividendCalendarItem[] = []
    for (const pair of feeds) {
      const { sym, feed } = pair
      const events = feed ? feed.events : []
      const next = events.find((e) => e.lastBuyDate >= today) ?? null
      let last: DividendEvent | null = null
      for (const e of events) {
        if (e.lastBuyDate < today) last = e
      }
      items.push({
        symbolId: sym.symbolId,
        ticker: sym.ticker,
        name: sym.name,
        events,
        next,
        last,
        source: feed ? feed.source : 'none',
        degraded: feed ? feed.degraded : true,
      })
    }
    const value: DividendCalendar = { updatedAt: now, items }
    calendarCache = { value, expiresAt: now + 5 * 60_000 }
    calendarInflight = null
    return value
  })()
  try {
    return await calendarInflight
  } finally {
    calendarInflight = null
  }
}
