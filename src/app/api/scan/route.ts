import { NextRequest, NextResponse } from 'next/server'
import { getCandles, splitConfirmedBars } from '@/lib/data'
import { runEngineCached } from '@/lib/engine-memo'
import { findSymbol } from '@/lib/universes'
import { fetchMoexQuotes, MoexQuote, isMoexInterval, MoexInterval } from '@/lib/market'
import { loadSettings } from '@/lib/server/settings'
import { mutatingGuardWithLimit, readJsonBody } from '@/lib/server/api-guard'
import { sanitizeParams } from '@/lib/params'
import { ensureStrategyModel } from '@/lib/ml/strategy'
import { breadthThrust, betaOfReturns, corrOfReturns, compositeRank, liquidityPerPctMove, ulcerState, vixPctRankTail, marketSmt, MarketSmtPoint } from '@/lib/flow-structure'
import { fetchFinamIndexCloses } from '@/lib/finam'
import { db } from '@/lib/db'
import { ScanRow, ScanBreadth, ScanCorrSummary, ScanPanic, ScanSmt, Bar, UlcerOut } from '@/lib/types'

export const dynamic = 'force-dynamic'

// single-flight (consilium 2-a #2): the client retries long scans on
// empty/502 bodies — previously duplicate full-universe runs stacked up and
// multiplied provider/CPU load. Identical body → share the in-flight result;
// different body → its own run while the pool is below the cap (аудит: два
// клиента с разными параметрами больше не мешают друг другу), иначе 429.
interface ScanResult {
  rows: ScanRow[]
  breadth: ScanBreadth | null
  // failed: symbols that threw inside the worker pool (providers down etc.) —
  // completes the honest empty-state contract (аудит 2-d #1)
  skipped: { noData: number; synthetic: number; failed: number }
  // партия Q1: сечение концентрации вселенной (корреляции дневных доходностей);
  // null — бумаг с полным окном меньше двух (честный прочерк вместо выдумки)
  corr: ScanCorrSummary | null
  // партия V1 (tv-research 2026-12-13): широта паники — доля бумаг в VixFix-шипе;
  // null — нет бумаг с оцениваемым перцентилем WVF
  panic: ScanPanic | null
  // партия V2: рыночный SMT — IMOEX vs широта; null — индекс/широта недоступны
  smt: ScanSmt | null
}

// партия V1: глубина серии широты паники и порог шипа (те же значения, что
// у карточки «Паника продаж»: WVF lookback 22, перцентиль ≥ 90 в окне 252)
const PANIC_SERIES_DAYS = 20
const PANIC_THR_PCTILE = 90
// партия V2: горизонт сравнения индекс-vs-широта в торговых днях
const SMT_LOOKBACK = 20

const SCAN_MAX_CONCURRENT = 2
const scanInflight = new Map<string, Promise<ScanResult>>()

// ---- TTL-результат-кэш (партия L, кэширование/скорость API) ----
// Тёплый прогон скана по 41 бумаге ≈ 3.5–4.5с (SQLite-выборки 41×1000 баров
// младшего + 41×1000 старшего ТФ + перепроверка отпечатков движка), а UI
// опрашивает /api/scan каждые 60с (автоскан) и на каждом открытии вкладки.
// Идентичные запросы в окне TTL получают готовый payload мгновенно; ручная
// кнопка Scan шлёт force:true и всегда перепросчитывает. Свежесть не хуже,
// чем у автоскана: TTL (30с) < интервала автоскана (60с). Единый ин-флайт
// сохраняется — конкурентные одинаковые запросы и теперь делят и вычисление,
// и кэш.
// партия Q1: параметры корреляционного окна. 60 дневных доходностей ≈ 3 месяца
// — компромисс: короче (20) — шум уровня «дня», длиннее (120) — корреляция
// успевает сменить режим. Пара считается по ОБЩИМ дням, минимум 50 из 60.
const CORR_WINDOW = 60
const CORR_MIN_COMMON = 50
const CORR_HIGH = 0.7 // порог «парной концентрации» для счётчика сводки
const CORR_MIN_PEERS = 3 // минимум валидных пар, чтобы avg был честным
const SCAN_CACHE_TTL_MS = 30_000
const scanCache = new Map<string, { at: number; payload: ScanResult }>()

function scanCacheGet(key: string): ScanResult | null {
  const hit = scanCache.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > SCAN_CACHE_TTL_MS) {
    scanCache.delete(key)
    return null
  }
  return hit.payload
}

function scanCachePut(key: string, payload: ScanResult): void {
  // prune просроченных записей — разные тела запросов (интервалы/force) не
  // должны накапливаться
  const now = Date.now()
  for (const [k, v] of scanCache) {
    if (now - v.at > SCAN_CACHE_TTL_MS) scanCache.delete(k)
  }
  scanCache.set(key, { at: now, payload })
}

