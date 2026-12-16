// Shared types for the 4C Profile-Guided Pivot Engine (web port of the
// "4C MOEX Stock v6.3.3" Pine Script indicator — the reference version fixed
// by the audit; the old comments claimed v6.3.7 which does not match the
// original source we port from).

export interface Bar {
  time: number // unix ms of bar open
  open: number
  high: number
  low: number
  close: number
  volume: number
  /**
   * REAL exchange buy/sell volume split (акции) — только T-Bank GetCandles
   * (поля volumeBuy/volumeSell в лотах, пересчитаны в акции умножением на лот).
   * Оба поля либо присутствуют вместе (валидная пара), либо отсутствуют —
   * движок берёт их для честного buy/sell разбиения объёмного профиля вместо
   * оценки (Close Location / Candle Direction / Hybrid). Finam bars API
   * разбиение не отдаёт — эти бары идут с оценкой, как раньше.
   */
  volumeBuy?: number
  volumeSell?: number
}

export type ProfileAttr = 'Close Location' | 'Candle Direction' | 'Hybrid'

export interface EngineParams {
  // Large Rolling Profile
  profLb: number // lookback bars (100..1500)
  pRs: number // rows (24..100)
  profW: number // max width in bars (15..110)
  profOff: number // offset bars from last bar (2..50)
  profTrim: number // range trim % (0..10)
  profAttr: ProfileAttr
  // Profile-Guided Pivot Engine
  swL: number // swing length (2..25)
  avgVolLen: number // SMA volume baseline (10..500)
  srchAtr: number // node search radius in ATR (0.2..3)
  nodeMin: number // min node strength vs POC (0..1)
  evidMin: number // min profile evidence (0..1)
  pullMax: number // profile pull toward node (0..1)
  scoreMin: number // min final score (0..100)
  maxLvl: number // max active levels in the shared pool (2..40; Pine default 6)
  mergeAtr: number // duplicate merge distance in ATR (0..1)
  breakAtr: number // invalidation buffer in ATR (0..0.5)
  // Pine parity switches (present in the original v6.3.3, missing from the
  // port — restored by the engine audit):
  zonesOn: boolean // use S/D zone edges for breaks/touches/VFL/duplicates (Pine default true)
  softMerge: boolean // weak re-confirmation adds flow volume to the level (Pine default false)
  biOverlap: boolean // zones overlapping >= 50% count as duplicates (Pine default false)
  crossGuard: boolean // no new level inside an opposite-side zone (Pine default false)
  adapVSc: boolean // adaptive pivot volume scoring scale (Pine default false)
  swpFromZone: boolean // sweep break measured from the zone edge (Pine default false)
  swpCoolHyg: boolean // swept (cooled) levels take a -25 trim priority penalty (Pine default false)
  vflStrict: boolean // VFL counts only closes inside the zone, wick taps ignored (Pine default false)
  // Style/behaviour switches that affect output
  dotHideAfter: number // hide dots older than N bars (0 = never)
  staleOn: boolean // auto-clean untouched levels
  staleBars: number // stale age in bars (50..3000)
  // Touch Statistics
  tSO: boolean // count tests & bounces
  touchBounceMin: number // bounces for "strong line" (2..10)
  touchSepOn: boolean // separate touches by gap bars
  touchSepBars: number // gap bars (1..20)
  retestSp: number // retest mark spacing (0 = off)
  touchTolAtr: number // touch zone buffer in ATR (0.05..0.5)
  rndOn: boolean // round-number tag
  fadeB: number // fade after N quiet bars (0 = off)
  // Sweep Snapback
  swpOn: boolean
  swpAtr: number // sweep break distance in ATR (0.02..1)
  swpWin: number // snapback window bars (2..100)
  // Magnet Targets
  magOn: boolean
  magWinAtr: number // magnet window in ATR (1..30)
  magHor: number // magnet horizon bars (5..500)
  // Volume Climax & Mega Spike
  clxOn: boolean
  clxLen: number // climax SMA length (5..200)
  clxMult: number // climax threshold x avg (1.2..5)
  clxNearOnly: boolean // only near active levels
  clxNearAtr: number // near zone ATR (0.1..2)
  msxOn: boolean // mega spike master
  msxMult: number // mega threshold x avg (1.5..8)
  msxQualOn: boolean // mega quality gate
  msxQualPos: number // close position gate (0.1..0.5)
  msxQualRng: number // min range in ATR (0..3)
  msxQualSpace: number // spacing bars (0..50)
  // Volume-at-Level Footprint
  vflOn: boolean // capture absorption events
  // --- Climax baseline / threshold options present in Pine v6.3.3 but
  // --- previously missing from the port (all default OFF = Pine defaults):
  clxBaseExcl: boolean // baseline window ends at the PREVIOUS bar (Pine clxBaseExcl)
  clxBaseMed: boolean // median baseline instead of SMA; requires clxBaseExcl (Pine clxBaseMed)
  clxSyncAvg: boolean // climax baseline uses the pivot engine's Avg Vol Len SMA (Pine clxSyncAvg)
  volSelfOn: boolean // q85 self-floor of the climax threshold (Pine volSelfOn)
  volWkOn: boolean // weekday adjustment of the q85 floor; requires volSelfOn (Pine volWkOn)
  msxDirSp: boolean // per-direction Mega spacing stamps (Pine msxDirSp)
  // --- PORT EXTENSIONS: detectors that DO NOT exist in Pine v6.3.3 (web-only
  // --- extras). They must default OFF so a default run stays byte-comparable
  // --- with TradingView — enabling them adds FAKE_BRK/SQUEEZE_*/POC_RETURN
  // --- events the original never produces (audit #1).
  // False Breakout: wick pierces an active level but the close stays inside
  fkOn: boolean
  fkAtr: number // min wick penetration beyond the level in ATR (0.05..1)
  fkSpace: number // per-level min spacing between fake-break signals, bars (0..50)
  // Volatility Squeeze: fast ATR compresses vs slow ATR, then expansion bar
  sqzOn: boolean
  sqzLen: number // slow ATR length (20..400)
  sqzRatio: number // fast/slow ATR ratio to arm the squeeze (0.2..0.9)
  sqzPopX: number // bar range in fast ATR multiples that resolves the squeeze (1.1..4)
  // POC Return: price extends away from POC, then comes back (magnet fulfilled)
  pocOn: boolean
  pocAwayAtr: number // min distance from POC to count as "away" in ATR (0.5..6)
  pocTolAtr: number // proximity to POC that counts as a return, ATR (0.05..1)
  pocLook: number // trailing bars scanned for returns (20..500)
  // Profile Anatomy classifier — port of the "VP Anatomies (D/B/P/Double
  // Zone)" reference script. DISPLAY-ONLY: it classifies the shape of the
  // displayed profile and adds the Value Area, but NEVER touches levels,
  // markers, events or POC — unlike fk*/sqz*/poc* extensions it cannot
  // diverge a default run from TradingView, hence default ON.
  anatOn: boolean
  anatVaPct: number // value area coverage, % of profile volume (50..95)
  anatSmoothN: number // smoothing passes over profile rows (0..5)
  anatSecondRatio: number // 2nd peak min height vs POC (0.2..1)
  anatValleyRatio: number // valley bottom max vs 2nd peak (0.1..1)
  anatPosHi: number // P-shape if POC position above this fraction (0.5..0.95)
  anatPosLo: number // B-shape if POC position below this fraction (0.05..0.5)
}

