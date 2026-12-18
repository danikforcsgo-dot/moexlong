import { NextRequest, NextResponse } from 'next/server'
import { getCandles, selectSpreadPartner, splitConfirmedBars } from '@/lib/data'
import { runEngineCached } from '@/lib/engine-memo'
import { sanitizeParams, hashParams } from '@/lib/params'
import { findSymbol, defaultIntervalFor } from '@/lib/universes'
import { isMoexInterval } from '@/lib/market'
import { loadSettings } from '@/lib/server/settings'
import { mutatingGuardWithLimit, readJsonBody } from '@/lib/server/api-guard'
import { db } from '@/lib/db'
import { buildFlowContext, flowEvents } from '@/lib/flow-structure'
import { getDividends } from '@/lib/dividends'
import { fetchTinkoffEarnings } from '@/lib/tinkoff'
import { AnalysisResult, Bar, HtfContext, DivCutoff } from '@/lib/types'

export const dynamic = 'force-dynamic'

/** EngineEvent rows kept per symbol+interval — the persistent event history
 *  the chart draws (accumulated across runs; see the persist block below). */
const EVENT_HISTORY_CAP = 500

/** Multi-timeframe confirmation: for intraday intervals the same symbol is
 *  re-run on daily bars with the same engine params, so the UI can show the
 *  daily trend/POC/key levels next to the intraday picture. A daily feed
 *  failure must never break the intraday analysis — returns null instead. */
async function buildHtf(symbolId: string, params: ReturnType<typeof sanitizeParams>, priceStep: number): Promise<HtfContext | null> {
  try {
    const setRaw = await getCandles(symbolId, '1D', 400)
    // the daily context must stay REAL too — a synthetic daily feed must not
    // leak fabricated trend/POC/levels into an intraday panel (audit, data §2.9)
    if (setRaw.source.includes('synthetic')) return null
    // Pine barstate.isconfirmed parity: the daily HTF engine replays CONFIRMED
    // closes only — the forming session day must not move trend/POC/levels
    // (audit, engine §1)
    const { confirmed } = splitConfirmedBars(setRaw.bars, '1D')
    if (confirmed.length < 30) return null
    // memoized: the daily series is unchanged between the intraday 30s polls,
    // so the same HTF replay is computed once per daily bar instead of on
    // every request (engine-memo: the poll used to burn a full 400-bar
    // replay per intraday analysis call)
    const eng = runEngineCached({ cacheKey: `htf:${symbolId}`, bars: confirmed, params, priceStep })
    const closes = confirmed.map((b) => b.close)
    const sma = (len: number): number => {
      const tail = closes.slice(-len)
      return tail.length > 0 ? tail.reduce((s, v) => s + v, 0) / tail.length : 0
    }
    const s20 = sma(20)
    const s50 = sma(50)
    const last = confirmed[confirmed.length - 1]
    const prev = confirmed[confirmed.length - 2] ?? last
    const atr = eng.stats.lastAtr
    let sup: HtfContext['nearestSup'] = null
    let res: HtfContext['nearestRes'] = null
    for (const lv of eng.levels) {
      const dAtr = atr > 0 ? Math.abs(lv.p - last.close) / atr : 0
      if (lv.supp) {
        if (!sup || dAtr < sup.distAtr) sup = { p: lv.p, sc: lv.sc, distAtr: dAtr }
      } else {
        if (!res || dAtr < res.distAtr) res = { p: lv.p, sc: lv.sc, distAtr: dAtr }
      }
    }
    const trend: HtfContext['trend'] =
      last.close > s20 && s20 > s50 ? 'up' : last.close < s20 && s20 < s50 ? 'down' : 'flat'
    return {
      interval: '1D',
      barCount: confirmed.length,
      source: setRaw.source,
      lastClose: last.close,
      chgPct: prev.close > 0 ? ((last.close - prev.close) / prev.close) * 100 : 0,
      atr,
      sma20: s20,
      sma50: s50,
      trend,
      pocPrice: eng.profile?.pocPrice ?? null,
      pocBuyShare: eng.profile?.pocBuyShare ?? null,
      // daily profile anatomy rides along with the same engine run (display-only)
      anatomy: eng.profile?.anatomy ?? null,
      nearestSup: sup,
      nearestRes: res,
      activeSup: eng.stats.activeSup,
      activeRes: eng.stats.activeRes,
    }
  } catch {
    return null
  }
}