export async function POST(req: NextRequest) {
  const guarded = mutatingGuardWithLimit(req, 'scan', 6)
  if (guarded) return guarded
  try {
    const parsedBody = await readJsonBody(req)
    if (!parsedBody.ok) {
      return NextResponse.json({ error: 'Некорректный JSON: ожидался объект' }, { status: 400 })
    }
    const body = parsedBody.body as { symbolIds?: string[]; interval?: string; params?: unknown; force?: boolean }
    // force:true (ручная кнопка Scan) обходит TTL-кэш: трейдер всегда может
    // получить свежий прогон по требованию. Ключ кэша/ин-флайта — всё тело,
    // поэтому force-запрос и обычный не смешиваются.
    const bypassCache = body.force === true
    // an EXPLICITLY provided invalid interval is a caller bug — reject it
    // BEFORE the single-flight gate: a caller bug must not be serialized
    // behind an active scan (audit F6)
    if (typeof body.interval === 'string' && body.interval.length > 0 && !isMoexInterval(body.interval)) {
      return NextResponse.json(
        { error: `Unsupported interval "${body.interval}" (allowed: 1D, 1h, 10m)` },
        { status: 400 },
      )
    }
    // аудит 2-c #2: не-массивный symbolIds (строка/число) раньше падал TypeError
    // на .filter уже внутри doScan → 502 после single-flight гейта; явная ошибка
    // вызыва — 400 до гейта, как и кривой interval
    if (
      body.symbolIds !== undefined &&
      (!Array.isArray(body.symbolIds) || body.symbolIds.some((s) => typeof s !== 'string'))
    ) {
      return NextResponse.json({ error: 'symbolIds must be an array of strings' }, { status: 400 })
    }
    const key = JSON.stringify(body)
    const running = scanInflight.get(key)
    if (running) {
      try {
        const shared = await running
        return NextResponse.json(shared)
      } catch {
        // detail is already logged by the first caller's route-level catch —
        // the shared-consumer must not leak it (consilium 3-b #3)
        return NextResponse.json({ error: 'Внутренняя ошибка сервера' }, { status: 502 })
      }
    }
    // TTL-кэш ПОСЛЕ ин-флайта (готовый ответ дешевле ожидания чужого прогона,
    // но ин-флайт защищает от шторма одинаковых запросов, пришедших одновременно)
    if (!bypassCache) {
      const cached = scanCacheGet(key)
      if (cached) return NextResponse.json(cached)
    }
    if (scanInflight.size >= SCAN_MAX_CONCURRENT) {
      return NextResponse.json(
        { error: 'Скан уже выполняется — повторите через несколько секунд' },
        { status: 429 },
      )
    }
    const run = doScan(body)
    scanInflight.set(key, run)
    void run
      .finally(() => {
        if (scanInflight.get(key) === run) scanInflight.delete(key)
      })
      .catch(() => {})
    try {
      const payload = await run
      if (!bypassCache) scanCachePut(key, payload)
      return NextResponse.json(payload)
    } catch {
      // detail is logged by the route-level catch below
      return NextResponse.json({ error: 'Внутренняя ошибка сервера' }, { status: 502 })
    }
  } catch (e) {
    // a silent catch here made every route-level 502 undiagnosable — the only
    // trace the operator has is this line in dev.log
    console.error('[scan] route failed:', e instanceof Error ? `${e.message}\n${e.stack}` : e)
    return NextResponse.json({ error: 'Внутренняя ошибка сервера' }, { status: 502 })
  }
}

/** Ширина рынка: закрытие выше SMA(len) по ПОЛНОМУ окну — короткая история
 *  не выдаёт частичное среднее за «выше/ниже» (null = бумага не участвует). */
function smaAbove(closes: number[], len: number): boolean | null {
  if (closes.length < len) return null
  let s = 0
  for (let i = closes.length - len; i < closes.length; i++) s += closes[i]
  return closes[closes.length - 1] > s / len
}