export const DEFAULT_PARAMS: EngineParams = {
  profLb: 250,
  pRs: 72,
  profW: 58,
  profOff: 8,
  profTrim: 0,
  profAttr: 'Close Location',
  swL: 5,
  avgVolLen: 20,
  srchAtr: 1.2,
  nodeMin: 0.08,
  evidMin: 0.22,
  pullMax: 0.85,
  // scoreMin заморожен приказом пользователя (36/250/72 не менять) — дефолт
  // 45 нарушал инвариант и всплывал при сбросе настроек (аудит 2-b #1)
  scoreMin: 36,
  maxLvl: 6, // Pine input.int(6,"Max Levels") — was 12 in the port (audit 3.8)
  mergeAtr: 0.16,
  breakAtr: 0.15,
  zonesOn: true, // Pine zonesOn default true
  softMerge: false, // Pine softMerge default false
  biOverlap: false, // Pine biOverlap default false
  crossGuard: false, // Pine crossGuard default false
  adapVSc: false, // Pine adapVSc default false
  swpFromZone: false, // Pine swpFromZone default false
  swpCoolHyg: false, // Pine swpCoolHyg default false
  vflStrict: false, // Pine vflStrict default false
  dotHideAfter: 150,
  staleOn: true,
  staleBars: 120,
  tSO: true,
  touchBounceMin: 3,
  touchSepOn: true,
  touchSepBars: 3,
  retestSp: 10,
  touchTolAtr: 0.15,
  rndOn: true,
  fadeB: 0,
  swpOn: true,
  swpAtr: 0.1,
  swpWin: 10,
  magOn: true,
  magWinAtr: 8,
  magHor: 50,
  clxOn: true,
  clxLen: 20,
  clxMult: 1.8,
  clxNearOnly: false,
  clxNearAtr: 0.5,
  msxOn: true,
  msxMult: 2.75,
  msxQualOn: true,
  msxQualPos: 0.45,
  msxQualRng: 1.0,
  msxQualSpace: 5,
  vflOn: true,
  // Pine climax/MSX inputs restored by the audit (all default OFF like Pine)
  clxBaseExcl: false,
  clxBaseMed: false,
  clxSyncAvg: false,
  volSelfOn: false,
  volWkOn: false,
  msxDirSp: false,
  // Port extensions NOT present in Pine v6.3.3 — default OFF so a default
  // run reproduces Pine exactly (audit #1)
  fkOn: false,
  fkAtr: 0.3,
  fkSpace: 5,
  sqzOn: false,
  sqzLen: 100,
  sqzRatio: 0.55,
  sqzPopX: 1.5,
  pocOn: false,
  pocAwayAtr: 2,
  pocTolAtr: 0.35,
  pocLook: 120,
  // Profile Anatomy defaults = the reference script's own inputs
  anatOn: true,
  anatVaPct: 70,
  anatSmoothN: 2,
  anatSecondRatio: 0.6,
  anatValleyRatio: 0.7,
  anatPosHi: 0.66,
  anatPosLo: 0.34,
}

export type LevelTier = 'Elite' | 'Strong' | 'Solid' | 'Weak'

export interface LvlOut {
  uid: number
  p: number // final level price
  sc: number // final score 0..100
  raw: number // raw pivot price
  node: number // profile node price
  evid: number // profile evidence 0..1
  nStr: number // node strength vs POC 0..1
  pk: number // node peakedness 0..1
  dir: number // buy/sell pressure at node (side-adjusted) 0..1
  supp: boolean
  born: number // bar index of last (re)confirmation swing bar
  bornTime: number
  firstBorn: number // bar index of original birth
  tests: number
  bounces: number
  deepT: number
  buyV: number // swing flow buy volume (birth + merges)
  sellV: number
  tBuyV: number // touch flow buy volume
  tSellV: number
  stacks: number // strong re-confirmations
  weakStacks: number
  rnd: boolean // round-number level
  sweptB: number // sweep bar index or 0
  sweptTime: number | null
  zoneTop: number
  zoneBot: number
  lastTouchBar: number
  outRun: number
  tier: LevelTier
  strong: boolean // bounces >= touchBounceMin
  near: boolean // within 1 ATR of last close
  faded: boolean // quiet level: age from max(bornBar,lastTouchBar) > fadeB (display dimming)
}

/** A recently broken S/R level kept for DISPLAY ONLY: the engine removes a
 *  broken level from the active pool (Pine parity), but the level silently
 *  vanishing from the chart confused users ("пропали уровни поддержки").
 *  Ghost levels are drawn dashed/faded and listed in a "Недавно пробитые"
 *  section — they are never fed back into engine logic. */
export interface BrokenLvlOut {
  p: number // final level price at break time
  supp: boolean
  sc: number // score at break time
  tier: LevelTier
  zoneTop: number
  zoneBot: number
  born: number // bar index of last re-confirmation swing
  bornTime: number
  firstBorn: number // bar index of original birth — ghosts render from here
  brokenBar: number // bar whose close confirmed the break
  brokenTime: number
  breakClose: number // close that confirmed the break
  tests: number
  bounces: number
}

export type AnatomyKind = 'D' | 'B' | 'P' | 'DZ'

/** Result of the Profile Anatomy classifier (port of the "VP Anatomies"
 *  reference): shape of the displayed volume profile + Value Area stats.
 *  Pure display data — engine levels/events/POC never depend on it.
 *  Optional: absent in cached payloads written before the field existed. */
export interface ProfileAnatomyOut {
  kind: AnatomyKind
  /** POC row position from the bottom of the profile range, % of rows */
  pocPosPct: number
  /** Value Area width as % of the profile price range */
  vaWidthPct: number
  vaHigh: number // VAH price (top edge of the value area)
  vaLow: number // VAL price (bottom edge)
  /** row index range of the value area, inclusive */
  vaRowTop: number
  vaRowBot: number
  /** 2nd peak: row position from the bottom, % of rows (null = none found) */
  secondPeakPct: number | null
  /** 2nd peak height vs the POC row, 0..1 (null = none found) */
  secondPeakRatio: number | null
  /** the valley test passed → bimodal "Double Zone" profile */
  bimodal: boolean
  /** price direction over the profile window (close vs oldest window close) */
  up: boolean
  strength: 'NORMAL' | 'STRONG' | 'WEAK'
  phase: string // Russian market-phase caption for the UI
}

