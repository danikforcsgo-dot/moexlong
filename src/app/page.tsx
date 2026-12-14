'use client'

import { ChartCanvas, type ChartEarnings } from '@/components/chart/chart-canvas'
import { DividendsTab } from '@/components/engine/dividends-tab'
import { EventsTab } from '@/components/engine/events-tab'
import { LevelsTab } from '@/components/engine/levels-tab'
import { ScannerTab } from '@/components/engine/scanner-tab'
import { SettingsTab } from '@/components/engine/settings-tab'
import { SignalsTab } from '@/components/engine/signals-tab'
import { TapeTab } from '@/components/engine/tape-tab'
import { MlTab } from '@/components/engine/ml-tab'
import { SessionChip } from '@/components/engine/session-chip'
import { SymbolPicker } from '@/components/engine/symbol-picker'
import { fmtDivAmountRu, fmtRuDateIso, mskTodayIso, useDividends } from '@/components/engine/use-dividends'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useToast } from '@/hooks/use-toast'
import {
  DEFAULT_PARAMS,
  DEFAULT_UI,
  AnalysisResult,
  EngineParams,
  EventOut,
  ScanBreadth,
  ScanCorrSummary,
  ScanPanic,
  ScanSmt,
  ScanRow,
  SignalRow,
  SymbolInfo,
  UiPrefs,
} from '@/lib/types'
import { fetchJsonSafe } from '@/lib/client-fetch'
import { csvDownload, mskDateTime } from '@/lib/csv'
import { findSymbol, intervalsFor } from '@/lib/universes'
import { fmtPct, fmtPrice } from '@/lib/format'
import { playSignalBeep } from '@/lib/sound'
import { Activity, Download, RefreshCw, WifiOff } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

type TabKey = 'levels' | 'scanner' | 'events' | 'signals' | 'tape' | 'ml' | 'divs' | 'settings'

// workspace persistence (localStorage): last ticker/interval/tab survive
// page reloads and patch-time recompiles (settings durability report:
// «настройки не сохраняются после обновлений и патчей»)
const WS_KEY = '4c_workspace_v1'
const WS_TABS: TabKey[] = ['levels', 'scanner', 'events', 'signals', 'tape', 'ml', 'divs', 'settings']

interface QuoteLite {
  secid: string
  last: number | null
  chgPct: number | null
  stale?: boolean
  source?: string // 'finam' | 't-bank' — which live feed answered
}

interface IndexLite {
  value: number
  chgPct: number | null
  stale: boolean
}

async function fetchQuote(secid: string, signal?: AbortSignal): Promise<QuoteLite | null> {
  // fetchJsonSafe: dev-server restart / socket reset must not crash the poll
  // with "Unexpected end of JSON input" — one silent retry, then the caller
  // keeps the last-known quote (see the catch below)
  const data = await fetchJsonSafe<{
    quote?: { secid: string; last: number | null; chgPct: number | null } | null
    stale?: boolean
    source?: string
  }>(`/api/quotes?secid=${encodeURIComponent(secid)}`, { signal, timeoutMs: 15_000 })
  const q = data.quote as { secid: string; last: number | null; chgPct: number | null } | null
  if (!q) return null
  // server MoexQuote carries chgPct (percent vs previous close) — pass through
  // stale: true means every live feed failed, the value is a last-known-good
  // snapshot; source tells which live feed answered ('finam' primary | 't-bank' reserve)
  return {
    secid: q.secid,
    last: q.last,
    chgPct: q.chgPct,
    stale: data.stale === true,
    source: typeof data.source === 'string' ? data.source : undefined,
  }
}

/** Pine calc_bars_count: the script computes on ~2000 bars — the old 800-bar
 *  UI request made old levels diverge from the TradingView chart. */
const ANALYSIS_LIMIT = 2000

/** display-tail equality: true when the (possibly still-forming) last candle
 *  is byte-identical — the 30s poll uses it to skip no-op state updates. */
function sameTailBar(a: AnalysisResult['candles'], b: AnalysisResult['candles']): boolean {
  const x = a[a.length - 1]
  const y = b[b.length - 1]
  if (!x || !y) return false
  return (
    x.time === y.time &&
    x.open === y.open &&
    x.high === y.high &&
    x.low === y.low &&
    x.close === y.close &&
    x.volume === y.volume
  )
}

const UI_TOGGLES: { key: keyof UiPrefs; label: string }[] = [
  { key: 'showProfile', label: 'Profile' },
  { key: 'showPoc', label: 'POC' },
  { key: 'showLevels', label: 'Levels' },
  { key: 'showZones', label: 'Zones' },
  { key: 'showDots', label: 'Dots' },
  { key: 'showMarkers', label: 'Markers' },
  { key: 'showEvents', label: 'Events' },
  { key: 'showVolume', label: 'Volume' },
]

/** Партия P3: CSV-экспорт СВЕЧЕЙ текущего графика. Выгружается дисплейная
 *  серия (подтверждённые + формирующийся хвост) с ЧЕСТНОЙ колонкой
 *  «Подтверждён»: движок считает по закрытым барам — последний живой бар в
 *  файле помечен «формируется», чтобы никто не принял его за факт. */
function exportCandlesCsv(
  ticker: string,
  interval: string,
  candles: { time: number; open: number; high: number; low: number; close: number; volume: number }[],
  confirmedCount: number,
): void {
  const headers = ['Время (unix мс)', 'МСК', 'Open', 'High', 'Low', 'Close', 'Объём', 'Подтверждён']
  const data = candles.map((b, i) => [
    b.time,
    mskDateTime(b.time),
    b.open,
    b.high,
    b.low,
    b.close,
    b.volume,
    i < confirmedCount ? 'да' : 'формируется',
  ])
  csvDownload(`4c-${ticker}-${interval}-${new Date().toISOString().slice(0, 10)}.csv`, headers, data)
}

