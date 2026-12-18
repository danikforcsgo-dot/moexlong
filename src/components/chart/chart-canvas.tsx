'use client';

/**
 * Self-contained Canvas 2D trading chart (dark theme) for the 4C
 * Profile-Guided Pivot Engine. No external chart libraries.
 *
 * Renders candles, volume, active S/R levels + zone bands, pivot dots,
 * event markers and the volume profile with POC. Interactions: drag pan,
 * wheel / ctrl+wheel zoom around cursor, pinch zoom, double-click reset,
 * crosshair with axis chips and an OHLCV tooltip overlay.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AnalysisResult, Bar, EventOut, LvlOut, UiPrefs } from '@/lib/types';
import { EVENT_LABELS } from '@/lib/format';
import { cn } from '@/lib/utils';

/* ───────────────────── dividend marker payload ────────────────────── */

/** One payout event the chart can draw (see lib/dividends.ts for the feed).
 *  The marker lands on the first bar AFTER dateISO — the ex-dividend gap bar. */
export interface ChartDividend {
  /** YYYY-MM-DD — последний день покупки с дивидендом (отсечка) */
  dateISO: string;
  recordDate: string | null;
  paymentDate: string | null;
  value: number;
  currency: string;
}

/** Одна дата публикации отчёта эмитента (T-Bank GetAssetReports → /api/earnings).
 *  В отличие от дивиденда маркер стоит НА дате публикации (gap-бар не нужен). */
export interface ChartEarnings {
  /** YYYY-MM-DD — дата публикации отчёта */
  dateISO: string;
  periodYear: number;
  periodNum: number;
  /** QUARTER | SEMIANNUAL | ANNUAL */
  periodType: string;
}

/** Одна фактическая покупка/продажа инвест-системы усреднения
 *  (lib/invest → вкладка «Инвест»): вход и доливки — зелёные треугольники
 *  ПОД баром с чипом «Покупка/Долив», выход — розовый НАД баром.
 *  `time` — unix ms бара исполнения (дневной бар, open 00:00 МСК);
 *  маркер ставится на ПЕРВЫЙ бар этого дня в загруженной серии. */
export interface ChartInvestMarker {
  time: number;
  /** entry = первичный вход, add = доливка (усреднение), exit = полный выход */
  kind: 'entry' | 'add' | 'exit';
  price: number;
  /** подпись чипа на графике: «Покупка», «Долив 2», «Продажа · тейк»… */
  label: string;
}

/* ────────────────────────── layout constants ────────────────────────── */

const AXIS_W = 72; // reserved price-axis strip on the right (always)
const TIME_H = 22; // time-axis strip at the bottom
const PANEL_GAP = 2; // gap between price panel and volume subpanel
const VOL_RATIO = 0.18; // volume subpanel height ratio
const VOL_MIN_H = 36;
const RIGHT_MARGIN_BARS = 175; // TV-style future strip: profile anchor + chunky right-side volume profile + POC label
const DEFAULT_VISIBLE = 800; // auto-fit the whole loaded history like TradingView on open
const MIN_VISIBLE = 30;
const MAX_VISIBLE = 800;
const MIN_BARS_ON_SCREEN = 10; // pan clamp
const PROFILE_OFF_BARS = 8; // profile anchor: last bar + 8 (Pine profOff default)
const PROFILE_W_BARS = 80; // profile width floor in bars (grows to a TV-like share of the plot)
const PROF_MIN_FRAC = 0.16; // profile always occupies ≥16% of the plot width, like the TV right-side profile
const PROFILE_POC_BACK = 18; // POC line starts 18 bars before the last one
const DETAIL_MIN_PX = 4; // candle width (px) below which small secondary drawings are hidden (TV-clean zoom-out)

/* ────────────────────────── palette (no blue/indigo) ────────────────── */

const UP = '#26a69a';
const DOWN = '#ef5350';
const GOLD = '#f2c14e';
const ORANGE = '#ff9800';
const VIOLET = '#c084fc'; // violet-400 — маркеры отчётов эмитента (earnings)
const POC = '#d1d4dc';
const GRAY = '#6e7681';
const COL = {
  bg: '#0d1117',
  grid: '#1e242c',
  axisText: '#8b949e',
  chipBg: '#161b22',
  chipBorder: '#30363d',
  crossChip: '#3d444d',
  white: '#e6edf3',
  chipText: '#c9d1d9',
} as const;

const FONT_STACK = '-apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const F10 = `10px ${FONT_STACK}`;
const F11 = `11px ${FONT_STACK}`;
const F12 = `12px ${FONT_STACK}`;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const BAR_STEPS = [1, 2, 3, 5, 10, 15, 20, 30, 60, 120, 250, 500, 1000, 2000];

// All bar timestamps are unix ms of the bar OPEN in exchange time (00:00 MSK
// for a daily bar). Every on-chart date must therefore be formatted in MSK —
// the old code used local getDate()/getHours(), so outside UTC+3 a daily bar
// was labelled with the previous calendar day (audit, data §2.2).
const MSK_TZ = 'Europe/Moscow';
const MSK_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: MSK_TZ,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

interface MskParts {
  day: string;
  mon: number; // 0-based month index into MONTHS
  year: number;
  hh: string;
  mm: string;
}

function mskParts(ts: number): MskParts {
  const parts = MSK_FMT.formatToParts(new Date(ts));
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  // some ICU builds emit hour '24' at midnight with hour12:false
  const hh = g('hour') === '24' ? '00' : g('hour');
  return {
    day: g('day'),
    mon: Math.max(0, Math.min(11, parseInt(g('month'), 10) - 1)),
    year: parseInt(g('year'), 10),
    hh,
    mm: g('minute'),
  };
}

/* ────────────────────────── helpers ─────────────────────────────────── */

function rgba(hex: string, a: number): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r},${g},${b},${a})`;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const isInt = (x: number): boolean => Math.abs(x - Math.round(x)) < 1e-9;
const two = (n: number): string => (n < 10 ? `0${n}` : String(n));

function decimalsFor(ps: number): number {
  if (!Number.isFinite(ps) || ps <= 0) return 2;
  if (ps >= 1) return isInt(ps) ? 0 : 1;
  if (ps >= 0.1) return isInt(ps * 10) ? 1 : 2;
  if (ps >= 0.01) return isInt(ps * 100) ? 2 : 3;
  return 4;
}

function fmtPrice(p: number, dec: number): string {
  if (!Number.isFinite(p)) return '—';
  // ru-RU matches lib/format.ts and the rest of the Russian UI (audit: the
  // chart used en-US, so the same price rendered 312.45 on canvas vs 312,45
  // in the header simultaneously)
  return p.toLocaleString('ru-RU', { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

function fmtVol(v: number): string {
  if (!Number.isFinite(v) || v <= 0) return '0';
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

/** Nice price-grid step aiming at ~5 ticks (lands in the 4–7 band). */
function niceStep(range: number): number {
  const mag = Math.pow(10, Math.floor(Math.log10(Math.max(range / 5, 1e-12))));
  let best = mag;
  let err = Infinity;
  for (const m of [1, 2, 2.5, 5, 10]) {
    const t = range / (m * mag);
    const e = Math.abs(t - 5);
    if (e < err) {
      err = e;
      best = m * mag;
    }
  }
  return best;
}

function fmtFull(ts: number, intraday: boolean): string {
  const d = mskParts(ts);
  const base = `${d.day} ${MONTHS[d.mon]} ${d.year}`;
  return intraday ? `${base} ${d.hh}:${d.mm}` : base;
}

/** 'YYYY-MM-DD' → 'DD.MM' | 'DD.MM.YYYY' (issuer dates are MSK calendar days) */
function ruDate(iso: string, year = false): string {
  const [y, m, d] = iso.split('-');
  if (!d || !m) return iso;
  return `${d}.${m}${year ? `.${y}` : ''}`;
}

function fmtDivAmount(v: number): string {
  return `${v.toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} ₽`;
}

/** Подпись отчёта для чипа/флага/тултипа: 'Отчёт Q3 2026' | 'Отчёт H1 2025'
 *  | 'Отчёт FY2025' (год у SEMIANNUAL тоже нужен — H1 без года неоднозначен). */
function earnChipText(ev: ChartEarnings): string {
  if (ev.periodType === 'ANNUAL') return `Отчёт FY${ev.periodYear}`;
  if (ev.periodType === 'SEMIANNUAL') return `Отчёт H${ev.periodNum} ${ev.periodYear}`;
  return `Отчёт Q${ev.periodNum} ${ev.periodYear}`;
}

function fmtChip(ts: number, intraday: boolean): string {
  const d = mskParts(ts);
  const base = `${d.day} ${MONTHS[d.mon]}`;
  return intraday
    ? `${base} ${d.hh}:${d.mm}`
    : `${base} '${String(d.year).slice(-2)}`;
}

function visBounds(len: number): [number, number] {
  return [MIN_VISIBLE, Math.max(MIN_VISIBLE, Math.min(len, MAX_VISIBLE))];
}

function clampOffset(off: number, len: number): number {
  const max = Math.max(0, len - 1);
  return clamp(off, Math.min(MIN_BARS_ON_SCREEN - 1, max), max);
}

function diamond(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, col: string): void {
  ctx.beginPath();
  ctx.moveTo(x, y - r);
  ctx.lineTo(x + r, y);
  ctx.lineTo(x, y + r);
  ctx.lineTo(x - r, y);
  ctx.closePath();
  ctx.fillStyle = col;
  ctx.fill();
}

function triUp(ctx: CanvasRenderingContext2D, x: number, y: number, s: number, col: string): void {
  ctx.beginPath();
  ctx.moveTo(x, y - s);
  ctx.lineTo(x + s, y + s);
  ctx.lineTo(x - s, y + s);
  ctx.closePath();
  ctx.fillStyle = col;
  ctx.fill();
}

function triDown(ctx: CanvasRenderingContext2D, x: number, y: number, s: number, col: string): void {
  ctx.beginPath();
  ctx.moveTo(x, y + s);
  ctx.lineTo(x + s, y - s);
  ctx.lineTo(x - s, y - s);
  ctx.closePath();
  ctx.fillStyle = col;
  ctx.fill();
}

/* Hollow triangle outlines for the FORMING-bar provisional Mega marker:
   same geometry as the solid confirmed triangles, stroke-only so "forming"
   is unmistakably different from "confirmed" at a glance. */
function triUpOutline(ctx: CanvasRenderingContext2D, x: number, y: number, s: number, col: string): void {
  ctx.beginPath();
  ctx.moveTo(x, y - s);
  ctx.lineTo(x + s, y + s);
  ctx.lineTo(x - s, y + s);
  ctx.closePath();
  ctx.strokeStyle = col;
  ctx.lineWidth = 2;
  ctx.stroke();
}

function triDownOutline(ctx: CanvasRenderingContext2D, x: number, y: number, s: number, col: string): void {
  ctx.beginPath();
  ctx.moveTo(x, y + s);
  ctx.lineTo(x + s, y - s);
  ctx.lineTo(x - s, y - s);
  ctx.closePath();
  ctx.strokeStyle = col;
  ctx.lineWidth = 2;
  ctx.stroke();
}

/* ────────────────────────── component ───────────────────────────────── */

export interface ChartCanvasProps {
  bars: Bar[]; // full candle array (oldest first)
  result: AnalysisResult | null; // engine output; profile/dot/level indices refer to `bars`
  ui: UiPrefs; // display toggles
  symbolLabel: string;
  intervalLabel: string;
  currency: string;
  priceStep: number; // mintick for formatting
  // Pine profOff/profW drawing inputs (audit: were dead params — the renderer
  // used hardcoded 8/80, so the Settings rows had no effect)
  profOffBars?: number; // profile anchor offset in bars past the last bar
  profWBars?: number; // profile width floor in bars
  focus?: { bar: number; seq: number } | null; // external reveal request (e.g. event row clicked)
  /** Persistent EngineEvent history (DB): the ACCUMULATED event feed — older
   *  signals the current 400-cap replay no longer reproduces. Drawn dimmer
   *  than the live flags; duplicates (same type+time as the live payload) are
   *  skipped. `bar` must be pre-resolved by the caller against `bars`. */
  historyEvents?: EventOut[];
  /** Dividend payout events (lib/dividends.ts → /api/dividends): past ones
   *  draw a dashed column + gold diamond on the gap bar, the next declared
   *  one draws a dashed line in the future strip with a date/amount flag. */
  dividends?: ChartDividend[];
  /** Даты публикации отчётов эмитента (/api/earnings ← T-Bank
   *  GetAssetReports): прошедшие — пунктирная violet-колонка НА баре даты
   *  публикации + заполненный violet-ромб у верха панели + чип периода в
   *  общей верхней чип-строке с дивидендами; ближайший будущий отчёт —
   *  пунктир в future-полосе с флагом даты (ниже дивидендного флага). */
  earnings?: ChartEarnings[];
  /** Фактические покупки/продажи инвест-системы для ТЕКУЩЕЙ бумаги
   *  (вкладка «Инвест» → page.tsx): входы и доливки — teal-треугольник
   *  под баром + чип, выходы — rose-треугольник над баром + чип.
   *  undefined = инвест-данные ещё не считались — маркеров просто нет. */
  investMarkers?: ChartInvestMarker[];
  className?: string;
}