export interface ProfileOut {
  bot: number
  step: number
  rows: number
  total: number[]
  buy: number[]
  sell: number[]
  pocIdx: number
  pocPrice: number
  pocBuyShare: number
  anatomy?: ProfileAnatomyOut | null
  /**
   * Реальное buy/sell разбиение окна (T-Bank volumeBuy/volumeSell, акции):
   * attrReal = все бары окна дали биржевое разбиение; attrBars/attrWindow —
   * сколько баров из окна реальное (для смешанных серий Finam/T-Bank).
   * Поле отсутствует в старых кешах AnalysisCache — UI деградирует к подписи
   * «оценка».
   */
  attrReal?: boolean
  attrBars?: number
  attrWindow?: number
}

export type MarkerType = 'climax' | 'mega_up' | 'mega_down' | 'retest' | 'vfl'

export interface MarkerOut {
  bar: number // bar index
  time: number
  type: MarkerType
  price: number // anchor price (low/close etc.)
  detail?: string
  closeIn?: boolean // VFL: close inside touch buffer
}

export interface DotOut {
  bar: number
  time: number
  p: number
  supp: boolean
  sc: number
  ring: boolean
  evid: number
}

export type EventType =
  | 'BREAK_SUP'
  | 'BREAK_RES'
  | 'SWEEP'
  | 'SNAPBACK_WIN'
  | 'CLIMAX'
  | 'MEGA_UP'
  | 'MEGA_DOWN'
  | 'MAGNET_HIT_UP'
  | 'MAGNET_HIT_DN'
  | 'VFL_ABS'
  | 'PURGE'
  | 'REVIVE'
  | 'FAKE_BRK'
  | 'SQUEEZE_ON'
  | 'SQUEEZE_POP'
  | 'POC_RETURN'
  // партии E–G (lib/flow-structure.ts): язык потока и структура рынка —
  // события считаются по подтверждённым барам ПОДЕРЖКУ движка, персистятся
  // тем же upsert-механизмом EngineEvent
  | 'VSA' // VSA-тип бара (Demand/No Demand/Stopping Volume/…)
  | 'BOS' // Break of Structure — пробой свинга по тренду
  | 'CHOCH' // Change of Character — первый пробой против тренда
  | 'LIQ_POOL' // EQH/EQL — пул равных хаёв/лоёв (покой ликвидности)
  | 'DIV_BULL' // бычья пивот-дивергенция цена vs дельта-прокси
  | 'DIV_BEAR' // медвежья пивот-дивергенция цена vs дельта-прокси
  // партия I (tv-research 2026-12-09): сжатие волатильности и разрывы
  | 'NR7' // NR7: диапазон бара — самый узкий из последних 7 (сжатие)
  | 'INSIDE_BAR' // внутренний бар: хай/лоу целиком внутри предыдущего
  | 'GAP_UP' // гэп вверх на открытии (≥ порога)
  | 'GAP_DOWN' // гэп вниз на открытии (≥ порога)
  // партия K (tv-research 2026-12-10): якорение к экстремумам года
  | 'W52_HIGH' // новый 52-недельный максимум (полное окно 250 баров)
  | 'W52_LOW' // новый 52-недельный минимум
  // партия M (tv-research 2026-12-11): синтетический «VIX» Уильямса на дневных
  // барах — экстремальный отскок вниз от 22-барного максимума (перцентиль ≥90
  // в окне 252) — паническое сбрасывание, потенциальная зона накопления
  | 'VIXFIX'

export interface EventOut {
  bar: number
  time: number
  type: EventType
  side: number // 1 support, -1 resistance, 0 n/a
  price: number
  levelPrice: number
  score: number
  detail: string
}

export interface EngineStats {
  activeSup: number
  activeRes: number
  sweepsTotal: number
  snapbackWins: number
  climaxes: number
  megaUp: number
  megaDown: number
  purges: number
  revives: number
  vflAbs: number
  fakeBreaks: number
  squeezes: number
  pocReturns: number
  magnetUp: number | null // armed magnet target above (price)
  magnetDn: number | null
  vScScale: number
  lastAtr: number
}

export interface SymbolInfo {
  symbolId: string
  universe: 'moex'
  ticker: string
  name: string
  currency: string
  priceStep: number
  source: 'moex' | 'synthetic'
}

/** Higher-timeframe context attached to intraday analyses (1D computed from the
 *  same symbol; the chart/panel use it to align intraday trades with the daily
 *  picture — multi-timeframe confirmation 1D + 1h). */
export interface HtfContext {
  interval: '1D'
  barCount: number
  source: string
  lastClose: number
  chgPct: number
  atr: number
  sma20: number
  sma50: number
  trend: 'up' | 'down' | 'flat'
  pocPrice: number | null
  pocBuyShare: number | null
  /** daily profile anatomy (same classifier as the main panel) — optional
   *  for backward compatibility with cached payloads */
  anatomy?: ProfileAnatomyOut | null
  nearestSup: { p: number; sc: number; distAtr: number } | null
  nearestRes: { p: number; sc: number; distAtr: number } | null
  activeSup: number
  activeRes: number
}

export interface AnalysisMeta {
  symbolId: string
  universe: string
  ticker: string
  name: string
  currency: string
  priceStep: number
  source: string
  interval: string
  barCount: number // display candles (incl. the still-forming tail bar, if any)
  /** Engine replay depth = CONFIRMED closes only (Pine barstate.isconfirmed
   *  parity); absent in payloads written before the audit fix. */
  engineBarCount?: number
  /** ms — time of the last CONFIRMED bar the engine replayed; the UI poll
   *  compares it to pick up a freshly closed bar. Optional for the same
   *  backward-compatibility reason as engineBarCount. */
  lastConfirmedTime?: number
  firstTime: number
  lastTime: number
  lastClose: number
  prevClose: number
  chgPct: number
  paramsHash: string
  computedMs: number
  cached: boolean
}

/** Provisional Mega Spike on the STILL-FORMING bar ("in the moment"
 *  detection): the exact confirmed gate chain re-evaluated live on the tail
 *  candle with Pine realtime semantics (SMA/ATR include the partial bar; the
 *  q85 floor and spacing stamps stay as of the last CONFIRMED close).
 *  Display-only: the triangle can VANISH if the close degrades before the
 *  bell — the confirmed MEGA_UP marker replaces it after the bar closes. */
export interface FormingMegaOut {
  side: 'up' | 'down'
  ratio: number // live volume multiple vs the baseline (partial bar included)
  thr: number // msxMult threshold the final close must hold to confirm
  barTime: number // open time of the forming bar (ms)
  price: number // anchor price: low for up / high for down
  detail: string
}

export interface AnalysisResult {
  meta: AnalysisMeta
  candles: Bar[]
  levels: LvlOut[]
  profile: ProfileOut | null
  dots: DotOut[]
  markers: MarkerOut[]
  events: EventOut[]
  stats: EngineStats
  htf?: HtfContext | null // daily context for intraday intervals (null on 1D)
  brokenLevels?: BrokenLvlOut[] // display-only ghost history (may be absent in cached payloads written before the field existed)
  formingMega?: FormingMegaOut | null // live forming-bar Mega probe (always recomputed on serve — cached blobs may hold a stale value)
  flow?: FlowContext | null // партии E–G: поток/структура/якоря (absent in cached payloads written before the field existed)
}