export async function POST(req: NextRequest) {
  const guarded = mutatingGuardWithLimit(req, 'analysis', 60)
  if (guarded) return guarded
  const t0 = Date.now()
  try {
    const parsedBody = await readJsonBody(req)
    if (!parsedBody.ok) {
      return NextResponse.json({ error: 'Некорректный JSON: ожидался объект' }, { status: 400 })
    }
    const body = parsedBody.body as {
      symbolId?: string
      interval?: string
      limit?: number
      params?: unknown
      refresh?: boolean
    }
    const symbolId = typeof body.symbolId === 'string' ? body.symbolId : ''
    const sym = findSymbol(symbolId)
    if (!sym) return NextResponse.json({ error: `Unknown symbol ${symbolId}` }, { status: 400 })
    const interval = body.interval ?? defaultIntervalFor(sym.universe)
    // strict whitelist (audit F1): an unsupported interval used to reach
    // fetchProviderCandles and its "Unsupported interval" failure paused BOTH
    // providers process-wide for 5 minutes — one bad request degraded the
    // whole terminal to cached data. Reject it at the door like candles does.
    if (!isMoexInterval(interval)) {
      return NextResponse.json(
        { error: `Unsupported interval "${interval}" (allowed: 1D, 1h, 10m)` },
        { status: 400 },
      )
    }
    // 2000 default = Pine calc_bars_count: the script computes on ~2000 bars;
    // the old 800-bar UI request made old levels diverge from TradingView
    // non-finite limits (NaN from a string body) must not poison Math.max —
    // fall back to the default instead (audit F8)
    const limitRaw = typeof body.limit === 'number' && Number.isFinite(body.limit) ? body.limit : 2000
    // Math.round: дробный limit (500.5 из JSON) раньше доезжал до Prisma skip
    // как float → PrismaClientValidationError → 502 (аудит 2-c #1); GET-роуты
    // уже округляют в parseLimit — POST выравнен с ними
    const limit = Math.round(Math.max(120, Math.min(2000, limitRaw))) // 2000 = Pine replay depth

    const stored = await loadSettings()
    // пустой объект params — это «не задано», а не «сбросить всё в дефолты»
    const hasParams =
      body.params != null &&
      typeof body.params === 'object' &&
      !Array.isArray(body.params) &&
      Object.keys(body.params as object).length > 0
    const params = hasParams ? sanitizeParams(body.params) : stored.engine

    const set = await getCandles(symbolId, interval, limit)
    if (set.bars.length < 30) {
      return NextResponse.json(
        {
          error:
            set.error ??
            `Недостаточно данных для расчёта: получено ${set.bars.length} баров (нужно ≥ 30). Попробуйте другой интервал или повторите позже.`,
        },
        { status: 422 },
      )
    }
    // Synthetic generator = last-resort offline filler. For a TRADING terminal
    // it is worse than an error: the engine would "validate" fictional levels
    // and the route would persist them as EngineEvents shown in the events
    // feed. Refuse instead of drawing levels on made-up data (audit, data §2.9).
    if (set.source.includes('synthetic')) {
      return NextResponse.json(
        { error: 'Нет реальных рыночных данных: провайдеры недоступны и кеш пуст. Анализ по синтетическим свечам отключён.' },
        { status: 503 },
      )
    }
    // Pine barstate.isconfirmed parity: the engine replays CONFIRMED closes
    // only — the still-forming tail bar (partial volume, moving close) is
    // display-only. Without this gate breaks/sweeps/touches/VFL/Climax fired
    // on an unclosed bar and levels could vanish earlier than in TradingView
    // (audit, engine §1).
    const { confirmed, forming } = splitConfirmedBars(set.bars, interval)
    if (confirmed.length < 30) {
      return NextResponse.json(
        {
          error: `Недостаточно подтверждённых (закрытых) баров: ${confirmed.length} из ${set.bars.length} (нужно ≥ 30) — движок считает только по закрытым свечам, как Pine barstate.isconfirmed.`,
        },
        // 422 по той же причине (аудит): валидный запрос, недостаточно данных —
        // не 5xx, чтобы клиент не ретраил как «плохой шлюз»
        { status: 422 },
      )
    }
    const priceStep = sym.priceStep
    const hash = hashParams(params)
    // cache validity key = the last CONFIRMED bar: engine output is a pure
    // function of confirmed bars + params, so it cannot "freeze" stale within
    // a forming bar and re-computes the moment the bar closes
    const lastBarTime = Math.floor(confirmed[confirmed.length - 1].time / 1000)
    // source is part of the cache key: a fallback switch (synthetic → derived
    // 1h→1D → fresh ISS) can keep lastBarTime identical, and the cached body
    // from the previous source must never be served
    const cacheId = `${symbolId}|${interval}|${hash}|${set.source}`

    if (!body.refresh) {
      const cached = await db.analysisCache.findUnique({ where: { id: cacheId } }).catch(() => null)
      if (cached && cached.lastBarTime === lastBarTime) {
        // a corrupted cache blob must self-heal via recompute, not turn into
        // a permanent 502 (audit F12)
        let parsed: AnalysisResult | null = null
        try {
          parsed = JSON.parse(cached.result) as AnalysisResult
        } catch {
          parsed = null
        }
        if (parsed && parsed.meta.engineBarCount === confirmed.length && parsed.flow !== undefined && (parsed.flow === null || (parsed.flow.range !== undefined && parsed.flow.w52 !== undefined && parsed.flow.round !== undefined && parsed.flow.er !== undefined && parsed.flow.vix !== undefined && parsed.flow.pivots !== undefined && parsed.flow.confluence !== undefined && parsed.flow.divGaps !== undefined && parsed.flow.fib !== undefined && parsed.flow.integrity !== undefined && parsed.flow.pead !== undefined && parsed.flow.oni !== undefined && parsed.flow.pairSpread !== undefined && parsed.flow.ulcer !== undefined)) && (parsed.profile == null || parsed.profile.attrReal !== undefined)) {
          // parsed.flow !== undefined: blobs written BEFORE parties E–G carried
          // no flow at all — treat them as stale so the first request after the
          // upgrade recomputes once and refreshes the blob (flow + merged events).
          // party I adds flow.range/flow.gaps, party K adds flow.w52/flow.round,
          // party M adds flow.er/flow.vix, party N adds flow.pivots/flow.confluence/
          // flow.divGaps, party O adds flow.fib, party P adds flow.integrity:
          // blobs written BEFORE each party carry a flow object without those
          // fields — same staleness rule, so the first request after the
          // upgrade recomputes and fills them in.
          // партия X (2026-12-15): flow.pead/flow.oni — блобы без них устарели
          // по той же схеме (проверка parsed.flow.* выше).
          // партия Y (2026-12-16): flow.pairSpread/flow.ulcer — та же миграция:
          // блобы до Y не несут полей, первый запрос пересчитывает и заполняет.
          // партии T-Bank (2026-12-13): profile.attrReal/attrBars/attrWindow —
          // блобы, посчитанные до реального buy/sell разбиения T-Bank, не несут
          // этих полей (profile может быть честным null — он не делает блоб
          // устаревшим); первое же обращение пересчитывает и обновляет блоб.
          // formingMega is LIVE display state: the cached blob holds the value
          // as of the cache write (the partial bar has grown since), so it is
          // always recomputed against the FRESH forming bar — a probe-only
          // engine call, the confirmed replay result stays served from cache
          let formingMega: AnalysisResult['formingMega'] = null
          if (forming && params.clxOn && params.msxOn) {
            // memoized probe: identical until the forming bar grows or the
            // provider cache rotates — the fingerprint pins both
            formingMega = runEngineCached({ cacheKey: `probe:${symbolId}:${interval}`, bars: confirmed, params, priceStep, forming, eventCap: 1 }).formingMega
          }
          // engine output comes from the cache; display fields (incl. the
          // still-forming tail bar kept for the chart) are recomputed against
          // the FRESH series so the response never shows a frozen "today"
          const lastDisp = set.bars[set.bars.length - 1]
          const prevDisp = set.bars[set.bars.length - 2] ?? lastDisp
          // normalize payloads written before brokenLevels existed
          return NextResponse.json({
            ...parsed,
            candles: set.bars,
            meta: {
              ...parsed.meta,
              barCount: set.bars.length,
              firstTime: set.bars[0].time,
              lastTime: lastDisp.time,
              lastClose: lastDisp.close,
              prevClose: prevDisp.close,
              chgPct: prevDisp.close > 0 ? ((lastDisp.close - prevDisp.close) / prevDisp.close) * 100 : 0,
              cached: true,
              computedMs: 0,
            },
            brokenLevels: parsed.brokenLevels ?? [],
            formingMega,
          })
        }
      }
    }

    // `forming` rides along: the engine probes the live Mega condition on the
    // still-forming tail bar (display-only — see formingMega). Memoized: the
    // confirmed replay is a pure function of the fingerprinted inputs, so
    // repeated identical requests (poll, tab switch, scan overlap) reuse the
    // shared result instead of burning another full replay.
    const eng = runEngineCached({ cacheKey: `an:${symbolId}:${interval}`, bars: confirmed, params, priceStep, forming })
    const last = set.bars[set.bars.length - 1]
    const prev = set.bars[set.bars.length - 2] ?? last

    // Партии E–G: контекст потока и структуры (VSA, свинги/BOS/CHoCH,
    // EQH/EQL, дивергенции, naked POC, AVWAP, недельные уровни, MTF-чипы).
    // Всё display-поле поверх подтверждённых баров — движок и его Pine-параметры
    // не трогаются. Отказоустойчиво: сбой flow не роняет анализ.
    let flow: AnalysisResult['flow'] = null
    let fEvents: ReturnType<typeof flowEvents> = []
    if (interval === '1D') {
      try {
        // партия N3: отсечки дивидендов для статистики гэпов. Отказ календаря
        // не роняет flow — статистика честно рисуется прочерком (null).
        let dividendCutoffs: DivCutoff[] = []
        let dividendSource = 'none'
        try {
          const dfd = await getDividends(symbolId)
          dividendCutoffs = dfd.events.map((e) => ({ lastBuyDate: e.lastBuyDate, value: e.value, yieldPct: e.yieldPct }))
          dividendSource = dfd.source
        } catch {
          // нет источника календаря — divGaps будет null (честный прочерк)
        }
        // партия X1: календарь отчётов для PEAD-дрейфа — Т-Банк GetAssetReports
        // (единственный источник, как в /api/earnings). Отказ календаря не роняет
        // flow: pead будет null — карточка честно не рисуется.
        let earningsDates: string[] = []
        let earningsSource = 'none'
        try {
          const isoOf = (offsetDays: number): string => new Date(Date.now() + offsetDays * 86_400_000).toISOString()
          const evs = await fetchTinkoffEarnings(sym.ticker, isoOf(-370), isoOf(370))
          earningsDates = evs.map((e) => e.dateISO)
          earningsSource = 't-bank'
        } catch {
          // Т-Банк недоступен — PEAD-статистика честно прочерк (source 'none')
        }
        // партия Y1: партнёр для парного спреда — топ-коррелированный сосед по
        // дневным закрытиям из SQLite-кэша (отбор без провайдерских вызовов);
        // свежая серия партнёра — один штатный getCandles (SWR-кэш). Отказ
        // отбора не роняет flow: pairSpread будет null — карточка честно
        // не рисуется (прочерк лучше выдуманной пары).
        let partnerBars: Bar[] | undefined
        let partnerSymbolId: string | undefined
        let partnerTicker: string | undefined
        try {
          const cand = await selectSpreadPartner(symbolId, confirmed)
          if (cand) {
            const pset = await getCandles(cand.symbolId, '1D', 110)
            const pc = splitConfirmedBars(pset.bars, '1D').confirmed
            if (pc.length >= 52 && !pset.source.includes('synthetic')) {
              partnerBars = pc
              partnerSymbolId = cand.symbolId
              partnerTicker = cand.ticker
            }
          }
        } catch (e) {
          console.warn('[analysis:partner]', e instanceof Error ? e.message : e)
        }
        const lastMega = [...eng.events].reverse().find((e) => e.type === 'MEGA_UP')
        flow = await buildFlowContext({
          symbolId,
          bars: confirmed,
          params,
          priceStep,
          megaAnchorTime: lastMega ? Math.floor(lastMega.time / 1000) : 0,
          engineLevels: eng.levels.map((l) => ({ p: l.p })),
          dividendCutoffs,
          dividendSource,
          earningsDates,
          earningsSource,
          partnerDailyBars: partnerBars,
          partnerSymbolId,
          partnerTicker,
          fetchCandles: async (sid, tf, lim) => {
            const cs = await getCandles(sid, tf, lim)
            return { bars: cs.bars, source: cs.source }
          },
        })
        fEvents = flowEvents(confirmed)
      } catch (e) {
        console.error('[analysis:flow]', e)
        flow = null
        fEvents = []
      }
    }

    // multi-timeframe: intraday views carry the daily context (1D + intraday)
    const htf = interval === '1D' ? null : await buildHtf(symbolId, params, priceStep)
    const result: AnalysisResult = {
      meta: {
        symbolId,
        universe: sym.universe,
        ticker: sym.ticker,
        name: sym.name,
        currency: sym.currency,
        priceStep,
        source: set.source,
        interval,
        barCount: set.bars.length,
        engineBarCount: confirmed.length,
        lastConfirmedTime: confirmed[confirmed.length - 1].time,
        firstTime: set.bars[0].time,
        lastTime: last.time,
        lastClose: last.close,
        prevClose: prev.close,
        chgPct: prev.close > 0 ? ((last.close - prev.close) / prev.close) * 100 : 0,
        paramsHash: hash,
        computedMs: Date.now() - t0,
        cached: false,
      },
      // display series: confirmed closes + the still-forming tail bar (display
      // only — the engine never saw it)
      candles: forming ? [...confirmed, forming] : confirmed,
      levels: eng.levels,
      profile: eng.profile,
      dots: eng.dots,
      markers: eng.markers,
      // события потока/структуры мержатся в хвост ленты движка (новейшие в конце)
      events: [...eng.events.slice(-120), ...fEvents],
      stats: eng.stats,
      htf,
      brokenLevels: eng.brokenLevels ?? [],
      formingMega: eng.formingMega,
      flow,
    }

    // cache + prune (upsert by the compound unique [symbolId, interval,
    // paramsHash]; the row id carries the data source and is refreshed on
    // update so the id always matches the currently-served source format)
    await db.analysisCache.upsert({
      where: { symbolId_interval_paramsHash: { symbolId, interval, paramsHash: hash } },
      create: { id: cacheId, symbolId, interval, paramsHash: hash, lastBarTime, result: JSON.stringify(result) },
      update: { id: cacheId, lastBarTime, result: JSON.stringify(result) },
    })
    // prune, paramsHash-aware (аудит): прежний единый skip:8 вытеснял РАЗНЫЕ
    // наборы параметров друг другом — переключение между двумя конфигурациями
    // всегда стоило полный пересчёт. Теперь сохраняются новейшие 4 строки
    // ТЕКУЩЕГО набора и новейшие 4 строки остальных (суммарно ≤ 8 — прежняя
    // граница, но A/B-переключение параметров попадает в кэш в обе стороны).
    const [staleSameHash, staleOtherHash] = await Promise.all([
      db.analysisCache.findMany({
        where: { symbolId, interval, paramsHash: hash },
        orderBy: { createdAt: 'desc' },
        skip: 4,
        select: { id: true },
      }),
      db.analysisCache.findMany({
        where: { symbolId, interval, paramsHash: { not: hash } },
        orderBy: { createdAt: 'desc' },
        skip: 4,
        select: { id: true },
      }),
    ])
    const staleCaches = [...staleSameHash, ...staleOtherHash]
    if (staleCaches.length > 0) {
      await db.analysisCache.deleteMany({ where: { id: { in: staleCaches.map((c) => c.id) } } })
    }

    // persist events — ACCUMULATING history, not a replace: the old
    // delete+create wiped events that had already shifted out of the engine's
    // 400-cap replay window (a MEGA_UP seen 3 months ago was destroyed by the
    // next routine run), so the chart's history vanished with every recompute.
    // Rows are upserted under a DETERMINISTIC id (symbol|interval|bar|type|
    // level|side|k) — the engine is deterministic, so re-detection rewrites
    // the same row (idempotent, also immune to the concurrent-POST interleave
    // the old transaction guarded against, audit 2-b/HIGH-3) — and the newest
    // EVENT_HISTORY_CAP rows per symbol+interval are kept.
    const evRows = [...eng.events.slice(-200), ...fEvents]
    if (evRows.length > 0) {
      const seen = new Map<string, number>() // (bar|type|level|side) → occurrence k
      const rows = evRows.map((ev) => {
        const barTime = Math.floor(ev.time / 1000)
        const base = `${barTime}|${ev.type}|${ev.levelPrice}|${ev.side}`
        const k = seen.get(base) ?? 0
        seen.set(base, k + 1)
        return {
          id: `${symbolId}|${interval}|${base}|${k}`,
          symbolId,
          interval,
          barTime,
          type: ev.type,
          side: ev.side,
          price: ev.price,
          levelPrice: ev.levelPrice,
          score: ev.score,
          detail: ev.detail,
        }
      })
      await db.$transaction([
        ...rows.map((r) =>
          db.engineEvent.upsert({
            where: { id: r.id },
            create: r,
            update: { barTime: r.barTime, type: r.type, side: r.side, price: r.price, levelPrice: r.levelPrice, score: r.score, detail: r.detail },
          }),
        ),
      ])
      // prune: keep the newest EVENT_HISTORY_CAP rows per symbol+interval —
      // the accumulation must not grow without bound
      const old = await db.engineEvent.findMany({
        where: { symbolId, interval },
        orderBy: [{ barTime: 'desc' }, { createdAt: 'desc' }],
        skip: EVENT_HISTORY_CAP,
        select: { id: true },
      })
      if (old.length > 0) {
        await db.engineEvent.deleteMany({ where: { id: { in: old.map((r) => r.id) } } })
      }
    }

    return NextResponse.json(result)
  } catch (e) {
    console.error('[analysis]', e)
    return NextResponse.json({ error: 'Внутренняя ошибка сервера' }, { status: 502 })
  }
}
