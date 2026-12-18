// 4C Profile-Guided Pivot Engine — faithful TypeScript port of the core of
// "4C MOEX Stock v6.3.3 Daily: Pivot Dots + Buy/Sell Levels + Volume + S/R".
// Pine-parity audit (Этапы 1–2): zone-edge geometry for breaks/touches/VFL,
// nearby() zone containment + biOverlap, crossGuard, softMerge, Pine trim,
// adapVSc, swpFromZone, swpCoolHyg, vflStrict, maxLvl=6, fixed magnet targets.
// Deterministic bar-by-bar replay on confirmed closes.

import {
  Bar,
  BrokenLvlOut,
  DotOut,
  EngineParams,
  EngineStats,
  EventOut,
  FormingMegaOut,
  LvlOut,
  MarkerOut,
  ProfileAnatomyOut,
  ProfileOut,
} from './types'
import { classifyProfileAnatomy } from './profile-anatomy'

const PIV_VOL_X = 2.2
const ABS_BODY_MAX = 0.4
const ABS_VOL_X = 1.5

const clip = (x: number) => Math.max(0, Math.min(1, x))
const mx = (a: number, b: number) => Math.max(a, b)
const mn = (a: number, b: number) => Math.min(a, b)
const ab = (v: number) => Math.abs(v)
const na = (v: number | undefined) => v === undefined || Number.isNaN(v)

// MSK weekday of a bar timestamp (MOEX exchange zone, UTC+3): 0=Sun..6=Sat.
// Pine dayofweek is exchange-timezone based — the optional volWkOn weekday
// adjustment needs the same convention (audit #10).
const mskWeekday = (t: number): number => new Date(t + 3 * 3600 * 1000).getUTCDay()

interface Lvl {
  p: number
  sc: number
  raw: number
  node: number
  evid: number
  nStr: number
  pk: number
  dir: number
  supp: boolean
  born: number // bar index of last re-confirmation swing bar
  bornTime: number
  bornBar: number
  firstBorn: number
  tests: number
  bounces: number
  deepT: number
  outRun: number
  lastRetestBar: number
  buyV: number
  sellV: number
  rnd: boolean
  sweptB: number
  stacks: number
  weakStacks: number
  tBuyV: number
  tSellV: number
  uid: number
  lastTouchBar: number
  lastFakeBar: number
  zoneTop: number
  zoneBot: number
}

export interface Profile {
  bot: number
  step: number
  tot: number[]
  buy: number[]
  /** бары окна с РЕАЛЬНЫМ buy/sell разбиением (T-Bank volumeBuy/volumeSell) */
  realBars: number
  /** полный размер окна (баров, включая оценочные) */
  windowBars: number
}

function sma(src: number[], len: number): (number | undefined)[] {
  const out: (number | undefined)[] = new Array(src.length).fill(undefined)
  let sum = 0
  for (let i = 0; i < src.length; i++) {
    sum += src[i]
    if (i >= len) sum -= src[i - len]
    if (i >= len - 1) out[i] = sum / len
  }
  return out
}

// Wilder's RMA ATR (Pine ta.atr)
export function atrSeries(bars: Bar[], len: number): (number | undefined)[] {
  const out: (number | undefined)[] = new Array(bars.length).fill(undefined)
  if (bars.length < len) return out
  let sum = 0
  for (let i = 0; i < bars.length; i++) {
    const tr =
      i === 0
        ? bars[i].high - bars[i].low
        : mx(
            bars[i].high - bars[i].low,
            mx(ab(bars[i].high - bars[i - 1].close), ab(bars[i].low - bars[i - 1].close)),
          )
    if (i < len) {
      sum += tr
      if (i === len - 1) out[i] = sum / len
    } else {
      out[i] = ((out[i - 1] as number) * (len - 1) + tr) / len
    }
  }
  return out
}

// Pivot high/low: swing bar strictly exceeds swL bars on both sides.
function highest(src: number[], from: number, to: number): number {
  let m = -Infinity
  for (let i = Math.max(0, from); i <= to; i++) m = mx(m, src[i])
  return m
}

function median(a: number[]): number {
  if (a.length === 0) return 0
  const s = [...a].sort((x, y) => x - y)
  const n = s.length
  return n % 2 === 1 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) * 0.5
}

export function buildProfile(
  bars: Bar[],
  newestAbs: number, // absolute index of the newest bar in the window
  oldestAbs: number, // absolute index of the oldest bar
  rows: number,
  params: EngineParams,
  priceStep: number,
): Profile {
  let lo = Infinity
  let hi = -Infinity
  for (let i = oldestAbs; i <= newestAbs; i++) {
    lo = mn(lo, bars[i].low)
    hi = mx(hi, bars[i].high)
  }
  if (params.profTrim > 0) {
    const hArr: number[] = []
    const lArr: number[] = []
    for (let i = oldestAbs; i <= newestAbs; i++) {
      hArr.push(bars[i].high)
      lArr.push(bars[i].low)
    }
    const nT = hArr.length
    if (nT > 1) {
      hArr.sort((a, b) => a - b)
      lArr.sort((a, b) => a - b)
      const kLo = Math.floor(clip(params.profTrim / 100) * (nT - 1))
      const loT = lArr[kLo]
      const hiT = hArr[nT - 1 - kLo]
      if (hiT > loT) {
        lo = loT
        hi = hiT
      }
    }
  }
  const span = mx(hi - lo, priceStep * rows)
  const bot = lo - (span - (hi - lo)) * 0.5
  const step = span / rows
  const tot = new Array<number>(rows).fill(0)
  const buy = new Array<number>(rows).fill(0)
  // сколько баров окна дают РЕАЛЬНОЕ buy/sell разбиение (T-Bank volumeBuy/
  // volumeSell) — докладывается наверх, чтобы UI честно показывал источник
  // разбиения профиля (реальное разбиение против оценки profAttr)
  let realBars = 0
  const rowId = (p: number) => mx(0, mn(rows - 1, Math.floor((p - bot) / step)))
  for (let i = oldestAbs; i <= newestAbs; i++) {
    const b = bars[i]
    const l = b.low
    const h = b.high
    const r = h - l
    const v = mx(na(b.volume) ? 0 : b.volume, 0)
    const bfCl = r > 0 ? clip((b.close - l) / r) : 0.5
    const upB = b.close >= b.open
    const est: number =
      params.profAttr === 'Candle Direction'
        ? upB
          ? 1
          : 0
        : params.profAttr === 'Hybrid'
          ? 0.5 * bfCl + 0.5 * (upB ? 1 : 0)
          : bfCl
    // РЕАЛЬНОЕ разбиение (T-Bank volumeBuy/volumeSell, акции): доля покупок
    // бара считается из биржевых данных, а не оценивается геометрией свечи.
    // Оба поля гарантированно присутствуют парой (инвариант Bar) — единая
    // точка применения честного разбиения для ВСЕХ профилей движка: и для
    // rolling-профилей уровней (swingWindowProfile), и для отображаемого
    // окна profLb. Бар без пары остаётся на оценке params.profAttr.
    const realPair = b.volumeBuy != null && b.volumeSell != null && b.volumeBuy + b.volumeSell > 0
    const bf = realPair ? b.volumeBuy! / (b.volumeBuy! + b.volumeSell!) : est
    if (realPair) realBars++
    const r0 = rowId(l)
    const r1 = rowId(h)
    for (let j = r0; j <= r1; j++) {
      const rl = bot + j * step
      const ov = r > 0 ? mx(0, mn(h, rl + step) - mx(l, rl)) : step
      const frac = r > 0 ? ov / r : 1
      if (frac > 0) {
        const av = v * frac
        tot[j] += av
        buy[j] += av * bf
      }
    }
  }
  return { bot, step, tot, buy, realBars, windowBars: newestAbs - oldestAbs + 1 }
}

export function profileNode(
  raw: number,
  supp: boolean,
  atrP: number,
  prof: Profile,
  params: EngineParams,
): [number, number, number, number, number] {
  const tot = prof.tot
  const buy = prof.buy
  const rows = tot.length
  let vmxRaw = 0
  for (const v of tot) vmxRaw = mx(vmxRaw, v)
  const vmx = vmxRaw > 0 ? vmxRaw : 0.0000001
  const rad = mx(atrP * params.srchAtr, prof.step * 2)
  let bestP = raw
  let bestE = -1
  let bestS = 0
  let bestPk = 0
  let bestDir = 0.5
  for (let r = 0; r < rows; r++) {
    const p = prof.bot + (r + 0.5) * prof.step
    const d = ab(p - raw)
    if (d <= rad) {
      const rv = tot[r]
      const nQ = rv / vmx
      const lv = r > 0 ? tot[r - 1] : rv
      const rv2 = r < rows - 1 ? tot[r + 1] : rv
      const nAvg = mx((lv + rv2) * 0.5, vmx * 0.01)
      const pk = clip((rv / nAvg - 0.85) / 0.65)
      const bSh = rv > 0 ? clip(buy[r] / rv) : 0.5
      const dir = supp ? bSh : 1 - bSh
      const prox = 1 - d / rad
      const e = 0.5 * nQ + 0.2 * pk + 0.2 * dir + 0.1 * prox
      if (e > bestE) {
        bestE = e
        bestP = p
        bestS = nQ
        bestPk = pk
        bestDir = dir
      }
    }
  }
  return [bestP, mx(bestE, 0), bestS, bestPk, bestDir]
}