/** Партии E–G (lib/flow-structure.ts): контекст потока и структуры по
 *  подтверждённым барам. Всё display-поле, никаких Pine-параметров движка;
 *  null-подполя — не хватает данных, UI рисует прочерк. */
export interface FlowContext {
  structure: {
    trend: 'up' | 'down' | 'flat'
    lastEvent: { type: 'BOS' | 'CHOCH'; side: 1 | -1; time: number; price: number; detail: string } | null
    rangeTop: number | null
    rangeBot: number | null
    rangePosPct: number | null // >50 — премиум-зона, <50 — дисконт-зона
  }
  vsaLast: { kind: string; label: string; side: 1 | -1; time: number; detail: string } | null
  divergences: { type: 'DIV_BULL' | 'DIV_BEAR'; time: number; detail: string }[]
  eqhEql: { p: number; kind: 'EQH' | 'EQL'; times: number[]; swept: boolean }[]
  nakedPoc: {
    list: { t: number; p: number; ageBars: number }[]
    stats: { total: number; naked: number; touchedRate: number | null; avgBarsToTouch: number | null } | null
  }
  anchors: {
    week: { vwap: number; sd: number; n: number } | null // AVWAP от старта недели
    mega: { vwap: number; sd: number; anchorTime: number; n: number } | null // AVWAP от последнего MEGA_UP
  }
  periods: PeriodLevels | null
  mtf: { interval: string; trend: 'up' | 'down' | 'flat'; source: string }[]
  // партия I: режим волатильности и гэпы — всё по подтверждённым барам
  range: {
    nr7: boolean // последний подтверждённый бар — NR7 (самый узкий из 7)
    insideBar: boolean // последний бар — внутренний (хай/лоу внутри пред.)
    atrPct: number | null // ATR14 в % цены
    atrPctile: number | null // перцентиль текущего ATR14 в окне 250 баров
  }
  gaps: {
    last: {
      time: number
      dir: 'up' | 'down'
      pct: number // размер гэпа, % (со знаком)
      filled: boolean // цена вернулась к закрытию предыдущего дня
      barsToFill: number | null // баров до закрытия (fill = касание)
      barsAgo: number // сколько подтверждённых баров назад был гэп
    } | null
    stats: { n: number; fillRate: number; avgPct: number; avgBarsToFill: number | null } | null
  }
  // партия K1 (tv-research 2026-12-10): якорь 52 недель (George & Hwang 2004) —
  // близость цены к экстремумам года по подтверждённым барам (окно ~250)
  w52: {
    high: number | null // максимум хаёв окна (52 недели)
    low: number | null
    proxHighPct: number | null // N = close / high × 100 («близость к максимуму»)
    proxLowPct: number | null // close / low × 100
    barsAgoHigh: number | null // сколько баров назад максимум был последним
    barsAgoLow: number | null
    newHigh: boolean // последний подтверждённый бар — новый максимум года
    newLow: boolean
    windowBars: number | null // фактическая глубина окна (< 250 — короткая история)
  }
  // партия M1 (tv-research 2026-12-11): качество тренда по Кауфману —
  // Efficiency Ratio: чистый ход за окно ÷ сумма абсолютных приращений (0..1).
  // Отличается от ATR-перцентиля (партии I): ATR меряет УРОВЕНЬ волатильности,
  // ER — «прямолинейность» хода (шум) при любом её уровне.
  er: {
    er: number | null // ER(20) по подтверждённым закрытиям; null — история < 30 баров
    dir: 'up' | 'down' // знак чистого хода за окно (направление эффективного хода)
    windowBars: number // фактическая глубина окна (объяснение, на чём считалось)
  }
  // партия M3: синтетический «VIX» Уильямса (Williams VixFix) — глубина
  // отскока вниз от 22-барного максимума закрытий; перцентиль в собственном
  // окне 252 выделяет панические сбрасывания (потенциальные зоны накопления)
  vix: {
    wvf: number | null // текущий WVF, % — (hh22 − close)/hh22 × 100
    pctRank: number | null // перцентиль текущего WVF среди значений окна 252
    windowBars: number | null // фактическая глубина окна перцентиля (< 252 — короткая история)
    spikes: number // сколько шипов (перцентиль ≥ 90) в доступном окне
    postStats: { n: number; med5: number | null; med10: number | null } | null
    // n — только ЗАВЕРШЁННЫЕ горизонты: спайк с полными 5/10 барами истории
    // после него; med5/med10 — медианное изменение закрытия через 5/10 баров
    // после шипа (историческая фактура, не обещание)
  }
  // партия K2: психологические (круглые) уровни рядом с ценой («bank levels»)
  round: {
    stepMinor: number // шаг «мелкой» круглой сетки (десятая часть крупной)
    stepMajor: number // шаг «крупной» сетки 10^mag (100, 10, 0.01…)
    levels: {
      p: number // цена уровня
      major: boolean // крупный круглый уровень (сетка stepMajor)
      touches: number | null // баров окна 250, коснувшихся уровня (±0.15×ATR14)
      lastTouchAgo: number | null // баров с последнего касания
    }[]
  }
  // партия N2 (цикл саморазвития 2026-12-11): классические floor trader pivots
  // от ЗАВЕРШЁННОЙ недели — только подтверждённые дневные бары, не
  // перерисовываются до конца текущей недели
  pivots: WeeklyPivots | null
  // партия N1: конфлюенс уровней — кластеры цен, где в радиусе допуска
  // сходятся НЕСКОЛЬКО независимых источников уровней (движок S/R, naked POC,
  // круглые, пулы ликвидности, AVWAP, уровни недели/месяца, экстремум года)
  confluence: ConfluenceOut | null
  // партия N3: дивидендные гэпы — гэп ВНИЗ на открытии в первые дни после
  // отсечки (lastBuyDate из календаря T-Bank/снимка) с пер-символьной
  // статистикой закрытий; null — источник не дал ни одной отсечки
  divGaps: DivGapOut | null
  // партия O2 (tv-research 2026-12-11): авто-Фибо — уровни ретрейсмента
  // (0.382/0.5/0.618/0.786) последней подтверждённой свинг-ноги с
  // пер-уровневой статистикой касаний; null — в окне нет пары пивотов
  fib: FibOut | null
  // партия P1 (цикл саморазвития 2026-12-12): самопроверка целостности
  // дневной серии — дубли времени, нарушения порядка, битые OHLC, нулевой
  // объём, длинные разрывы календаря; честный отчёт «на чём считаются уровни»
  integrity: IntegrityOut
  // партия X1 (tv-research 2026-12-15): пост-отчётный дрейф (PEAD) —
  // реакция первого бара после даты отчёта и медианные дрейфы 5/10 баров
  // после неё, разбивка по направлению реакции; null — календарь отчётов
  // недоступен (честный прочерк вместо цифры без источника)
  pead: PeadOut | null
  // партия X3 (tv-research 2026-12-15): разложение дневной доходности
  // «ночь против дня» — гэп (close→open) и интрадей (open→close) по окну 250
  oni: OniOut
  // партия Y1 (tv-research 2026-12-16): парный спред с топ-коррелированным
  // соседом — β, z-score спреда и half-life возврата к среднему; null —
  // пар с устойчивой связью нет (честный прочерк)
  pairSpread: PairSpreadOut | null
  // партия Y2 (tv-research 2026-12-16): Ulcer Index — downside risk
  // (глубина × длительность просадок) за окно 63 дневных бара + Martin ratio
  ulcer: UlcerOut
}