interface View {
  offset: number; // float index of the rightmost visible bar
  visible: number; // bars visible (float)
}

interface DragState {
  startX: number;
  startY: number;
  offset: number;
}

interface PinchState {
  dist: number;
  anchorIdx: number;
  visible: number;
}

export function ChartCanvas(props: ChartCanvasProps) {
  const { bars, result, ui, symbolLabel, intervalLabel, currency, priceStep, className } = props;

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  /** OHLC legend overlay — dividend amount chips sit just below it so the
   *  payout value is never hidden under the legend row. */
  const legendRef = useRef<HTMLDivElement | null>(null);
  const sizeRef = useRef({ w: 0, h: 0 });
  const crossRef = useRef({ x: -1, y: -1 });
  const posRef = useRef<{ x: number; y: number } | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const pinchRef = useRef<PinchState | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const rafRef = useRef<number | null>(null);
  const pulseRafRef = useRef<number | null>(null);
  const drawRef = useRef<() => void>(() => undefined);
  // hovered bar as {index, open-time} so a stale index can never show a wrong bar
  const [hover, setHover] = useState<{ idx: number; time: number } | null>(null);
  // pulse highlight for an externally requested bar (clicked event in the side panel)
  const focusPulseRef = useRef<{ bar: number; until: number } | null>(null);

  const focusSeq = props.focus?.seq ?? 0;
  const focusBar = props.focus?.bar ?? -1;

  const propsRef = useRef<ChartCanvasProps>(props);

  const initView = (): View => {
    const len = bars.length;
    const [, maxV] = visBounds(len);
    return { offset: Math.max(0, len - 1), visible: Math.min(DEFAULT_VISIBLE, maxV) };
  };
  const viewRef = useRef<View>(initView());

  /* memoized values for legend / formatting (read by the rAF draw loop via ref) */
  const derived = useMemo(() => {
    const len = bars.length;
    const last = len > 0 ? bars[len - 1] : null;
    const prevClose = result?.meta.prevClose ?? (len >= 2 ? bars[len - 2].close : 0);
    let chgPct = result?.meta.chgPct ?? 0;
    if (last && prevClose > 0) chgPct = ((last.close - prevClose) / prevClose) * 100;
    const atr = result?.stats.lastAtr ?? 0;
    const poc =
      result?.profile && Number.isFinite(result.profile.pocPrice) ? result.profile.pocPrice : null;
    const levels = result?.levels ?? [];
    let nSup = 0;
    let nRes = 0;
    for (const l of levels) {
      if (l.sweptB !== 0) continue;
      if (l.supp) nSup++;
      else nRes++;
    }
    const chipLevels = [...levels].sort((a, b) => b.sc - a.sc);
    return {
      last,
      chgPct,
      atr,
      poc,
      nSup,
      nRes,
      chipLevels,
      dec: decimalsFor(priceStep),
      intraday: /^\s*\d+\s*(min|m|h|hr|hour)\s*$/i.test(intervalLabel),
    };
  }, [bars, result, priceStep, intervalLabel]);
  const derivedRef = useRef(derived);

  /* dividend markers: map payout events to gap bars (first bar strictly after
   * the cum-dividend day) and collect declared future events for the strip.
   * Runs on bars/dividends identity only — never per frame. */
  const divData = useMemo(() => {
    const byBar = new Map<number, ChartDividend>();
    const future: Array<{ div: ChartDividend; daysUntil: number }> = [];
    const list = props.dividends;
    if (!list || list.length === 0 || bars.length === 0) return { byBar, future };
    const dayKey = (ts: number): string => {
      const p = mskParts(ts);
      return `${p.year}-${two(p.mon + 1)}-${p.day}`;
    };
    const toUtc = (s: string): number => {
      const [y, m, d] = s.split('-').map(Number);
      return Date.UTC(y, (m ?? 1) - 1, d ?? 1);
    };
    const todayKey = dayKey(Date.now());
    const lastKey = dayKey(bars[bars.length - 1].time);
    for (const dv of list) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dv.dateISO) || !(dv.value > 0)) continue;
      if (dv.dateISO >= lastKey) {
        // gap day is today or beyond the loaded candles — project into the
        // future strip (the cum-dividend bar may be the forming tail: the gap
        // itself opens on the NEXT trading day, so there is no gap bar yet)
        future.push({ div: dv, daysUntil: Math.round((toUtc(dv.dateISO) - toUtc(todayKey)) / 86_400_000) });
        continue;
      }
      // first bar strictly after the cum-dividend day = the ex-div gap bar;
      // the dashed column + diamond + amount land there, the tooltip explains
      // the date semantics ("последний день покупки DD.MM")
      let bar = -1;
      for (let i = 0; i < bars.length; i++) {
        if (dayKey(bars[i].time) > dv.dateISO) {
          bar = i;
          break;
        }
      }
      if (bar >= 0 && !byBar.has(bar)) byBar.set(bar, dv);
    }
    future.sort((a, b) => a.daysUntil - b.daysUntil);
    return { byBar, future };
  }, [bars, props.dividends]);
  const divDataRef = useRef(divData);

  /* earnings markers: map report dates to bars (the PUBLICATION day itself —
   * a weekend/holiday disclosure lands on the next trading session), collect
   * announced future reports for the strip. Same identity rule as divData —
   * never per frame. */
  const earnData = useMemo(() => {
    const byBar = new Map<number, ChartEarnings>();
    const future: Array<{ ev: ChartEarnings; daysUntil: number }> = [];
    const list = props.earnings;
    if (!list || list.length === 0 || bars.length === 0) return { byBar, future };
    const dayKey = (ts: number): string => {
      const p = mskParts(ts);
      return `${p.year}-${two(p.mon + 1)}-${p.day}`;
    };
    const toUtc = (s: string): number => {
      const [y, m, d] = s.split('-').map(Number);
      return Date.UTC(y, (m ?? 1) - 1, d ?? 1);
    };
    const todayKey = dayKey(Date.now());
    const firstKey = dayKey(bars[0].time);
    const lastKey = dayKey(bars[bars.length - 1].time);
    for (const ev of list) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(ev.dateISO)) continue;
      if (ev.dateISO < firstKey) continue; // outside the loaded history window
      if (ev.dateISO > lastKey) {
        future.push({ ev, daysUntil: Math.round((toUtc(ev.dateISO) - toUtc(todayKey)) / 86_400_000) });
        continue;
      }
      // the publication day itself; disclosure on a non-trading day (weekend
      // press release) is stamped on the NEXT trading session — the market
      // actually prices it there, honest mapping
      let bar = -1;
      for (let i = 0; i < bars.length; i++) {
        if (dayKey(bars[i].time) >= ev.dateISO) {
          bar = i;
          break;
        }
      }
      if (bar >= 0 && !byBar.has(bar)) byBar.set(bar, ev);
    }
    future.sort((a, b) => a.daysUntil - b.daysUntil);
    return { byBar, future };
  }, [bars, props.earnings]);
  const earnDataRef = useRef(earnData);

  /* invest markers: покупки/доливки/выходы инвест-системы → бары. Покупка
   * исполняется по open дневного бара, поэтому маркер ставится на первый
   * бар соответствующего дня (на интрадае — на открытие сессии). Несколько
   * событий одного дня (вход по open + тейк в тот же день) складываются
   * в список и рисуются стопкой. Тот же identity-паттерн, что у divData. */
  const investData = useMemo(() => {
    const byBar = new Map<number, ChartInvestMarker[]>();
    const list = props.investMarkers;
    if (!list || list.length === 0 || bars.length === 0) return { byBar };
    const dayKey = (ts: number): string => {
      const p = mskParts(ts);
      return `${p.year}-${two(p.mon + 1)}-${p.day}`;
    };
    const firstBarOfDay = new Map<string, number>();
    for (let i = 0; i < bars.length; i++) {
      const k = dayKey(bars[i].time);
      if (!firstBarOfDay.has(k)) firstBarOfDay.set(k, i);
    }
    for (const m of list) {
      if (!(m.time > 0) || !(m.price > 0)) continue;
      const bi = firstBarOfDay.get(dayKey(m.time));
      if (bi == null) continue; // день вне загруженного окна свечей
      const arr = byBar.get(bi);
      if (arr) arr.push(m);
      else byBar.set(bi, [m]);
    }
    return { byBar };
  }, [bars, props.investMarkers]);
  const investDataRef = useRef(investData);

  /* hovered bar + nearest level inside the 0.15*ATR touch buffer */
  const hoverData = useMemo(() => {
    if (hover == null || hover.idx < 0 || hover.idx >= bars.length) return null;
    const b = bars[hover.idx];
    if (!b || b.time !== hover.time) return null;
    let lvl: LvlOut | null = null;
    const atr = result?.stats.lastAtr ?? 0;
    if (result && atr > 0) {
      const lo = b.low - 0.15 * atr;
      const hi = b.high + 0.15 * atr;
      let best: LvlOut | null = null;
      let bestD = Infinity;
      for (const l of result.levels) {
        if (l.p < lo || l.p > hi) continue;
        const dist = Math.abs(b.close - l.p);
        if (dist < bestD) {
          bestD = dist;
          best = l;
        }
      }
      lvl = best;
    }
    // tooltip events: live payload first, then the persistent history feed —
    // a hover on an old bar must explain the dimmed history flags too
    // (duplicates by type+time collapse so an event never lists twice)
    const seenEv = new Set<string>();
    const events: EventOut[] = [];
    const addEv = (ev: EventOut) => {
      if (ev.bar !== hover.idx) return;
      const key = `${ev.type}|${ev.time}`;
      if (seenEv.has(key)) return;
      seenEv.add(key);
      events.push(ev);
    };
    if (result) for (const ev of result.events) addEv(ev);
    if (props.historyEvents) for (const ev of props.historyEvents) addEv(ev);
    return { b, lvl, events: events.slice(-4), div: divData.byBar.get(hover.idx) ?? null, earn: earnData.byBar.get(hover.idx) ?? null };
    // divData (not divDataRef.current): a ref read inside useMemo happens at
    // render time and would yield the PREVIOUS render's map (the ref is
    // synced in an effect after commit), so a freshly loaded dividend would
    // be missing from the tooltip until an unrelated re-render. divDataRef
    // stays for the rAF draw loop and pointer handlers, where refs are fine.
  }, [hover, bars, result, props.historyEvents, divData, earnData]);

  /* rAF-throttled redraw scheduler */
  const scheduleDraw = useCallback(() => {
    if (rafRef.current != null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      drawRef.current();
    });
  }, []);

  /* position the HTML tooltip near the cursor (imperative, no re-render) */
  const applyTooltipPos = useCallback(() => {
    const pos = posRef.current;
    const tip = tooltipRef.current;
    if (!pos || !tip) return;
    const { w: W, h: H } = sizeRef.current;
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    const pr = Math.max(0, W - AXIS_W);
    let left = pos.x + 14;
    if (left + tw > pr - 6) left = pos.x - tw - 14;
    if (left < 4) left = 4;
    let top = pos.y + 16;
    if (top + th > H - 26) top = pos.y - th - 12;
    if (top < 4) top = 4;
    tip.style.transform = `translate3d(${Math.round(left)}px,${Math.round(top)}px,0)`;
  }, []);

  /* reveal + pulse the requested bar whenever the parent raises `seq` */
  useEffect(() => {
    if (focusSeq === 0 || focusBar < 0) return;
    const len = propsRef.current.bars.length;
    if (len === 0 || focusBar >= len) return;
    // kill any still-running pulse chain from a previous trigger — two
    // concurrent chains would double-draw every frame until the old expired
    // (consilium 2-c #5)
    if (pulseRafRef.current != null) cancelAnimationFrame(pulseRafRef.current);
    const [, maxV] = visBounds(len);
    const visible = Math.min(viewRef.current.visible, maxV);
    // put the bar near the middle of the plot area
    viewRef.current = { offset: clampOffset(focusBar + visible / 2, len), visible };
    focusPulseRef.current = { bar: focusBar, until: performance.now() + 1600 };
    const tick = (): void => {
      const p = focusPulseRef.current;
      if (p && performance.now() < p.until) {
        drawRef.current();
        pulseRafRef.current = requestAnimationFrame(tick);
      } else {
        focusPulseRef.current = null;
        pulseRafRef.current = null;
        scheduleDraw();
      }
    };
    pulseRafRef.current = requestAnimationFrame(tick);
  }, [focusSeq, focusBar, scheduleDraw]);

  /* ────────────────────────── draw ──────────────────────────────────── */

  const draw = () => {
    const cv = canvasRef.current;
    if (!cv) return;
    const { w: W, h: H } = sizeRef.current;
    if (W < 10 || H < 10) return;
    const dpr = window.devicePixelRatio || 1;
    const bw = Math.max(1, Math.round(W * dpr));
    const bh = Math.max(1, Math.round(H * dpr));
    if (cv.width !== bw || cv.height !== bh) {
      cv.width = bw;
      cv.height = bh;
    }
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = COL.bg;
    ctx.fillRect(0, 0, W, H);

    const { bars: data, result: res, ui: prefs, priceStep: ps, historyEvents: histEvents } = propsRef.current;
    const d = derivedRef.current;
    const len = data.length;

    if (len === 0) {
      ctx.font = F12;
      ctx.fillStyle = COL.axisText;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('Нет данных', W / 2, H / 2);
      return;
    }
    if (W < 80 || H < 90) return;

    /* layout */
    const timeTop = H - TIME_H;
    const volH = Math.max(VOL_MIN_H, Math.round(H * VOL_RATIO));
    const volTop = timeTop - volH;
    const priceBottom = volTop - PANEL_GAP;
    const plotRight = W - AXIS_W;
    const plotW = plotRight;
    if (plotW < 40 || priceBottom < 40) return;

    /* x mapping (viewRight = ceil(viewOffset), per spec) */
    const view = viewRef.current;
    const viewRight = Math.ceil(view.offset);
    const barPx = plotW / (view.visible + RIGHT_MARGIN_BARS);
    const firstIdx = viewRight - view.visible + 1;
    const xOf = (i: number): number => (i - firstIdx) * barPx + barPx / 2;
    const pxToBar = (x: number): number => firstIdx + x / barPx - 0.5;

    const i0 = Math.max(0, Math.floor(pxToBar(0)) - 1);
    const i1 = Math.min(len - 1, Math.ceil(pxToBar(plotW)) + 1);

    const levels = prefs.showLevels ? res?.levels ?? [] : [];
    const ghosts = prefs.showLevels ? res?.brokenLevels ?? [] : [];
    const profile = prefs.showProfile ? res?.profile ?? null : null;

    /* price range from visible candles */
    let pMin = Infinity;
    let pMax = -Infinity;
    for (let i = i0; i <= i1; i++) {
      const b = data[i];
      if (b.low < pMin) pMin = b.low;
      if (b.high > pMax) pMax = b.high;
    }
    if (!(pMax >= pMin)) {
      pMin = 0;
      pMax = 1;
    }

    /* profile geometry (anchor fixed to last bar + 8, viewport independent) */
    let profAnchor = 0;
    let profWidth = 0;
    let profMaxTotal = 0;
    let profOn = false;
    let profRows = 0;
    if (profile && profile.rows > 0 && profile.step > 0) {
      profRows = Math.min(profile.rows, profile.total.length);
      // Pine profOff / profW drawing inputs — Settings rows are now live
      const profOffBars = propsRef.current.profOffBars ?? PROFILE_OFF_BARS;
      const profWBars = propsRef.current.profWBars ?? PROFILE_W_BARS;
      profAnchor = xOf(len - 1 + profOffBars);
      // TV-style right-side profile: width in bars but never narrower than a
      // fixed share of the plot, so the histogram stays readable at any zoom
      profWidth = Math.min(
        plotRight - 4 - profAnchor,
        Math.max(barPx * profWBars, plotW * PROF_MIN_FRAC),
      );
      if (profWidth > 4 && profAnchor < plotRight && profAnchor + profWidth > 0) {
        for (let r = 0; r < profRows; r++) {
          if (profile.total[r] > profMaxTotal) profMaxTotal = profile.total[r];
        }
        if (profMaxTotal > 0) {
          profOn = true;
          const profTop = profile.bot + profRows * profile.step;
          if (profTop > pMax) pMax = profTop;
          if (profile.bot < pMin) pMin = profile.bot;
        }
      }
    }

    /* level prices so nothing clips (guarded against far stale levels) */
    const span0 = Math.max(pMax - pMin, 0);
    const nearLo = pMin - span0;
    const nearHi = pMax + span0;
    for (const l of levels) {
      if (l.p < nearLo || l.p > nearHi) continue;
      if (l.p < pMin) pMin = l.p;
      if (l.p > pMax) pMax = l.p;
      if (prefs.showZones && l.zoneTop > l.zoneBot) {
        if (l.zoneBot < pMin) pMin = l.zoneBot;
        if (l.zoneTop > pMax) pMax = l.zoneTop;
      }
    }
    /* recently broken (ghost) levels: same guard, price only — a far ghost
     * must not compress the candles, a near one must not clip */
    for (const g of ghosts) {
      if (g.p < nearLo || g.p > nearHi) continue;
      if (g.p < pMin) pMin = g.p;
      if (g.p > pMax) pMax = g.p;
    }

    if (!(pMax > pMin)) {
      const f = Math.max(Math.abs(pMax) * 0.005, ps > 0 ? ps : 0.01);
      pMax += f;
      pMin -= f;
    }
    const pad = (pMax - pMin) * 0.06;
    pMin -= pad;
    pMax += pad;

    const yOf = (p: number): number => ((pMax - p) / (pMax - pMin)) * priceBottom;
    const priceAt = (y: number): number => pMax - (y / priceBottom) * (pMax - pMin);
    // vertical size of one ATR — Pine-style marker offsets scale with volatility
    const atrPx = d.atr > 0 ? Math.max(8, (d.atr / (pMax - pMin)) * priceBottom) : 10;

    /* axis separators */
    ctx.strokeStyle = COL.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(plotRight + 0.5, 0);
    ctx.lineTo(plotRight + 0.5, timeTop);
    ctx.moveTo(0, timeTop + 0.5);
    ctx.lineTo(W, timeTop + 0.5);
    ctx.stroke();

    /* 1. grid — вертикальные линии времени. Горизонтальная сетка круглых
     * ценовых уровней убрана по запросу пользователя (захламляла график);
     * подписи цен на правой оси сохранены. */
    ctx.strokeStyle = COL.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    const pStep = niceStep(pMax - pMin);
    const pLabels: Array<{ y: number; t: string }> = [];
    for (let k = Math.ceil(pMin / pStep); k * pStep <= pMax; k++) {
      const y = Math.round(yOf(k * pStep)) + 0.5;
      if (y < 0.5 || y > priceBottom + 0.5) continue;
      if (y > 10 && y < priceBottom - 6) pLabels.push({ y, t: fmtPrice(k * pStep, d.dec) });
    }
    const tStep = BAR_STEPS.find((s) => s * barPx >= 90) ?? 4000;
    const tLabels: Array<{ x: number; t: string }> = [];
    let prevD: MskParts | null = null;
    const startTick = Math.max(0, Math.ceil(Math.max(0, firstIdx) / tStep) * tStep);
    for (let i = startTick; i <= i1 && i < len; i += tStep) {
      const x = Math.round(xOf(i)) + 0.5;
      if (x > plotRight) break;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, timeTop);
      const dt = mskParts(data[i].time);
      let label: string;
      if (d.intraday) {
        const sameDay =
          prevD != null &&
          prevD.day === dt.day &&
          prevD.mon === dt.mon &&
          prevD.year === dt.year;
        label = sameDay
          ? `${dt.hh}:${dt.mm}`
          : `${dt.day} ${MONTHS[dt.mon]}`;
      } else {
        const newMonth =
          prevD != null &&
          (prevD.mon !== dt.mon || prevD.year !== dt.year);
        label =
          prevD == null
            ? `${dt.day} ${MONTHS[dt.mon]}`
            : newMonth
              ? dt.year !== prevD.year
                ? `${MONTHS[dt.mon]} ${dt.year}`
                : MONTHS[dt.mon]
              : `${dt.day} ${MONTHS[dt.mon]}`;
      }
      prevD = dt;
      if (x > 16) tLabels.push({ x, t: label });
    }
    ctx.stroke();
    ctx.font = F11;
    ctx.fillStyle = COL.axisText;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'right';
    for (const l of pLabels) ctx.fillText(l.t, W - 8, l.y);
    ctx.textAlign = 'center';
    for (const l of tLabels) ctx.fillText(l.t, l.x, timeTop + TIME_H / 2 + 0.5);

    /* 2. last-close dotted line across the plot (TradingView-style) */
    {
      const lc = data[len - 1].close;
      const yLC = Math.round(yOf(lc)) + 0.5;
      if (yLC > 1 && yLC < priceBottom - 1) {
        ctx.strokeStyle = rgba(d.chgPct >= 0 ? UP : DOWN, 0.35);
        ctx.lineWidth = 1;
        ctx.setLineDash([1, 3]);
        ctx.beginPath();
        ctx.moveTo(0, yLC);
        ctx.lineTo(plotRight, yLC);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    /* 3. volume subpanel */
    if (prefs.showVolume) {
      let maxVol = 0;
      for (let i = i0; i <= i1; i++) if (data[i].volume > maxVol) maxVol = data[i].volume;
      if (maxVol > 0) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, volTop, plotRight, volH);
        ctx.clip();
        const volW = barPx < 3 ? 1 : Math.max(1, Math.floor(barPx * 0.7));
        for (let i = i0; i <= i1; i++) {
          const b = data[i];
          if (b.volume <= 0) continue;
          const h = Math.max(1, (b.volume / maxVol) * (volH - 3));
          ctx.fillStyle = rgba(b.close >= b.open ? UP : DOWN, 0.6);
          ctx.fillRect(Math.round(xOf(i) - volW / 2), Math.round(timeTop - h), volW, Math.round(h));
        }
        ctx.restore();
      }
    }

    /* zoom-adaptive declutter: absorption diamonds, event flags and retest
     * crosses only render while candles are wide enough to carry them —
     * at full-history zoom the chart stays TV-clean (big signals only) */
    const showDetail = barPx >= DETAIL_MIN_PX;

    /* volume climaxes are frequent engine output; like TV event dots only the
     * few most recent stay on the chart (the full list lives in Events tab) */
    const climaxBars = new Set<number>();
    if (res) {
      let q = 0;
      for (let mi = res.markers.length - 1; mi >= 0 && q < 5; mi--) {
        if (res.markers[mi].type === 'climax') {
          climaxBars.add(res.markers[mi].bar);
          q++;
        }
      }
    }

    /* POC axis label is drawn after the price-panel clip so it can land on the
     * axis strip like the TV "POC <price>" tag */
    let pocAxis: { x: number; y: number; text: string } | null = null;
    /* Value Area (VAH/VAL) labels from the Profile Anatomy classifier —
     * rendered INSIDE the price-panel clip right of the profile, so they are
     * clipped at plotRight and never land on the axis strip */
    const vaAxes: { x: number; y: number; text: string }[] = [];

    /* price-panel clip for candles / levels / dots / markers / profile */
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plotRight, priceBottom);
    ctx.clip();

    /* 4. candles */
    const bodyW = barPx < 3 ? 1 : Math.max(1, Math.floor(barPx * 0.7));
    if (barPx < 3) {
      ctx.lineWidth = 1;
      for (let i = i0; i <= i1; i++) {
        const b = data[i];
        ctx.strokeStyle = b.close >= b.open ? UP : DOWN;
        const x = Math.round(xOf(i)) + 0.5;
        const y1 = Math.round(yOf(b.high));
        const y2 = Math.round(yOf(b.low));
        ctx.beginPath();
        ctx.moveTo(x, y1);
        ctx.lineTo(x, Math.max(y1 + 1, y2));
        ctx.stroke();
      }
    } else {
      for (let i = i0; i <= i1; i++) {
        const b = data[i];
        ctx.fillStyle = b.close >= b.open ? UP : DOWN;
        const cx = xOf(i);
        const yH = Math.round(yOf(b.high));
        const yL = Math.round(yOf(b.low));
        ctx.fillRect(Math.round(cx), yH, 1, Math.max(1, yL - yH));
        const yO = yOf(b.open);
        const yC = yOf(b.close);
        ctx.fillRect(
          Math.round(cx - bodyW / 2),
          Math.round(Math.min(yO, yC)),
          bodyW,
          Math.max(1, Math.round(Math.abs(yO - yC))),
        );
      }
    }

    /* 4b. recently broken levels (ghost history): dashed faded line from the
     * level's original birth to the break bar + "×" where the break confirmed.
     * Drawn UNDER the active levels so live S/R always reads first. */
    if (ghosts.length) {
      for (const g of ghosts) {
        const col = g.supp ? UP : DOWN;
        const y = Math.round(yOf(g.p)) + 0.5;
        const x1 = xOf(clamp(Number.isFinite(g.firstBorn) ? g.firstBorn : g.born, 0, len - 1));
        const x2 = xOf(clamp(g.brokenBar, 0, len - 1));
        if (x2 < 0 || x1 > plotRight) continue;
        ctx.strokeStyle = rgba(col, 0.42);
        ctx.lineWidth = 1;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(x1, y);
        ctx.lineTo(x2, y);
        ctx.stroke();
        ctx.setLineDash([]);
        // "×" at the break bar (8px box)
        if (x2 >= 0 && x2 <= plotRight) {
          ctx.strokeStyle = rgba(col, 0.7);
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(x2 - 4, y - 4);
          ctx.lineTo(x2 + 4, y + 4);
          ctx.moveTo(x2 + 4, y - 4);
          ctx.lineTo(x2 - 4, y + 4);
          ctx.stroke();
        }
      }
    }

    /* shared top chip row for the issuer-event chips (4c dividends + 4d
     * earnings): right under the OHLC legend overlay (HTML, dynamic
     * width/wraps on mobile) — measured once per draw; legend layout is
     * stable between data changes, so the read is cheap. No legend → top
     * edge. Both blocks push into the SAME collision list, so gold and
     * violet chips never overlap. */
    const divChips: Array<{ x: number; w: number }> = [];
    let divChipY = 3;
    {
      const legendEl = legendRef.current;
      const wrapEl = wrapRef.current;
      if (legendEl && wrapEl) {
        const wr = wrapEl.getBoundingClientRect();
        const lr = legendEl.getBoundingClientRect();
        if (lr.height > 0) {
          divChipY = clamp(lr.bottom - wr.top + 2, 3, 10_000);
        }
      }
    }

    /* 4c. dividend markers (lib/dividends.ts): gold = «дивиденд» throughout
     * the app. Past payouts: dashed gold column on the ex-dividend gap bar
     * (first bar after the cum-dividend cutoff) with the amount chip pinned
     * to the top of the line — readable without hovering — plus a diamond
     * under that bar with the amount at deep zoom. The next declared payout:
     * dashed line in the future strip (distance ≈ calendar days × 5/7 trading
     * days on the daily chart) with a date/amount flag — the calendar tab
     * holds the full picture. */
    {
      const dvData = divDataRef.current;
      if (dvData.byBar.size > 0) {
        for (const [bi, dv] of dvData.byBar) {
          if (bi < i0 - 1 || bi > i1 + 1) continue;
          const x = xOf(bi);
          if (x < -10 || x > plotRight + 10) continue;
          ctx.strokeStyle = rgba(GOLD, 0.3);
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 4]);
          ctx.beginPath();
          ctx.moveTo(Math.round(x) + 0.5, 0);
          ctx.lineTo(Math.round(x) + 0.5, priceBottom);
          ctx.stroke();
          ctx.setLineDash([]);
          /* amount chip at the top of the dividend line: the payout value is
           * visible at any zoom — no hover needed. Chips that would collide
           * with an already-placed one are skipped (dense payout history at
           * far zoom stays readable; the dot/diamond below still marks it). */
          if (x >= 6 && x <= plotRight - 6) {
            const tag = `Див ${fmtDivAmount(dv.value)}`;
            ctx.font = F10;
            const tw = ctx.measureText(tag).width;
            const chipW = tw + 10;
            const chipH = 14;
            const lx = clamp(x, chipW / 2 + 2, plotRight - chipW / 2 - 2);
            const ly = Math.min(divChipY, priceBottom - chipH - 4);
            const hits = divChips.some(
              (p) => Math.abs(lx - p.x) < (chipW + p.w) / 2 + 6,
            );
            if (!hits) {
              divChips.push({ x: lx, w: chipW });
              ctx.beginPath();
              ctx.roundRect(lx - chipW / 2, ly, chipW, chipH, 3);
              ctx.fillStyle = 'rgba(10,12,14,0.78)';
              ctx.fill();
              ctx.strokeStyle = rgba(GOLD, 0.4);
              ctx.lineWidth = 1;
              ctx.stroke();
              ctx.fillStyle = rgba(GOLD, 0.95);
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillText(tag, lx, ly + chipH / 2 + 0.5);
            }
          }
          const b = data[bi];
          const yLo = yOf(b.low);
          if (showDetail) {
            // deep zoom: gold diamond under the gap bar + the amount tag
            const y = yLo + Math.max(9, 0.55 * atrPx);
            if (y < priceBottom + 8) {
              diamond(ctx, Math.round(x) + 0.5, Math.round(y) + 0.5, 4, rgba(GOLD, 0.9));
              ctx.font = F10;
              ctx.textAlign = 'center';
              ctx.textBaseline = 'top';
              const tag = fmtDivAmount(dv.value);
              const cyTag = y + 8;
              if (cyTag > 8 && cyTag < priceBottom - 4) {
                ctx.fillStyle = rgba(GOLD, 0.85);
                ctx.fillText(tag, x, cyTag);
              }
            }
          } else {
            // zoomed out: a small gold dot keeps the payout visible without
            // colliding with neighbouring bars (TV event-dot look)
            const y = yLo + Math.max(5, 0.35 * atrPx);
            if (y > -4 && y < priceBottom + 4) {
              ctx.beginPath();
              ctx.arc(Math.round(x) + 0.5, Math.round(y) + 0.5, 2.5, 0, Math.PI * 2);
              ctx.fillStyle = rgba(GOLD, 0.6);
              ctx.fill();
            }
          }
        }
      }
      const nextDiv = dvData.future[0];
      if (nextDiv) {
        // projected slot: daily bars advance ~5 trading days per 7 calendar
        // days; intraday charts scale bars to minutes, so use a fixed slot
        // just past the last candle (the flag label carries the true date)
        const days = clamp(nextDiv.daysUntil, 0, 1000);
        const projDaily = Math.round((days * 5) / 7);
        const projIdx = d.intraday
          ? len - 1 + 6
          : len - 1 + clamp(projDaily, 3, RIGHT_MARGIN_BARS - 8);
        // keep clear of the right-side volume profile when it is drawn:
        // cap the slot at two bars before the profile anchor
        const profCap = profOn
          ? len - 1 + (propsRef.current.profOffBars ?? PROFILE_OFF_BARS) - 2
          : len - 1 + RIGHT_MARGIN_BARS - 8;
        const effIdx = Math.min(projIdx, Math.max(len + 2, profCap));
        const x = xOf(effIdx);
        if (x >= 0 && x <= plotRight) {
          ctx.strokeStyle = rgba(GOLD, 0.55);
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(Math.round(x) + 0.5, 0);
          ctx.lineTo(Math.round(x) + 0.5, priceBottom);
          ctx.stroke();
          ctx.setLineDash([]);
          // the flag is the ONLY place the chart names the upcoming date —
          // one small chip in the future strip, visible at every zoom (it
          // never overlaps candles: the strip is right of the last bar)
          const label = `Д ${ruDate(nextDiv.div.dateISO)} · ${fmtDivAmount(nextDiv.div.value)}`;
          ctx.font = F10;
          const tw = ctx.measureText(label).width;
          let bx = clamp(x - tw / 2 - 4, 2, plotRight - tw - 10);
          if (Number.isNaN(bx)) bx = 2;
          ctx.fillStyle = rgba(GOLD, 0.92);
          ctx.fillRect(bx, 6, tw + 8, 15);
          ctx.fillStyle = '#0d1117';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(label, bx + 4, 13.5);
        }
      }
    }

    /* 4d. earnings markers (T-Bank GetAssetReports → /api/earnings): violet =
     * «отчёт эмитента» throughout the chart — distinct from the GOLD dividend
     * system and the ORANGE engine markers. Past report dates: dashed violet
     * column ON the publication bar (the report marker sits on the date
     * itself — no ex-div gap semantics) + a filled violet diamond at the TOP
     * of the panel + a period chip in the SHARED top chip row (4c's collision
     * list — gold and violet chips never overlap). The nearest ANNOUNCED
     * report draws a dashed future-strip line + date flag BELOW the dividend
     * flag (that one occupies y=6..21 — report dates move price like
     * dividends do, the trader wants both visible before they hit). */
    {
      const earn = earnDataRef.current;
      if (earn.byBar.size > 0) {
        for (const [bi, ev] of earn.byBar) {
          if (bi < i0 - 1 || bi > i1 + 1) continue;
          const x = xOf(bi);
          if (x < -10 || x > plotRight + 10) continue;
          // dashed violet column across the price panel: same geometry as the
          // dividend column (4c), violet instead of gold
          ctx.strokeStyle = rgba(VIOLET, 0.28);
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 4]);
          ctx.beginPath();
          ctx.moveTo(Math.round(x) + 0.5, 0);
          ctx.lineTo(Math.round(x) + 0.5, priceBottom);
          ctx.stroke();
          ctx.setLineDash([]);
          // filled violet diamond at the top of the panel, just under the
          // chip row — the "report" glyph stays visible even when this bar's
          // chip lost the collision check
          const diaY = Math.min(divChipY + 19, priceBottom - 10);
          diamond(ctx, Math.round(x) + 0.5, Math.round(diaY) + 0.5, 3.5, rgba(VIOLET, 0.9));
          // period chip in the shared top row: collisions against
          // already-placed chips (dividends drawn in 4c + earlier earnings
          // bars) are skipped — the column + diamond still mark the bar
          if (x >= 6 && x <= plotRight - 6) {
            const tag = earnChipText(ev);
            ctx.font = F10;
            const tw = ctx.measureText(tag).width;
            const chipW = tw + 10;
            const chipH = 14;
            const lx = clamp(x, chipW / 2 + 2, plotRight - chipW / 2 - 2);
            const ly = Math.min(divChipY, priceBottom - chipH - 4);
            const hits = divChips.some(
              (p) => Math.abs(lx - p.x) < (chipW + p.w) / 2 + 6,
            );
            if (!hits) {
              divChips.push({ x: lx, w: chipW });
              ctx.beginPath();
              ctx.roundRect(lx - chipW / 2, ly, chipW, chipH, 3);
              ctx.fillStyle = rgba(VIOLET, 0.12);
              ctx.fill();
              ctx.strokeStyle = rgba(VIOLET, 0.5);
              ctx.lineWidth = 1;
              ctx.stroke();
              ctx.fillStyle = rgba(VIOLET, 0.95);
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillText(tag, lx, ly + chipH / 2 + 0.5);
            }
          }
        }
      }
      const nextEarn = earn.future[0];
      if (nextEarn) {
        // projected slot: same trading-day projection as the dividend flag
        const days = Math.max(0, Math.min(nextEarn.daysUntil, 1000));
        const projDaily = Math.round((days * 5) / 7);
        const projIdx = d.intraday
          ? len - 1 + 6
          : len - 1 + Math.max(3, Math.min(projDaily, RIGHT_MARGIN_BARS - 8));
        // keep clear of the right-side volume profile when it is drawn
        const profCap = profOn
          ? len - 1 + (propsRef.current.profOffBars ?? PROFILE_OFF_BARS) - 2
          : len - 1 + RIGHT_MARGIN_BARS - 8;
        const effIdx = Math.min(projIdx, Math.max(len + 2, profCap));
        const x = xOf(effIdx);
        if (x >= 0 && x <= plotRight) {
          // the dashed line starts below the dividend flag row (y=6..21)
          ctx.strokeStyle = rgba(VIOLET, 0.55);
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(Math.round(x) + 0.5, 24);
          ctx.lineTo(Math.round(x) + 0.5, priceBottom);
          ctx.stroke();
          ctx.setLineDash([]);
          // flag chip UNDER the dividend flag (that one occupies y=6..21):
          // period + publication date, visible at every zoom
          const label = `${earnChipText(nextEarn.ev)} · ${ruDate(nextEarn.ev.dateISO)}`;
          ctx.font = F10;
          const tw = ctx.measureText(label).width;
          let bx = x - tw / 2 - 4;
          bx = Math.max(2, Math.min(plotRight - tw - 10, bx));
          if (Number.isNaN(bx)) bx = 2;
          ctx.fillStyle = rgba(VIOLET, 0.92);
          ctx.fillRect(bx, 24, tw + 8, 15);
          ctx.fillStyle = '#0d1117';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(label, bx + 4, 31.5);
        }
      }
    }

    /* 4e. invest markers (вкладка «Инвест» → page.tsx): где инвест-система
     * усреднения фактически ПОКУПАЛА и ПРОДАВАЛА эту бумагу. Вход и доливки —
     * teal-треугольник вверх ПОД минимумом бара (вход залитый, долив —
     * контурный) + чип «Покупка/Долив N» под треугольником; выход —
     * rose-треугольник вниз НАД максимумом бара + чип «Продажа · причина».
     * Чипы живут в своей списке коллизий (не мешают дивидендным), стопкой
     * на одном баре — вход по open и тейк того же дня. */
    {
      const inv = investDataRef.current;
      if (inv.byBar.size > 0) {
        const placed: Array<{ x: number; y: number; w: number; h: number }> = [];
        const invChip = (cx: number, cy: number, text: string, col: string): boolean => {
          ctx.font = F10;
          const tw = ctx.measureText(text).width;
          const w = tw + 8;
          const h = 13;
          const lx = clamp(cx - w / 2, 2, plotRight - w - 2);
          if (Number.isNaN(lx)) return false;
          const rect = { x: lx, y: cy, w, h };
          if (
            placed.some(
              (p) =>
                rect.x < p.x + p.w + 3 &&
                rect.x + rect.w + 3 > p.x &&
                rect.y < p.y + p.h + 2 &&
                rect.y + rect.h + 2 > p.y,
            )
          )
            return false;
          placed.push(rect);
          ctx.beginPath();
          ctx.roundRect(lx, cy, w, h, 3);
          ctx.fillStyle = 'rgba(10,12,14,0.82)';
          ctx.fill();
          ctx.strokeStyle = rgba(col, 0.5);
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = rgba(col, 0.95);
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(text, lx + w / 2, cy + h / 2 + 0.5);
          return true;
        };
        for (const [bi, list] of inv.byBar) {
          if (bi < i0 - 1 || bi > i1 + 1) continue;
          const b = data[bi];
          const x = xOf(bi);
          if (x < -12 || x > plotRight + 12) continue;
          let buysStack = 0;
          let sellsStack = 0;
          for (const m of list) {
            if (m.kind === 'exit') {
              // rose triangle-down ABOVE the bar high, chip above it
              const y = yOf(b.high) - 9 - sellsStack * 15;
              sellsStack++;
              if (y < 8 || y > priceBottom + 8) continue;
              ctx.beginPath();
              ctx.moveTo(Math.round(x) + 0.5, Math.round(y) + 0.5 + 4);
              ctx.lineTo(Math.round(x) + 0.5 + 4.5, Math.round(y) + 0.5 - 3);
              ctx.lineTo(Math.round(x) + 0.5 - 4.5, Math.round(y) + 0.5 - 3);
              ctx.closePath();
              ctx.fillStyle = rgba(DOWN, 0.92);
              ctx.fill();
              invChip(x, y - 9 - 13, m.label, DOWN);
            } else {
              // teal triangle-up UNDER the bar low: filled for the entry,
              // hollow for averaging adds (усреднение видно с первого взгляда)
              const y = yOf(b.low) + 10 + buysStack * 15;
              buysStack++;
              if (y < -8 || y > priceBottom - 6) continue;
              ctx.beginPath();
              ctx.moveTo(Math.round(x) + 0.5, Math.round(y) + 0.5 - 4);
              ctx.lineTo(Math.round(x) + 0.5 + 4.5, Math.round(y) + 0.5 + 3);
              ctx.lineTo(Math.round(x) + 0.5 - 4.5, Math.round(y) + 0.5 + 3);
              ctx.closePath();
              if (m.kind === 'entry') {
                ctx.fillStyle = rgba(UP, 0.95);
                ctx.fill();
              } else {
                ctx.fillStyle = 'rgba(10,12,14,0.85)';
                ctx.fill();
                ctx.strokeStyle = rgba(UP, 0.95);
                ctx.lineWidth = 1.4;
                ctx.stroke();
              }
              invChip(x, y + 7, m.label, UP);
            }
          }
        }
      }
    }

    /* 5. active levels + zone bands — TV-style: lines and zone boxes reach the
     *    right edge of the plot (into the future strip, up to the profile);
     *    with the profile hidden they span the whole plot area */
    if (levels.length) {
      const endX = profOn ? profAnchor - 3 : plotRight;
      for (const l of levels) {
        const swept = l.sweptB > 0;
        const col = swept ? GRAY : l.supp ? UP : DOWN;
        // Pine lalpha: 82+ → 10, 62+ → 28, 45+ → 42, else 56 (transp); strong/near
        // make a level MORE opaque (−12/−14 transp), quiet age (+12) and sweeps dim it
        let a = swept
          ? 0.35
          : l.sc >= 82
            ? 0.9
            : l.sc >= 62
              ? 0.72
              : l.sc >= 45
                ? 0.58
                : 0.44;
        if (!swept) {
          if (l.strong) a += 0.12;
          if (l.near) a += 0.14;
          if (l.faded) a -= 0.28;
        }
        a = clamp(a, 0.08, 0.95);
        const wPx = swept
          ? 1
          : clamp(
              (l.sc >= 82 ? 2 : 1) + (l.strong ? 1 : 0) + (l.near ? 1 : 0) + (l.rnd ? 1 : 0),
              1,
              3,
            );
        const x1 = xOf(clamp(l.born, 0, len - 1));
        const y = Math.round(yOf(l.p)) + (wPx % 2 === 1 ? 0.5 : 0);
        if (prefs.showZones && l.zoneTop > l.zoneBot) {
          const zyT = yOf(l.zoneTop);
          const zyB = yOf(l.zoneBot);
          ctx.fillStyle = swept ? rgba(GRAY, 0.09) : rgba(col, l.near ? 0.14 : 0.08);
          ctx.fillRect(x1, zyT, endX - x1, zyB - zyT);
          ctx.strokeStyle = swept ? rgba(GRAY, 0.18) : rgba(col, 0.22);
          ctx.lineWidth = 1;
          ctx.strokeRect(x1 + 0.5, Math.round(zyT) + 0.5, Math.max(1, endX - x1 - 1), Math.max(1, Math.round(zyB - zyT) - 1));
        }
        ctx.strokeStyle = rgba(col, a);
        ctx.lineWidth = wPx;
        ctx.setLineDash(swept ? [2, 3] : l.sc >= 82 ? [] : [6, 4]);
        ctx.beginPath();
        ctx.moveTo(x1, y);
        ctx.lineTo(endX, y);
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }

    /* 6. pivot dots (Pine v6.3.3: side-coloured ring circle behind the gold core) */
    if (prefs.showDots && res && res.dots.length) {
      for (const dt of res.dots) {
        if (dt.bar < 0 || dt.bar >= len) continue;
        const x = xOf(dt.bar);
        if (x < -8 || x > plotRight + 8) continue;
        const y = yOf(dt.p);
        if (y < -8 || y > priceBottom + 8) continue;
        if (dt.ring && barPx >= 2.2) {
          // Pine r=2: side colour, alpha ralpha(2)=0.70, size.small — filled circle
          ctx.fillStyle = rgba(dt.supp ? UP : DOWN, 0.7);
          ctx.beginPath();
          ctx.arc(x, y, 7.5, 0, Math.PI * 2);
          ctx.fill();
        }
        // Pine r=1 core: gold, transparency min(92, 34*(1-evid/0.65)) — more evidence = more opaque
        const coreT = Math.min(92, Math.round(34 * (1 - Math.min(1, Math.max(dt.evid, 0) / 0.65))));
        ctx.fillStyle = rgba(GOLD, 1 - coreT / 100);
        ctx.beginPath();
        ctx.arc(x, y, barPx >= 2.2 ? 4 : 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    /* 7. markers (Pine v6.3.3: halo + solid triangle, ratio tag, column wash) */
    if (prefs.showMarkers && res) {
      for (const m of res.markers) {
        const bi = m.bar;
        if (bi < i0 || bi > i1 || bi < 0 || bi >= len) continue;
        const b = data[bi];
        const x = xOf(bi);
        if (x < -16 || x > plotRight + 16) continue;
        const yLo = yOf(b.low);
        const yHi = yOf(b.high);
        if (m.type === 'vfl') {
          // absorption at the level price: filled diamond (Pine style_diamond,
          // deep 15 / closeIn 25 / tap 40 transp) — hidden at zoom-out (declutter)
          if (!showDetail) continue;
          const vy = yOf(m.price);
          if (vy < -8 || vy > priceBottom + 8) continue;
          ctx.beginPath();
          ctx.moveTo(x, vy - 5);
          ctx.lineTo(x + 5, vy);
          ctx.lineTo(x, vy + 5);
          ctx.lineTo(x - 5, vy);
          ctx.closePath();
          ctx.fillStyle = rgba(GOLD, m.closeIn ? 0.85 : 0.6);
          ctx.fill();
          ctx.strokeStyle = rgba(GOLD, 0.9);
          ctx.lineWidth = 1;
          ctx.stroke();
          continue;
        }
        if (m.type === 'climax') {
          // volume climax: filled orange circle (TV event-dot look), only the
          // few most recent occurrences stay on the chart
          if (!climaxBars.has(m.bar)) continue;
          const cy = yLo + Math.max(6, 0.3 * atrPx);
          ctx.beginPath();
          ctx.arc(x, cy, showDetail ? 8 : 5.5, 0, Math.PI * 2);
          ctx.fillStyle = rgba(ORANGE, 0.85);
          ctx.fill();
          continue;
        }
        if (m.type === 'mega_up' || m.type === 'mega_down') {
          const up = m.type === 'mega_up';
          const col = up ? UP : DOWN;
          const y = up ? yLo + Math.max(8, 0.32 * atrPx) : yHi - Math.max(8, 0.32 * atrPx);
          // faint wash across the bar column (Pine bgcolor transp 92)
          ctx.fillStyle = rgba(col, 0.08);
          ctx.fillRect(x - barPx / 2, 0, Math.max(2, barPx), priceBottom);
          // glow halo behind the solid triangle (TV size.large entry markers)
          if (up) triUp(ctx, x, y, 21, rgba(col, 0.16));
          else triDown(ctx, x, y, 21, rgba(col, 0.16));
          // solid triangle (big buy/sell marker, full colour)
          if (up) triUp(ctx, x, y, 15, rgba(col, 0.95));
          else triDown(ctx, x, y, 15, rgba(col, 0.95));
          // volume-ratio tag (Pine label "2.86x": transparent bg, side-colour text,
          // anchored 0.75 ATR beyond the bar on the marker side)
          const rat = /^(\d+(?:\.\d+)?)x/.exec(m.detail ?? '');
          if (rat) {
            const tag = `${rat[1]}x`;
            ctx.font = F10;
            const cyTag = up
              ? yLo + Math.max(16, 0.75 * atrPx)
              : yHi - Math.max(16, 0.75 * atrPx);
            if (cyTag > 8 && cyTag < priceBottom - 8) {
              ctx.fillStyle = rgba(col, 0.95);
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillText(tag, x, cyTag);
            }
          }
          continue;
        }
        // retest: small cross below the bar in the level side colour (hidden at zoom-out)
        if (!showDetail) continue;
        const sideCol = m.detail === 'S' ? UP : m.detail === 'R' ? DOWN : COL.axisText;
        const cy = yLo + Math.max(6, 0.25 * atrPx);
        ctx.strokeStyle = rgba(sideCol, 0.7);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x - 4, cy);
        ctx.lineTo(x + 4, cy);
        ctx.moveTo(x, cy - 4);
        ctx.lineTo(x, cy + 4);
        ctx.stroke();
      }

      /* 7c. forming-bar provisional Mega («в моменте»): the confirmed replay
         never draws on the still-forming candle (barstate.isconfirmed parity),
         so the live probe gets its own marker — a HOLLOW triangle on the
         dashed-washed forming column. Volume only accumulates within a bar,
         so once shown the ratio never uncrosses; the marker can still vanish
         if the close degrades before the bell (honest "forming" semantics). */
      const fm = res.formingMega;
      if (fm) {
        const bi = len - 1; // the forming tail bar is always the last candle
        if (bi >= i0 && bi <= i1 && bi >= 0 && bi < len) {
          const b = data[bi];
          const x = xOf(bi);
          if (x >= -16 && x <= plotRight + 16) {
            const up = fm.side === 'up';
            const col = up ? UP : DOWN;
            const yLo = yOf(b.low);
            const yHi = yOf(b.high);
            const y = up ? yLo + Math.max(8, 0.32 * atrPx) : yHi - Math.max(8, 0.32 * atrPx);
            // dashed column wash (vs the solid wash of confirmed markers)
            ctx.save();
            ctx.setLineDash([3, 3]);
            ctx.fillStyle = rgba(col, 0.06);
            ctx.fillRect(x - barPx / 2, 0, Math.max(2, barPx), priceBottom);
            ctx.restore();
            // hollow triangle (stroke-only) — "forming", not confirmed
            if (up) triUpOutline(ctx, x, y, 15, rgba(col, 0.9));
            else triDownOutline(ctx, x, y, 15, rgba(col, 0.9));
            // ratio tag + forming hint
            ctx.font = F10;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            const cyTag = up
              ? yLo + Math.max(16, 0.75 * atrPx)
              : yHi - Math.max(16, 0.75 * atrPx);
            if (cyTag > 8 && cyTag < priceBottom - 8) {
              ctx.fillStyle = rgba(col, 0.95);
              ctx.fillText(`${fm.ratio.toFixed(2)}x`, x, cyTag);
              const cyHint = up ? cyTag + 12 : cyTag - 12;
              if (cyHint > 8 && cyHint < priceBottom - 8) {
                ctx.fillStyle = rgba(col, 0.75);
                ctx.fillText('формируется', x, cyHint);
              }
            }
          }
        }
      }
    }

    /* shared palette for event flags (live + history) */
    const FLAG_COL: Record<string, string> = {
      BREAK_SUP: DOWN,
      BREAK_RES: UP,
      SWEEP: GRAY,
      SNAPBACK_WIN: GOLD,
      FAKE_BRK: GOLD,
      SQUEEZE_ON: ORANGE,
      POC_RETURN: POC,
      MAGNET_HIT_UP: ORANGE,
      MAGNET_HIT_DN: ORANGE,
      // партии E–G: язык потока и структура рынка
      VSA: ORANGE,
      BOS: POC,
      CHOCH: GOLD,
      LIQ_POOL: GRAY,
      DIV_BULL: POC,
      DIV_BEAR: POC,
    };

    /* 7a2. EngineEvent HISTORY (persistent DB feed): the accumulated past —
       events the current replay window no longer reproduces (evicted by the
       marker/event caps) plus every older session's detections. Drawn BEFORE
       the live flags in a dimmed style so history enriches the picture without
       competing with fresh signals; duplicates (same type+time as the live
       payload) are skipped. */
    if (prefs.showEvents && histEvents && histEvents.length > 0) {
      const liveKeys = new Set((res ? res.events : []).map((e) => `${e.type}|${e.time}`));
      const stacks = new Map<string, number>();
      for (const ev of histEvents) {
        if (liveKeys.has(`${ev.type}|${ev.time}`)) continue;
        const bi = ev.bar;
        if (bi < i0 || bi > i1 || bi < 0 || bi >= len) continue;
        const b = data[bi];
        const x = xOf(bi);
        if (x < -10 || x > plotRight + 10) continue;
        const yLo = yOf(b.low);
        const yHi = yOf(b.high);
        if (ev.type === 'MEGA_UP' || ev.type === 'MEGA_DOWN') {
          // past mega spikes the replay no longer shows: small dim triangles
          // (headline signal — visible at every zoom, no wash/tag clutter)
          const up = ev.type === 'MEGA_UP';
          const col = up ? UP : DOWN;
          const y = up ? yLo + Math.max(8, 0.32 * atrPx) : yHi - Math.max(8, 0.32 * atrPx);
          if (up) triUp(ctx, x, y, 11, rgba(col, 0.55));
          else triDown(ctx, x, y, 11, rgba(col, 0.55));
          const rat = /volume ([\d.]+)x/.exec(ev.detail ?? '');
          if (rat && showDetail) {
            ctx.font = F10;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            const cyTag = up ? yLo + Math.max(16, 0.75 * atrPx) : yHi - Math.max(16, 0.75 * atrPx);
            if (cyTag > 8 && cyTag < priceBottom - 8) {
              ctx.fillStyle = rgba(col, 0.4);
              ctx.fillText(`${rat[1]}x`, x, cyTag);
            }
          }
          continue;
        }
        if (ev.type === 'CLIMAX') {
          if (!showDetail) continue;
          const cy = yLo + Math.max(6, 0.3 * atrPx);
          ctx.beginPath();
          ctx.arc(x, cy, 5, 0, Math.PI * 2);
          ctx.fillStyle = rgba(ORANGE, 0.32);
          ctx.fill();
          continue;
        }
        if (ev.type === 'VFL_ABS') {
          if (!showDetail) continue;
          const vy = yOf(ev.levelPrice > 0 ? ev.levelPrice : ev.price);
          if (vy < -8 || vy > priceBottom + 8) continue;
          diamond(ctx, x, vy, 3.5, rgba(GOLD, 0.4));
          continue;
        }
        const base = FLAG_COL[ev.type];
        if (!base) continue; // PURGE/REVIVE stay bookkeeping-only
        const circle = ev.type === 'SQUEEZE_ON' || ev.type === 'MAGNET_HIT_UP' || ev.type === 'MAGNET_HIT_DN';
        if (!showDetail && !circle) continue;
        const above = ev.side < 0 || ev.side === 0 || ev.type === 'BREAK_SUP' || ev.type === 'MAGNET_HIT_UP';
        const key = `${bi}:${above ? 'a' : 'b'}`;
        const k = stacks.get(key) ?? 0;
        stacks.set(key, k + 1);
        const yBase = above ? yHi - Math.max(7, 0.45 * atrPx) : yLo + Math.max(7, 0.45 * atrPx);
        const y = yBase + (above ? -1 : 1) * k * 9;
        if (y < -6 || y > priceBottom + 6) continue;
        if (circle) {
          ctx.beginPath();
          ctx.arc(Math.round(x) + 0.5, Math.round(y) + 0.5, 5, 0, Math.PI * 2);
          ctx.fillStyle = rgba(ORANGE, 0.5);
          ctx.fill();
          continue;
        }
        diamond(ctx, Math.round(x) + 0.5, Math.round(y) + 0.5, 3.5, rgba(base, 0.45));
      }
    }

    /* 7b. event flags — engine events that have no Pine marker (breaks,
       sweeps, snapback wins, fake breaks, squeezes, POC returns, magnet
       hits). Small diamonds stacked beyond the bar on the event side; a
       bullish signal sits below the bar, bearish/neutral above the high. */
    if (prefs.showEvents && res) {
      const stacks = new Map<string, number>();
      for (const ev of res.events) {
        const base = FLAG_COL[ev.type];
        if (!base) continue; // CLIMAX/MEGA/VFL already draw as markers; PURGE/REVIVE are bookkeeping
        const bi = ev.bar;
        if (bi < i0 || bi > i1 || bi < 0 || bi >= len) continue;
        const x = xOf(bi);
        if (x < -10 || x > plotRight + 10) continue;
        // squeeze-on and magnet hits are headline events: TV-style orange
        // circles, visible at every zoom; the rest are small diamonds that
        // hide when zoomed out (declutter)
        const circle = ev.type === 'SQUEEZE_ON' || ev.type === 'MAGNET_HIT_UP' || ev.type === 'MAGNET_HIT_DN';
        if (!showDetail && !circle) continue;
        const b = data[bi];
        const above = ev.side < 0 || ev.side === 0 || ev.type === 'BREAK_SUP' || ev.type === 'MAGNET_HIT_UP';
        const key = `${bi}:${above ? 'a' : 'b'}`;
        const k = stacks.get(key) ?? 0;
        stacks.set(key, k + 1);
        const yBase = above ? yOf(b.high) - Math.max(7, 0.45 * atrPx) : yOf(b.low) + Math.max(7, 0.45 * atrPx);
        const y = yBase + (above ? -1 : 1) * k * 9;
        if (y < -6 || y > priceBottom + 6) continue;
        if (circle) {
          ctx.beginPath();
          ctx.arc(Math.round(x) + 0.5, Math.round(y) + 0.5, 6, 0, Math.PI * 2);
          ctx.fillStyle = rgba(ORANGE, 0.9);
          ctx.fill();
          continue;
        }
        diamond(ctx, Math.round(x) + 0.5, Math.round(y) + 0.5, 3.5, rgba(base, 0.85));
      }
    }

    /* 8. volume profile */
    if (profOn && profile) {
      const bot = profile.bot;
      const step = profile.step;
      for (let r = 0; r < profRows; r++) {
        const t = profile.total[r];
        if (!(t > 0)) continue;
        const wRow = Math.max(1, Math.round((profWidth * t) / profMaxTotal));
        const buyRaw = profile.buy.length > r ? profile.buy[r] : 0;
        const buyW = clamp(Math.round((wRow * buyRaw) / t), 0, wRow);
        const yT = yOf(bot + (r + 0.92) * step);
        const yB = yOf(bot + (r + 0.08) * step);
        const hRow = Math.max(1, yB - yT);
        // TV-look: saturated rows, slightly brighter on the highest-volume rows
        const a = Math.min(0.95, 0.3 + 0.58 * (t / profMaxTotal));
        ctx.fillStyle = rgba(UP, a);
        ctx.fillRect(profAnchor, yT, buyW, hRow);
        ctx.fillStyle = rgba(DOWN, a);
        ctx.fillRect(profAnchor + buyW, yT, wRow - buyW, hRow);
      }
      if (prefs.showPoc) {
        const pocY = Math.round(yOf(profile.pocPrice)) + 0.5;
        // Pine: glow line (width 5, transp 85) under the main line (width 2, transp 15)
        const pocX1 = xOf(Math.max(0, len - 1 - PROFILE_POC_BACK));
        ctx.strokeStyle = rgba(POC, 0.15);
        ctx.lineWidth = 5;
        ctx.beginPath();
        ctx.moveTo(pocX1, pocY);
        ctx.lineTo(profAnchor, pocY);
        ctx.stroke();
        ctx.strokeStyle = rgba(POC, 0.95);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(pocX1, pocY);
        ctx.lineTo(profAnchor, pocY);
        ctx.stroke();
        // POC row: translucent fill + solid border across the drawn row width
        const pr = clamp(profile.pocIdx, 0, profRows - 1);
        const prT = profile.total[pr] ?? 0;
        if (prT > 0) {
          const wRow = Math.max(1, Math.round((profWidth * prT) / profMaxTotal));
          const yT = yOf(bot + (pr + 0.92) * step);
          const yB = yOf(bot + (pr + 0.08) * step);
          ctx.fillStyle = rgba(POC, 0.12);
          ctx.fillRect(profAnchor, yT, wRow, Math.max(1, yB - yT));
          ctx.strokeStyle = rgba(POC, 0.9);
          ctx.lineWidth = 2;
          ctx.strokeRect(profAnchor + 1, yT + 1, Math.max(1, wRow - 2), Math.max(1, yB - yT - 2));
        }
        // Pine pocLb: "POC <price>" right of the whole profile zone — drawn
        // after the clip (see pocAxis) so it can sit on the axis strip
        const label = `POC ${fmtPrice(profile.pocPrice, d.dec)}`;
        ctx.font = F10;
        const twLb = ctx.measureText(label).width;
        let lbX = profAnchor + profWidth + 6;
        let lbY = pocY;
        if (lbX + twLb > plotRight - 2) {
          lbX = plotRight + 4; // TV-style: label lives on the price-axis strip
          if (pocY < 8 || pocY > priceBottom - 8) {
            lbX = Math.max(2, profAnchor + profWidth - twLb);
            lbY = pocY - 9;
          }
        }
        pocAxis = { x: lbX, y: lbY, text: label };
      }
      // Value Area lines (Profile Anatomy port): dashed VAH/VAL across the same
      // span as the POC line, dim so they never compete with levels/POC
      const anat = profile.anatomy;
      if (anat && Number.isFinite(anat.vaHigh) && Number.isFinite(anat.vaLow)) {
        const vaX1 = xOf(Math.max(0, len - 1 - PROFILE_POC_BACK));
        const vaX2 = profAnchor + profWidth;
        const yVah = Math.round(yOf(anat.vaHigh)) + 0.5;
        const yVal = Math.round(yOf(anat.vaLow)) + 0.5;
        ctx.strokeStyle = rgba(POC, 0.5);
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        for (const y of [yVah, yVal]) {
          ctx.beginPath();
          ctx.moveTo(vaX1, y);
          ctx.lineTo(vaX2, y);
          ctx.stroke();
        }
        ctx.setLineDash([]);
        // compact in-plot labels; when the VA collapses to a band narrower
        // than ~14px the two tags would collide — push them apart vertically
        const room = profAnchor + profWidth + 42 < plotRight;
        if (room) {
          const vaTight = Math.abs(yVah - yVal) < 14;
          vaAxes.push({ x: vaX2 + 6, y: vaTight ? yVah - 7 : yVah, text: `VAH ${fmtPrice(anat.vaHigh, d.dec)}` });
          vaAxes.push({ x: vaX2 + 6, y: vaTight ? yVal + 7 : yVal, text: `VAL ${fmtPrice(anat.vaLow, d.dec)}` });
        }
      }
      if (prefs.showLevels && levels.length) {
        // Pine rowBx: gold-tinted row with a solid side-colour border
        for (const l of levels) {
          const r = Math.floor((l.p - bot) / step);
          if (r < 0 || r >= profRows) continue;
          const rT = profile.total[r] ?? 0;
          if (!(rT > 0)) continue;
          const wRow = Math.max(1, Math.round((profWidth * rT) / profMaxTotal));
          const yT = yOf(bot + (r + 0.92) * step);
          const yB = yOf(bot + (r + 0.08) * step);
          ctx.fillStyle = rgba(GOLD, 0.07);
          ctx.fillRect(profAnchor, yT, wRow, Math.max(1, yB - yT));
          ctx.strokeStyle = rgba(l.sweptB > 0 ? GRAY : l.supp ? UP : DOWN, 0.85);
          ctx.lineWidth = 2;
          ctx.strokeRect(profAnchor + 1, yT + 1, Math.max(1, wRow - 2), Math.max(1, yB - yT - 2));
        }
      }
    }

    /* focus pulse: gold band over the externally requested bar while active */
    const pulse = focusPulseRef.current;
    if (pulse && pulse.bar >= i0 && pulse.bar <= i1) {
      const px = xOf(pulse.bar);
      const now = performance.now();
      const remain = clamp((pulse.until - now) / 1600, 0, 1);
      const a = (0.16 + 0.14 * Math.abs(Math.sin(now / 110))) * remain;
      ctx.fillStyle = rgba(GOLD, a);
      ctx.fillRect(px - barPx / 2 - 1, 0, Math.max(3, barPx + 2), priceBottom);
      ctx.strokeStyle = rgba(GOLD, 0.55 * remain);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(px) + 0.5, 0);
      ctx.lineTo(Math.round(px) + 0.5, priceBottom);
      ctx.stroke();
    }

    /* VAH/VAL labels (in-plot, dimmer than the POC tag — clipped with the
     * price panel so they can never land on the axis strip) */
    if (vaAxes.length > 0) {
      ctx.font = F10;
      ctx.fillStyle = rgba(POC, 0.8);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      for (const a of vaAxes) ctx.fillText(a.text, a.x, a.y);
    }

    ctx.restore(); // price-panel clip

    /* POC label on the axis strip (drawn unclipped, TV-style) */
    if (pocAxis) {
      ctx.font = F10;
      ctx.fillStyle = COL.white;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(pocAxis.text, pocAxis.x, pocAxis.y);
    }

    /* last-price chip — drawn first so level chips keep 12px away from it */
    const placedChips: number[] = [];
    {
      const last = data[len - 1];
      const y = yOf(last.close);
      if (y > 9 && y < priceBottom - 9) {
        const col = d.chgPct >= 0 ? UP : DOWN;
        const yR = Math.round(y);
        ctx.fillStyle = rgba(col, 0.16);
        ctx.fillRect(plotRight + 2, yR - 7, AXIS_W - 6, 14);
        ctx.strokeStyle = rgba(col, 0.55);
        ctx.lineWidth = 1;
        ctx.strokeRect(plotRight + 2.5, yR - 6.5, AXIS_W - 7, 13);
        ctx.fillStyle = col;
        ctx.font = F10;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(fmtPrice(last.close, d.dec), W - 7, yR + 0.5);
        placedChips.push(yR);
      }
    }

    /* level price chips on the axis strip (score-desc priority, 12px spacing,
     * also avoiding the last-price chip above) */
    if (prefs.showLevels && levels.length) {
      ctx.font = F10;
      ctx.textBaseline = 'middle';
      for (const l of d.chipLevels) {
        const y = yOf(l.p);
        if (y < 9 || y > priceBottom - 9) continue;
        let clash = false;
        for (const py of placedChips) {
          if (Math.abs(py - y) < 12) {
            clash = true;
            break;
          }
        }
        if (clash) continue;
        placedChips.push(y);
        const yR = Math.round(y);
        ctx.fillStyle = COL.chipBg;
        ctx.fillRect(plotRight + 2, yR - 7, AXIS_W - 6, 14);
        ctx.strokeStyle = COL.chipBorder;
        ctx.lineWidth = 1;
        ctx.strokeRect(plotRight + 2.5, yR - 6.5, AXIS_W - 7, 13);
        ctx.fillStyle = l.sweptB > 0 ? GRAY : l.supp ? UP : DOWN;
        ctx.fillRect(plotRight + 6, yR - 2, 5, 5);
        ctx.fillStyle = COL.chipText;
        ctx.textAlign = 'left';
        ctx.fillText(`${l.supp ? 'S' : 'R'} ${fmtPrice(l.p, d.dec)}`, plotRight + 14, yR + 0.5);
      }
    }

    /* crosshair + axis chips */
    const cr = crossRef.current;
    if (cr.x >= 0 && cr.y >= 0 && cr.x <= plotRight && cr.y <= timeTop) {
      const hIdx = Math.round(pxToBar(cr.x));
      const hasBar = hIdx >= 0 && hIdx < len;
      const vx = hasBar ? xOf(hIdx) : cr.x;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, plotRight, timeTop);
      ctx.clip();
      ctx.strokeStyle = GRAY;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(Math.round(vx) + 0.5, 0);
      ctx.lineTo(Math.round(vx) + 0.5, timeTop);
      ctx.moveTo(0, Math.round(cr.y) + 0.5);
      ctx.lineTo(plotRight, Math.round(cr.y) + 0.5);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
      if (cr.y <= priceBottom) {
        ctx.fillStyle = COL.crossChip;
        ctx.fillRect(plotRight + 2, Math.round(cr.y) - 9, AXIS_W - 6, 18);
        ctx.fillStyle = COL.white;
        ctx.font = F11;
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(fmtPrice(priceAt(cr.y), d.dec), W - 8, Math.round(cr.y) + 0.5);
      }
      if (hasBar) {
        const label = fmtChip(data[hIdx].time, d.intraday);
        ctx.font = F11;
        const tw = ctx.measureText(label).width;
        const wBox = tw + 14;
        const bx = clamp(vx - wBox / 2, 2, Math.max(2, W - wBox - 2));
        ctx.fillStyle = COL.crossChip;
        ctx.fillRect(bx, timeTop + 2, wBox, TIME_H - 4);
        ctx.fillStyle = COL.white;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, bx + wBox / 2, timeTop + TIME_H / 2 + 0.5);
      }
    }
  };

  /* ────────────────────────── effects ───────────────────────────────── */

  /* sync latest render values for the rAF loop + handlers, then redraw.
     Declared first so every other effect (and any scheduled frame) sees
     up-to-date refs. */
  useEffect(() => {
    propsRef.current = props;
    derivedRef.current = derived;
    divDataRef.current = divData;
    earnDataRef.current = earnData;
    investDataRef.current = investData;
    drawRef.current = draw;
    scheduleDraw();
    applyTooltipPos();
  });

  /* reset viewport + hover whenever a NEW dataset arrives. Identity alone is
     not enough: the 30s UI poll re-serves the same series with a mutated
     forming tail bar, and resetting on every poll would yank the user's
     zoom/pan. Key on (series identity | length): a forming bar updating in
     place keeps the view, and an APPENDED bar shifts a following view to the
     new right edge instead of resetting to full history — resetting on every
     bar close yanked the user out of their zoom every 10m/1h (audit 2-c/H6).
     A different series (symbol/interval switch) still resets. */
  const viewStateRef = useRef<{ series: string; len: number }>({ series: '', len: -1 });
  useEffect(() => {
    const p = propsRef.current;
    const key = `${p.symbolLabel}|${p.intervalLabel}|${bars[0]?.time ?? 0}`;
    const len = bars.length;
    const prev = viewStateRef.current;
    if (prev.series !== key) {
      // genuinely new dataset: reset viewport + hover to the auto-fit view
      const [, maxV] = visBounds(len);
      viewRef.current = { offset: Math.max(0, len - 1), visible: Math.min(DEFAULT_VISIBLE, maxV) };
      crossRef.current = { x: -1, y: -1 };
      posRef.current = null;
    } else if (len !== prev.len) {
      // same series, bar count changed: keep the user's window — when they
      // were riding the latest bar keep following it, otherwise stay anchored
      // on the same absolute bars (append-only series keep stable indices)
      const [, maxV] = visBounds(len);
      const wasFollowing = viewRef.current.offset >= prev.len - 1;
      viewRef.current = {
        offset: wasFollowing ? Math.max(0, len - 1) : Math.min(viewRef.current.offset, Math.max(0, len - 1)),
        visible: Math.min(viewRef.current.visible, maxV),
      };
      crossRef.current = { x: -1, y: -1 };
      posRef.current = null;
    }
    viewStateRef.current = { series: key, len };
    scheduleDraw();
  }, [bars, scheduleDraw]);

  /* ResizeObserver + devicePixelRatio-aware sizing */
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const apply = () => {
      const r = el.getBoundingClientRect();
      sizeRef.current = { w: r.width, h: r.height };
    };
    apply();
    const ro = new ResizeObserver(() => {
      apply();
      scheduleDraw();
    });
    ro.observe(el);
    const onWinResize = () => scheduleDraw();
    window.addEventListener('resize', onWinResize);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', onWinResize);
    };
  }, [scheduleDraw]);

  /* cancel pending frames on unmount (schedule + pulse chain) */
  useEffect(
    () => () => {
      if (rafRef.current != null) cancelAnimationFrame(rafRef.current);
      if (pulseRafRef.current != null) cancelAnimationFrame(pulseRafRef.current);
    },
    [],
  );

  /* pointer / wheel / dblclick interactions (native listeners, once) */
  useEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;

    const localPos = (e: PointerEvent | MouseEvent | WheelEvent) => {
      const r = cv.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const lenNow = () => propsRef.current.bars.length;
    const plotWNow = () => Math.max(1, sizeRef.current.w - AXIS_W);

    const zoomAt = (x: number, factor: number) => {
      const len = lenNow();
      if (len === 0) return;
      const v = viewRef.current;
      const plotW = plotWNow();
      const cx = clamp(x, 0, plotW);
      const barPx = plotW / (v.visible + RIGHT_MARGIN_BARS);
      const anchorIdx = Math.ceil(v.offset) - v.visible + 0.5 + cx / barPx;
      const [, maxV] = visBounds(len);
      const nVisible = clamp(v.visible * factor, MIN_VISIBLE, maxV);
      const nOffset = anchorIdx + nVisible - 0.5 - (cx * (nVisible + RIGHT_MARGIN_BARS)) / plotW;
      viewRef.current = { offset: clampOffset(nOffset, len), visible: nVisible };
      scheduleDraw();
    };

    const hideHover = () => {
      crossRef.current = { x: -1, y: -1 };
      posRef.current = null;
      setHover(null);
    };

    const updateHover = (x: number, y: number) => {
      crossRef.current = { x, y };
      posRef.current = { x, y };
      const len = lenNow();
      const plotW = plotWNow();
      let idx: { idx: number; time: number } | null = null;
      if (len > 0 && x >= 0 && x <= plotW && y >= 0 && y <= sizeRef.current.h - TIME_H) {
        const v = viewRef.current;
        const barPx = plotW / (v.visible + RIGHT_MARGIN_BARS);
        const fIdx = Math.ceil(v.offset) - v.visible + 1 + x / barPx - 0.5;
        const r = Math.round(fIdx);
        if (r >= 0 && r < len) idx = { idx: r, time: propsRef.current.bars[r].time };
      }
      setHover((prev) =>
        prev && idx && prev.idx === idx.idx && prev.time === idx.time ? prev : idx,
      );
      applyTooltipPos();
      scheduleDraw();
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = localPos(e);
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(p.x, Math.exp(clamp(dy, -400, 400) * 0.0016));
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const p = localPos(e);
      pointersRef.current.set(e.pointerId, p);
      try {
        cv.setPointerCapture(e.pointerId);
      } catch {
        /* pointer may already be gone */
      }
      if (pointersRef.current.size === 2) {
        dragRef.current = null;
        hideHover();
        const pts = Array.from(pointersRef.current.values());
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        if (dist > 10) {
          const v = viewRef.current;
          const barPx = plotWNow() / (v.visible + RIGHT_MARGIN_BARS);
          const midX = (pts[0].x + pts[1].x) / 2;
          pinchRef.current = {
            dist,
            anchorIdx: Math.ceil(v.offset) - v.visible + 0.5 + midX / barPx,
            visible: v.visible,
          };
        } else {
          pinchRef.current = null;
        }
      } else if (pointersRef.current.size === 1) {
        dragRef.current = { startX: p.x, startY: p.y, offset: viewRef.current.offset };
        hideHover();
        cv.style.cursor = 'grabbing';
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const p = localPos(e);
      if (pointersRef.current.has(e.pointerId)) pointersRef.current.set(e.pointerId, p);
      const pinch = pinchRef.current;
      if (pinch && pointersRef.current.size >= 2) {
        const pts = Array.from(pointersRef.current.values());
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        const len = lenNow();
        if (dist > 10 && len > 0) {
          const midX = (pts[0].x + pts[1].x) / 2;
          const [, maxV] = visBounds(len);
          const nVisible = clamp((pinch.visible * pinch.dist) / dist, MIN_VISIBLE, maxV);
          const nOffset =
            pinch.anchorIdx + nVisible - 0.5 - (midX * (nVisible + RIGHT_MARGIN_BARS)) / plotWNow();
          viewRef.current = { offset: clampOffset(nOffset, len), visible: nVisible };
          scheduleDraw();
        }
        return;
      }
      if (dragRef.current) {
        const len = lenNow();
        if (len > 0) {
          const drag = dragRef.current;
          const barPx = plotWNow() / (viewRef.current.visible + RIGHT_MARGIN_BARS);
          viewRef.current = {
            ...viewRef.current,
            offset: clampOffset(drag.offset - (p.x - drag.startX) / barPx, len),
          };
          scheduleDraw();
        }
        return;
      }
      updateHover(p.x, p.y);
    };

    const endPointer = (e: PointerEvent) => {
      pointersRef.current.delete(e.pointerId);
      if (pointersRef.current.size < 2) pinchRef.current = null;
      if (pointersRef.current.size === 1) {
        const rest = Array.from(pointersRef.current.values())[0];
        dragRef.current = { startX: rest.x, startY: rest.y, offset: viewRef.current.offset };
      } else if (pointersRef.current.size === 0) {
        dragRef.current = null;
        cv.style.cursor = 'crosshair';
      }
    };

    const onPointerLeave = () => {
      hideHover();
      scheduleDraw();
    };

    const onDblClick = () => {
      const len = lenNow();
      if (len === 0) return;
      const [, maxV] = visBounds(len);
      viewRef.current = { offset: Math.max(0, len - 1), visible: Math.min(DEFAULT_VISIBLE, maxV) };
      scheduleDraw();
    };

    cv.addEventListener('wheel', onWheel, { passive: false });
    cv.addEventListener('pointerdown', onPointerDown);
    cv.addEventListener('pointermove', onPointerMove);
    cv.addEventListener('pointerup', endPointer);
    cv.addEventListener('pointercancel', endPointer);
    cv.addEventListener('pointerleave', onPointerLeave);
    cv.addEventListener('dblclick', onDblClick);
    return () => {
      cv.removeEventListener('wheel', onWheel);
      cv.removeEventListener('pointerdown', onPointerDown);
      cv.removeEventListener('pointermove', onPointerMove);
      cv.removeEventListener('pointerup', endPointer);
      cv.removeEventListener('pointercancel', endPointer);
      cv.removeEventListener('pointerleave', onPointerLeave);
      cv.removeEventListener('dblclick', onDblClick);
    };
  }, [scheduleDraw, applyTooltipPos]);

  /* ────────────────────────── overlays ──────────────────────────────── */

  const last = derived.last;
  const chgCol = derived.chgPct >= 0 ? UP : DOWN;
  const dirCol = hoverData ? (hoverData.b.close >= hoverData.b.open ? UP : DOWN) : UP;

  return (
    <div ref={wrapRef} className={cn('relative h-full w-full select-none overflow-hidden', className)}>
      <canvas
        ref={canvasRef}
        // аудит 2-d: единственный носитель данных терминала без роли —
        // скринридер получал пустоту вместо описания содержимого
        role="img"
        aria-label="График цены: свечи, объёмы, уровни и события (интерактивный, управление мышью)"
        className="absolute inset-0 block h-full w-full"
        style={{ touchAction: 'none' }}
      />

      {/* legend */}
      {last && (
        <div
          ref={legendRef}
          className="pointer-events-none absolute left-2 top-2 z-10 flex flex-wrap items-baseline gap-x-2 rounded-md bg-[#0d1117]/85 px-2 py-1"
          style={{ fontVariantNumeric: 'tabular-nums' }}
        >
          <span className="text-[13px] font-semibold text-zinc-100">{symbolLabel}</span>
          <span className="text-[11px] text-zinc-500">{intervalLabel}</span>
          <span className="text-[15px] font-semibold leading-none" style={{ color: chgCol }}>
            {fmtPrice(last.close, derived.dec)}
          </span>
          <span className="text-[10px] text-zinc-500">{currency}</span>
          <span className="text-[11px]" style={{ color: chgCol }}>
            {derived.chgPct >= 0 ? '+' : ''}
            {derived.chgPct.toFixed(2)}%
          </span>
          {result && derived.atr > 0 && (
            <span className="text-[11px] text-zinc-500">
              ATR <span className="text-zinc-300">{fmtPrice(derived.atr, derived.dec)}</span>
            </span>
          )}
          {derived.poc != null && (
            <span className="text-[11px] text-zinc-500">
              POC <span className="text-zinc-300">{fmtPrice(derived.poc, derived.dec)}</span>
            </span>
          )}
          {result?.htf && (
            <span className="text-[11px] text-zinc-500" title="Контекст дня (мульти-таймфрейм 1D + intraday)">
              1D{' '}
              <span
                style={{
                  color:
                    result.htf.trend === 'up' ? UP : result.htf.trend === 'down' ? DOWN : POC,
                }}
              >
                {result.htf.trend === 'up' ? '↑' : result.htf.trend === 'down' ? '↓' : '→'}
              </span>
              {result.htf.pocPrice != null && (
                <>
                  {' '}· POC{' '}
                  <span className="text-zinc-300">{fmtPrice(result.htf.pocPrice, derived.dec)}</span>
                </>
              )}
            </span>
          )}
          {result && (
            <span className="text-[11px] text-zinc-500">
              <span style={{ color: UP }}>{derived.nSup}</span>S/
              <span style={{ color: DOWN }}>{derived.nRes}</span>R
            </span>
          )}
        </div>
      )}

      {/* OHLCV tooltip */}
      {hoverData && (
        <div
          ref={tooltipRef}
          className="pointer-events-none absolute left-0 top-0 z-20 w-max rounded-md border border-[#30363d] bg-[#161b22]/95 px-2.5 py-2 text-[11px] leading-[15px] text-zinc-300 shadow-xl"
          style={{ fontVariantNumeric: 'tabular-nums', willChange: 'transform' }}
        >
          <div className="mb-1 text-zinc-400">{fmtFull(hoverData.b.time, derived.intraday)}</div>
          <div className="grid grid-cols-2 gap-x-4">
            <div>
              <span className="text-zinc-500">O </span>
              <span style={{ color: dirCol }}>{fmtPrice(hoverData.b.open, derived.dec)}</span>
            </div>
            <div>
              <span className="text-zinc-500">H </span>
              <span style={{ color: dirCol }}>{fmtPrice(hoverData.b.high, derived.dec)}</span>
            </div>
            <div>
              <span className="text-zinc-500">L </span>
              <span style={{ color: dirCol }}>{fmtPrice(hoverData.b.low, derived.dec)}</span>
            </div>
            <div>
              <span className="text-zinc-500">C </span>
              <span style={{ color: dirCol }}>{fmtPrice(hoverData.b.close, derived.dec)}</span>
            </div>
          </div>
          <div className="mt-1">
            <span className="text-zinc-500">Vol </span>
            <span className="text-zinc-100">{fmtVol(hoverData.b.volume)}</span>
          </div>
          {hoverData.lvl && (
            <div className="mt-1 border-t border-[#30363d] pt-1">
              <span className="font-semibold" style={{ color: hoverData.lvl.supp ? UP : DOWN }}>
                {hoverData.lvl.supp ? 'S' : 'R'}
              </span>{' '}
              <span className="text-zinc-100">{fmtPrice(hoverData.lvl.p, derived.dec)}</span>
              <span className="text-zinc-500">
                {' '}
                · {hoverData.lvl.tier} {Math.round(hoverData.lvl.sc)} · {hoverData.lvl.tests}t/
                {hoverData.lvl.bounces}b
                {hoverData.lvl.sweptB > 0 ? ' · swept' : ''}
                {hoverData.lvl.rnd ? ' · rnd' : ''}
              </span>
            </div>
          )}
          {hoverData.div && (
            <div className="mt-1 border-t border-[#30363d] pt-1 text-[10px] leading-[13px]">
              <span className="font-semibold" style={{ color: GOLD }}>
                Дивиденд {fmtDivAmount(hoverData.div.value)}
              </span>
              <span className="text-zinc-500">
                {' '}· последний день покупки {ruDate(hoverData.div.dateISO, true)} (на следующий день гэп)
                {hoverData.div.paymentDate ? ` · выплата ${ruDate(hoverData.div.paymentDate, true)}` : ''}
              </span>
            </div>
          )}
          {hoverData.earn && (
            <div className="mt-1 border-t border-[#30363d] pt-1 text-[10px] leading-[13px]">
              <span className="font-semibold" style={{ color: VIOLET }}>
                {earnChipText(hoverData.earn)}
              </span>
              <span className="text-zinc-500">
                {' '}· публикация {ruDate(hoverData.earn.dateISO, true)}, Т-Банк
              </span>
            </div>
          )}
          {hoverData.events.length > 0 && (
            <div className="mt-1 space-y-0.5 border-t border-[#30363d] pt-1">
              {hoverData.events.map((ev, i) => (
                <div key={i} className="max-w-[300px] text-[10px] leading-[13px]">
                  <span className="text-zinc-300">{EVENT_LABELS[ev.type] ?? ev.type}</span>
                  <span className="text-zinc-500"> · {ev.detail}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default ChartCanvas;