function nearby(
  a: Lvl[],
  p: number,
  supp: boolean,
  tol: number,
  zTop: number,
  zBot: number,
  zonesOn: boolean,
  biOverlap: boolean,
): number {
  let id = -1
  let best = Infinity
  for (let i = 0; i < a.length; i++) {
    const lv = a[i]
    if (lv.supp !== supp) continue
    const d = ab(lv.p - p)
    // Pine nearby() geometry: a duplicate is not only a close price. The
    // candidate also matches when its price lies INSIDE the existing level's
    // zone, or — with biOverlap — when the two zones overlap by >= 50% of the
    // smaller one. Nearest price wins among the matches.
    const inZone = zonesOn && p >= lv.zoneBot && p <= lv.zoneTop
    const ov = mn(lv.zoneTop, zTop) - mx(lv.zoneBot, zBot)
    const minW = mn(lv.zoneTop - lv.zoneBot, zTop - zBot)
    const bi = zonesOn && biOverlap && minW > 0 && ov >= 0.5 * minW
    if (d <= tol || inZone || bi) {
      if (d < best) {
        best = d
        id = i
      }
    }
  }
  return id
}

export interface RunEngineOptions {
  bars: Bar[]
  params: EngineParams
  priceStep: number
  /** The still-forming tail bar (display-only): when present, the engine
   *  additionally probes the live Mega condition on it (Pine realtime) and
   *  returns `formingMega`. NEVER mutates the confirmed replay — levels,
   *  markers, events, stats stay byte-identical with or without it. */
  forming?: Bar | null
  markerHistory?: number // how many trailing bars to return markers for (default 300)
  eventCap?: number // max KEPT events (newest kept, oldest shifted out) — default 400; back-fill sweeps raise it (signal-monitor passes 2000 so deep replay does not evict old MEGA_UP)
}

/** Typed result of a full engine replay (the anonymous return shape of
 *  runEngine, named so heavy-calc consumers — the memoizer, routes, ML
 *  passes — share ONE explicit contract instead of re-inferring it).
 *  Treat instances as IMMUTABLE: the memoizer hands out shared references. */
export interface EngineRunResult {
  levels: LvlOut[]
  profile: ProfileOut | null
  dots: DotOut[]
  markers: MarkerOut[]
  events: EventOut[]
  stats: EngineStats
  brokenLevels: BrokenLvlOut[]
  formingMega: FormingMegaOut | null
}