/** Пост-отчётный дрейф (партия X1, PEAD — post-earnings announcement drift,
 *  классическая аномалия Bernard & Thomas 1989; на МосБирже обсуждается
 *  БКС/smart-lab в сезон квартальной отчётности). Реакция = закрытие ПЕРВОГО
 *  торгового бара с датой ≥ даты отчёта (отчёт часто выходит после звонка или
 *  утром — бар реакции это учитывает сам, без догадок о часе публикации);
 *  гвардия: реакция обязана быть в пределах 14 календарных дней от даты
 *  отчёта (иначе отчёт за пределами окна маппился бы на произвольный бар).
 *  Дрейф — накопленный ход закрытия за 5/10 баров ПОСЛЕ бара реакции; в
 *  медианы попадают только ЗАВЕРШЁННЫЕ горизонты (нет взгляда в будущее),
 *  при < 3 завершённых наблюдений в корзине — null: прочерк честнее
 *  нестабильной цифры. */
export interface PeadOut {
  /** отчётов, у которых нашёлся бар реакции в окне 250 баров */
  n: number
  /** медианный 5-барный дрейф после положительной/отрицательной реакции, % */
  med5Pos: number | null
  med5Neg: number | null
  /** медианный 10-барный дрейф после положительной/отрицательной реакции, % */
  med10Pos: number | null
  med10Neg: number | null
  /** сколько завершённых 5-барных/10-барных горизонтов в каждой корзине */
  n5Pos: number
  n5Neg: number
  n10Pos: number
  n10Neg: number
  /** последний отчёт с баром реакции: реакция % и дрейфы (null — горизонт не завершён) */
  last: { date: string; reaction: number; drift5: number | null; drift10: number | null } | null
  /** ближайшая объявленная дата отчёта (дни в календаре МСК до неё) */
  next: { date: string; daysLeft: number } | null
  /** честная метка источника дат: 't-bank' | 'none' */
  source: string
}

/** Разложение дневной доходности «ночь против дня» (партия X3, tv-research
 *  2026-12-15 — Lou/Polk/Skouras «A Tug of War» 2019, Bogousslavsky 2021,
 *  NY Fed «The Overnight Drift»): каждый дневной бар раскладывается на
 *  ночной гэп (close[i−1]→open[i]) и интрадей-ход (open[i]→close[i]).
 *  MOEX-оговорка честно в справке: вечерняя сессия (19:00–23:50 МСК) входит
 *  в ДНЕВНОЙ бар, поэтому «ночь» здесь — межсессионный гэп между закрытием
 *  и следующим открытием, а не астрономические ночные часы. */
export interface OniOut {
  /** баров в разложении (полные пары «предыдущее закрытие + открытый бар») */
  n: number
  /** медианный ночной гэп, % (со знаком) */
  medGap: number | null
  /** медианный интрадей-ход, % (со знаком) */
  medDay: number | null
  /** доля ночных движений в сумме |гэп|+|интрадей| окна (0..1): где «живёт» ход */
  gapShare: number | null
  gapUp: number
  gapDown: number
  /** последний бар: гэп и интрадей, % (со знаком) */
  lastGap: number | null
  lastDay: number | null
  /** фактическая глубина окна */
  windowBars: number
}

/** Парный спред (партия Y1, tv-research 2026-12-16 — класс pairs trading:
 *  Engle-Granger практикум, Quantpedia «Pairs Trading with Stocks», TV-класс
 *  «Engle-Granger Cointegration + ADF Z-Score»). Партнёр — самый коррелированный
 *  сосед по дневным доходностям ОБЩИХ торговых дней (та же математика corr,
 *  что в сканере, партия Q1). β = cov(r_sym, r_partner) ÷ var(r_partner);
 *  спред s_t = ln(sym_t) − β·ln(partner_t); z = (s − mean(s, 60)) ÷ sd(s, 60);
 *  half-life возврата спреда к среднему — Ornstein-Uhlenbeck: регрессия
 *  Δs_t на s_{t−1}, hl = ln(2)/|θ| баров (возврат к среднему = θ < 0; θ ≥ 0 — null:
 *  случайный блуждатель или взрывной спред — возврата нет).
 *  ЧЕСТНАЯ оговорка в тултипе: высокая корреляция НЕ гарантирует коинтеграцию
 *  (ADF-тест не строится) — это контекст расхождения, не арбитражный сигнал. */
export interface PairSpreadOut {
  /** symbolId партнёра (moex:XXX) и тикер для отображения */
  partnerSymbolId: string
  partnerTicker: string
  /** корреляция дневных доходностей на общих днях (−1..1) */
  corr: number
  /** β спреда: cov ÷ var партнёра (чувствительность sym к партнёру) */
  beta: number
  /** текущий z-score спреда против среднего за окно (безразмерный) */
  z: number
  /** средний спред окна, лог-единицы (для сравнения «где норма») */
  meanS: number
  /** sd спреда окна, лог-единицы */
  sdS: number
  /** текущее расхождение от среднего спреда, % цены sym (лог-приближение) */
  gapPct: number
  /** half-life возврата к среднему, баров (null — θ ≥ 0: возврата нет, прочерк) */
  halfLifeBars: number | null
  /** баров в спред-серии (полных общих дней) и окно z-нормировки */
  nBars: number
  windowBars: number
  /** минимальный порог корреляции, при котором пара считается связной */
  corrGate: number
}

/** Ulcer Index (партия Y2, tv-research 2026-12-16 — Martin 1987, Investopedia/
 *  StockCharts: downside risk через ГЛУБИНУ и ДЛИТЕЛЬНОСТЬ просадок, а не через
 *  дисперсию доходностей). DD%_t = (close_t ÷ max close на окне − 1) × 100 —
 *  каждый день серии взвешен своей просадкой от текущего максимума окна;
 *  UI = sqrt(mean(DD²)) — «ожидаемая просадка» в %; maxDD — худший день окна;
 *  Martin ratio = суммарный ход окна (%) ÷ UI (безрисковая ставка = 0,
 *  честно «доходность на единицу просадочного риска»). */
export interface UlcerOut {
  /** Ulcer Index, % (0 — просадок не было; больше = глубже/дольше под максимумом) */
  ui: number
  /** худшая просадка окна от максимума закрытий, % (со знаком) */
  maxDD: number
  /** суммарный ход окна, % (со знаком) — числитель Martin */
  totalReturn: number
  /** Martin ratio = totalReturn ÷ UI (null — UI ≈ 0, деление нечестно) */
  martin: number | null
  /** фактическая глубина окна баров */
  windowBars: number
}