async function doScan(body: { symbolIds?: string[]; interval?: string; params?: unknown }): Promise<ScanResult> {
  const stored = await loadSettings()
  // пустой объект params — «не задано» (используем сохранённые настройки)
  const hasParams =
    body.params != null &&
    typeof body.params === 'object' &&
    !Array.isArray(body.params) &&
    Object.keys(body.params as object).length > 0
  const scanParams = hasParams ? sanitizeParams(body.params) : stored.engine
    let ids = body.symbolIds ?? []
    if (ids.length === 0) {
      const watch = await db.watchItem.findMany({ orderBy: { createdAt: 'asc' } })
      ids = watch.map((w) => w.symbolId)
    }
    ids = ids.filter((id) => findSymbol(id)).slice(0, 48)
    if (ids.length === 0)
      return { rows: [], breadth: null, skipped: { noData: 0, synthetic: 0, failed: 0 }, corr: null, panic: null, smt: null }
    // validate interval: an unsupported value must not silently skip every symbol
    const interval: MoexInterval = isMoexInterval(body.interval ?? '') ? (body.interval as MoexInterval) : '1D'

    // ---- ширина рынка (breadth): счётчики выше SMA20/SMA50 по дневной серии ----
    let brEval20 = 0
    let brEval50 = 0
    let brAbove20 = 0
    let brAbove50 = 0
    const rows: ScanRow[] = []
    // партия O1 (tv-research 2026-12-11): сбор ДНЕВНОЙ серии breadth — для
    // каждого из последних дней доля бумаг выше SMA50 (полное окно).
    // Агрегация по времени бара — после пула, из неё EMA10 и детект Zweig Thrust
    const dayAbove: { t: number; above: boolean }[] = []
    const BREADTH_HISTORY_DAYS = 80
    // партия V2: точки широты с ключом торговой даты (заполняются в агрегации
    // после пула) — для рыночного SMT
    let brPoints: MarketSmtPoint[] = []
    // партия M2: 20-дневные ходы по дневным подтверждённым закрытиям —
    // после пула из них считается МЕДИАНА вселенной → rs20 каждой строки
    const rets20: { id: string; r: number }[] = []
    // партия Q1: дневные ДОХОДНОСТИ последних CORR_WINDOW баров каждой бумаги
    // (ключ — время дневного бара, чтобы выравнивать пары по ОБЩИМ торговым
    // дням: у бумаг бывают приостановки/поздние листинги). Корреляционная
    // матрица собирается ПОСЛЕ пула из этих карт.
    const corrRets = new Map<string, Map<number, number>>()
    // партия Q2: близость к 52-недельному максимуму (N = close/HH250×100,
    // ПОЛНОЕ окно 250 хаёв) — четвёртая метрика композита
    const w52nById = new Map<string, number>()
    // партия V1: широта паники — по дням (ключ — время дневного бара) сколько
    // бумаг в VixFix-шипе из оценённых; агрегируется после пула
    const panicByDay = new Map<number, number[]>()
    // failed counter: symbols that threw inside the worker pool — surfaced in
    // the response AND logged, so a degraded scan is never silent again
    let failed = 0
    // honest empty-result accounting: when the scan yields nothing, the UI must
    // say WHY (providers down + empty cache, synthetic refused) instead of a
    // generic "no rows" — the trader needs to know the terminal is degraded
    // by data availability, not by engine settings (offline-sandbox UX)
    let skippedNoData = 0
    let skippedSynthetic = 0
    // live TQBR quotes (5s server cache + stale-while-error; optional — scan still works offline)
    let quotes: Map<string, MoexQuote> | null = null
    try {
      quotes = (await fetchMoexQuotes()).map
    } catch {
      quotes = null
    }
    // small concurrency pool (5 ≈ three cold 1D fetches/s; FindInstrument
    // mappings are persisted in SymbolMeta, so restarts don't re-burst them)
    const pool = 5
    const queue = [...ids]
    const workers = Array.from({ length: Math.min(pool, queue.length) }, async () => {
      for (;;) {
        const id = queue.shift()
        if (!id) break
        try {
          const sym = findSymbol(id)
          if (!sym) continue
          // replay depth 1000 (audit 2-a/HIGH-2): 500 was half the chart's
          // history — scanner levels (nearestSup/Res, POC, lastEvent) drifted
          // from the same ticker's chart. 1000 ≈ 4y of 1D, keeps scan ~2-3s
          const set = await getCandles(id, interval, 1000)
          // same minimum as the analysis route: derived 1h→1D series carry
          // ~45-64 real bars while providers are unreachable — still worth screening
          if (set.bars.length < 30) {
            skippedNoData++
            continue
          }
          // parity with the analysis route's 503: the synthetic generator is
          // a last-resort offline filler, and screening fictional levels/ATR
          // for a TRADING decision is worse than showing nothing (audit #3)
          if (set.source.includes('synthetic')) {
            skippedSynthetic++
            continue
          }
          // Pine barstate.isconfirmed parity: the scanner replays CONFIRMED
          // closes only — the forming tail bar never feeds the engine replay
          // (audit, engine §1). `forming` rides along as a display-only probe:
          // the engine's formingMega gate-chain check («в моменте»), the
          // confirmed replay stays byte-identical with or without it
          const { confirmed, forming } = splitConfirmedBars(set.bars, interval)
          if (confirmed.length < 30) continue
          // memoized: the scan fires every ~30s from the UI, but the confirmed
          // series only changes when a bar closes or the provider cache
          // rotates — the fingerprint absorbs the repetitions (44 replays per
          // scan drop to ~44 fingerprint checks)
          const eng = runEngineCached({ cacheKey: `scan:j:${interval}:${id}`, bars: confirmed, params: scanParams, priceStep: sym.priceStep, forming })
          const last = confirmed[confirmed.length - 1]
          const prev = confirmed[confirmed.length - 2] ?? last
          const atr = eng.stats.lastAtr
          // live quote overrides the last bar close for MOEX tickers
          const q = sym.universe === 'moex' ? (quotes?.get(sym.ticker) ?? null) : null
          const refPrice = q?.last ?? last.close
          const chgPct = q?.chgPct ?? (prev.close > 0 ? ((last.close - prev.close) / prev.close) * 100 : 0)
          let sup: ScanRow['nearestSup'] = null
          let res: ScanRow['nearestRes'] = null
          for (const lv of eng.levels) {
            const d = Math.abs(lv.p - refPrice)
            const dAtr = atr > 0 ? d / atr : 0
            if (lv.supp) {
              if (!sup || dAtr < sup.distAtr) sup = { p: lv.p, sc: lv.sc, distAtr: dAtr }
            } else {
              if (!res || dAtr < res.distAtr) res = { p: lv.p, sc: lv.sc, distAtr: dAtr }
            }
          }
          const lastEv = eng.events[eng.events.length - 1]
          // ---- ₽-обороты из свечей (очередь улучшений «₽-обороты в сканере») ----
          // GetLastPrices (Т-Банк) не отдаёт оборот; у Финама (основной
          // провайдер) поле turnover приходит в живой котировке, но на холодном
          // старте/деградации его может не быть — сортировка/фильтр «Оборот ₽»
          // не должны падать. Честный фикс: средний ДНЕВНОЙ оборот в ₽
          // по последним 20 подтверждённым 1D-свечам (объём × закрытие; объёмы
          // в штуках, проверено по реалистичности оборотов SBER/GAZP/VTBR/LKOH).
          // Это оценка, а не биржевая цифра — ScanRow несёт valueRubEst, UI ставит «~».
          let valueRub = q?.value ?? null
          let valueRubEst = false
          if (valueRub == null) {
            try {
              // 1D-скан уже имеет дневную серию в confirmed; для 1h/10m берём
              // отдельно дневную (дёшево: SQLite-кэш + runEngineCached-грейд)
              let d1 = confirmed
              if (interval !== '1D') {
                const d1set = await getCandles(id, '1D', 40)
                d1 = d1set.source.includes('synthetic') ? [] : splitConfirmedBars(d1set.bars, '1D').confirmed
              }
              const tail = d1.slice(-20).filter((b) => b.close > 0 && b.volume > 0)
              if (tail.length >= 5) {
                const avg = tail.reduce((acc, b) => acc + b.close * b.volume, 0) / tail.length
                if (avg > 0) {
                  valueRub = avg
                  valueRubEst = true
                }
              }
            } catch {
              // оценка оборота необязательна — строка остаётся с null
            }
          }
          // ---- multi-TF confirmation: senior-timeframe backdrop ----
          // 1D scan → 1h background; 1h/10m scan → 1D background. Price vs the
          // senior TF's volume POC = the directional backdrop a junior signal
          // should agree with (classic top-down reading). Cached senior series
          // keeps this nearly free; a missing senior series stays null (no
          // fabricated claims) instead of guessing.
          let mtf: ScanRow['mtf'] = null
          const seniorIv: MoexInterval = interval === '1D' ? '1h' : '1D'
          try {
            const senSet = await getCandles(id, seniorIv, 1000)
            if (senSet.bars.length >= 30 && !senSet.source.includes('synthetic')) {
              const { confirmed: senConfirmed } = splitConfirmedBars(senSet.bars, seniorIv)
              if (senConfirmed.length >= 30) {
                // memoized senior replay (shared across scans and intervals —
                // the senior series is the same for the whole scan window)
                const sen = runEngineCached({ cacheKey: `scan:s:${seniorIv}:${id}`, bars: senConfirmed, params: scanParams, priceStep: sym.priceStep })
                const senPoc = sen.profile?.pocPrice ?? null
                const senAtr = sen.stats.lastAtr
                if (senPoc != null && senPoc > 0) {
                  mtf = {
                    iv: seniorIv,
                    above: refPrice >= senPoc,
                    distAtr: senAtr > 0 ? (refPrice - senPoc) / senAtr : null,
                    lastEvent: sen.events.length > 0 ? sen.events[sen.events.length - 1].type : null,
                  }
                }
              }
            }
          } catch {
            mtf = null
          }
          // ---- ширина рынка: close vs SMA20/SMA50 на ДНЕВНЫХ подтверждённых ----
          // 1D-скан уже имеет дневную серию (confirmed); для 1h/10m берём дневную
          // выборку (дёшево: SQLite-кэш + splitConfirmedBars, движок не
          // запускается). Полное окно: у бумаги с <20/<50 дневными барами частичное
          // среднее не выдаётся за «выше/ниже» — честный знаменатель.
          // Партия M добавляет на ту же дневную серию ER(20) и ходы r20/mom121:
          // 300 баров хватает и для полного окна SMA50, и для момента 12-1
          // (253 закрытия) — один fetch вместо двух.
          let er20: number | null = null
          let mom121: number | null = null
          let r20: number | null = null
          // партии Y2/Y3: Ulcer Index окна 63 и «₽ оборота на 1% хода»;
          // короткая/тихая история — честный null (аннотируются в push ниже)
          let ulcerRow: UlcerOut | null = null
          let liqMoveRow: { rubPerPct: number; n: number } | null = null
          try {
            let d1bars: Bar[] | null = null
            if (interval === '1D') {
              d1bars = confirmed
            } else {
              const d1set = await getCandles(id, '1D', 300)
              if (!d1set.source.includes('synthetic')) {
                d1bars = splitConfirmedBars(d1set.bars, '1D').confirmed
              }
            }
            if (d1bars) {
              const d1closes = d1bars.map((b) => b.close)
              const nd = d1closes.length
              // партии Y2/Y3: полный окно 63 баров для UI (короткая история —
              // null, частичное окно не выдаётся за риск-метрику); ликвидность
              // хода сама отвечает null при <5 «говорящих» дней
              if (nd >= 63) ulcerRow = ulcerState(d1bars)
              liqMoveRow = liquidityPerPctMove(d1bars)
              const a20 = smaAbove(d1closes, 20)
              const a50 = smaAbove(d1closes, 50)
              if (a20 !== null) {
                brEval20++
                if (a20) brAbove20++
              }
              if (a50 !== null) {
                brEval50++
                if (a50) brAbove50++
              }
              // партия M1: качество тренда по Кауфману — ER(20) на дневных
              // подтверждённых закрытиях (полное окно 21 закрытия + запас истории)
              if (nd >= 30) {
                const from = nd - 20
                const net = d1closes[nd - 1] - d1closes[from]
                let path = 0
                for (let i = from + 1; i < nd; i++) path += Math.abs(d1closes[i] - d1closes[i - 1])
                er20 = path > 0 ? Math.abs(net) / path : null
              }
              // партия M2: r20 — полный 20-барный ход; mom121 — моментум 12-1
              // (252-го назад по 21-й назад, последний месяц исключён):
              // неполное окно остаётся null — не выдаём частичное за моментум
              if (nd >= 21 && d1closes[nd - 1] > 0 && d1closes[nd - 21] > 0) {
                r20 = (d1closes[nd - 1] / d1closes[nd - 21] - 1) * 100
                rets20.push({ id, r: r20 })
              }
              if (nd >= 253 && d1closes[nd - 1 - 21] > 0 && d1closes[nd - 1 - 252] > 0) {
                mom121 = (d1closes[nd - 1 - 21] / d1closes[nd - 1 - 252] - 1) * 100
              }
              // партия Q1: окно доходностей для корреляций (полные 60 значений —
              // принцип полного окна; доходность = close[i]/close[i−1] − 1,
              // ключ — время бара i). Константные серии движок отсечёт в corrOfReturns
              if (nd >= CORR_WINDOW + 1) {
                const m = new Map<number, number>()
                for (let i = nd - CORR_WINDOW; i < nd; i++) {
                  const pc = d1closes[i - 1]
                  if (pc > 0) m.set(d1bars[i].time, d1closes[i] / pc - 1)
                }
                if (m.size >= CORR_WINDOW) corrRets.set(id, m)
              }
              // партия Q2: близость к 52-недельному максимуму — ПОЛНОЕ окно 250
              // хаёв (как w52State, но без событий: ранжирующая метрика композита)
              if (nd >= 250) {
                let hh = -Infinity
                for (let j = nd - 250; j < nd; j++) if (d1bars[j].high > hh) hh = d1bars[j].high
                if (Number.isFinite(hh) && hh > 0) w52nById.set(id, (d1closes[nd - 1] / hh) * 100)
              }
              // партия V1: широта паники — перцентили WVF последних 20 дневных
              // баров этой бумаги (та же математика, что карточка «Паника
              // продаж»; бумага с < 30 значений WVF честно даёт null на день)
              {
                const prTail = vixPctRankTail(d1closes, PANIC_SERIES_DAYS)
                const startIdx = d1closes.length - prTail.length
                for (let k = 0; k < prTail.length; k++) {
                  const pr = prTail[k]
                  if (pr === null) continue
                  const t = d1bars[startIdx + k].time
                  const arr = panicByDay.get(t) ?? []
                  arr.push(pr >= PANIC_THR_PCTILE ? 1 : 0)
                  panicByDay.set(t, arr)
                }
              }
              // партия O1: дневная серия «выше SMA50» этой бумаги — полное окно
              // на каждый день истории (бумага с короткой историей участвует
              // только с дня, когда окно собралось — честный знаменатель)
              if (nd >= 50) {
                const fromD = Math.max(49, nd - BREADTH_HISTORY_DAYS)
                let winSum = 0
                for (let j = fromD - 49; j <= fromD - 1; j++) winSum += d1closes[j]
                for (let i = fromD; i < nd; i++) {
                  winSum += d1closes[i]
                  dayAbove.push({ t: d1bars[i].time, above: d1closes[i] > winSum / 50 })
                  winSum -= d1closes[i - 49]
                }
              }
            }
          } catch {
            // ширина рынка/ER/RS аддитивны — нечитаемая дневная серия просто исключает бумагу
          }
          rows.push({
            symbolId: id,
            ticker: sym.ticker,
            name: sym.name,
            universe: sym.universe,
            currency: sym.currency,
            source: set.source,
            lastClose: refPrice,
            chgPct,
            atrPct: last.close > 0 ? (atr / last.close) * 100 : 0,
            pocPrice: eng.profile?.pocPrice ?? null,
            valueRub,
            valueRubEst,
            nearestSup: sup,
            nearestRes: res,
            activeSup: eng.stats.activeSup,
            activeRes: eng.stats.activeRes,
            lastEvent: lastEv ? { type: lastEv.type, time: lastEv.time, detail: lastEv.detail } : null,
            mtf,
            formingMega: eng.formingMega
              ? { side: eng.formingMega.side, ratio: eng.formingMega.ratio, thr: eng.formingMega.thr }
              : null,
            // annotated AFTER the worker pool below (ensureStrategyModel); null
            // here = the model has not scored this symbol yet (or failed) —
            // the row stays fully valid without the ML column
            probWin: null,
            probAgree: null,
            // партия M: er20/rs20 заполняются здесь, rs20 аннотируется медианой
            // после пула (нужны ходы ВСЕХ бумаг); mom121 — абсолютный, считан выше
            er20,
            rs20: null,
            mom121,
            // партии Q1/Q2: corr/compo аннотируются после пула (нужна вся
            // кросс-секция: корреляции — все бумаги, композит — перцентили)
            corr: null,
            compo: null,
            // партия X2: бета против IMOEX аннотируется после пула (нужна
            // дневная серия индекса — fetchFinamIndexCloses с кешем 10 мин)
            beta: null,
            // партии Y2/Y3: Ulcer Index дневной серии и «₽ оборота на 1% хода»
            ulcer: ulcerRow,
            liqMove: liqMoveRow,
          })
        } catch (err) {
          // skip failed symbol but LOG it — a scan that silently drops half the
          // watchlist is indistinguishable from a healthy one (offline-sandbox UX)
          failed++
          console.error(
            `[scan] ${id} failed:`,
            err instanceof Error ? err.message : err,
          )
        }
      }
    })
    await Promise.all(workers)
    if (failed > 0) {
      console.warn(`[scan] done: rows=${rows.length} failed=${failed} noData=${skippedNoData} synthetic=${skippedSynthetic}`)
    }

    // ---- P(win) annotation (улучшение цикла саморазвития) ----
    // Стратегическая ML-модель (lib/ml/strategy.ts) оценивает ПОСЛЕДНИЙ
    // подтверждённый MEGA_UP тикера: вероятность роста через 5 дневных баров.
    // Стоимость почти нулевая: модель кэшируется на 120с (single-flight),
    // прогоны движка мемоизированы общим runEngineCached. Отказоустойчиво:
    // упавшая модель оставляет probWin=null — сканер остаётся уровневым
    // инструментом, ML-колонка аддитивна и никогда не ломает скан.
    let perSymbolProb: Map<string, number | null> | null = null
    let perSymbolAgree: Map<string, boolean | null> | null = null
    try {
      const run = await ensureStrategyModel()
      perSymbolProb = run.perSymbolProb
      perSymbolAgree = run.perSymbolAgree // партия C1: согласие логистики и kNN
    } catch {
      perSymbolProb = null // модель недоступна — честные null вместо падения скана
    }
    for (const r of rows) {
      r.probWin = perSymbolProb?.get(r.symbolId) ?? null
      r.probAgree = perSymbolAgree?.get(r.symbolId) ?? null
    }

    // ---- партия M2: относительная сила против вселенной ----
    // RS20 = 20-дневный ход бумаги − МЕДИАНА 20-дневных ходов всех оценённых
    // бумаг скана (п.п.). Медиана — не среднее: устойчива к выбросам (один
    // онклимит-гэп не сдвинет базу). Строки без полного окна остаются null.
    const rsMap = new Map<string, number>()
    if (rets20.length > 0) {
      const s = rets20.map((x) => x.r).sort((a, b) => a - b)
      const m = Math.floor(s.length / 2)
      const median20 = s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2
      for (const x of rets20) rsMap.set(x.id, x.r - median20)
    }
    for (const r of rows) {
      r.rs20 = rsMap.get(r.symbolId) ?? null
    }

    // ---- партия V3: дисперсия r20 — квартили кросс-секции ----
    // Считается из ТЕХ ЖЕ rets20, что rs20 (нулевая добавочная стоимость);
    // IQR вместо std — гэп единичной бумаги не растягивает меру. Независимо
    // от корреляционной матрицы: если пары не сошлись (короткие пересечения),
    // дисперсия всё равно честная метрика сечения.
    let dispersion: ScanCorrSummary['dispersion'] = null
    if (rets20.length >= 8) {
      const s = rets20.map((x) => x.r).sort((a, b) => a - b)
      const qAt = (p: number) => s[Math.round(p * (s.length - 1))]
      dispersion = { p25: qAt(0.25), median: qAt(0.5), p75: qAt(0.75) }
    }

    // ---- партия Q1: корреляции и концентрация (rиск-метрика, не сигнал) ----
    // Pearson дневных доходностей по ОБЩИМ торговым дням (corrOfReturns);
    // avg — среднее парных корреляций бумаги (≥ 3 валидных пар — иначе null:
    // среднее одной-двух пар это ещё не «концентрация»), top — три самых
    // синхронных соседа. Сводка вселенной — средняя по парам + счётчик «пар
    // ≥0.7» (покупка кластера ходящих-вместе бумаг не диверсифицирует риск).
    const CORR_TOP = 3
    let corrSummary: ScanCorrSummary | null = null
    {
      const ids = [...corrRets.keys()]
      const byId = new Map<string, { ticker: string; row: ScanRow }>()
      for (const r of rows) byId.set(r.symbolId, { ticker: r.ticker, row: r })
      // пары верхнего треугольника — каждая пара один раз
      let pairSum = 0
      let pairN = 0
      let pairHigh = 0
      for (let a = 0; a < ids.length; a++) {
        const idA = ids[a]
        const ma = corrRets.get(idA)!
        const peers: { ticker: string; corr: number }[] = []
        for (let b = 0; b < ids.length; b++) {
          if (b === a) continue
          const idB = ids[b]
          const r = corrOfReturns(ma, corrRets.get(idB)!, CORR_MIN_COMMON)
          if (r === null) continue
          if (b > a) {
            pairSum += r
            pairN += 1
            if (r >= CORR_HIGH) pairHigh += 1
          }
          peers.push({ ticker: byId.get(idB)?.ticker ?? idB, corr: r })
        }
        const row = byId.get(idA)?.row
        if (row) {
          peers.sort((x, y) => y.corr - x.corr)
          row.corr = {
            avg: peers.length >= CORR_MIN_PEERS ? peers.reduce((s, p) => s + p.corr, 0) / peers.length : null,
            top: peers.slice(0, CORR_TOP),
          }
        }
      }
      if (ids.length >= 2 && (pairN > 0 || dispersion != null)) {
        corrSummary = {
          evaluated: ids.length,
          pairsTotal: pairN,
          pairsHigh: pairN > 0 ? pairHigh : null,
          avgPair: pairN > 0 ? pairSum / pairN : null,
          windowBars: CORR_WINDOW,
          dispersion,
        }
      }
    }

    // ---- партия V1: агрегация широты паники ----
    let panic: ScanPanic | null = null
    {
      const agg = new Map<number, { spikes: number; total: number }>()
      for (const [t, arr] of panicByDay) {
        agg.set(t, { spikes: arr.reduce((s, v) => s + v, 0), total: arr.length })
      }
      const times = [...agg.keys()].sort((x, y) => x - y)
      const series = times
        .map((t) => {
          const a = agg.get(t)!
          return a.total >= 5 ? { t, pct: (a.spikes / a.total) * 100, spikes: a.spikes, total: a.total } : null
        })
        .filter((v): v is { t: number; pct: number; spikes: number; total: number } => v !== null)
      const tail = series.slice(-PANIC_SERIES_DAYS)
      const last = tail.length > 0 ? tail[tail.length - 1] : null
      // пик — только по показанной серии из 20 дней (урок партии M: счётчики
      // таких метрик обязаны совпадать с заявленным окном)
      let peakIdx = -1
      let peakPctVal = -1
      tail.forEach((p, i) => {
        if (p.pct > peakPctVal) {
          peakPctVal = p.pct
          peakIdx = i
        }
      })
      if (last) {
        panic = {
          evaluated: last.total,
          spikeNow: last.spikes,
          pctNow: last.pct,
          peakPct: peakIdx >= 0 ? peakPctVal : null,
          peakBarsAgo: peakIdx >= 0 ? tail.length - 1 - peakIdx : null,
          series: tail,
          windowBars: 252,
          thrPctile: PANIC_THR_PCTILE,
        }
      }
    }

    // ---- партия V2: рыночный SMT — IMOEX vs широта ----
    // Считается ПОСЛЕ агрегации breadth (ниже, у ScanBreadth): использует brPoints.

    // ---- партия Q2: композитный ранг (отложенный кандидат раздела 4) ----
    // Средний перцентиль 4 метрик (rs20/er20/mom121/w52N) в кросс-секции;
    // midrank для связок, null — метрик меньше двух. Формула честно в тултипе.
    {
      const scores = rows.map((r) => [r.rs20, r.er20, r.mom121, w52nById.get(r.symbolId) ?? null])
      const compo = compositeRank(scores)
      rows.forEach((r, i) => {
        r.compo = compo[i]
      })
    }

    // ---- партия X2 (tv-research 2026-12-15): бета против IMOEX ----
    // cov(r_s, r_m) ÷ var(r_m) по ОБЩИМ торговым дням (то же окно 60
    // дневных доходностей и порог ≥ 50 общих дней, что у корреляций Q1).
    // Серия индекса — fetchFinamIndexCloses (кеш 10 мин: тот же вызов потом
    // переиспользует SMT-блок ниже, квоту Финама это не умножает). Индекс
    // недоступен (Финам упал/брейкер/429) → beta=null у всех строк честно —
    // риск-метрика остаётся прочерком, скан не роняется.
    {
      try {
        const todayMskMs = Math.floor((Date.now() + 3 * 3600_000) / 86_400_000) * 86_400_000 - 3 * 3600_000
        const idxCloses = await fetchFinamIndexCloses(110)
        const doneIdx = idxCloses.filter((p) => p.t < todayMskMs)
        // дневные доходности индекса, ключ = время дневного бара (конвенция corrRets)
        const idxRets = new Map<number, number>()
        for (let i = 1; i < doneIdx.length; i++) {
          const pc = doneIdx[i - 1].close
          if (pc > 0) idxRets.set(doneIdx[i].t, doneIdx[i].close / pc - 1)
        }
        for (const r of rows) {
          const m = corrRets.get(r.symbolId)
          r.beta = m ? betaOfReturns(m, idxRets, CORR_MIN_COMMON) : null
        }
      } catch {
        for (const r of rows) r.beta = null
      }
    }

    rows.sort((a, b) => a.ticker.localeCompare(b.ticker))
    // ---- партия O1: агрегация дневной серии breadth → EMA10 → Zweig Thrust ----
    // День участвует в серии, если в нём есть ≥ 5 бумаг с полным окном SMA50
    // (дни с вырожденным знаменателем не рисуют долю)
    let thrustOut: ReturnType<typeof breadthThrust> | null = null
    let breadthHistoryDays: number | null = null
    {
      const agg = new Map<number, { above: number; total: number }>()
      for (const d of dayAbove) {
        const a = agg.get(d.t) ?? { above: 0, total: 0 }
        a.total++
        if (d.above) a.above++
        agg.set(d.t, a)
      }
      const times = [...agg.keys()].sort((x, y) => x - y)
      const series = times
        .map((t) => {
          const a = agg.get(t)!
          return a.total >= 5 ? (a.above / a.total) * 100 : null
        })
        .filter((v): v is number => v !== null)
      // партия V2: точки широты с ключом торговой даты — для рыночного SMT
      brPoints = times
        .filter((t) => agg.get(t)!.total >= 5)
        .map((t) => ({ t, v: (agg.get(t)!.above / agg.get(t)!.total) * 100 }))
      if (series.length > 0) {
        breadthHistoryDays = series.length
        thrustOut = breadthThrust(series)
      }
    }
    // ---- ширина рынка вселенной (ScanBreadth) ----
    const breadth: ScanBreadth | null =
      brEval20 > 0 || brEval50 > 0
        ? {
            evaluated20: brEval20,
            evaluated50: brEval50,
            above20: brAbove20,
            above50: brAbove50,
            pct20: brEval20 > 0 ? (brAbove20 / brEval20) * 100 : null,
            pct50: brEval50 > 0 ? (brAbove50 / brEval50) * 100 : null,
            ema10Pct: thrustOut?.ema ?? null,
            thrust: thrustOut ? { active: thrustOut.active, barsAgo: thrustOut.barsAgo } : null,
            historyDays: breadthHistoryDays,
          }
        : null
    // failed доезжает до UI: скан с упавшими провайдерами больше не выглядит
    // как здоровый пустой (аудит 2-d #1)

    // ---- партия V2: рыночный SMT — IMOEX vs широта ----
    // Серии ТОЛЬКО по завершённым дням: у breadth последний день всегда
    // подтверждённый (формирующийся бар отсечён splitConfirmedBars), у индекса
    // формирующийся сегодн. бар отрезаем по сегодняшней MSK-дате (конвенция
    // Bar.time — мс). Индекс недоступен (Финам упал/брейкер) → smt честно null,
    // полоса ширины живёт без него.
    let smt: ScanSmt | null = null
    try {
      const todayMskMs = Math.floor((Date.now() + 3 * 3600_000) / 86_400_000) * 86_400_000 - 3 * 3600_000
      const idxCloses = await fetchFinamIndexCloses(110)
      const idxPts: MarketSmtPoint[] = idxCloses.filter((p) => p.t < todayMskMs).map((p) => ({ t: p.t, v: p.close }))
      if (idxPts.length >= SMT_LOOKBACK + 1 && brPoints.length >= SMT_LOOKBACK + 1) {
        const s = marketSmt(idxPts, brPoints, SMT_LOOKBACK)
        if (s) smt = { ...s, source: 'finam' }
      }
    } catch {
      smt = null
    }

    return { rows, breadth, skipped: { noData: skippedNoData, synthetic: skippedSynthetic, failed }, corr: corrSummary, panic, smt }
}