export function runEngine({ bars, params, priceStep, forming = null, markerHistory = 300, eventCap }: RunEngineOptions): EngineRunResult {
  // Санитайзер входа (аудит 2-b): один нечисловой/битый бар отравляет
  // ATR/POC. ИНДЕКСЫ СОХРАНЯЕМ: прежний bars.filter() удалял бар и сдвигал
  // все последующие markers[].bar / dots / events / brokenLevels относительно
  // candles — маркеры рисовались не на своих свечах. Битый бар заменяется
  // плоским нулевым прокси по последней валидной цене (OHLC равны, объём 0).
  const isGoodBar = (b: Bar): boolean =>
    [b.open, b.high, b.low, b.close, b.volume].every((v) => Number.isFinite(v)) &&
    b.open > 0 &&
    b.high > 0 &&
    b.low > 0 &&
    b.close > 0 &&
    b.volume >= 0 &&
    b.high >= b.low &&
    b.high >= Math.max(b.open, b.close) &&
    b.low <= Math.min(b.open, b.close)
  if (!bars.every(isGoodBar)) {
    let fallbackClose = 0
    for (const b of bars) {
      if (isGoodBar(b)) {
        fallbackClose = b.close
        break
      }
    }
    if (!(fallbackClose > 0)) fallbackClose = 1
    let prevClose = fallbackClose
    let prevTime = Number.isFinite(bars[0]?.time) ? bars[0].time : 0
    const sanitized: Bar[] = new Array<Bar>(bars.length)
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i]
      if (isGoodBar(b)) {
        sanitized[i] = b
        prevClose = b.close
        if (Number.isFinite(b.time)) prevTime = b.time
      } else {
        const t = Number.isFinite(b.time) ? b.time : prevTime
        sanitized[i] = { time: t, open: prevClose, high: prevClose, low: prevClose, close: prevClose, volume: 0 }
        prevTime = t
      }
    }
    bars = sanitized
  }
  const n = bars.length
  const events: EventOut[] = []
  const markers: MarkerOut[] = []
  const pushEvent = (e: EventOut) => {
    events.push(e)
    if (events.length > (eventCap ?? 400)) events.shift() // keep the NEWEST events: early-history noise must not evict recent signals
  }
  if (n < 10) {
    return {
      levels: [],
      profile: null,
      dots: [],
      markers: [],
      events: [],
      stats: emptyStats(),
      brokenLevels: [],
      formingMega: null,
    }
  }
  const close = bars.map((b) => b.close)
  const open = bars.map((b) => b.open)
  const high = bars.map((b) => b.high)
  const low = bars.map((b) => b.low)
  const vol = bars.map((b) => (na(b.volume) ? 0 : b.volume))
  const time = bars.map((b) => b.time)

  const avgVol = sma(vol, params.avgVolLen)
  const clxSma = sma(vol, params.clxLen) // climax baseline SMA (incl. current bar)
  const atr = atrSeries(bars, 14)
  const atrSlow = atrSeries(bars, params.sqzLen) // volatility squeeze baseline
  const swL = params.swL
  const ABS_RAD = mn(3, swL)

  // absorption bar series + swing window
  const absBar = new Array<number>(n).fill(0)
  for (let i = 0; i < n; i++) {
    const cr = mx(high[i] - low[i], priceStep)
    const absV = mx(vol[i], 0)
    const absBase = na(avgVol[i]) ? absV : (avgVol[i] as number)
    const absVRat = absBase > 0 ? absV / absBase : 1
    const absBRat = ab(close[i] - open[i]) / cr
    absBar[i] = Math.sqrt(
      clip((ABS_BODY_MAX - absBRat) / ABS_BODY_MAX) * clip((absVRat - 1) / (ABS_VOL_X - 1)),
    )
  }
  const absSwing = new Array<number>(n).fill(0)
  for (let i = 0; i < n; i++) {
    const end = i - (swL - ABS_RAD)
    if (end >= 0) absSwing[i] = highest(absBar, end - ABS_RAD * 2, end)
  }

  // adaptive volume scale (q85 of vol/avg history, confirmed closes only)
  const lvlVrHist: number[] = []
  let vScScaleCur = 1

  const lvls: Lvl[] = []
  // display-only ghost history: levels removed by a confirmed break are kept
  // (newest first, capped) so the UI can show WHERE the old supports went
  const broken: BrokenLvlOut[] = []
  let climaxCount = 0
  let megaUpCount = 0
  let megaDownCount = 0
  let sweepCount = 0
  let snapbackWins = 0
  let purgeCount = 0
  let reviveCount = 0
  let vflCount = 0
  let fakeBreakCount = 0
  let squeezeCount = 0
  let pocReturnCount = 0

  // sweep armed tests
  const swPx: number[] = []
  const swSx: number[] = []
  const swBx: number[] = []
  const swIx: number[] = []

  // mega spacing stamps
  let msxLastBar: number | null = null
  // per-direction Mega spacing stamps (Pine msxDirSp, audit #10)
  let msxLastUp: number | null = null
  let msxLastDn: number | null = null
  // q85 Self-Floor history (Pine volSelfOn, audit #10): volume/avg ratios of
  // confirmed closes + their MSK weekday for the optional weekday adjustment
  const vrHist: number[] = []
  const vrWday: number[] = []
  let q85FloorCur = NaN

  // volatility squeeze state
  let sqzArmed = false

  // magnet arms: Pine arms a FIXED target price — the armed level's price at
  // arming time; later re-confirmations of that level must not move the goal
  // (audit 5.1). The armed target is kept as a PRICE and lives until the
  // touch or the horizon expiry — a level leaving the active pool (trimmed,
  // broken, swept) does NOT disarm it (audit: magnet lost-hit parity).
  let magUpRef: Lvl | null = null
  let magUpPx: number | null = null
  let magUpB = 0
  let magDnRef: Lvl | null = null
  let magDnPx: number | null = null
  let magDnB = 0

  const ready = (i: number) => i > params.avgVolLen + swL * 2 + 5

  function swingWindowProfile(i: number): Profile {
    const barsSw = mx(1, mn(params.profLb, i - swL + 1))
    const newest = i - swL
    return buildProfile(bars, newest, newest - barsSw + 1, params.pRs, params, priceStep)
  }

  function pivotFeatures(i: number, supp: boolean): [number, number] {
    const s = i - swL
    const volSwing = vol[s]
    const avgSwing = avgVol[s]
    const vb = avgSwing === undefined ? volSwing : avgSwing
    const vr = vb > 0 ? volSwing / vb : 1
    // Pine: float vs = adapVSc ? vScScaleCur : 1.0 — the adaptive scale is an
    // opt-in input (default false), not an always-on correction (audit 3.1)
    const vs = params.adapVSc ? vScScaleCur : 1
    const vSc = clip((vr - 0.8 * vs) / ((PIV_VOL_X - 0.8) * vs))
    const pr = mx(high[s] - low[s], priceStep)
    const wick = supp ? mn(open[s], close[s]) - low[s] : high[s] - mx(open[s], close[s])
    const wSc = clip(wick / pr / 0.5)
    return [vSc, wSc]
  }

  function storeLvl(
    i: number,
    a: Lvl[],
    p: number,
    raw: number,
    node: number,
    evid: number,
    nStr: number,
    pk: number,
    dir: number,
    supp: boolean,
    sc: number,
    atrP: number,
    zTop: number,
    zBot: number,
    bV: number,
    sV: number,
  ): boolean {
    let changed = false
    // Pine v6.3.1+ crossGuard: checked BEFORE the nearby() duplicate scan.
    // A candidate whose zone overlaps an OPPOSITE-side zone by >= 50% of the
    // smaller zone is blocked unless its score beats the neighbor's — support
    // and resistance must not occupy the same price area. Same-side merging
    // still proceeds (audit 2: Cross-Side Twin Guard). Pine also gates the
    // guard on zonesOn — with zones off there is no zone geometry to test
    // (audit #6 residual).
    if (params.crossGuard && params.zonesOn) {
      for (const ol of a) {
        if (ol.supp === supp) continue
        const ov = mn(ol.zoneTop, zTop) - mx(ol.zoneBot, zBot)
        const minW = mn(ol.zoneTop - ol.zoneBot, zTop - zBot)
        if (minW > 0 && ov >= 0.5 * minW && sc <= ol.sc) return changed
      }
    }
    const tol = mx(atrP * params.mergeAtr, priceStep)
    const id = nearby(a, p, supp, tol, zTop, zBot, params.zonesOn, params.biOverlap)
    const swingBar = i - swL
    if (id >= 0) {
      const lv = a[id]
      if (sc > lv.sc) {
        lv.p = p
        lv.sc = sc
        lv.raw = raw
        lv.node = node
        lv.evid = evid
        lv.nStr = nStr
        lv.pk = pk
        lv.dir = dir
        lv.born = swingBar
        lv.bornTime = time[swingBar]
        lv.bornBar = swingBar
        lv.buyV += bV
        lv.sellV += sV
        lv.stacks += 1
        if (lv.sweptB > 0) {
          reviveCount++
          pushEvent({
            bar: i,
            time: time[i],
            type: 'REVIVE',
            side: supp ? 1 : -1,
            price: close[i],
            levelPrice: lv.p,
            score: sc,
            detail: 'swept level revived by stronger re-confirmation',
          })
        }
        lv.sweptB = 0
        lv.zoneTop = zTop
        lv.zoneBot = zBot
        changed = true
      } else if (params.softMerge) {
        // Pine: the weak-candidate merge block runs only when softMerge is on
        // (default false) — otherwise the level's flow stats stay untouched
        // (audit 3.3)
        lv.buyV += bV
        lv.sellV += sV
        lv.weakStacks += 1
      }
    } else {
      const stR = Math.pow(10, Math.floor(Math.log10(mx(p, 1e-10))) - 2) * 2.5
      const rndN =
        params.rndOn &&
        ab(p - Math.round(p / stR) * stR) <= mn(0.3 * atrP, 0.5 * stR)
      a.push({
        p,
        sc,
        raw,
        node,
        evid,
        nStr,
        pk,
        dir,
        supp,
        born: swingBar,
        bornTime: time[swingBar],
        bornBar: swingBar,
        firstBorn: swingBar,
        tests: 0,
        bounces: 0,
        deepT: 0,
        outRun: i - swingBar,
        lastRetestBar: 0,
        buyV: bV,
        sellV: sV,
        rnd: rndN,
        sweptB: 0,
        stacks: 1,
        weakStacks: 0,
        tBuyV: 0,
        tSellV: 0,
        uid: i * 2 + (supp ? 1 : 0),
        lastTouchBar: 0,
        lastFakeBar: 0,
        zoneTop: zTop,
        zoneBot: zBot,
      })
      changed = true
    }
    return changed
  }

  function pivotEval(i: number, a: Lvl[], raw: number, supp: boolean, prof: Profile): void {
    const atrSwing = atr[i - swL]
    const atrP = mx(na(atrSwing) ? priceStep : (atrSwing as number), priceStep)
    const [node, evid, nStr, pk, dir] = profileNode(raw, supp, atrP, prof, params)
    const [vSc, wSc] = pivotFeatures(i, supp)
    // Pine gates only on nodeMin/evidMin — the extra `found` condition (any
    // profile row inside the search radius) was a port artifact and is gone;
    // the difference shows only at nodeMin = evidMin = 0 (audit 3, minor)
    const ok = nStr >= params.nodeMin && evid >= params.evidMin
    const pull = ok ? params.pullMax * clip(evid / 0.65) : 0
    const p = raw + (node - raw) * pull
    const sc = 100 * (0.5 * evid + 0.2 * absSwing[i] + 0.15 * vSc + 0.15 * wSc)
    const hiSwing = high[i - swL]
    const loSwing = low[i - swL]
    let zTop = mx(hiSwing, p)
    let zBot = mn(loSwing, p)
    if (zTop - zBot < priceStep * 3) {
      const mid = (zTop + zBot) * 0.5
      zTop = mid + priceStep * 2
      zBot = mid - priceStep * 2
    }
    if (ok && sc >= params.scoreMin) {
      let bV = 0
      let sV = 0
      const wTop = mn(2 * swL, i)
      for (let wi = swL; wi <= wTop; wi++) {
        const wv = mx(na(vol[i - wi]) ? 0 : vol[i - wi], 0)
        if (close[i - wi] > open[i - wi]) bV += wv
        else if (close[i - wi] < open[i - wi]) sV += wv
        else {
          bV += wv * 0.5
          sV += wv * 0.5
        }
      }
      storeLvl(
        i, a, p, raw, node, evid, nStr, pk, dir, supp, sc, atrP, zTop, zBot, bV, sV,
      )
    }
  }

  function manageBreaks(i: number, a: Lvl[]): void {
    // Pine: an undefined ATR simply makes buf = 0 — the break is still checked
    // against the raw reference, not skipped (audit 3.4b)
    const atrV = atr[i]
    const buf = na(atrV) ? 0 : mx(atrV as number, 0) * params.breakAtr
    for (let k = a.length - 1; k >= 0; k--) {
      const lv = a[k]
      // Pine (zonesOn default true): a break is confirmed against the ZONE
      // edge — breakP = supp ? zoneBot : zoneTop — not the level price
      // (audit 3.4). Zone edges remove levels LATER than lv.p did.
      const refP = params.zonesOn ? (lv.supp ? lv.zoneBot : lv.zoneTop) : lv.p
      const isBroken = lv.supp ? close[i] < refP - buf : close[i] > refP + buf
      if (isBroken) {
        pushEvent({
          bar: i,
          time: time[i],
          type: lv.supp ? 'BREAK_SUP' : 'BREAK_RES',
          side: lv.supp ? 1 : -1,
          price: close[i],
          levelPrice: lv.p,
          score: lv.sc,
          detail: `confirmed close beyond ${params.zonesOn ? 'zone edge' : 'level'} by Break ATR buffer`,
        })
        // ghost history (display only — the level still leaves the active pool)
        broken.unshift({
          p: lv.p,
          supp: lv.supp,
          sc: lv.sc,
          tier: lv.sc >= 82 ? 'Elite' : lv.sc >= 62 ? 'Strong' : lv.sc >= 45 ? 'Solid' : 'Weak',
          zoneTop: lv.zoneTop,
          zoneBot: lv.zoneBot,
          born: lv.born,
          bornTime: lv.bornTime,
          firstBorn: lv.firstBorn,
          brokenBar: i,
          brokenTime: time[i],
          breakClose: close[i],
          tests: lv.tests,
          bounces: lv.bounces,
        })
        if (broken.length > 10) broken.pop()
        a.splice(k, 1)
      }
    }
  }

  function trimLvls(i: number, a: Lvl[]): void {
    while (a.length > params.maxLvl) {
      // Pine trim_lvls(): the globally weakest level is removed —
      // priority = sc + 5*min(tests,10) + 10*min(bounces,5). The earlier TS
      // side-balanced variant changed the algorithm and was removed for Pine
      // parity (audit 3.7). With swpCoolHyg on, a cooled (swept) level takes
      // a -25 priority penalty and is cleaned up first.
      let weak = -1
      let wpr = Infinity
      for (let k = 0; k < a.length; k++) {
        const lv = a[k]
        // With swpCoolHyg on, a cooled (swept) level takes the -25 priority
        // penalty — but only once the snapback window has expired
        // (bar_index - sweptB > swpWin); a freshly swept level keeps its full
        // priority (audit 2: Cooled Level Hygiene)
        const pri =
          priority(lv) -
          (params.swpCoolHyg && lv.sweptB !== 0 && i - lv.sweptB > params.swpWin ? 25 : 0)
        if (pri < wpr) {
          wpr = pri
          weak = k
        }
      }
      if (weak < 0) break
      const lv = a[weak]
      pushEvent({
        bar: i,
        time: time[i],
        type: 'PURGE',
        side: lv.supp ? 1 : -1,
        price: close[i],
        levelPrice: lv.p,
        score: lv.sc,
        detail: 'trimmed: weakest active level (max levels exceeded)',
      })
      purgeCount++
      a.splice(weak, 1)
    }
  }

  const priority = (lv: Lvl) =>
    lv.sc + 5 * mn(lv.tests, 10) + 10 * mn(lv.bounces, 5)

  function sweepBlock(i: number, a: Lvl[]): void {
    const atrV = atr[i]
    // Pine: nz(atr) > 0 — the whole sweep block (registration + resolution)
    // is skipped until ATR is warm and strictly positive, not merely non-na
    // (audit 3, minor)
    const atrVal = na(atrV) ? 0 : (atrV as number)
    if (atrVal <= 0) return
    // revive-drop: armed tests whose level is back active without sweep
    for (let k = swPx.length - 1; k >= 0; k--) {
      let revived = false
      for (const lv of a) {
        if (lv.uid === swIx[k] && lv.sweptB === 0) {
          revived = true
          break
        }
      }
      if (revived) {
        swPx.splice(k, 1)
        swSx.splice(k, 1)
        swBx.splice(k, 1)
        swIx.splice(k, 1)
      }
    }
    // registration
    for (const lv of a) {
      if (lv.sweptB === 0) {
        // Pine swpFromZone: the sweep break can optionally reference the zone
        // edge (default false → level price, which the port now honours via
        // the switch instead of hard-coding lv.p) (audit 3.5)
        const refW = lv.supp
          ? (params.swpFromZone && params.zonesOn ? lv.zoneBot : lv.p)
          : (params.swpFromZone && params.zonesOn ? lv.zoneTop : lv.p)
        const brkW = lv.supp
          ? close[i] < refW - params.swpAtr * atrVal
          : close[i] > refW + params.swpAtr * atrVal
        if (brkW) {
          sweepCount++
          pushEvent({
            bar: i,
            time: time[i],
            type: 'SWEEP',
            side: lv.supp ? 1 : -1,
            price: close[i],
            levelPrice: lv.p,
            score: lv.sc,
            detail: 'confirmed close beyond level by Sweep Break distance; snapback test armed',
          })
          lv.sweptB = i
          swPx.push(lv.p)
          swSx.push(lv.supp ? -1 : 1)
          swBx.push(i)
          swIx.push(lv.uid)
        }
      }
    }
    // resolution
    for (let k = swPx.length - 1; k >= 0; k--) {
      const pw = swPx[k]
      const sideW = swSx[k]
      const okW = i > swBx[k] && (sideW === 1 ? close[i] < pw : close[i] > pw)
      const outW = i - swBx[k] >= params.swpWin
      if (okW || outW) {
        if (okW) {
          snapbackWins++
          pushEvent({
            bar: i,
            time: time[i],
            type: 'SNAPBACK_WIN',
            // swSx stores the swept DIRECTION code (+1 = resistance was swept,
            // -1 = support was swept), while the event contract wants the
            // LEVEL side (1 = support/bullish, -1 = resistance/bearish) —
            // invert (consilium 2-b #1: the bullish reclaim of a swept support
            // rendered as a bearish flag above the bar, and /api/events
            // persisted the inverted side)
            side: -sideW,
            price: close[i],
            levelPrice: pw,
            score: 0,
            detail: 'swept level snapped back within the window (win)',
          })
        }
        swPx.splice(k, 1)
        swSx.splice(k, 1)
        swBx.splice(k, 1)
        swIx.splice(k, 1)
      }
    }
  }

  function touchStats(i: number, a: Lvl[], hotBar: boolean): void {
    const atrV = atr[i]
    if (!params.tSO && !params.touchSepOn && params.retestSp <= 0 && params.fadeB <= 0) return
    const tsTol = params.touchTolAtr * mx(na(atrV) ? priceStep : (atrV as number), priceStep)
    for (const lv of a) {
      // Pine touchStats: with zonesOn the ZONE defines the touch
      // (high >= zoneBot and low <= zoneTop); the ATR buffer applies only
      // when zones are off (audit 3.6)
      const inZone = params.zonesOn
        ? high[i] >= lv.zoneBot && low[i] <= lv.zoneTop
        : high[i] >= lv.p - tsTol && low[i] <= lv.p + tsTol
      const countT = !params.touchSepOn || lv.outRun >= params.touchSepBars
      const actT = !params.swpOn || lv.sweptB === 0
      if (inZone) {
        lv.lastTouchBar = i
        if (params.tSO && countT && actT) {
          lv.tests += 1
          const tvR = high[i] - low[i]
          const tvF = tvR > 0 ? clip((close[i] - low[i]) / tvR) : close[i] >= open[i] ? 1 : 0
          const tvV = mx(vol[i], 0)
          lv.tBuyV += tvV * tvF
          lv.tSellV += tvV * (1 - tvF)
          const rejT = lv.supp ? close[i] > lv.p : close[i] < lv.p
          if (rejT) lv.bounces += 1
          // Pine: a deep touch compares against the zone MIDPOINT when zones
          // are on, not the level price
          const midT = params.zonesOn ? (lv.zoneTop + lv.zoneBot) * 0.5 : lv.p
          const deepNow = lv.supp ? low[i] < midT : high[i] > midT
          if (deepNow) lv.deepT += 1
        }
        const rtNew =
          params.retestSp > 0 &&
          actT &&
          lv.outRun > 0 &&
          (lv.lastRetestBar === 0 || i - lv.lastRetestBar >= params.retestSp)
        if (rtNew) {
          lv.lastRetestBar = i
          // Pine plots the retest cross only when the bar is not already taken by
          // a Climax diamond or a Mega triangle (plotshape: not (clxShowBar or
          // msxBull or msxBear)) — the retest STATE still advances either way
          // (audit, engine §B marker parity)
          if (
            !hotBar &&
            (markers.length === 0 ||
              markers[markers.length - 1].bar !== i ||
              markers[markers.length - 1].type !== 'retest')
          ) {
            markers.push({
              bar: i,
              time: time[i],
              type: 'retest',
              price: low[i],
              detail: lv.supp ? 'S' : 'R',
            })
          }
        }
      }
      lv.outRun = inZone ? 0 : lv.outRun + 1
    }
  }

  function pruneDead(i: number, a: Lvl[]): void {
    // Pine swpCoolHyg cool-purge: a cooled (swept) level that has not revived
    // within staleBars is deleted — the snapback window is long expired and
    // the level never earned its way back. Pine conditions the purge on BOTH
    // swpCoolHyg and swpOn (audit #4 residual: the swpOn gate was missing, so
    // swpCoolHyg alone purged levels even with the sweep subsystem off).
    if (params.swpCoolHyg && params.swpOn) {
      for (let k = a.length - 1; k >= 0; k--) {
        const lv = a[k]
        if (lv.sweptB !== 0 && i - lv.sweptB > params.staleBars) {
          pushEvent({
            bar: i,
            time: time[i],
            type: 'PURGE',
            side: lv.supp ? 1 : -1,
            price: close[i],
            levelPrice: lv.p,
            score: lv.sc,
            detail: 'cooled (swept) level past the hygiene window auto-cleaned',
          })
          purgeCount++
          a.splice(k, 1)
        }
      }
    }
    if (!params.staleOn || !params.tSO) return
    for (let k = a.length - 1; k >= 0; k--) {
      const lv = a[k]
      const ageRef = lv.firstBorn > 0 ? lv.firstBorn : lv.bornBar
      const stalePurge =
        i - ageRef > params.staleBars &&
        lv.tests + lv.bounces === 0 &&
        (!params.touchSepOn || lv.outRun > 0)
      if (stalePurge) {
        pushEvent({
          bar: i,
          time: time[i],
          type: 'PURGE',
          side: lv.supp ? 1 : -1,
          price: close[i],
          levelPrice: lv.p,
          score: lv.sc,
          detail: 'stale untouched level auto-cleaned',
        })
        purgeCount++
        a.splice(k, 1)
      }
    }
  }

  // Pure condition math of the climax/mega complex. Extracted verbatim from
  // the former monolithic climaxMega() so the FORMING-bar probe (bottom of
  // runEngine) can reuse the EXACT same gate chain — single code path, zero
  // drift risk between the confirmed replay and the live "in the moment"
  // triangle. Reads only: no counters, no events, no markers, no stamps.
  // `src` carries the per-bar arrays: the replay passes the confirmed arrays,
  // the probe passes extended copies with the still-forming bar appended
  // (Pine realtime semantics — ta.sma/ta.atr recompute on the live bar).
  type MegaSrc = {
    vol: number[]
    time: number[]
    high: number[]
    low: number[]
    close: number[]
    open: number[]
    clxSma: (number | undefined)[]
    avgVol: (number | undefined)[]
    atr: (number | undefined)[]
  }
  function megaConditions(
    i: number,
    src: MegaSrc,
  ): { ratio: number; clxAvg: number; thrEff: number; clxClimax: boolean; clxShowBar: boolean; msxBull: boolean; msxBear: boolean } {
    if (!params.clxOn && !params.msxOn && !params.volSelfOn) {
      return { ratio: 0, clxAvg: 0, thrEff: params.clxMult, clxClimax: false, clxShowBar: false, msxBull: false, msxBear: false }
    }
    // Baseline per Pine clxAvg semantics (audit #10):
    //   clxSyncAvg  → SMA(avgVolLen) of the pivot engine;
    //   clxBaseExcl → the window ends at the PREVIOUS bar (an honest multiple
    //     of history); clxBaseMed → median of the previous clxLen bars;
    //   default     → SMA(clxLen) including the current bar.
    let clxAvg = 0
    if (params.clxSyncAvg) {
      const av = src.avgVol[i]
      clxAvg = na(av) ? 0 : (av as number)
    } else if (params.clxBaseExcl && params.clxBaseMed) {
      const prev: number[] = []
      for (let k = 1; k <= params.clxLen && i - k >= 0; k++) prev.push(src.vol[i - k])
      clxAvg = prev.length >= params.clxLen ? median(prev) : 0
    } else if (params.clxBaseExcl) {
      // ta.sma(volume[1], clxLen) = the plain SMA evaluated one bar back
      const prev = i >= 1 ? src.clxSma[i - 1] : undefined
      clxAvg = na(prev) ? 0 : (prev as number)
    } else {
      const cur = src.clxSma[i]
      clxAvg = na(cur) ? 0 : (cur as number)
    }
    const ratio = clxAvg > 0 ? src.vol[i] / clxAvg : 0
    // q85 Self-Floor (Pine volSelfOn): the effective threshold is
    // max(clxMult, q85 * weekdayFactor). The floor is read as of the
    // PREVIOUS confirmed close — the current bar joins the distribution only
    // after detection below, so a bar can never raise its own threshold
    // (Pine 1230-1247, the no-vanish previous-close pattern). For the FORMING
    // probe the replay has already finished, so vrHist/q85FloorCur include
    // every confirmed close — exactly the "previous close" floor the live
    // bar must face.
    let wkMult = 1
    if (params.volSelfOn && params.volWkOn && vrHist.length >= 20) {
      const wd = mskWeekday(src.time[i])
      const same: number[] = []
      for (let k = 0; k < vrHist.length; k++) if (vrWday[k] === wd) same.push(vrHist[k])
      if (same.length >= 16) {
        const medAll = median(vrHist)
        const medWd = median(same)
        if (medAll > 0) wkMult = mx(0.9, mn(1.3, medWd / medAll))
      }
    }
    let thrEff = params.clxMult
    if (params.volSelfOn && Number.isFinite(q85FloorCur)) {
      thrEff = mx(params.clxMult, q85FloorCur * wkMult)
    }
    const atrV = src.atr[i]
    const atrVal = na(atrV) ? priceStep : (atrV as number)
    // near-level scan (applies to the climax display only; the probe reads
    // the final post-replay level state — same as the loop's last bar)
    let supNear = false
    let resNear = false
    if (params.clxOn && params.clxNearOnly && lvls.length > 0) {
      const clxTol = params.clxNearAtr * mx(atrVal, priceStep)
      for (const lv of lvls) {
        // Pine: near-level is a candle/zone intersection when zones are on
        // (audit 4.3)
        const nearLv = params.zonesOn
          ? src.high[i] >= lv.zoneBot && src.low[i] <= lv.zoneTop
          : src.high[i] >= lv.p - clxTol && src.low[i] <= lv.p + clxTol
        if (nearLv) {
          if (lv.supp) supNear = true
          else resNear = true
        }
      }
    }
    const nearOk = !params.clxOn || !params.clxNearOnly || supNear || resNear
    // Pine splits the VOLUME condition (clxClimax = clxVolHot, no proximity
    // test — pine.txt 1248-1250) from the DISPLAY condition (clxShowBar adds
    // clxNearOk). VFL capture follows the volume flag only, like Pine's
    // vfl_diamonds() (audit #11: clxClimax must not include nearOk).
    const clxClimax = params.clxOn && ratio >= thrEff
    const clxShowBar = clxClimax && nearOk
    // mega spike
    const msxPos = src.high[i] - src.low[i] > 0 ? (src.close[i] - src.low[i]) / (src.high[i] - src.low[i]) : 0.5
    // Pine: msxRngX = nz(atr, high-low) > 0 ? (high-low)/nz(atr, high-low) : 0 —
    // with ATR not yet warm (na) the multiple is rng/rng = 1.0, NOT the raw
    // range in price units (audit, engine §B: diverged from Pine on warm-up
    // bars and could false-pass msxQualRng when clxLen < 14)
    const rngI = src.high[i] - src.low[i]
    const msxDenom = na(atrV) ? rngI : (atrV as number)
    const msxRngX = msxDenom > 0 ? rngI / msxDenom : 0
    // Pine: msxLegs = clxOn and msxOn and clxRatio >= msxMult — Mega Spike is
    // gated by the Climax master switch too (audit 4.2)
    const legs = params.clxOn && params.msxOn && ratio >= params.msxMult
    // shared spacing stamp; msxDirSp switches to PER-DIRECTION stamps so a
    // buyer Mega no longer consumes the seller's spacing slot (Pine 1258-1259)
    const spaceAny =
      params.msxQualSpace <= 0 || msxLastBar === null || i - msxLastBar >= params.msxQualSpace
    const spaceUp = params.msxDirSp
      ? params.msxQualSpace <= 0 || msxLastUp === null || i - msxLastUp >= params.msxQualSpace
      : spaceAny
    const spaceDn = params.msxDirSp
      ? params.msxQualSpace <= 0 || msxLastDn === null || i - msxLastDn >= params.msxQualSpace
      : spaceAny
    const qualUp =
      !params.msxQualOn ||
      (msxPos >= 1 - params.msxQualPos && msxRngX >= params.msxQualRng && spaceUp)
    const qualDn =
      !params.msxQualOn ||
      (msxPos <= params.msxQualPos && msxRngX >= params.msxQualRng && spaceDn)
    const msxBull = legs && src.close[i] > src.open[i] && qualUp
    const msxBear = legs && src.close[i] < src.open[i] && qualDn
    return { ratio, clxAvg, thrEff, clxClimax, clxShowBar, msxBull, msxBear }
  }

  // Side-effect wrapper — the per-bar replay path. Condition math lives in
  // megaConditions() above; markers/events/counters/stamps stay here exactly
  // as before the extraction (byte-identical replay output).
  function climaxMega(i: number): { clxClimax: boolean; clxShowBar: boolean; msxBull: boolean; msxBear: boolean } {
    const cond = megaConditions(i, { vol, time, high, low, close, open, clxSma, avgVol, atr })
    const { ratio, clxAvg, thrEff, clxClimax, clxShowBar, msxBull, msxBear } = cond
    // Pine: the climax diamond yields the bar to the Mega triangle
    // (plotshape condition clxShowBar and not msxBull and not msxBear).
    // NOTE: the CLIMAX event below is pushed on EVERY showing bar — marker
    // parity with Pine's plotshape; Pine's alertcondition fires on the
    // rising edge only, which is deliberately NOT reproduced here.
    // The marker push is therefore DEFERRED until msxBull/msxBear are known
    // (audit, engine §B marker parity).
    let clxMarkerPending = false
    if (clxShowBar) {
      climaxCount++
      clxMarkerPending = true
      pushEvent({
        bar: i,
        time: time[i],
        type: 'CLIMAX',
        side: 0,
        price: close[i],
        levelPrice: 0,
        score: 0,
        detail: `volume ${ratio.toFixed(2)}x SMA${params.clxLen} baseline (threshold ${thrEff === params.clxMult ? params.clxMult : `${thrEff.toFixed(2)}x (q85 floor)`})`,
      })
    }
    // deferred climax marker: only when the bar carries no Mega triangle
    if (clxMarkerPending && !msxBull && !msxBear) {
      markers.push({
        bar: i,
        time: time[i],
        type: 'climax',
        price: low[i],
        detail: `${ratio.toFixed(2)}x SMA${params.clxLen}`,
      })
    }
    if (msxBull) {
      megaUpCount++
      markers.push({
        bar: i,
        time: time[i],
        type: 'mega_up',
        price: low[i],
        detail: `${ratio.toFixed(2)}x buyer`,
      })
      pushEvent({
        bar: i,
        time: time[i],
        type: 'MEGA_UP',
        side: 0,
        price: close[i],
        levelPrice: 0,
        score: 0,
        detail: `probable large buyer: volume ${ratio.toFixed(2)}x${params.msxQualOn ? ', quality gate passed' : ''}`,
      })
    }
    if (msxBear) {
      megaDownCount++
      markers.push({
        bar: i,
        time: time[i],
        type: 'mega_down',
        price: high[i],
        detail: `${ratio.toFixed(2)}x seller`,
      })
      pushEvent({
        bar: i,
        time: time[i],
        type: 'MEGA_DOWN',
        side: 0,
        price: close[i],
        levelPrice: 0,
        score: 0,
        detail: `probable large seller: volume ${ratio.toFixed(2)}x${params.msxQualOn ? ', quality gate passed' : ''}`,
      })
    }
    if (msxBull) msxLastUp = i
    if (msxBear) msxLastDn = i
    if (msxBull || msxBear) msxLastBar = i
    // the confirmed close joins the q85 distribution AFTER detection —
    // the bar can never retro-raise its own threshold (Pine 1237-1247)
    if (params.volSelfOn && clxAvg > 0) {
      vrHist.push(ratio)
      vrWday.push(mskWeekday(time[i]))
      if (vrHist.length > 120) {
        vrHist.shift()
        vrWday.shift()
      }
      if (vrHist.length >= 20) {
        const sorted = [...vrHist].sort((a, b) => a - b)
        q85FloorCur = sorted[Math.ceil(0.85 * (sorted.length - 1))]
      }
    }
    return { clxClimax, clxShowBar, msxBull, msxBear }
  }

  function vflCapture(
    i: number,
    clxClimax: boolean,
    msxBull: boolean,
    msxBear: boolean,
  ): void {
    if (!params.vflOn) return
    if (!clxClimax && !msxBull && !msxBear) return
    const atrV = atr[i]
    const vflTol = params.touchTolAtr * mx(na(atrV) ? priceStep : (atrV as number), priceStep)
    for (const lv of lvls) {
      if (params.swpOn && lv.sweptB !== 0) continue
      // Pine: the capture area is the ZONE when zones are on; closeIn is a
      // close inside the zone (ATR buffer only when zones off) (audit 4.4)
      const inZone = params.zonesOn
        ? high[i] >= lv.zoneBot && low[i] <= lv.zoneTop
        : high[i] >= lv.p - vflTol && low[i] <= lv.p + vflTol
      const closeIn = params.zonesOn
        ? close[i] <= lv.zoneTop && close[i] >= lv.zoneBot
        : ab(close[i] - lv.p) <= vflTol
      if (inZone) {
        // Pine vflStrict: strict mode counts only closes inside the zone —
        // shadow-only taps are ignored
        if (params.vflStrict && !closeIn) continue
        const kind = msxBull ? 'Mega Spike (large buyer)' : msxBear ? 'Mega Spike (large seller)' : 'Volume climax'
        const tier = closeIn
          ? params.zonesOn
            ? 'close inside zone'
            : 'close inside touch buffer'
          : 'wick tap'
        pushEvent({
          bar: i,
          time: time[i],
          type: 'VFL_ABS',
          side: lv.supp ? 1 : -1,
          price: close[i],
          levelPrice: lv.p,
          score: lv.sc,
          detail: `${kind} inside touch zone of ${(lv.supp ? 'support' : 'resistance')} ${lv.p.toPrecision(6)} - probable absorption (${tier})`,
        })
        vflCount++
        markers.push({
          bar: i,
          time: time[i],
          type: 'vfl',
          price: lv.p,
          detail: tier,
          closeIn,
        })
        // Pine iterates ALL matched levels (one marker per level, no early
        // exit) — the old `break` dropped markers on the remaining levels
      }
    }
  }

  function fakeBreakBlock(i: number, a: Lvl[]): void {
    if (!params.fkOn) return
    const atrV = atr[i]
    if (na(atrV)) return
    const atrVal = atrV as number
    const pen = params.fkAtr * atrVal
    if (pen <= 0) return
    for (const lv of a) {
      if (params.swpOn && lv.sweptB !== 0) continue
      if (lv.lastFakeBar > 0 && i - lv.lastFakeBar < params.fkSpace) continue
      // wick pierces the level by Min Wick ATR but the close stays on the
      // original side — a trap, not a confirmed break (manageBreaks handles those)
      let faked = false
      let trap = ''
      if (lv.supp) {
        if (low[i] < lv.p - pen && close[i] > lv.p) {
          faked = true
          trap = 'bull trap'
        }
      } else if (high[i] > lv.p + pen && close[i] < lv.p) {
        faked = true
        trap = 'bear trap'
      }
      if (!faked) continue
      lv.lastFakeBar = i
      fakeBreakCount++
      pushEvent({
        bar: i,
        time: time[i],
        type: 'FAKE_BRK',
        side: lv.supp ? 1 : -1,
        price: close[i],
        levelPrice: lv.p,
        score: lv.sc,
        detail: `wick pierced ${lv.supp ? 'support' : 'resistance'} by ${(pen / atrVal).toFixed(2)} ATR but closed back inside — ${trap}`,
      })
    }
  }

  function squeezeBlock(i: number): void {
    if (!params.sqzOn) return
    const f = atr[i]
    const s = atrSlow[i]
    if (na(f) || na(s)) return
    const fV = f as number
    const sV = s as number
    if (fV <= 0 || sV <= 0) return
    const ratio = fV / sV
    if (!sqzArmed) {
      if (ratio <= params.sqzRatio) {
        sqzArmed = true
        squeezeCount++
        pushEvent({
          bar: i,
          time: time[i],
          type: 'SQUEEZE_ON',
          side: 0,
          price: close[i],
          levelPrice: 0,
          score: 0,
          detail: `ATR14/ATR${params.sqzLen} = ${ratio.toFixed(2)} <= ${params.sqzRatio.toFixed(2)} — volatility compression, expansion likely ahead`,
        })
      }
      return
    }
    // armed: resolve on a range-expansion bar (direction from the close)
    const range = high[i] - low[i]
    if (range >= params.sqzPopX * fV) {
      sqzArmed = false
      const up = close[i] >= open[i]
      pushEvent({
        bar: i,
        time: time[i],
        type: 'SQUEEZE_POP',
        side: up ? 1 : -1,
        price: close[i],
        levelPrice: 0,
        score: 0,
        detail: `expansion bar ${(range / fV).toFixed(2)}x fast ATR after squeeze — ${up ? 'bullish' : 'bearish'} resolve`,
      })
    }
  }

  function magnetBlock(i: number, a: Lvl[]): void {
    if (!params.magOn) {
      // Pine resets both armed targets when the feature is switched off
      magUpRef = null
      magUpPx = null
      magDnRef = null
      magDnPx = null
      return
    }
    if (na(atr[i])) return
    const atrVal = atr[i] as number
    let bUpM = 0
    let bDnM = 0
    let pUpRef: Lvl | null = null
    let pDnRef: Lvl | null = null
    const limM = params.magWinAtr * atrVal
    for (const lv of a) {
      if ((!params.swpOn || lv.sweptB === 0) && ab(lv.p - close[i]) <= limM) {
        if (lv.p > close[i]) {
          if (lv.sc > bUpM) {
            bUpM = lv.sc
            pUpRef = lv
          }
        } else {
          if (lv.sc > bDnM) {
            bDnM = lv.sc
            pDnRef = lv
          }
        }
      }
    }
    // NOTE (audit, magnet lost-hit parity): the armed target is NOT disarmed
    // when its level leaves the active pool or gets swept — Pine stores the
    // target as a PRICE that lives until the touch or the horizon expiry.
    // manageBreaks/trim usually remove the level on the very bar the price
    // reaches it, so the old disarm-on-removal silently dropped ~44% of the
    // MAGNET_HIT events seen with the Pine logic.
    // hits / expiry (against the FIXED armed price, Pine-style)
    if (magUpRef !== null && magUpPx !== null) {
      if (high[i] >= magUpPx) {
        pushEvent({
          bar: i,
          time: time[i],
          type: 'MAGNET_HIT_UP',
          side: -1,
          price: close[i],
          levelPrice: magUpPx,
          score: 0,
          detail: 'armed magnet target above was touched',
        })
        magUpRef = null
        magUpPx = null
      } else if (i - magUpB >= params.magHor) {
        magUpRef = null
        magUpPx = null
      }
    }
    if (magDnRef !== null && magDnPx !== null) {
      if (low[i] <= magDnPx) {
        pushEvent({
          bar: i,
          time: time[i],
          type: 'MAGNET_HIT_DN',
          side: 1,
          price: close[i],
          levelPrice: magDnPx,
          score: 0,
          detail: 'armed magnet target below was touched',
        })
        magDnRef = null
        magDnPx = null
      } else if (i - magDnB >= params.magHor) {
        magDnRef = null
        magDnPx = null
      }
    }
    // re-arm (snapshot the target price at arming time — Pine stores the
    // price, not a live reference)
    if (magUpRef === null && pUpRef !== null && pUpRef.p - close[i] >= atrVal && high[i] < pUpRef.p) {
      magUpRef = pUpRef
      magUpPx = pUpRef.p
      magUpB = i
    }
    if (magDnRef === null && pDnRef !== null && close[i] - pDnRef.p >= atrVal && low[i] > pDnRef.p) {
      magDnRef = pDnRef
      magDnPx = pDnRef.p
      magDnB = i
    }
  }

  // Pivot detection: two independent value arrays. Pine ta.pivothigh/low tie
  // rule (verified against community ports of the runtime): NON-strict on the
  // older/left side (an equal neighbor does NOT cancel), strict on the
  // newer/right side — so an equal-high plateau yields ONE pivot on its most
  // recent bar (audit 3.9).
  const pivotHighVals = new Array<number>(n).fill(NaN)
  const pivotLowVals = new Array<number>(n).fill(NaN)
  for (let i = swL * 2; i < n; i++) {
    const s = i - swL
    const h = bars[s].high
    const l = bars[s].low
    let isHigh = true
    let isLow = true
    for (let k = 1; k <= swL; k++) {
      if (bars[s - k].high > h || bars[s + k].high >= h) isHigh = false
      if (bars[s - k].low < l || bars[s + k].low <= l) isLow = false
    }
    if (isHigh) pivotHighVals[i] = h
    if (isLow) pivotLowVals[i] = l
  }

  // Main replay loop
  for (let i = 0; i < n; i++) {
    // adaptive volume scale update (previous bar's data) — Pine updates the
    // scale only while adapVSc is enabled (audit 3.1)
    if (params.adapVSc && i >= 1) {
      const vbP = na(avgVol[i - 1]) ? 0 : (avgVol[i - 1] as number)
      if (vbP > 0) {
        lvlVrHist.push(mx(vol[i - 1], 0) / vbP)
        if (lvlVrHist.length > 120) lvlVrHist.shift()
        if (lvlVrHist.length >= 40) {
          const sorted = [...lvlVrHist].sort((a, b) => a - b)
          const vq = sorted[Math.ceil(0.85 * (sorted.length - 1))]
          vScScaleCur = mx(1, mn(2, vq / PIV_VOL_X))
        }
      }
    }
    // 1. pivots -> levels
    const anyPivot = ready(i) && (!Number.isNaN(pivotLowVals[i]) || !Number.isNaN(pivotHighVals[i]))
    if (anyPivot) {
      const prof = swingWindowProfile(i)
      if (!Number.isNaN(pivotLowVals[i])) pivotEval(i, lvls, pivotLowVals[i], true, prof)
      if (!Number.isNaN(pivotHighVals[i])) pivotEval(i, lvls, pivotHighVals[i], false, prof)
    }
    // 2. sweeps
    if (params.swpOn) sweepBlock(i, lvls)
    // 3. breaks
    manageBreaks(i, lvls)
    // 4. trim
    trimLvls(i, lvls)
    // 5. climax / mega
    const { clxClimax, clxShowBar, msxBull, msxBear } = climaxMega(i)
    // 6. VFL
    vflCapture(i, clxClimax, msxBull, msxBear)
    // 7. touch stats — hotBar = the bar is already marked by a Climax diamond
    // or a Mega triangle: Pine suppresses the retest cross there (plotshape)
    touchStats(i, lvls, clxShowBar || msxBull || msxBear)
    // 8. prune
    pruneDead(i, lvls)
    // 9. magnet
    magnetBlock(i, lvls)
    // 10. false breakouts
    fakeBreakBlock(i, lvls)
    // 11. volatility squeeze
    squeezeBlock(i)
  }

  // ---- build outputs ----
  const last = n - 1
  const outLevels: LvlOut[] = lvls.map((lv) => {
    // Pine strong_pass(): near is measured to the ZONE edge when zones are on
    // (support → zoneBot, resistance → zoneTop), not the level price (audit 5.5)
    const edgeS = params.zonesOn ? (lv.supp ? lv.zoneBot : lv.zoneTop) : lv.p
    return {
      uid: lv.uid,
      p: lv.p,
      sc: lv.sc,
      raw: lv.raw,
      node: lv.node,
      evid: lv.evid,
      nStr: lv.nStr,
      pk: lv.pk,
      dir: lv.dir,
      supp: lv.supp,
      born: lv.born,
      bornTime: lv.bornTime,
      firstBorn: lv.firstBorn,
      tests: lv.tests,
      bounces: lv.bounces,
      deepT: lv.deepT,
      buyV: lv.buyV,
      sellV: lv.sellV,
      tBuyV: lv.tBuyV,
      tSellV: lv.tSellV,
      stacks: lv.stacks,
      weakStacks: lv.weakStacks,
      rnd: lv.rnd,
      sweptB: lv.sweptB,
      sweptTime: lv.sweptB > 0 ? time[lv.sweptB] : null,
      zoneTop: lv.zoneTop,
      zoneBot: lv.zoneBot,
      lastTouchBar: lv.lastTouchBar,
      outRun: lv.outRun,
      tier: lv.sc >= 82 ? 'Elite' : lv.sc >= 62 ? 'Strong' : lv.sc >= 45 ? 'Solid' : 'Weak',
      strong: lv.bounces >= params.touchBounceMin,
      near: !na(atr[last]) && ab(close[last] - edgeS) <= (atr[last] as number),
      // Pine ageS (strong_pass, pine.txt 1488): fade age from
      // max(bornBar, lastTouchBar) with a STRICT >; swept levels are excluded
      // from fading only while the sweep subsystem is on (not swpdS)
      faded:
        params.fadeB > 0 &&
        !(params.swpOn && lv.sweptB > 0) &&
        last - mx(lv.bornBar, lv.lastTouchBar) > params.fadeB,
    }
  })

  // displayed profile: ROLLING profLb window ending at the last bar — the Pine
  // script's own methodology (profLb / pRs are the script's profile inputs and
  // are mirrored 1:1 in Settings). A full-loaded-history window diverges from
  // the script whenever the chart depth differs from profLb, which is exactly
  // the "POC разный" complaint.
  let profile: ProfileOut | null = null
  const profBars = mx(1, mn(params.profLb, n))
  const disp = buildProfile(bars, last, last - profBars + 1, params.pRs, params, priceStep)
  let vmx = 0
  let pocIdx = -1
  for (let r = 0; r < disp.tot.length; r++) {
    if (disp.tot[r] > vmx) {
      vmx = disp.tot[r]
      pocIdx = r
    }
  }
  if (pocIdx >= 0 && vmx > 0) {
    const rows = disp.tot.length
    // Pine draw_profile: POC is interpolated across the max row and its two
    // neighbors — pPos = ((poc-0.5)*vm + (poc+0.5)*v0 + (poc+1.5)*vp)/ws,
    // then the line/label sit at bot + clamp(pPos, 0.5, rows-0.5)*step.
    // This matches the script's own «POC …» label; the plain row-center
    // convention shifted the reported POC and caused the "POC разный" mismatch.
    const v0 = disp.tot[pocIdx]
    const vm = pocIdx > 0 ? disp.tot[pocIdx - 1] : 0
    const vp = pocIdx < rows - 1 ? disp.tot[pocIdx + 1] : 0
    const ws = vm + v0 + vp
    const pPos = ws > 0 ? ((pocIdx - 0.5) * vm + (pocIdx + 0.5) * v0 + (pocIdx + 1.5) * vp) / ws : pocIdx + 0.5
    const pocPrice = disp.bot + Math.max(0.5, Math.min(rows - 0.5, pPos)) * disp.step
    const pocBuyShare = v0 > 0 ? clip(disp.buy[pocIdx] / v0) : 0.5
    // Profile Anatomy classifier (display-only port of "VP Anatomies"):
    // runs on the SAME displayed profile the UI draws. `up` mirrors the
    // reference momentum rule — last close vs the oldest close of the profile
    // window (Pine: close >= close[lb-1]). Never feeds back into engine
    // state: levels/markers/events stay byte-comparable with anatOn=false.
    let anatomy: ProfileAnatomyOut | null = null
    if (params.anatOn) {
      const oldest = mx(0, last - profBars + 1)
      const up = close[last] >= close[oldest]
      anatomy = classifyProfileAnatomy(
        disp.tot,
        disp.bot,
        disp.step,
        {
          vaPct: params.anatVaPct / 100,
          smoothN: params.anatSmoothN,
          secondRatio: params.anatSecondRatio,
          valleyRatio: params.anatValleyRatio,
          posHi: params.anatPosHi,
          posLo: params.anatPosLo,
        },
        up,
      )
    }
    profile = {
      bot: disp.bot,
      step: disp.step,
      rows,
      total: disp.tot,
      buy: disp.buy,
      sell: disp.tot.map((t, r) => mx(0, t - disp.buy[r])),
      pocIdx,
      pocPrice,
      pocBuyShare,
      anatomy,
      // честная метка источника buy/sell разбиения: 100% баров окна с
      // биржевым разбиением T-Bank → attrReal, иначе доля (смешанная серия
      // Finam-оценка + T-Bank-разбиение при частичном покрытии)
      attrReal: disp.realBars >= disp.windowBars,
      attrBars: disp.realBars,
      attrWindow: disp.windowBars,
    }
  }

  // POC return: price extended away from the POC, then came back within
  // tolerance — the magnet thesis is fulfilled. Post-pass over the trailing
  // window using the displayed (final) POC — deterministic and cheap.
  if (profile && params.pocOn) {
    const poc = profile.pocPrice
    const from = mx(0, last - params.pocLook + 1)
    let away = false
    let awaySign = 0
    for (let i = from; i <= last; i++) {
      const aV = atr[i]
      if (na(aV)) continue
      const atrV = aV as number
      if (atrV <= 0) continue
      const d = close[i] - poc
      const ad = ab(d)
      if (away) {
        if (ad <= params.pocTolAtr * atrV) {
          pocReturnCount++
          pushEvent({
            bar: i,
            time: time[i],
            type: 'POC_RETURN',
            side: awaySign > 0 ? 1 : -1,
            price: close[i],
            levelPrice: poc,
            score: 0,
            detail: `price returned to POC ${poc.toPrecision(6)} after extending ${params.pocAwayAtr.toFixed(1)}+ ATR away — magnet fulfilled`,
          })
          away = false
          awaySign = 0
        } else if (Math.sign(d) !== awaySign && ad >= params.pocAwayAtr * atrV) {
          awaySign = Math.sign(d) // crossed to the other side while away
        }
      } else if (ad >= params.pocAwayAtr * atrV) {
        away = true
        awaySign = Math.sign(d)
      }
    }
    // this post-pass runs AFTER the main replay loop, so without a re-sort the
    // POC_RETURN events land at the tail out of chronological order — the
    // scanner reads events[events.length-1] as "latest event" and would report
    // a week-old POC_RETURN as the freshest one (audit, engine §B)
    events.sort((a, b) => a.bar - b.bar)
  }

  // dots
  const dots: DotOut[] = []
  for (const lv of lvls) {
    const age = lv.bornBar > 0 ? last - lv.bornBar : 0
    const vis = params.dotHideAfter <= 0 || age <= params.dotHideAfter
    if (!vis) continue
    dots.push({
      bar: lv.born,
      time: lv.bornTime,
      p: lv.p,
      supp: lv.supp,
      sc: lv.sc,
      ring: lv.sc >= 62,
      evid: lv.evid,
    })
  }

  // ── Forming-bar Mega probe («в моменте») ──
  // Re-runs the EXACT confirmed gate chain (megaConditions above) over the
  // still-forming tail bar with Pine realtime semantics: SMA/ATR recompute
  // INCLUDING the partial bar, while the q85 floor and the spacing stamps
  // stay as of the last CONFIRMED close — the forming bar joins nothing
  // (same no-retro-raise rule as the replay). Pure display: no events, no
  // markers, no state mutation — the confirmed replay is byte-identical
  // with or without `forming`. The result CAN vanish before the bell if the
  // close degrades (honest «forming» semantics); once the bar closes, the
  // confirmed replay takes over and the solid triangle replaces the hollow
  // one. Volume is monotonic within a bar, so once the ratio crosses the
  // threshold it never uncrosses — only the quality gates (close position,
  // range, candle colour) can still flip.
  const formingMega: FormingMegaOut | null = (() => {
    if (!forming || !params.clxOn || !params.msxOn || n < 30) return null
    const fb: Bar = forming
    const ok =
      [fb.open, fb.high, fb.low, fb.close, fb.volume].every((v) => Number.isFinite(v)) &&
      fb.open > 0 &&
      fb.high > 0 &&
      fb.low > 0 &&
      fb.close > 0 &&
      fb.volume >= 0
    if (!ok) return null
    const eVol = [...vol, fb.volume]
    const cond = megaConditions(n, {
      vol: eVol,
      time: [...time, fb.time],
      high: [...high, fb.high],
      low: [...low, fb.low],
      close: [...close, fb.close],
      open: [...open, fb.open],
      clxSma: sma(eVol, params.clxLen),
      avgVol: sma(eVol, params.avgVolLen),
      atr: atrSeries([...bars, fb], 14),
    })
    if (!cond.msxBull && !cond.msxBear) return null
    const up = cond.msxBull
    return {
      side: up ? 'up' : 'down',
      ratio: cond.ratio,
      thr: params.msxMult,
      barTime: fb.time,
      price: up ? fb.low : fb.high,
      detail: `forming ${up ? 'buyer' : 'seller'}: volume ${cond.ratio.toFixed(2)}x${params.msxQualOn ? ', quality gate passed' : ''}`,
    }
  })()

  // trim markers to trailing history window
  const minBar = Math.max(0, last - markerHistory + 1)
  const outMarkers = markers.filter((m) => m.bar >= minBar)

  // helper avoids TS control-flow narrowing to `never` for closure-mutated refs
  const lastAtr = na(atr[last]) ? 0 : (atr[last] as number)
  const stats: EngineStats = {
    activeSup: lvls.filter((l) => l.supp).length,
    activeRes: lvls.filter((l) => !l.supp).length,
    sweepsTotal: sweepCount,
    snapbackWins,
    climaxes: climaxCount,
    megaUp: megaUpCount,
    megaDown: megaDownCount,
    purges: purgeCount,
    revives: reviveCount,
    vflAbs: vflCount,
    fakeBreaks: fakeBreakCount,
    squeezes: squeezeCount,
    pocReturns: pocReturnCount,
    magnetUp: magUpPx, // fixed armed target price (Pine stores the price, not the level ref)
    magnetDn: magDnPx,
    vScScale: vScScaleCur,
    lastAtr,
  }

  return { levels: outLevels, profile, dots, markers: outMarkers, events, stats, brokenLevels: broken, formingMega }
}

function emptyStats(): EngineStats {
  return {
    activeSup: 0,
    activeRes: 0,
    sweepsTotal: 0,
    snapbackWins: 0,
    climaxes: 0,
    megaUp: 0,
    megaDown: 0,
    purges: 0,
    revives: 0,
    vflAbs: 0,
    fakeBreaks: 0,
    squeezes: 0,
    pocReturns: 0,
    magnetUp: null,
    magnetDn: null,
    vScScale: 1,
    lastAtr: 0,
  }
}