/** Самопроверка целостности серии (партия P1): структурные дефекты, которые
 *  нельзя объяснить праздниками (дубли, нарушения порядка, битые OHLC),
 *  отделяются от «длинных разрывов календаря», где новогодние каникулы
 *  выглядят как дыра — счётчик будних дней между барами показывается как
 *  ФАКТ, без обвинений. */
export interface IntegrityOut {
  /** баров в проверенной серии (подтверждённые) */
  n: number
  firstTime: number // unix ms первого бара
  lastTime: number // unix ms последнего подтверждённого бара
  /** баров, чьё время равно времени предыдущего (дубль провайдера) */
  dupTimes: number
  /** баров, чьё время МЕНЬШЕ времени предыдущего (нарушение порядка) */
  orderViol: number
  /** битых баров: high < low, нечисловые или неположительные OHLC */
  badBars: number
  /** баров с нулевым/отрицательным объёмом (для 1D жидких TQBR — признак
   *  недогрузки данных; не «нарушение» само по себе) */
  zeroVol: number
  /** длинные разрывы календаря: между соседними дневными барами ≥ gapMinDays
   *  БУДНИХ дней (новогодние каникулы тоже дают такой разрыв — факт, не ошибка);
   *  новейшие сначала, максимум 12 записей */
  gaps: { from: number; to: number; weekDays: number }[]
  /** порог разрыва (будних дней между барами), фактическое значение правила */
  gapMinDays: number
  /** календарных дней с последнего подтверждённого бара (0 = сегодня) */
  lastAgeDays: number
}

/** Авто-Фибо (партия O2): нога = последние ДВА противоположных подтверждённых
 *  пивота (фракталы k=2 — пивот подтверждается двумя барами после, поэтому
 *  не перерисовывается). Уровни — классический ретрейсмент ноги; касания —
 *  те же, что у круглых уровней (окно 250, допуск 0.15×ATR14). */
export interface FibOut {
  legLow: number
  legHigh: number
  /** направление ноги: 'up' — нога снизу вверх (ретрейсмент под хаем),
   *  'down' — сверху вниз (ретрейсмент над лоу) */
  dir: 'up' | 'down'
  /** время пивота-конца ноги (unix ms) — честная отметка, откуда уровни */
  pivotTime: number
  /** сколько баров назад закончилась нога (пивот) */
  barsAgo: number
  levels: {
    ratio: number // 0.382 | 0.5 | 0.618 | 0.786
    p: number // цена уровня
    touches: number | null // баров окна 250, коснувшихся (±0.15×ATR14)
    lastTouchAgo: number | null
  }[]
  /** глубина окна поиска пивотов/касаний (фактическая) */
  windowBars: number
}

/** Недельные floor trader pivots (партия N2): PP = (H+L+C)/3 закрытой недели,
 *  R1/S1 = 2·PP − L / 2·PP − H, R2/S2 = PP ± (H − L). Классика «floor trader»:
 *  внутридневные игроки распределяют сделки вокруг PP, R/S — цели и стопы. */
export interface WeeklyPivots {
  pp: number
  r1: number
  s1: number
  r2: number
  s2: number
  /** unix ms ПЕРВОГО дневного бара недели-источника (честно: от какой недели) */
  weekStart: number
  /** сколько подтверждённых баров назад закрылась неделя-источник */
  barsAgo: number
}

/** Отсечка дивидендов (партия N3) — минимальный набор полей календаря,
 *  нужный статистике гэпов. DividendEvent совместим структурно. */
export interface DivCutoff {
  /** 'YYYY-MM-DD' — последний день покупки с дивидендом (на следующий день гэп) */
  lastBuyDate: string
  /** ₽ за акцию */
  value: number
  yieldPct: number | null
}

export interface DivGapOut {
  /** сколько отсечек знает источник календаря (история + объявленные) */
  cutoffs: number
  /** гэпов ВНИЗ у отсечек в окне 250 баров (порог — адаптивный, как в gapStats) */
  n: number
  /** доля закрывшихся (касание prevClose за 10 баров) */
  fillRate: number | null
  /** медиана баров до закрытия */
  medBarsToFill: number | null
  /** средний размер гэпа вниз, % */
  avgPct: number | null
  last: { time: number; pct: number; filled: boolean; barsToFill: number | null } | null
  /** ближайшая объявленная отсечка (дни в календаре МСК до неё) */
  nextCutoff: { date: string; daysLeft: number; value: number; yieldPct: number | null } | null
  /** честная метка источника дат: 't-bank' | 'seed' | 'none' */
  source: string
}

/** Конфлюенс уровней (партия N1): независимые источники, попавшие в один
 *  кластер цен (радиус tolAtr = 0.5×ATR14). */
export type ConfluenceKind = 'sr' | 'poc' | 'round' | 'liq' | 'avwap' | 'week' | 'month' | 'w52' | 'fib'

export interface ConfluenceZone {
  /** центр кластера — медиана цен источников */
  p: number
  /** независимые источники кластера */
  kinds: ConfluenceKind[]
  /** = kinds.length (считаются РАЗНЫЕ источники, не число цен) */
  score: number
  /** |p − close| / ATR14 последнего подтверждённого бара */
  distAtr: number | null
  /** зона выше цены — сопротивление, ниже — поддержка */
  nearSide: 'above' | 'below' | 'on'
}

export interface ConfluenceOut {
  /** score desc, затем distAtr asc; максимум 8 зон */
  zones: ConfluenceZone[]
  /** допуск кластеризации в цене (0.5×ATR14) */
  tol: number
  /** глубина ATR-окна, из которого взят допуск (фактическая) */
  windowBars: number
}

/** Недельные/месячные уровни от завершённых периодов (партия F2):
 *  не перерисовываются — берутся только закрытые недели/месяцы. */
export interface PeriodLevels {
  weekOpen: number | null
  prevWeekOpen: number | null
  prevWeekHigh: number | null
  prevWeekLow: number | null
  /** закрытие последнего бара прошлой недели (партия N2: C для floor trader pivots) */
  prevWeekClose: number | null
  monthOpen: number | null
  prevMonthOpen: number | null
  prevMonthHigh: number | null
  prevMonthLow: number | null
}