export default function Home() {
  const { toast } = useToast()
  const [symbols, setSymbols] = useState<SymbolInfo[]>([])
  const [watchlist, setWatchlist] = useState<string[]>([])
  // whole-board quotes for the picker's live watchlist sorting (ticker → % day)
  const [board, setBoard] = useState<Record<string, { last: number | null; chgPct: number | null }>>({})
  const [symbolId, setSymbolId] = useState('moex:SBER')
  const [interval, setIntervalState] = useState('1D')
  const [params, setParams] = useState<EngineParams>(DEFAULT_PARAMS)
  const [ui, setUi] = useState<UiPrefs>(DEFAULT_UI)
  const [result, setResult] = useState<AnalysisResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [scanRows, setScanRows] = useState<ScanRow[]>([])
  // ширина рынка вселенной из последнего скана (партия L) — null до первого прогона
  const [scanBreadth, setScanBreadth] = useState<ScanBreadth | null>(null)
  // концентрация вселенной из последнего скана (партия Q1) — null до первого прогона
  const [scanCorr, setScanCorr] = useState<ScanCorrSummary | null>(null)
  // широта паники и рыночный SMT из последнего скана (партия V) — null до первого прогона
  const [scanPanic, setScanPanic] = useState<ScanPanic | null>(null)
  const [scanSmt, setScanSmt] = useState<ScanSmt | null>(null)
  const [scanning, setScanning] = useState(false)
  // did at least one scan actually complete, and how many watchlist tickers
  // were skipped and why — drives the honest "why is the scan empty" state
  const [scannedOnce, setScannedOnce] = useState(false)
  const [scanSkipped, setScanSkipped] = useState<{ noData: number; synthetic: number } | null>(null)
  // ---- auto signal feed (buyer Mega Spike monitor, /api/signals) ----
  const [signals, setSignals] = useState<SignalRow[]>([])
  const [signalsLoading, setSignalsLoading] = useState(false)
  // seen-bookkeeping: MAX_SAFE_INTEGER until the boot fetch — everything already
  // in the feed at page load counts as seen (no toast storm after a reload)
  const [lastSeenAt, setLastSeenAt] = useState<number>(Number.MAX_SAFE_INTEGER)
  const [saving, setSaving] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [tab, setTab] = useState<TabKey>('levels')
  const [booted, setBooted] = useState(false)
  const [quote, setQuote] = useState<QuoteLite | null>(null)
  const [imoex, setImoex] = useState<IndexLite | null>(null)
  // reason the last USER-FACING analysis failed (503 no-data, provider outage,
  // …): shown as an in-chart empty-state panel — a bare canvas + a transient
  // toast left the trader staring at an unexplained blank screen during an
  // outage. Poll failures stay silent (they must not yank the UI).
  const [analysisError, setAnalysisError] = useState<string | null>(null)
  // chart focus request from the events tab: { bar, seq } — seq forces a re-trigger
  const [focus, setFocus] = useState<{ bar: number; seq: number } | null>(null)
  // persistent EngineEvent history (DB): events the current replay window no
  // longer reproduces — the chart draws them dimmed; rebuilt per result so the
  // bar indices always match the loaded candles
  const [historyEvents, setHistoryEvents] = useState<EventOut[]>([])
  // дивидендный фид выбранной бумаги: маркеры на графике + бейдж отсечки в шапке
  const dividendFeed = useDividends(symbolId)
  const analysisAbortRef = useRef<AbortController | null>(null)
  const pollAbortRef = useRef<AbortController | null>(null)
  // monotonic analysis-request sequence: the background poll is NOT aborted by
  // a user request (separate abort refs), so a late poll response must never
  // paint stale data over a newer request (same pattern as scanSeqRef below)
  const analysisSeqRef = useRef(0)
  // quote single-flight: a degraded network lets 10s polls overlap and the
  // stale response would paint an old price last
  const quoteInFlightRef = useRef(false)
  const paramsRef = useRef(params)
  // current symbol/interval for response guards: a background poll launched
  // for ticker X must never apply its result after the user switched to Y —
  // the poll request is NOT aborted by the user-request path (audit F: stale
  // poll overwrote the chart with the previous ticker's data for up to 30s)
  const symbolIntervalRef = useRef({ symbolId, interval })
  // sequence guards for overlapping scanner/watchlist responses (audit F:
  // last-response-wins could drop a newer toggle/scan)
  const scanSeqRef = useRef(0)
  const watchSeqRef = useRef(0)
  // watchlist toggle single-flight: rapid star clicks must not stack
  // parallel POST/DELETE requests
  const watchBusyRef = useRef(false)
  const scanAutoRef = useRef(false)
  // ---- settings durability refs ----
  // armed ONLY after the boot GET applied the server's saved settings. Auto-
  // save and dialog Save must never run from the in-memory DEFAULTS: a failed
  // boot GET (e.g. during a patch recompile) would otherwise write defaults
  // over the saved row AND poison the durable backup — permanent loss of the
  // trader's params.
  const settingsAppliedRef = useRef(false)
  const savingInFlightRef = useRef(false)
  // bumped on EVERY params/ui edit: a PUT in flight must never mark a later
  // edit as saved (consilium 2-c #1 — edits made during the request were
  // silently lost while the UI showed "saved")
  const changeSeqRef = useRef(0)
  // mirror of `booted` for event handlers: pre-boot edits (hotkeys / header
  // toggles / recompute) would be silently overwritten when boot applies
  // ui/symbol/interval — ignore interactions until the boot completes
  const bootedRef = useRef(false)
  // signal prefs as refs so the 15s poll closure never goes stale
  const signalsSeenRef = useRef<number>(Number.MAX_SAFE_INTEGER)
  const signalSeededRef = useRef(false) // seen-baseline seeded on the FIRST fetch only
  // current tab as a ref so the 15s signal poll can advance the seen-baseline
  // when the user is WATCHING the signals feed (audit 2-c/H1)
  const tabRef = useRef<TabKey>('levels')
  const [soundOn, setSoundOn] = useState(true)
  const [notifyOn, setNotifyOn] = useState(false)
  const soundRef = useRef(soundOn)
  const notifyRef = useRef(notifyOn)
  // Мутация ref во время рендера — запрещённый паттерн (react-hooks, аудит
  // 4.5): запись зеркал вынесена в эффект ПОСЛЕ коммита. Эффект объявлен на
  // том же месте, где были записи: в пределах одного коммита эффекты
  // выполняются в порядке объявления, поэтому все потребители ниже (поллы,
  // обработчики) по-прежнему видят актуальные значения.
  useEffect(() => {
    paramsRef.current = params
    symbolIntervalRef.current = { symbolId, interval }
    tabRef.current = tab
    soundRef.current = soundOn
    notifyRef.current = notifyOn
  }, [params, symbolId, interval, tab, soundOn, notifyOn])

  const sym = findSymbol(symbolId)
  const symLabel = sym?.ticker ?? symbolId
  const cur = sym?.currency ?? ''
  const last = result?.meta
  const chgUp = (last?.chgPct ?? 0) >= 0
  // actual data source of the loaded result (falls back to the static symbol source before first load)
  const activeSource = result?.meta.source ?? sym?.source ?? ''
  const activeSourceSynthetic = activeSource.includes('synthetic')
  // Badge semantics follow the REAL source strings produced by lib/data.ts
  // (audit #7): provider prefix ("finam"/"t-bank"/legacy "moex-iss"),
  // "(cached)" for a DB-cached series, "X→Y" for derived aggregations. The old
  // "candles-derived" branch never matched any string produced by the data
  // layer, so derived series were labelled as live data of the wrong vendor.
  const activeSourceDerived = activeSource.includes('→')
  const activeSourceFinam = activeSource.startsWith('finam')
  const activeSourceTb = activeSource.startsWith('t-bank')
  const activeSourceCached = activeSource.includes('(cached)')
  // Finam — primary provider (user directive 2026-12-13); 'moex-iss' survives
  // only as the LEGACY provenance label of bars stored before its removal
  const providerLabel = activeSourceFinam
    ? 'Финам API'
    : activeSourceTb
      ? 'Т-Банк API'
      : 'MOEX ISS (архив)'
  // No successful analysis yet (error / first load) — the badge must NOT
  // inherit the static symbol source and promise "real data" that is not on
  // screen (daily-check fix: offline the header claimed «MOEX ISS · реальные
  // данные» over an empty chart).
  const hasAnalysisData = result !== null && activeSource !== 'none' && activeSource !== ''
  const sourceBadge = activeSourceSynthetic
    ? 'Синтетика (offline)'
    : !hasAnalysisData
      ? 'Нет данных'
      : activeSourceDerived
        ? `${providerLabel} · кэш, агрегированные · реальные данные`
        : activeSourceCached
          ? `${providerLabel} · кэш · реальные данные`
          : `${providerLabel} · реальные данные`

  // ---- live quote (10s poll; server caches the board snapshot 5s, single-ticker payload) ----
  // Паттерн «wipe при смене тикера» перенесён из синхронных setQuote(null)
  // в эффекте (react-hooks запрещает sync setState в эффекте, аудит 4.5) в
  // ВЫВОД НА УРОВНЕ РЕНДЕРА ниже: чип цены показывается только когда secid
  // quote совпадает с текущим тикером — старый тикер исчезает из хедера
  // мгновенно, ещё раньше, чем это делал эффект.
  useEffect(() => {
    if (!sym?.ticker) return
    let alive = true
    const controller = new AbortController()
    const load = async () => {
      // single-flight: overlapping 10s polls must not let an OLD response
      // land last and paint a stale price on the chip
      if (quoteInFlightRef.current) return
      quoteInFlightRef.current = true
      try {
        const q = await fetchQuote(sym.ticker, controller.signal)
        if (!alive) return
        // keep last-known on a failed/empty poll instead of wiping the chip
        // (a single failed 10s poll must not unmount the header price)
        if (q) setQuote(q)
      } catch {
        // keep last known quote
      } finally {
        quoteInFlightRef.current = false
      }
    }
    void load()
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, 10000)
    return () => {
      alive = false
      controller.abort()
      clearInterval(t)
    }
  }, [sym?.ticker])

  // чип цены: только quote ТЕКУЩЕГО тикера (см. комментарий к эффекту выше)
  const liveQuote = quote && sym && quote.secid === sym.ticker ? quote : null

  // ---- дивиденды: ближайшая отсечка для шапки + маркеры для графика ----
  const nextDividend = useMemo(() => {
    const today = mskTodayIso()
    return dividendFeed?.events.find((e) => e.lastBuyDate >= today) ?? null
  }, [dividendFeed])
  const chartDividends = useMemo(
    () =>
      dividendFeed?.events.map((e) => ({
        dateISO: e.lastBuyDate,
        recordDate: e.recordDate,
        paymentDate: e.paymentDate,
        value: e.value,
        currency: e.currency,
      })) ?? undefined,
    [dividendFeed],
  )
  // ---- отчёты эмитента (earnings): violet-маркеры публикаций на графике ----
  // null = фид не загружен / не получен — маркеры просто не рисуются; причина
  // ошибки живёт только в dev-консоли, НЕ в UI графика. Тикер хранится вместе
  // с событиями: «сброс при смене тикера» делается БЕЗ sync setState в теле
  // эффекта (react-hooks, аудит 4.5) — render-level guard, как у liveQuote
  // ниже; он перекрывает и гонку «старый ответ пришёл после смены тикера».
  const [earnings, setEarnings] = useState<{ ticker: string; events: ChartEarnings[] } | null>(null)
  useEffect(() => {
    const ticker = sym?.ticker
    if (!ticker) return
    let alive = true
    const controller = new AbortController()
    const load = async () => {
      try {
        const data = await fetchJsonSafe<{ events?: ChartEarnings[] }>(
          `/api/earnings?secid=${encodeURIComponent(ticker)}`,
          { signal: controller.signal, timeoutMs: 15_000, retries: 1 },
        )
        if (!alive) return
        setEarnings({ ticker, events: Array.isArray(data.events) ? data.events : [] })
      } catch (e) {
        if (!alive || controller.signal.aborted) return
        setEarnings(null)
        if (process.env.NODE_ENV === 'development') console.warn('[earnings] фид отчётов не получен:', e)
      }
    }
    void load()
    return () => {
      alive = false
      controller.abort()
    }
  }, [sym?.ticker])
  // пока запрос нового тикера в полёте, стейт ещё держит фид ПРЕДЫДУЩЕГО —
  // чужие маркеры на график не попадают (эквивалент «сброса в null перед
  // загрузкой», но на уровне рендера — срабатывает раньше любого эффекта)
  const chartEarnings = earnings && sym && earnings.ticker === sym.ticker ? earnings.events : undefined

  // ---- market benchmark: IMOEX index (60s poll; benchmark moves slower than tick quotes) ----
  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    const load = async () => {
      try {
        const data = await fetchJsonSafe<{ index?: IndexLite | null }>('/api/index', {
          signal: controller.signal,
          timeoutMs: 15_000,
        })
        if (!alive) return
        const idx = (data.index ?? null) as IndexLite | null
        // keep the last known benchmark on a failed/empty poll (audit F: the
        // chip used to unmount on a single error response)
        if (idx && Number.isFinite(idx.value)) {
          setImoex({ value: idx.value, chgPct: idx.chgPct, stale: idx.stale === true })
        }
      } catch {
        // keep the last known benchmark value
      }
    }
    void load()
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, 60000)
    return () => {
      alive = false
      controller.abort()
      clearInterval(t)
    }
  }, [])

  // ---- board quotes (60s poll): the no-secid branch of /api/quotes serves
  // the whole TQBR board from the 5s server cache — one batch provider call
  // per minute, near-zero cost, powers the picker's % chips/sorting ----
  useEffect(() => {
    let alive = true
    const load = async () => {
      try {
        const data = await fetchJsonSafe<{ quotes?: { secid: string; last: number | null; chgPct: number | null }[] }>('/api/quotes', {
          timeoutMs: 15_000,
        })
        if (!alive) return
        const m: Record<string, { last: number | null; chgPct: number | null }> = {}
        for (const q of data.quotes ?? []) m[q.secid] = { last: q.last, chgPct: q.chgPct }
        setBoard(m)
      } catch {
        // keep the last known board — a failed poll must not blank the chips
      }
    }
    void load()
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load()
    }, 60_000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [])

  // ---- boot: symbols + settings ----
  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const [symData, setData] = await Promise.all([
          fetchJsonSafe<{ symbols?: SymbolInfo[]; watchlist?: string[] }>('/api/symbols', { retries: 3, retryDelayMs: 1200 }),
          fetchJsonSafe<{ engine?: EngineParams; ui?: UiPrefs }>('/api/settings', { retries: 3, retryDelayMs: 1200 }),
        ])
        if (!alive) return
        setSymbols(symData.symbols ?? [])
        const wl: string[] = symData.watchlist ?? []
        setWatchlist(wl)
        if (setData.engine) setParams(setData.engine)
        // merge with defaults: newly added UI keys must be on for stored prefs
        if (setData.ui) setUi({ ...DEFAULT_UI, ...setData.ui })
        // the server's saved settings are now in the store — only from this
        // moment are auto-save / dialog Save allowed (before this point any
        // save would write DEFAULTS over the saved row and poison the backup)
        settingsAppliedRef.current = true
        // ---- workspace restore: last ticker/interval/tab survive reloads and
        // patch-time recompiles. Validated against the loaded list; engine
        // params themselves come from the server above, not localStorage. ----
        let wsSymbol: string | null = null
        let wsInterval: string | null = null
        let wsTab: TabKey | null = null
        try {
          const ws = JSON.parse(localStorage.getItem(WS_KEY) || 'null') as {
            symbolId?: unknown
            interval?: unknown
            tab?: unknown
          }
          if (typeof ws.symbolId === 'string') wsSymbol = ws.symbolId
          if (typeof ws.interval === 'string' && intervalsFor('moex').includes(ws.interval)) wsInterval = ws.interval
          if (typeof ws.tab === 'string' && WS_TABS.includes(ws.tab as TabKey)) wsTab = ws.tab as TabKey
        } catch {
          // absent/broken workspace record — boot defaults apply
        }
        const pick =
          (wsSymbol && findSymbol(wsSymbol) ? wsSymbol : null) ??
          (wl.length > 0 && findSymbol(wl[0]) ? wl[0] : null)
        if (pick) setSymbolId(pick)
        if (wsInterval) setIntervalState(wsInterval)
        if (wsTab) setTab(wsTab)
        setBooted(true)
      } catch {
        if (alive) {
          setBooted(true)
          toast({
            title: 'Ошибка загрузки',
            description: 'Не удалось получить символы/настройки — обновите страницу (F5). Сохранение отключено до успешной загрузки.',
            variant: 'destructive',
          })
        }
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  // keep bootedRef in sync with booted — event-handler guards read the ref
  useEffect(() => {
    bootedRef.current = booted
  }, [booted])

  // ---- signal prefs: restore sound toggle + notification permission state ----
  // sync setState в теле эффекта запрещён (react-hooks, аудит 4.5): вызов
  // отложен на следующий макротаск — префы читают только обработчики/поллы,
  // задержка в один тик на них не влияет
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        setSoundOn(localStorage.getItem('4c_sig_sound') !== '0')
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && localStorage.getItem('4c_sig_notify') === '1') {
          setNotifyOn(true)
        }
      } catch {
        // private-mode storage — defaults are fine
      }
    }, 0)
    return () => clearTimeout(t)
  }, [])

  // ---- signal feed: initial fetch + 15s poll. Runs regardless of the active
  // tab so toasts/sound/browser-notifications flow while the user watches the
  // chart. Alert rule: a signal alerts exactly ONCE, and only if it ARRIVED
  // after this page opened (createdAt > page load time) — history at load and
  // repeats of already-alerted rows are silent, no matter how the polls
  // interleave (StrictMode double-mount, overlapping intervals). ----
  const signalFetchingRef = useRef(false) // single-flight: never stack polls
  const signalPageLoadRef = useRef(Date.now()) // session cutoff (sync init)
  const signalAlertedRef = useRef<Set<string>>(new Set()) // already toasted ids
  const fetchSignals = useCallback(async () => {
    if (signalFetchingRef.current) return
    signalFetchingRef.current = true
    setSignalsLoading(true)
    try {
      const data = await fetchJsonSafe<{ signals?: SignalRow[]; serverNow?: number }>('/api/signals?limit=100', {
        cache: 'no-store',
        retries: 1,
        timeoutMs: 15_000,
      })
      const rows = Array.isArray(data.signals) ? data.signals : []
      setSignals(rows)
      // seen-baseline (audit 2-c/H1): advancing it INSIDE the fetch — in the
      // same batch as setSignals — made `createdAt > lastSeenAt` always false:
      // the tab badge, "новых: N" chip and row highlights were dead code.
      // Now: seed ONCE on the first fetch (feed history = seen), afterwards
      // advance only when the user is actually looking at the Signals tab.
      // serverNow corrects the alert cutoff for client-clock skew.
      if (!signalSeededRef.current) {
        signalSeededRef.current = true
        if (typeof data.serverNow === 'number' && Number.isFinite(data.serverNow)) {
          signalPageLoadRef.current = data.serverNow
        }
        const mxAll = rows.length > 0 ? Math.max(...rows.map((r) => r.createdAt)) : signalPageLoadRef.current
        signalsSeenRef.current = mxAll
        setLastSeenAt(mxAll)
      } else if (tabRef.current === 'signals' && rows.length > 0) {
        const mxAll = Math.max(...rows.map((r) => r.createdAt))
        if (mxAll > signalsSeenRef.current) {
          signalsSeenRef.current = mxAll
          setLastSeenAt(mxAll)
        }
      }
      const fresh = rows.filter(
        (r) => r.createdAt > signalPageLoadRef.current && !signalAlertedRef.current.has(r.id),
      )
      if (fresh.length > 0) {
        for (const r of fresh) signalAlertedRef.current.add(r.id)
        if (soundRef.current) playSignalBeep()
        const visible = document.visibilityState === 'visible'
        const cap = visible ? 3 : 5
        for (const r of fresh.slice(0, cap)) {
          const body = `${r.ticker} · ${r.interval} · ${fmtPrice(r.price, findSymbol(r.symbolId)?.priceStep ?? 0.01)} ₽`
          // forming rows are PROVISIONAL (still-forming bar) — labeled as such
          const title = r.type === 'MEGA_UP_FORMING' ? 'Mega Spike формируется' : 'Mega Spike — покупатель'
          if (visible) {
            toast({ title, description: body })
          }
          if (notifyRef.current && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
            try {
              new Notification(title, { body, tag: r.id })
            } catch {
              // some browsers throw on constructing notifications — non-fatal
            }
          }
        }
        if (fresh.length > cap) {
          toast({
            title: 'Mega Spike: новые сигналы',
            description: `и ещё ${fresh.length - cap} новых сигналов — вкладка «Сигналы»`,
          })
        }
      }
    } catch {
      // silent: the feed poll must never spam errors
    } finally {
      signalFetchingRef.current = false
      setSignalsLoading(false)
    }
  }, [toast])

  useEffect(() => {
    // стартовый вызов отложен на макротаск: fetchSignals синхронно ставит
    // setSignalsLoading(true) до первого await (sync setState в эффекте
    // запрещён, аудит 4.5); интервал — обычный таймер, не затронут правилом
    const kick = setTimeout(() => void fetchSignals(), 0)
    const t = setInterval(() => void fetchSignals(), 15_000)
    return () => {
      clearTimeout(kick)
      clearInterval(t)
    }
  }, [fetchSignals])
  // ---- analysis loader — shared by the params-change fetch, the manual
  // refresh and the background bar-close poll. `poll` runs silently (no
  // spinner/toast) and never aborts a user-facing request. ----
  const fetchAnalysis = useCallback(
    async (opts?: { refresh?: boolean; poll?: boolean }) => {
      const mySeq = ++analysisSeqRef.current
      const mine = opts?.poll ? pollAbortRef : analysisAbortRef
      mine.current?.abort()
      const controller = new AbortController()
      mine.current = controller
      if (!opts?.poll) {
        setLoading(true)
        // a stale error from the previous symbol/interval must not survive the
        // new request — it gets re-set below when the new one also fails
        setAnalysisError(null)
      }
      try {
        const data = await fetchJsonSafe<AnalysisResult>('/api/analysis', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            symbolId,
            interval,
            limit: ANALYSIS_LIMIT,
            params: paramsRef.current,
            refresh: opts?.refresh === true,
          }),
          signal: controller.signal,
          // cold 2000-bar replay on a fresh provider can take a while — keep
          // the timeout generous but finite (a hung socket must not spin forever)
          timeoutMs: 90_000,
        })
        if (controller.signal.aborted) return
        // a newer analysis request started — this response is stale, drop it
        // (the poll is not aborted by user requests, so abort checks alone
        // cannot close the poll-vs-user race; scanSeqRef pattern)
        if (analysisSeqRef.current !== mySeq) return
        if (!opts?.poll) setAnalysisError(null)
        const next = data as AnalysisResult
        // response-symbol guard: drop results that no longer match the
        // currently selected symbol/interval (stale poll / late response)
        const cur = symbolIntervalRef.current
        if (next.meta.symbolId !== cur.symbolId || next.meta.interval !== cur.interval) return
        setResult((prev) => {
          // background poll: keep the current result when nothing meaningful
          // changed — the chart resets its viewport whenever the candles
          // identity changes, and the poll must not yank the user's zoom/pan
          if (
            opts?.poll &&
            prev &&
            prev.meta.lastConfirmedTime === next.meta.lastConfirmedTime &&
            prev.meta.paramsHash === next.meta.paramsHash &&
            prev.candles.length === next.candles.length &&
            sameTailBar(prev.candles, next.candles)
          ) {
            return prev
          }
          return next
        })
      } catch (e) {
        if (controller.signal.aborted) return
        // a stale response must not paint its error over a newer request either
        if (analysisSeqRef.current !== mySeq) return
        // the poll fails silently (offline sandbox must not toast every 30s)
        if (!opts?.poll) {
          const msg = e instanceof Error ? e.message : 'unknown error'
          setAnalysisError(msg)
          toast({
            title: 'Ошибка анализа',
            description: msg,
            variant: 'destructive',
          })
        }
      } finally {
        if (!opts?.poll && !controller.signal.aborted) setLoading(false)
      }
    },
    [symbolId, interval, toast],
  )

  // ---- analysis fetch on symbol/interval/params change (debounced) ----
  useEffect(() => {
    if (!booted) return
    const timer = setTimeout(() => void fetchAnalysis(), 450)
    return () => {
      clearTimeout(timer)
      analysisAbortRef.current?.abort()
      // the in-flight background poll belongs to the OLD symbol/interval —
      // abort it too, not only the user-facing request (audit F: stale poll)
      pollAbortRef.current?.abort()
    }
  }, [symbolId, interval, params, booted, fetchAnalysis])

  // ---- symbol/interval switch must not leave the PREVIOUS ticker's candles
  // on screen under the new header/legend (audit 2-c/H3): wipe on switch.
  // Sync setState в теле эффекта запрещён (аудит 4.5) — сброс отложен на
  // следующий макротаск (setTimeout 0): он срабатывает раньше, чем успеет
  // вернуться любой сетевой ответ, поэтому наблюдаемое поведение то же.
  // Params-only changes deliberately keep the old render (smooth re-analyze
  // without a blank flash on every slider drag). ----
  useEffect(() => {
    const t = setTimeout(() => {
      setResult(null)
      // аудит 2-d: панель ошибки ПРЕДЫДУЩЕГО тикера мигала поверх пустого
      // графика нового — вайп результата был, сброса ошибки нет. Тот же
      // отложенный макротаск, что у вайпа результата
      setAnalysisError(null)
    }, 0)
    return () => clearTimeout(t)
  }, [symbolId, interval])

  // ---- bar-close watcher: re-poll the analysis so a freshly closed bar is
  // picked up without user action. Server-side the engine replay is keyed on
  // the last CONFIRMED bar, so the poll is a cheap cache hit until the bar
  // closes — the UI no longer "freezes" until the NEXT bar opens
  // (audit: analysis cache staleness). ----
  useEffect(() => {
    if (!booted) return
    const t = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      void fetchAnalysis({ poll: true })
    }, 30_000)
    return () => clearInterval(t)
  }, [booted, fetchAnalysis])

  // ---- persistent EngineEvent history → chart: refetched when the symbol/
  // interval switches or the analysis recomputes (poll cache-hits keep the
  // result identity, so the overlay does not refetch every 30s). Bar indices
  // are resolved against the CURRENT candles; events outside the loaded
  // window are dropped (the chart cannot place them). ----
  useEffect(() => {
    if (!booted || !result) {
      // сброс отложен на макротаск (sync setState в эффекте запрещён, аудит 4.5)
      const t = setTimeout(() => setHistoryEvents([]), 0)
      return () => clearTimeout(t)
    }
    const controller = new AbortController()
    fetchJsonSafe<{ events?: (Omit<EventOut, 'bar'> & { bar?: number })[] }>(
      `/api/events?symbolId=${encodeURIComponent(symbolId)}&interval=${encodeURIComponent(interval)}&limit=400`,
      { signal: controller.signal, timeoutMs: 10_000 },
    )
      .then((d) => {
        if (controller.signal.aborted) return
        const byTime = new Map<number, number>()
        result.candles.forEach((c, i) => byTime.set(c.time, i))
        const mapped: EventOut[] = []
        for (const ev of d.events ?? []) {
          const bar = byTime.get(ev.time)
          if (bar === undefined) continue
          mapped.push({ ...ev, bar })
        }
        setHistoryEvents(mapped)
      })
      .catch(() => {
        // silent: the history overlay is a nice-to-have — never a toast source
      })
    return () => controller.abort()
  }, [booted, symbolId, interval, result])

  // ---- interval is kept on symbol change: same MOEX intervals for every ticker ----
  const onSymbolChange = useCallback((id: string) => {
    setSymbolId(id)
  }, [])

  // ---- settings persistence ----
  const onSave = useCallback(async (opts?: { silent?: boolean }) => {
    // never save from the boot-failure defaults: that would overwrite the
    // trader's saved params AND the durable backup with placeholder values
    if (!settingsAppliedRef.current) {
      toast({
        title: 'Настройки ещё не загружены',
        description: 'Обновите страницу (F5) — сохранение отключено до успешной загрузки с сервера',
        variant: 'destructive',
      })
      return
    }
    if (savingInFlightRef.current) return
    // edits made WHILE this PUT is in flight must stay dirty: only clear the
    // flag when no edit happened since the payload was captured — otherwise a
    // tweak B during save A was marked saved while the server kept A
    const seqAtStart = changeSeqRef.current
    savingInFlightRef.current = true
    setSaving(true)
    try {
      await fetchJsonSafe('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ engine: params, ui }),
        retries: 1,
        timeoutMs: 15_000,
      })
      if (changeSeqRef.current === seqAtStart) setDirty(false)
      // auto-save fires on every debounce tick — the success toast is only for
      // an explicit Save click; the error toast shows in BOTH modes
      if (!opts?.silent) toast({ title: 'Настройки сохранены', description: 'Параметры записаны в БД и защищённый бэкап' })
    } catch {
      // dirty stays true — the next tweak (or a Save click) retries the save
      toast({ title: 'Не удалось сохранить', description: 'Повторим при следующей правке параметров', variant: 'destructive' })
    } finally {
      savingInFlightRef.current = false
      setSaving(false)
    }
  }, [params, ui, toast])

  // ---- AUTO-SAVE (debounced ~1.2s): every params/ui tweak persists itself,
  // so patch-time recompiles / reloads can no longer lose dialog edits that
  // were never "saved" explicitly (user report: настройки слетают после
  // обновлений и патчей). Armed only after the boot GET applied server
  // settings — never from the defaults of a failed boot. ----
  useEffect(() => {
    if (!booted || !dirty || !settingsAppliedRef.current) return
    // a PUT is in flight: skip arming now — when it settles, `saving` flips
    // false and this effect re-runs, saving the LATEST values (an edit made
    // during the request is no longer dropped, consilium 2-c #1)
    if (saving) return
    const t = setTimeout(() => void onSave({ silent: true }), 1200)
    return () => clearTimeout(t)
  }, [dirty, params, ui, booted, saving, onSave])

  // ---- workspace persistence: last ticker/interval/tab survive reloads and
  // patch-time recompiles (localStorage = per-browser working state; engine
  // params themselves are server-side and survive even DB wipes) ----
  useEffect(() => {
    if (!booted) return
    try {
      localStorage.setItem(WS_KEY, JSON.stringify({ symbolId, interval, tab }))
    } catch {
      // private-mode storage — working state just won't persist
    }
  }, [booted, symbolId, interval, tab])

  const onReset = useCallback(() => {
    changeSeqRef.current++
    setParams(DEFAULT_PARAMS)
    setDirty(true)
  }, [])

  const modifyParams = useCallback((p: EngineParams) => {
    changeSeqRef.current++
    setParams(p)
    setDirty(true)
  }, [])

  const modifyUi = useCallback((u: UiPrefs) => {
    changeSeqRef.current++
    setUi(u)
    setDirty(true)
  }, [])

  // ---- scanner ----
  // force:true (ручная кнопка Scan) обходит серверный TTL-кэш — трейдер всегда
  // может получить свежий прогон; автоскан и авто-открытие вкладки идут без
  // force и делят кэш (30с TTL < 60с интервала автоскана)
  const runScan = useCallback(async (opts?: { silent?: boolean; force?: boolean }) => {
    const seq = ++scanSeqRef.current
    setScanning(true)
    try {
      const data = await fetchJsonSafe<{
        rows?: ScanRow[]
        breadth?: ScanBreadth | null
        corr?: ScanCorrSummary | null
        panic?: ScanPanic | null
        smt?: ScanSmt | null
        skipped?: { noData: number; synthetic: number }
      }>('/api/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ interval, params: paramsRef.current, force: opts?.force === true }),
        // a cold 1h scan of the full watchlist is slow — generous timeout with
        // THREE retries: a dev-server restart mid-request (empty body) or a
        // gateway 502 during a short event-loop stall now heals itself; 3
        // retries × 1.5/3/4.5s backoff ≈ tolerates a ~10s upstream freeze
        timeoutMs: 180_000,
        retries: 3,
        retryDelayMs: 1500,
      })
      // only the LATEST scan may paint the table (audit F: overlapping scans)
      if (seq !== scanSeqRef.current) return
      // non-OK / empty / broken bodies already throw a Russian-language ApiError
      // from fetchJsonSafe (server {error} bodies are surfaced as-is)
      setScanRows(data.rows ?? [])
      setScanBreadth(data.breadth ?? null)
      setScanCorr(data.corr ?? null)
      setScanPanic(data.panic ?? null)
      setScanSmt(data.smt ?? null)
      setScanSkipped(
        data.skipped && typeof data.skipped === 'object'
          ? { noData: Number(data.skipped.noData) || 0, synthetic: Number(data.skipped.synthetic) || 0 }
          : null,
      )
      setScannedOnce(true)
    } catch (e) {
      // an abandoned scan must not toast over the active one; silent=true
      // (auto-scan timers) never toasts — no toast spam while the server is down
      if (seq === scanSeqRef.current && !opts?.silent) {
        toast({ title: 'Ошибка сканера', description: e instanceof Error ? e.message : '', variant: 'destructive' })
      }
    } finally {
      // a late response of an ABANDONED scan must not release the spinner of
      // the active one — the payload above is already seq-guarded
      if (seq === scanSeqRef.current) setScanning(false)
    }
  }, [interval, toast])

  const onTabChange = useCallback(
    (v: string) => {
      const next = v as TabKey
      tabRef.current = next
      setTab(next)
      // opening the Signals tab marks everything currently in the feed as seen
      // (audit 2-c/H1) — the next poll only advances the baseline further
      if (next === 'signals' && signals.length > 0) {
        const mxAll = Math.max(...signals.map((r) => r.createdAt))
        if (mxAll > signalsSeenRef.current) {
          signalsSeenRef.current = mxAll
          setLastSeenAt(mxAll)
        }
      }
      if (v === 'scanner' && scanRows.length === 0 && !scanAutoRef.current) {
        scanAutoRef.current = true
        // auto-initiated scan: no error toast (see runScan silent option)
        void runScan({ silent: true })
      }
    },
    [scanRows.length, runScan, signals],
  )

  // ---- signal toggles + row click ----
  const onToggleSound = useCallback(() => {
    setSoundOn((v) => {
      const next = !v
      try {
        localStorage.setItem('4c_sig_sound', next ? '1' : '0')
      } catch {
        // private mode
      }
      return next
    })
  }, [])

  const onToggleNotify = useCallback(() => {
    if (notifyOn) {
      setNotifyOn(false)
      try {
        localStorage.setItem('4c_sig_notify', '0')
      } catch {
        // private mode
      }
      return
    }
    if (typeof Notification === 'undefined') {
      toast({ title: 'Уведомления недоступны', description: 'Браузер не поддерживает Notification API', variant: 'destructive' })
      return
    }
    if (Notification.permission === 'granted') {
      setNotifyOn(true)
      try {
        localStorage.setItem('4c_sig_notify', '1')
      } catch {
        // private mode
      }
      return
    }
    void Notification.requestPermission().then((p) => {
      if (p === 'granted') {
        setNotifyOn(true)
        try {
          localStorage.setItem('4c_sig_notify', '1')
        } catch {
          // private mode
        }
        toast({ title: 'Уведомления включены', description: 'Сигналы будут приходить, даже когда вкладка не активна' })
      } else {
        toast({
          title: 'Разрешение не выдано',
          description: p === 'denied' ? 'Браузер заблокировал уведомления для этого сайта' : 'Попробуйте ещё раз',
          variant: 'destructive',
        })
      }
    })
  }, [notifyOn, toast])

  // click a signal row → open that ticker on the signal's timeframe
  const onPickSignal = useCallback((id: string, iv: string) => {
    setSymbolId(id)
    setIntervalState(iv)
  }, [])

  // ---- events → chart: reveal + pulse the event bar on the canvas ----
  const onFocusEvent = useCallback((bar: number) => {
    setFocus((f) => ({ bar, seq: (f?.seq ?? 0) + 1 }))
  }, [])

  // unread signal count for the tab-badge dot (render-side)
  const sigUnread = lastSeenAt < Number.MAX_SAFE_INTEGER ? signals.filter((r) => r.createdAt > lastSeenAt).length : 0

  // ---- watchlist ----
  const toggleWatch = useCallback(
    async (id: string, inWatch: boolean) => {
      // single-flight: rapid star clicks must not stack parallel POST/DELETE
      if (watchBusyRef.current) return
      watchBusyRef.current = true
      try {
        const seq = ++watchSeqRef.current
        const data = await fetchJsonSafe<{ watchlist?: string[] }>(
          inWatch ? `/api/watchlist?symbolId=${encodeURIComponent(id)}` : '/api/watchlist',
          {
            method: inWatch ? 'DELETE' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: inWatch ? undefined : JSON.stringify({ symbolId: id }),
            retries: 1,
            timeoutMs: 15_000,
          },
        )
        if (seq === watchSeqRef.current) setWatchlist(data.watchlist ?? [])
      } catch {
        toast({ title: 'Ошибка watchlist', variant: 'destructive' })
      } finally {
        watchBusyRef.current = false
      }
    },
    [toast],
  )

  // ---- keyboard shortcuts: [ / ] ticker, 1/2/3 interval, R recompute,
  //      Shift+[ / Shift+] tab cycle ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // pre-boot: any edit here is silently overwritten when the boot applies
      // ui/symbol/interval — ignore hotkeys until the boot completes
      if (!bootedRef.current) return
      const el = e.target as HTMLElement | null
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)) return
      // Radix overlays (Select/Popover/Command listboxes) live in portals —
      // focus sits on their buttons/option divs, so the tag check above does
      // not catch them: shortcuts must not fire while an overlay is open
      // (audit F: digits switched the interval BEHIND an open dropdown)
      if (el && el.closest('[role="listbox"], [role="dialog"], [data-radix-popper-content-wrapper]')) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.repeat) return // holding R must not spam setResult(null) + refresh
      // tab cycle: Shift+[ / Shift+] — same physical keys as the ticker switch,
      // shifted family: the ticker stays on the unshifted pair, tabs on the
      // shifted one. onTabChange (not raw setTab) — it also advances the
      // signals-seen baseline when passing through the Signals tab
      if (e.shiftKey && (e.code === 'BracketLeft' || e.code === 'BracketRight')) {
        e.preventDefault()
        const cur = WS_TABS.indexOf(tabRef.current)
        const step = e.code === 'BracketRight' ? 1 : -1
        const next = cur === -1 ? 0 : (cur + step + WS_TABS.length) % WS_TABS.length
        onTabChange(WS_TABS[next])
        return
      }
      if (e.code === 'BracketLeft' || e.code === 'BracketRight') {
        e.preventDefault()
        if (symbols.length === 0) return
        const idx = symbols.findIndex((s) => s.symbolId === symbolId)
        const step = e.code === 'BracketRight' ? 1 : -1
        const next = idx === -1 ? 0 : (idx + step + symbols.length) % symbols.length
        setSymbolId(symbols[next].symbolId)
      } else if (e.code === 'Digit1' || e.code === 'Digit2' || e.code === 'Digit3') {
        const iv = intervalsFor('moex')[Number(e.code.slice(5)) - 1]
        if (iv) setIntervalState(iv)
      } else if (e.code === 'KeyR') {
        setResult(null)
        void fetchAnalysis({ refresh: true })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [symbols, symbolId, fetchAnalysis, onTabChange])

  return (
    <div className="min-h-screen lg:h-screen flex flex-col bg-[#0b0e11] text-zinc-200 lg:overflow-hidden">
      {/* Header */}
      {/* Header: on mobile the row may be wider than the viewport — a hidden
          horizontal scrollbar keeps it usable without a page-level overflow */}
      <header className="shrink-0 sticky top-0 z-40 h-14 border-b border-zinc-800 bg-[#0b0e11]/95 backdrop-blur flex items-center gap-2 sm:gap-3 px-3 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div className="flex items-center gap-2 mr-1">
          <div className="w-7 h-7 rounded-md bg-teal-600/20 border border-teal-600/40 flex items-center justify-center">
            <Activity className="w-4 h-4 text-teal-400" />
          </div>
          <div className="leading-tight hidden sm:block">
            <div className="text-sm font-semibold text-zinc-100">4C Engine Web · MOEX</div>
            <div className="text-[10px] text-zinc-500">Московская биржа · Profile-Guided Pivots · S/R · Volume</div>
          </div>
        </div>
        <SymbolPicker symbols={symbols} value={symbolId} watchlist={watchlist} quotes={board} onChange={onSymbolChange} />
        <Select value={interval} onValueChange={setIntervalState}>
          <SelectTrigger className="h-9 w-[74px] shrink-0 bg-zinc-900 border-zinc-700 text-sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="bg-zinc-900 border-zinc-700">
            {intervalsFor('moex').map((iv) => (
              <SelectItem key={iv} value={iv} className="text-sm">
                {iv}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {sym && (
          <Badge
            variant="outline"
            className={`text-[10px] hidden md:inline-flex ${
              activeSourceSynthetic
                ? 'border-amber-500/40 text-amber-300'
                : hasAnalysisData
                  ? 'border-teal-500/40 text-teal-300'
                  : 'border-zinc-700 text-zinc-400'
            }`}
          >
            {sourceBadge}
          </Badge>
        )}
        {liveQuote && liveQuote.last != null && sym && (
          <div
            className="flex items-center gap-1.5 px-1.5 sm:px-2 py-1 rounded-md border border-zinc-800 bg-zinc-900/70 shrink-0"
            title={
              liveQuote.stale
                ? 'Последняя цена · кэш (биржа временно недоступна)'
                : liveQuote.source === 't-bank'
                  ? 'Последняя цена · Т-Банк Invest API (резерв, реальные котировки)'
                  : 'Последняя цена · Финам Trade API (реальные котировки)'
            }
          >
            <span
              className={`w-1.5 h-1.5 rounded-full animate-pulse shrink-0 ${liveQuote.stale ? 'bg-amber-400' : 'bg-teal-400'}`}
              aria-hidden
            />
            <span className="text-sm font-semibold tabular-nums text-zinc-100">{fmtPrice(liveQuote.last, sym?.priceStep ?? 0.01)}</span>
            {liveQuote.chgPct != null && (
              <span className={`text-[10px] tabular-nums ${liveQuote.chgPct >= 0 ? 'text-teal-400' : 'text-red-400'}`}>
                {fmtPct(liveQuote.chgPct)}
              </span>
            )}
          </div>
        )}
        {imoex && (
          <div
            className="flex items-center gap-1.5 px-1.5 sm:px-2 py-1 rounded-md border border-zinc-800 bg-zinc-900/70 shrink-0"
            title={
              imoex.stale
                ? 'Индекс МосБиржи (IMOEX) · кэш (источник индекса временно недоступен)'
                : 'Индекс МосБиржи (IMOEX) · рыночный бенчмарк: сравнивайте ход акции с рынком'
            }
          >
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${imoex.stale ? 'bg-amber-400' : 'bg-teal-400 animate-pulse'}`}
              aria-hidden
            />
            <span className="text-[10px] text-zinc-400 hidden md:inline">IMOEX</span>
            <span className="text-sm font-semibold tabular-nums text-zinc-100">{fmtPrice(imoex.value, 0.05)}</span>
            {imoex.chgPct != null && (
              <span className={`text-[10px] tabular-nums ${imoex.chgPct >= 0 ? 'text-teal-400' : 'text-red-400'}`}>
                {fmtPct(imoex.chgPct)}
              </span>
            )}
          </div>
        )}
        <div className="flex-1" />
        {nextDividend && (
          <button
            onClick={() => onTabChange('divs')}
            className="flex items-center gap-1.5 px-1.5 sm:px-2 py-1 rounded-md border border-amber-500/30 bg-amber-500/5 shrink-0 hover:border-amber-500/60 transition-colors min-h-[28px]"
            title={`Дивиденд ${fmtDivAmountRu(nextDividend.value)} · отсечка (последний день покупки) ${fmtRuDateIso(nextDividend.lastBuyDate)}, на следующий торговый день гэп${nextDividend.paymentDate ? ` · выплата ${fmtRuDateIso(nextDividend.paymentDate)}` : ''}. Клик — дивидендный календарь`}
            aria-label={`Ближайший дивиденд ${fmtDivAmountRu(nextDividend.value)}, отсечка ${fmtRuDateIso(nextDividend.lastBuyDate)} — открыть дивидендный календарь`}
          >
            <span className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0" aria-hidden />
            <span className="text-[11px] tabular-nums text-amber-300">Д {fmtDivAmountRu(nextDividend.value)}</span>
            <span className="text-[10px] tabular-nums text-zinc-400 hidden md:inline">{fmtRuDateIso(nextDividend.lastBuyDate)}</span>
          </button>
        )}
        <SessionChip />
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            // pre-boot: the boot-applied symbol/interval would override this run
            if (!bootedRef.current) return
            setResult(null)
            // manual recompute: bypass the server analysis cache and rebuild
            // from the freshest provider data
            void fetchAnalysis({ refresh: true })
          }}
          className="h-9 shrink-0 border-zinc-700 hover:bg-zinc-800"
          title="Пересчитать"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin text-teal-400' : ''}`} />
        </Button>
      </header>

      {/* Main */}
      <main className="flex-1 min-h-0 flex flex-col lg:flex-row gap-3 p-3">
        {/* Chart card */}
        <section className="flex-1 min-h-0 flex flex-col rounded-lg border border-zinc-800 bg-[#0d1117] overflow-hidden order-1" aria-label="График">
          <div className="shrink-0 flex items-center gap-1.5 px-2.5 py-1.5 border-b border-zinc-800 bg-[#0b0e11] flex-wrap">
            {UI_TOGGLES.map((t) => (
              <button
                key={t.key}
                aria-pressed={ui[t.key]}
                onClick={() => {
                  // pre-boot: the boot would overwrite ui prefs and drop the edit
                  if (!bootedRef.current) return
                  modifyUi({ ...ui, [t.key]: !ui[t.key] })
                }}
                className={`min-h-[24px] px-2 py-0.5 rounded text-[10px] border transition-colors ${
                  ui[t.key]
                    ? 'border-teal-600/50 bg-teal-600/10 text-teal-300'
                    : 'border-zinc-800 text-zinc-500 hover:text-zinc-300 hover:border-zinc-700'
                }`}
              >
                {t.label}
              </button>
            ))}
            <span className="flex-1" />
            {result && (
              <button
                onClick={() =>
                  exportCandlesCsv(
                    sym?.ticker ?? result.meta.ticker,
                    result.meta.interval,
                    result.candles,
                    // engineBarCount опционален в типе (совместимость старых блобов);
                    // если по-настоящему неизвестно — честная консервативная пометка
                    // «формируется» у последнего бара, не подделка «подтверждено»
                    result.meta.engineBarCount ?? result.candles.length - 1,
                  )
                }
                title={
                  'Экспорт свечей текущего графика в CSV: время (unix и МСК), OHLC, объём и колонка «Подтверждён» — последняя живая свеча помечена «формируется», движок считает только закрытые. Разделитель «;», десятичная точка, UTF-8'
                }
                className="min-h-[24px] px-1.5 rounded text-[10px] border border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:border-zinc-600 transition-colors inline-flex items-center gap-1"
              >
                <Download className="w-3 h-3" aria-hidden />
                CSV
              </button>
            )}
            {result && (
              <span className="text-[10px] text-zinc-500 tabular-nums">
                {result.candles.length} bars · {result.meta.source}
              </span>
            )}
          </div>
          <div className="relative flex-1 min-h-[420px] lg:min-h-0">
            <ChartCanvas
              bars={result?.candles ?? []}
              result={result}
              ui={ui}
              symbolLabel={symLabel}
              intervalLabel={interval}
              currency={cur}
              priceStep={sym?.priceStep ?? 0.01}
              profOffBars={params.profOff}
              profWBars={params.profW}
              focus={focus}
              historyEvents={historyEvents}
              dividends={chartDividends}
              earnings={chartEarnings}
              className="absolute inset-0"
            />
            {loading && !result && (
              // blank-canvas skeleton: switching symbol/interval wipes the old
              // chart — candle-shaped skeletons read as "loading chart" instead
              // of an empty bug on screen (queue: скелетоны загрузки)
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-5" aria-hidden>
                <div className="flex items-end gap-1 h-40 w-full max-w-md px-8 opacity-35">
                  {[42, 68, 55, 80, 62, 90, 74, 58, 84, 66, 49, 72, 88, 61, 77, 54, 70, 92, 63, 81].map((h, i) => (
                    <Skeleton key={i} className="flex-1 min-w-[8px] rounded-sm" style={{ height: `${h}%` }} />
                  ))}
                </div>
                <div className="flex items-center gap-2 text-sm text-zinc-400">
                  <RefreshCw className="w-4 h-4 animate-spin text-teal-400" />
                  Расчёт движка...
                </div>
              </div>
            )}
            {loading && result && (
              <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#0d1117]/70">
                <div className="flex items-center gap-2 text-sm text-zinc-400">
                  <RefreshCw className="w-4 h-4 animate-spin text-teal-400" />
                  Расчёт движка...
                </div>
              </div>
            )}
            {!loading && !result && analysisError && (
              <div
                className="absolute inset-0 z-10 flex items-center justify-center p-4 sm:p-6 bg-[#0d1117]/60"
                role="alert"
                aria-live="polite"
              >
                <div className="max-w-md w-full rounded-lg border border-amber-500/30 bg-[#0b0e11]/95 px-4 py-4 text-center space-y-2 shadow-lg">
                  <div className="flex items-center justify-center gap-2 text-sm font-medium text-amber-300">
                    <WifiOff className="w-4 h-4 shrink-0" aria-hidden />
                    Нет данных для расчёта
                  </div>
                  <p className="text-[12px] text-zinc-300 leading-snug break-words">{analysisError}</p>
                  <p className="text-[10px] text-zinc-500 leading-snug">
                    Терминал показывает только реальные биржевые данные MOEX (Финам → Т-Банк): синтетические свечи для
                    торговых уровней сознательно отключены. Как только провайдеры станут доступны, график появится
                    автоматически — или повторите расчёт вручную.
                  </p>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-7 border-zinc-700 text-zinc-300 hover:bg-zinc-800"
                    onClick={() => void fetchAnalysis({ refresh: true })}
                  >
                    <RefreshCw className="w-3.5 h-3.5 mr-1" aria-hidden />
                    Повторить
                  </Button>
                </div>
              </div>
            )}
          </div>
        </section>

        {/* Sidebar */}
        <aside className="w-full lg:w-[400px] shrink-0 flex flex-col min-h-0 rounded-lg border border-zinc-800 bg-[#0d1117] overflow-hidden order-2 h-[480px] lg:h-auto" aria-label="Панель движка">
          <Tabs value={tab} onValueChange={onTabChange} className="flex flex-col min-h-0 h-full">
            <div className="shrink-0 px-2 pt-2">
              <TabsList className="grid grid-cols-8 w-full bg-zinc-900 border border-zinc-800 h-8">
                <TabsTrigger value="levels" className="text-[11px] h-6 px-0.5 data-[state=active]:bg-zinc-800 data-[state=active]:text-teal-300">Levels</TabsTrigger>
                <TabsTrigger value="scanner" className="text-[11px] h-6 px-0.5 data-[state=active]:bg-zinc-800 data-[state=active]:text-teal-300">Scan</TabsTrigger>
                <TabsTrigger value="events" className="text-[11px] h-6 px-0.5 data-[state=active]:bg-zinc-800 data-[state=active]:text-teal-300">Events</TabsTrigger>
                <TabsTrigger value="signals" className="text-[11px] h-6 px-0.5 data-[state=active]:bg-zinc-800 data-[state=active]:text-teal-300">
                  Сигналы
                  {sigUnread > 0 && (
                    <>
                      <span
                        className="ml-1 w-1.5 h-1.5 rounded-full bg-teal-400 inline-block animate-pulse"
                        aria-hidden="true"
                      />
                      <span className="sr-only">{`Новых сигналов: ${sigUnread}`}</span>
                    </>
                  )}
                </TabsTrigger>
                <TabsTrigger value="tape" className="text-[11px] h-6 px-0.5 data-[state=active]:bg-zinc-800 data-[state=active]:text-teal-300">Стакан</TabsTrigger>
                <TabsTrigger value="ml" className="text-[11px] h-6 px-0.5 data-[state=active]:bg-zinc-800 data-[state=active]:text-teal-300">ML</TabsTrigger>
                <TabsTrigger value="divs" className="text-[11px] h-6 px-0.5 data-[state=active]:bg-zinc-800 data-[state=active]:text-amber-300">Дивы</TabsTrigger>
                <TabsTrigger value="settings" className="text-[11px] h-6 px-0.5 data-[state=active]:bg-zinc-800 data-[state=active]:text-teal-300">
                  Setup{dirty ? ' *' : ''}
                </TabsTrigger>
              </TabsList>
            </div>
            <div className="flex-1 min-h-0 p-2.5">
              <TabsContent value="levels" className="h-full min-h-0 mt-0">
                <LevelsTab result={result} loading={loading} />
              </TabsContent>
              <TabsContent value="scanner" className="h-full min-h-0 mt-0">
                <ScannerTab
                  rows={scanRows}
                  breadth={scanBreadth}
                  corr={scanCorr}
                  panic={scanPanic}
                  smt={scanSmt}
                  loading={scanning}
                  onRefresh={runScan}
                  watchlist={watchlist}
                  onToggleWatch={toggleWatch}
                  onPickSymbol={onSymbolChange}
                  scanned={scannedOnce}
                  skipped={scanSkipped}
                />
              </TabsContent>
              <TabsContent value="events" className="h-full min-h-0 mt-0">
                <EventsTab result={result} loading={loading} onFocusEvent={onFocusEvent} />
              </TabsContent>
              <TabsContent value="signals" className="h-full min-h-0 mt-0">
                <SignalsTab
                  rows={signals}
                  loading={signalsLoading}
                  lastSeenAt={lastSeenAt}
                  soundOn={soundOn}
                  notifyOn={notifyOn}
                  onToggleSound={onToggleSound}
                  onToggleNotify={onToggleNotify}
                  onPickSymbol={onPickSignal}
                  onRefresh={() => void fetchSignals()}
                />
              </TabsContent>
              <TabsContent value="tape" className="h-full min-h-0 mt-0">
                <TapeTab ticker={sym?.ticker ?? symbolId.replace('moex:', '')} />
              </TabsContent>
              <TabsContent value="ml" className="h-full min-h-0 mt-0">
                <MlTab symbolId={symbolId} interval={interval} />
              </TabsContent>
              <TabsContent value="divs" className="h-full min-h-0 mt-0">
                <DividendsTab symbolId={symbolId} onPickSymbol={onSymbolChange} />
              </TabsContent>
              <TabsContent value="settings" className="h-full min-h-0 mt-0">
                <SettingsTab
                  params={params}
                  ui={ui}
                  onParams={modifyParams}
                  onUi={modifyUi}
                  onSave={onSave}
                  onReset={onReset}
                  saving={saving}
                  dirty={dirty}
                  symbolId={symbolId}
                />
              </TabsContent>
            </div>
          </Tabs>
        </aside>
      </main>

      {/* Footer (sticky bottom on desktop, natural on mobile) */}
      <footer className="shrink-0 border-t border-zinc-800 bg-[#0b0e11] px-3 py-2 mt-auto">
        <div className="flex items-center gap-x-4 gap-y-1 flex-wrap text-[11px] text-zinc-500 tabular-nums">
          <span className="text-zinc-300 font-medium">{symLabel} · {interval}</span>
          {last && (
            <>
              <span>
                Last <span className={chgUp ? 'text-teal-400' : 'text-red-400'}>{fmtPrice(last.lastClose, sym?.priceStep ?? 0.01)}</span>{' '}
                <span className={chgUp ? 'text-teal-400' : 'text-red-400'}>{fmtPct(last.chgPct)}</span>
              </span>
              <span>ATR <span className="text-zinc-300">{fmtPrice(result?.stats.lastAtr, sym?.priceStep ?? 0.01)}</span></span>
              {result?.profile && <span>POC <span className="text-zinc-300">{fmtPrice(result.profile.pocPrice, sym?.priceStep ?? 0.01)}</span></span>}
              <span>
                Levels <span className="text-teal-400">{result?.stats.activeSup ?? 0}S</span> /{' '}
                <span className="text-red-400">{result?.stats.activeRes ?? 0}R</span>
              </span>
              <span>
                Sweeps <span className="text-zinc-300">{result?.stats.sweepsTotal ?? 0}</span> · Wins{' '}
                <span className="text-zinc-300">{result?.stats.snapbackWins ?? 0}</span>
              </span>
              <span className="hidden md:inline">hash {last.paramsHash}</span>
              <span className="hidden md:inline">{last.cached ? 'cache hit' : `${last.computedMs}ms`}</span>
            </>
          )}
          <span className="hidden lg:flex items-center gap-1.5 text-zinc-500" aria-label="Горячие клавиши">
            <kbd className="px-1 py-px rounded border border-zinc-700 bg-zinc-900 text-[9px] text-zinc-400 font-sans">[ ]</kbd>
            <span>тикер</span>
            <kbd className="px-1 py-px rounded border border-zinc-700 bg-zinc-900 text-[9px] text-zinc-400 font-sans">⇧[ ]</kbd>
            <span>вкладка</span>
            <kbd className="px-1 py-px rounded border border-zinc-700 bg-zinc-900 text-[9px] text-zinc-400 font-sans">1–3</kbd>
            <span>интервал</span>
            <kbd className="px-1 py-px rounded border border-zinc-700 bg-zinc-900 text-[9px] text-zinc-400 font-sans">R</kbd>
            <span>пересчёт</span>
          </span>
          <span className="flex-1" />
          <span>
            Порт Pine Script «4C MOEX Stock v6.3.3» · данные:{' '}
            <span
              className={(result?.meta.source ?? sym?.source ?? '').includes('synthetic') ? 'text-amber-400' : 'text-teal-400'}
            >
              {result?.meta.source ?? sym?.source ?? '—'}
            </span>
          </span>
        </div>
      </footer>
    </div>
  )
}