export interface ScanRow {
  symbolId: string
  ticker: string
  name: string
  universe: string
  currency: string
  source: string
  lastClose: number
  chgPct: number
  atrPct: number
  pocPrice: number | null
  /** RUB turnover for the scanner's liquidity sort/filter. The exchange figure
   *  arrives with the Finam quote snapshot (turnover field); when quotes are
   *  served by T-Bank (GetLastPrices has no turnover field) this falls back to
   *  the candle-derived ESTIMATE below (valueRubEst = true). */
  valueRub: number | null
  /** true when valueRub is the candle estimate — average daily turnover of the
   *  last 20 confirmed 1D bars (volume × close), NOT the exchange's figure.
   *  The UI must label it with «~» and an honest tooltip. */
  valueRubEst?: boolean
  nearestSup: { p: number; sc: number; distAtr: number } | null
  nearestRes: { p: number; sc: number; distAtr: number } | null
  activeSup: number
  activeRes: number
  lastEvent: { type: EventType; time: number; detail: string } | null
  /** Senior-timeframe context (multi-TF confirmation): the scan interval's
   *  senior — 1D scan → 1h background, 1h/10m scan → 1D background. `above`
   *  is price vs the senior TF's volume POC (bullish/bearish backdrop),
   *  distAtr — signed distance to that POC in senior ATRs. null when the
   *  senior series has no real data yet (honest "no claim" instead of a guess). */
  mtf: { iv: string; above: boolean; distAtr: number | null; lastEvent: string | null } | null
  /** Live forming-bar Mega probe on the scan interval («в моменте»): the same
   *  gate chain as the chart's hollow triangle, evaluated on the still-forming
   *  tail candle. Display-only — it can VANISH if the close degrades before
   *  the bell; null when no gate passes (or clx/msx disabled). */
  formingMega: { side: 'up' | 'down'; ratio: number; thr: number } | null
  /** P(win) стратегической ML-модели (lib/ml/strategy.ts): вероятность УСПЕХА
   *  сигнала по тройному барьеру — тейк 1.5·ATR коснётся РАНЬШЕ стопа 1·ATR в
   *  пределах 5 дневных баров после ПОСЛЕДНЕГО подтверждённого MEGA_UP
   *  символа (модель обучается на исходах сигналов всей вселенной; метка
   *  учитывает путь цены, а не только финальное закрытие).
   *  null = по тикеру нет сигнала в окне модели / модель не валидна /
   *  ОТКАЗ «нет аналога» (признаки далеко от обучающего облака — честный
   *  прочерк вместо цифры) / прогон стратегии не удался — сканер остаётся
   *  уровневым инструментом и без ML-колонки (отказоустойчивая аннотация). */
  probWin: number | null
  /** Партия C1: согласие моделей P(win) (логистика vs kNN-Лоренц) на свежем
   *  сигнале тикера: true — обе в одной стороне 0.5, false — расходятся,
 *  null — kNN недоступен/отказ. */
  probAgree: boolean | null
  /** Партия M1: качество тренда по Кауфману — ER(20) по дневным подтверждённым
   *  закрытиям (0..1: «прямолинейность» хода; малое = шум, большое = тренд).
   *  null — дневная история короче окна/нечитаема. */
  er20: number | null
  /** Партия M2: относительная сила против вселенной — 20-дневный ход бумаги
   *  минус МЕДИАНА таких ходов по всем оценённым бумагам скана, в п.п.
   *  null — у бумаги/вселенной нет полного 20-барного окна дневных закрытий. */
  rs20: number | null
  /** Партия M2: классический моментум 12-1 (quantpedia/AFML): ход с 252-го
   *  бара назад по 21-й бар назад (последний месяц исключён — микроструктурный
   *  шум/реверс). null — дневная история короче 253 баров (окно неполное). */
  mom121: number | null
  /** Партия Q1 (tv-research 2026-12-13): корреляция дневных доходностей бумаги
   *  с остальной вселенной — риск-метрика КОНЦЕНТРАЦИИ, не сигнал. Pearson по
   *  ОБЩИМ торговым дням окна (полные 60 дневных доходностей; общих дней с
   *  соседом < 50 — пара не считается). avg — средняя парная корреляция
   *  (null — меньше 3 валидных пар, прочерк честнее нестабильной цифры);
   *  top — самые синхронные соседи (по убыванию корреляции). Покупка нескольких
   *  бумаг с высокой взаимной корреляцией не диверсифицирует риск. */
  corr: { avg: number | null; top: { ticker: string; corr: number }[] } | null
  /** Партия Q2 (отложенный кандидат раздела 4, возврат по условию
   *  «кандидат будущей партии»): композитный ранг — средний перцентиль ЧЕТЫРЁХ
   *  метрик в кросс-секции скана (rs20, er20, mom121, близость к 52н-максимуму
   *  N = close/HH250×100; midrank для связок). 0..100; null — метрик меньше
   *  двух (окна неполные). Формула показывается в тултипе честно — ранжирует
   *  «сильных по совокупности», не заменяя отдельные метрики. */
  compo: number | null
  /** Партия X2 (tv-research 2026-12-15): бета против IMOEX — cov(r_s, r_m) ÷
   *  var(r_m) по дневным доходностям ОБЩИХ торговых дней (то же окно 60 и
   *  порог ≥ 50 общих дней, что у корреляций Q1). Риск-метрика, не сигнал:
   *  β>1 — бумага усиливает ходы индекса (агрессивная), β<1 — сглаживает
   *  (защитная); corrIdx — синхронность с индексом. null — нет полного окна
   *  или индекс недоступен (честный прочерк). */
  beta: { beta: number; corrIdx: number; n: number } | null
  /** Партия Y2 (tv-research 2026-12-16): Ulcer Index дневной серии — downside
   *  риск через глубину и длительность просадок (Martin 1987): UI% за окно 63
   *  бара, худшая просадка окна, Martin ratio = ход окна ÷ UI. Отличие от ATR%:
   *  ATR меряет размах ОДНОГО бара, UI — насколько глубоко и долго цена
   *  находится ПОД своим максимумом. null — история короче окна. */
  ulcer: UlcerOut | null
  /** Партия Y3 (tv-research 2026-12-16): ликвидность хода по духу Amihud (2002)
   *  — медианный дневной оборот ₽, приходящийся на 1% дневного хода, за 20
   *  дней (обороты — оценка volume×close, дни с |ходом| < 0.2% исключены).
   *  Дополняет «Оборот ₽» (J1): две бумаги с равным оборотом, но разной
   *  волатильностью имеют РАЗНУЮ цену единицы хода. null — истории нет. */
  liqMove: { rubPerPct: number; n: number } | null
}

/** Партия Q1: сводка концентрации вселенной — сечение корреляционной матрицы
 *  дневных доходностей (см. ScanRow.corr). Не breadth: breadth меряет НАПРАВЛЕНИЕ
 *  рынка, corr-сводка — насколько вселенная ходит ОДНИМ кластером. */
export interface ScanCorrSummary {
  /** бумаг с полным окном доходностей, участвовавших в матрице */
  evaluated: number
  /** валидных пар (общих дней ≥ 50) — знаменатель для pairsHigh */
  pairsTotal: number
  /** пар с корреляцией ≥ 0.70 — грубый счётчик «ходят вместе» */
  pairsHigh: number | null
  /** средняя парная корреляция по валидным парам */
  avgPair: number | null
  /** глубина окна доходностей в ДНЯХ (честность окна) */
  windowBars: number
  /** Партия V3 (tv-research 2026-12-13): кросс-секционная дисперсия 20-дневных
   *  ходов вселенной — квартили r20 в п.п. (IQR устойчив к гэпу единичной
   *  бумаги, в отличие от std). Высокий разброс — среда кросс-секционных
   *  стратегий (RS/композит имеют простор), низкий — всё движется одной бетой
   *  и относительные сигналы шумят (Solnik «Dispersion as Cross-Sectional
   *  Correlation»; von Reibnitz 2013: дисперсия — мера активной возможности). */
  dispersion: { p25: number | null; median: number | null; p75: number | null } | null
}

/** Партия V1 (tv-research 2026-12-13): широта паники вселенной — доля бумаг
 *  в VixFix-шипе (перцентиль WVF ≥ 90 в собственном 252-барном окне; ТА ЖЕ
 *  математика, что у карточки «Паника продаж» партии M, но на уровне рынка).
 *  Классический washout-метр (Sentimentrader TCTM: «высокая паника» = >40%
 *  бумаг в зоне перепроданности) — покупательский контекст накопления, не
 *  сигнал входа; смысла связка с Zweig Thrust (партия O1): паника готовит
 *  почву, thrust подтверждает разворот широты. */
export interface ScanPanic {
  /** бумаг с оцениваемым перцентилем WVF на последнем подтверждённом баре */
  evaluated: number
  /** из них в шипе сейчас */
  spikeNow: number
  /** доля в шипе сейчас, 0..100 (null — нет оценённых бумаг) */
  pctNow: number | null
  /** пик доли за последние seriesDays дней (контекст недавней волны; null — серия пуста) */
  peakPct: number | null
  /** сколько дней назад был пик (0 = последний день серии; null — серия пуста) */
  peakBarsAgo: number | null
  /** серия последних дней (только дни с ≥ 5 оценёнными бумагами — честный
   *  знаменатель, как у breadth): t — время дневного бара (unix-мс, конвенция
   *  Bar.time), pct — доля в шипе 0..100, spikes/total — честные счётчики */
  series: { t: number; pct: number; spikes: number; total: number }[]
  /** глубина окна перцентиля (252; у коротких серий — доступная глубина,
   *  минимум 30 значений WVF — та же гвардия, что vixState) */
  windowBars: number
  /** порог шипа в перцентилях */
  thrPctile: number
}

/** Партия V2 (tv-research 2026-12-13): рыночный SMT — дивергенция
 *  cap-взвешенного индекса (IMOEX) и широты вселенной (доля бумаг выше SMA50).
 *  narrow («узкий рынок») — индекс сделал новый N-дневный максимум закрытий,
 *  а широта — НЕТ: рост без участия, классическое «weak rally»;
 *  broad — широта сделала новый N-дневный максимум раньше индекса (участие
 *  опережает индекс — ранний бычий фон). Оба/ни одного → state null
 *  (дивергенции нет — честно, а не выдуманный сигнал). */
export interface ScanSmt {
  state: 'narrow' | 'broad' | null
  /** новые N-дневные максимумы последнего ЗАВЕРШЁННОГО дня (строго выше
   *  предыдущих N-1 значений; null — серия коротка) */
  idxNewHigh: boolean | null
  brNewHigh: boolean | null
  /** насколько индекс/широта от своего N-дневного максимума, % (обычно ≤ 0) */
  idxFromHigh: number | null
  brFromHigh: number | null
  /** горизонт сравнения в торговых днях */
  days: number
  /** источник серии индекса (честность данных; индекс недоступен → smt=null) */
  source: string
}

/** Ширина рынка (market breadth) вселенной сканера — доля бумаг, торгующихся
 *  выше своей простой средней SMA20/SMA50 по дневным подтверждённым закрытиям
 *  (классический breadth-индикатор: широкое участие подтверждает тренд рынка,
 *  сужение предупреждает о его слабости). Считается по тем же строкам, что и
 *  скан; бумага без достаточной дневной истории не участвует (честный знаменатель). */
export interface ScanBreadth {
  /** бумаг с реальной дневной историей ≥ 20 баров (знаменатель pct20) */
  evaluated20: number
  /** бумаг с реальной дневной историей ≥ 50 баров (знаменатель pct50) */
  evaluated50: number
  /** сколько из них выше SMA20 / SMA50 */
  above20: number
  above50: number
  /** проценты 0–100 (null — нет ни одной бумаги с историей) */
  pct20: number | null
  pct50: number | null
  /** партия O1 (tv-research 2026-12-11): Zweig Breadth Thrust — 10-дневная EMA
   *  дневной доли бумаг выше SMA50; null — истории breadth мало (≤ 11 дней) */
  ema10Pct: number | null
  /** сигнал «Thrust»: EMA поднялась с < 40% до ≥ 61.5% за ≤ 10 торговых дней;
   *  barsAgo — сколько баров назад был последний минимум < 40%; null — нет истории */
  thrust: { active: boolean; barsAgo: number | null } | null
  /** сколько дней истории breadth реально доступно (честность окна) */
  historyDays: number | null
}

/** One row of the auto-monitor signal feed (/api/signals): a buyer Mega Spike
 *  detected by the background sweep across the whole universe. */
export interface SignalRow {
  id: string // "moex:SBER|1D|1796592|MEGA_UP" — deterministic, idempotent re-detection (FORMING rows carry a "|FORMING" suffix)
  symbolId: string
  ticker: string
  interval: string
  barTime: number // unix SECONDS of the signal bar open (exchange MSK time)
  type: 'MEGA_UP' | 'MEGA_UP_FORMING' // buyer mega spike: confirmed close vs still-forming bar (provisional)
  price: number
  detail: string
  createdAt: number // unix MS when the monitor first saw it — the client's "unseen" key
  /** P(win) of THIS signal from the strategic ML model (lib/ml/strategy.ts):
   *  вероятность успеха по тройному барьеру (тейк 1.5·ATR раньше стопа 1·ATR,
   *  ≤ 5 баров), matched precisely by symbolId|barTime. null when the model
   *  has not scored this signal (outside the 60-signal window / invalid
   *  model), ABSTAINED («нет аналога»), or the row is a FORMING probe — the
   *  model is defined on confirmed signals only. */
  probWin: number | null
  /** Партия H1: план сделки по тройному барьеру (TP +1.5·ATR, SL −1.0·ATR,
   *  Chandelier-стоп от максимума хаев) + статус исхода. Только для
   *  подтверждённых MEGA_UP: свежее ~15 баров — любой статус; старше — только
   *  если сделка уже закрылась барьером (стоп/тейк). null — план неприменим. */
  plan?: {
    entry: number
    tp: number
    sl: number
    chand: number
    atr: number
    barsHeld: number
    status: 'open' | 'tp' | 'sl' // исход: сделка жива / закрыта по тейку / по стопу
    exitBars: number | null // подтверждённых баров от сигнала до барьера; null — ещё открыта
  } | null
}

export interface UiPrefs {
  showProfile: boolean
  showPoc: boolean
  showLevels: boolean
  showDots: boolean
  showMarkers: boolean
  showEvents: boolean
  showZones: boolean
  showVolume: boolean
}

export const DEFAULT_UI: UiPrefs = {
  showProfile: true,
  showPoc: true,
  showLevels: true,
  showDots: true,
  showMarkers: true,
  showEvents: true,
  showZones: true,
  showVolume: true,
}
