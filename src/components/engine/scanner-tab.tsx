'use client'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { EVENT_LABELS, fmtPct, fmtPrice, fmtTime, fmtVol } from '@/lib/format'
import type { ScanRow, ScanBreadth, ScanCorrSummary, ScanPanic, ScanSmt } from '@/lib/types'
import { SECTORS, sectorOf, sectorLabel } from '@/lib/sectors'
import { csvDownload, mskDateTime } from '@/lib/csv'
import { findSymbol } from '@/lib/universes'
import { BookmarkPlus, ChevronRight, Clock, Download, RefreshCw, Star, StarOff, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

/** per-ticker price step: low-price names (HYDR/SGZH/IRAO, step 0.0001) need
 *  4 decimals everywhere, not only on the chart (audit 2-c/H5) */
function stepOf(symbolId: string): number {
  return findSymbol(symbolId)?.priceStep ?? 0.01
}

interface Props {
  rows: ScanRow[]
  /** Ширина рынка вселенной (последний скан): % бумаг выше SMA20/SMA50.
   *  null — скан ещё не считал breadth или бумаг с историей нет. */
  breadth?: ScanBreadth | null
  loading: boolean
  onRefresh: (opts?: { silent?: boolean; force?: boolean }) => void
  watchlist: string[]
  onToggleWatch: (symbolId: string, inWatch: boolean) => void
  onPickSymbol?: (symbolId: string) => void
  /** true once at least one scan completed — distinguishes "not scanned yet"
   *  from "scanned but every ticker was skipped (no real data)" */
  scanned?: boolean
  /** per-ticker skip reasons of the last scan (no real bars / synthetic refused / provider errors) */
  skipped?: { noData: number; synthetic: number; failed?: number } | null
  /** Партия Q1: сечение концентрации вселенной — средняя парная корреляция
   *  дневных доходностей + счётчик «пар ≥0.7». null — бумаг с полным окном мало. */
  corr?: ScanCorrSummary | null
  /** Партия V1: широта паники — доля бумаг в VixFix-шипе. null — нет бумаг с
   *  оцениваемым перцентилем WVF (короткие истории). */
  panic?: ScanPanic | null
  /** Партия V2: рыночный SMT — IMOEX vs широта. null — индекс недоступен
   *  (честный прочерк: полоса ширины живёт без него). */
  smt?: ScanSmt | null
}

type SortBy = 'ticker' | 'movers' | 'turnover' | 'volatility' | 'levels' | 'probwin' | 'rs' | 'er' | 'corr' | 'compo' | 'beta'
type Dir = 'all' | 'gain' | 'loss'
type Mtf = 'all' | 'bull' | 'bear'
type Sector = string // 'all' или id из SECTORS (валидация в loadScannerFilters)

/** опции секторного фильтра — статическая классификация 41-вселенной (sectors.ts) */
const SECTOR_OPTS: { id: Sector; label: string }[] = [
  { id: 'all', label: 'Сектор: все' },
  ...SECTORS.map((s) => ({ id: s.id, label: s.label })),
]

const SORT_OPTS: { id: SortBy; label: string }[] = [
  { id: 'ticker', label: 'Тикер' },
  { id: 'movers', label: 'Движения' },
  { id: 'turnover', label: 'Оборот ₽' },
  { id: 'volatility', label: 'ATR%' },
  { id: 'levels', label: 'Близость S/R' },
  { id: 'probwin', label: 'P(win) ML' },
  // партия M2: кросс-секционное ранжирование против медианы вселенной
  { id: 'rs', label: 'Относительная сила' },
  // партия M1: «прямолинейность» хода (шум/тренд) по Кауфману
  { id: 'er', label: 'Эффективность' },
  // партия Q1: средняя корреляция с вселенной (высокие — концентрация риска)
  { id: 'corr', label: 'Корреляция' },
  // партия Q2: композитный ранг — средний перцентиль RS/ЭР/12м/52н
  { id: 'compo', label: 'Композит' },
  // партия X2: бета против IMOEX (систематический риск: β>1 усиливает рынок, β<1 сглаживает)
  { id: 'beta', label: 'Бета' },
]

const VALUE_OPTS: { id: number; label: string }[] = [
  { id: 0, label: 'оборот: любой' },
  { id: 100_000_000, label: '≥100 млн ₽' },
  { id: 500_000_000, label: '≥500 млн ₽' },
  { id: 1_000_000_000, label: '≥1 млрд ₽' },
]

const ATR_OPTS: { id: number; label: string }[] = [
  { id: 0, label: 'ATR: любой' },
  { id: 0.5, label: '≥0.5%' },
  { id: 1, label: '≥1%' },
  { id: 2, label: '≥2%' },
]

/** day-change magnitude filter (|chgPct| ≥ N%): the direction is already
 *  handled by the gain/loss toggle — this one screens for «движение есть»
 *  regardless of side, e.g. momentum search in a flat board */
const CHG_OPTS: { id: number; label: string }[] = [
  { id: 0, label: 'движение: любое' },
  { id: 1, label: 'движ. ≥1%' },
  { id: 2, label: 'движ. ≥2%' },
  { id: 3, label: 'движ. ≥3%' },
  { id: 5, label: 'движ. ≥5%' },
]

/** S/R proximity filter: keep only tickers sitting within N·ATR of an
 *  actionable level — the trader screens for «уровень уже рядом, скоро
 *  реакция» instead of visually scanning every row's S/R cell */
const GAP_OPTS: { id: number; label: string }[] = [
  { id: 0, label: 'уровень: любой' },
  { id: 1, label: '≤1 ATR до S/R' },
  { id: 1.5, label: '≤1.5 ATR до S/R' },
  { id: 2.5, label: '≤2.5 ATR до S/R' },
]

/** persisted scanner filters (localStorage): the trader's screen setup (sort,
 *  thresholds, auto-scan) survives reloads. Read ONCE via a lazy useState
 *  initializer (ScannerTab mounts only when its tab is active — no SSR HTML,
 *  no hydration mismatch) and re-validated against the option lists — a
 *  stale/corrupted blob must not break the selects. */
const SCAN_FILTERS_LS_KEY = '4c-engine:scanner-filters:v1'

interface ScannerFilters {
  sortBy: SortBy
  dir: Dir
  minValue: number
  minAtr: number
  minChg: number
  maxGap: number
  mtf: Mtf
  sector: Sector
  rs: Rs
  minEr: number
  corr: Corr
  beta: BetaF
  auto: boolean
}

function loadScannerFilters(): ScannerFilters | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = localStorage.getItem(SCAN_FILTERS_LS_KEY)
    if (!raw) return null
    const s = JSON.parse(raw) as Partial<ScannerFilters>
    return {
      sortBy: s.sortBy && SORT_OPTS.some((o) => o.id === s.sortBy) ? s.sortBy : 'ticker',
      dir: s.dir && DIR_OPTS.some((o) => o.id === s.dir) ? s.dir : 'all',
      minValue: typeof s.minValue === 'number' && VALUE_OPTS.some((o) => o.id === s.minValue) ? s.minValue : 0,
      minAtr: typeof s.minAtr === 'number' && ATR_OPTS.some((o) => o.id === s.minAtr) ? s.minAtr : 0,
      minChg: typeof s.minChg === 'number' && CHG_OPTS.some((o) => o.id === s.minChg) ? s.minChg : 0,
      maxGap: typeof s.maxGap === 'number' && GAP_OPTS.some((o) => o.id === s.maxGap) ? s.maxGap : 0,
      mtf: s.mtf && MTF_OPTS.some((o) => o.id === s.mtf) ? s.mtf : 'all',
      sector: typeof s.sector === 'string' && SECTOR_OPTS.some((o) => o.id === s.sector) ? s.sector : 'all',
      rs: s.rs && RS_OPTS.some((o) => o.id === s.rs) ? s.rs : 'all',
      minEr: typeof s.minEr === 'number' && ER_OPTS.some((o) => o.id === s.minEr) ? s.minEr : 0,
      corr: s.corr && CORR_OPTS.some((o) => o.id === s.corr) ? s.corr : 'all',
      beta: s.beta && BETA_OPTS.some((o) => o.id === s.beta) ? s.beta : 'all',
      auto: typeof s.auto === 'boolean' ? s.auto : false,
    }
  } catch {
    // corrupted blob or private mode → keep the defaults
    return null
  }
}

const DIR_OPTS: { id: Dir; label: string }[] = [
  { id: 'all', label: 'все' },
  { id: 'gain', label: 'рост' },
  { id: 'loss', label: 'падение' },
]

const MTF_OPTS: { id: Mtf; label: string }[] = [
  { id: 'all', label: 'МТФ: все' },
  { id: 'bull', label: 'фон бычий' },
  { id: 'bear', label: 'фон медвежий' },
]

// партия M2: относительная сила против медианы вселенной (rs20)
type Rs = 'all' | 'strong' | 'weak'
const RS_OPTS: { id: Rs; label: string }[] = [
  { id: 'all', label: 'RS: все' },
  { id: 'strong', label: 'сильнее рынка' },
  { id: 'weak', label: 'слабее рынка' },
]

// партия M1: минимальная эффективность тренда (ER20 по Кауфману) —
// классическая полоса интерпретации: >0.30 трендовость заметна, >0.45 — явный тренд
const ER_OPTS: { id: number; label: string }[] = [
  { id: 0, label: 'Эфф.: любая' },
  { id: 0.3, label: 'Эфф. ≥ 0.30' },
  { id: 0.45, label: 'Эфф. ≥ 0.45' },
]

// партия Q1: фильтр концентрации по средней корреляции с вселенной.
// Порог подобран под РЕАЛЬНОЕ распределение 41-вселенной (ср. парная ≈0.44,
// максимум строки ≈0.6): «высокая» ≥0.55 — верхняя кварили строк, бумага ходит
// вместе с рынком заметно сильнее среднего; «низкая» ≤0.30 — диверсификатор.
// null-строки (мало валидных пар) при активном фильтре скрываются —
// «нет данных» не маскируется.
type Corr = 'all' | 'high' | 'low'
const CORR_HIGH_ROW = 0.55
const CORR_LOW_ROW = 0.3
const CORR_OPTS: { id: Corr; label: string }[] = [
  { id: 'all', label: 'Корр.: все' },
  { id: 'high', label: 'конц. ≥0.55' },
  { id: 'low', label: 'див. ≤0.3' },
]

// партия X2: фильтр беты против IMOEX (окно 60 дневных доходностей, ≥50 общих
// дней с индексом). β≥1.2 — бумага усиливает ходы индекса заметно сильнее
// среднего (агрессивная часть портфеля), β≤0.8 — сглаживает (защитная).
// null-строки (нет полного окна/индекс недоступен) при активном фильтре
// скрываются — «нет данных» не маскируется.
type BetaF = 'all' | 'high' | 'low'
const BETA_HIGH_ROW = 1.2
const BETA_LOW_ROW = 0.8
const BETA_OPTS: { id: BetaF; label: string }[] = [
  { id: 'all', label: 'Бета: все' },
  { id: 'high', label: 'агрессив ≥1.2' },
  { id: 'low', label: 'защит ≤0.8' },
]

// партия P4: ИМЕНОВАННЫЕ пресеты фильтров сканера — готовые экраны под задачи
// («ликвидные в тренде», «спекулятивные движения», «рядом с уровнями»…).
// Хранение в localStorage рядом с текущими фильтрами (J3); валидация набора
// фильтров — по ТЕМ ЖЕ спискам опций, что и у живых селектов: протухший
// пресет (например, после удаления сектора) не ломает строку фильтров.
const PRESETS_LS_KEY = '4c-engine:scanner-presets:v1'
const PRESET_MAX = 12

interface ScannerPreset {
  name: string
  f: ScannerFilters
}

function sanitizeFilters(f: Partial<ScannerFilters> | undefined): ScannerFilters | null {
  if (!f) return null
  return {
    sortBy: f.sortBy && SORT_OPTS.some((o) => o.id === f.sortBy) ? f.sortBy : 'ticker',
    dir: f.dir && DIR_OPTS.some((o) => o.id === f.dir) ? f.dir : 'all',
    minValue: typeof f.minValue === 'number' && VALUE_OPTS.some((o) => o.id === f.minValue) ? f.minValue : 0,
    minAtr: typeof f.minAtr === 'number' && ATR_OPTS.some((o) => o.id === f.minAtr) ? f.minAtr : 0,
    minChg: typeof f.minChg === 'number' && CHG_OPTS.some((o) => o.id === f.minChg) ? f.minChg : 0,
    maxGap: typeof f.maxGap === 'number' && GAP_OPTS.some((o) => o.id === f.maxGap) ? f.maxGap : 0,
    mtf: f.mtf && MTF_OPTS.some((o) => o.id === f.mtf) ? f.mtf : 'all',
    sector: typeof f.sector === 'string' && SECTOR_OPTS.some((o) => o.id === f.sector) ? f.sector : 'all',
    rs: f.rs && RS_OPTS.some((o) => o.id === f.rs) ? f.rs : 'all',
    minEr: typeof f.minEr === 'number' && ER_OPTS.some((o) => o.id === f.minEr) ? f.minEr : 0,
    corr: f.corr && CORR_OPTS.some((o) => o.id === f.corr) ? f.corr : 'all',
    beta: f.beta && BETA_OPTS.some((o) => o.id === f.beta) ? f.beta : 'all',
    auto: typeof f.auto === 'boolean' ? f.auto : false,
  }
}

function loadPresets(): ScannerPreset[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = localStorage.getItem(PRESETS_LS_KEY)
    if (!raw) return []
    const arr = JSON.parse(raw) as unknown
    if (!Array.isArray(arr)) return []
    const out: ScannerPreset[] = []
    for (const p of arr) {
      const o = p as Partial<ScannerPreset>
      if (typeof o?.name !== 'string') continue
      const name = o.name.trim().slice(0, 40)
      if (!name) continue
      const f = sanitizeFilters(o.f as Partial<ScannerFilters> | undefined)
      if (!f) continue
      out.push({ name, f })
      if (out.length >= PRESET_MAX) break
    }
    return out
  } catch {
    return []
  }
}

function persistPresets(list: ScannerPreset[]): void {
  try {
    localStorage.setItem(PRESETS_LS_KEY, JSON.stringify(list))
  } catch {
    // quota/private mode — пресеты живут только в этой сессии
  }
}

/** min distance to the nearest actionable S/R level, in ATR (Infinity when no levels) */
function nearestLevelGap(row: ScanRow): number {
  const gaps: number[] = []
  if (row.nearestSup) gaps.push(row.nearestSup.distAtr)
  if (row.nearestRes) gaps.push(row.nearestRes.distAtr)
  return gaps.length > 0 ? Math.min(...gaps) : Number.POSITIVE_INFINITY
}

/** sort key for «Близость S/R»: rows without levels carry an infinite gap —
 *  Infinity - Infinity = NaN would make the comparator unstable, so map the
 *  infinite gap to a finite sentinel (rows without levels sort last) */
function levelGapKey(row: ScanRow): number {
  const gap = nearestLevelGap(row)
  return Number.isFinite(gap) ? gap : Number.MAX_VALUE
}

/** sort key for «P(win) ML»: rows the model has not scored (null) sort last —
 *  a missing probability must not masquerade as 0% nor block the sorting */
function probWinKey(row: ScanRow): number {
  return row.probWin != null && Number.isFinite(row.probWin) ? row.probWin : -1
}

/** sort keys партии M: строки без дневной истории (null) — в конец,
 *  честный прочерк не маскируется под нулевую силу/эффективность */
function rsKey(row: ScanRow): number {
  return row.rs20 != null && Number.isFinite(row.rs20) ? row.rs20 : Number.NEGATIVE_INFINITY
}

function erKey(row: ScanRow): number {
  return row.er20 != null && Number.isFinite(row.er20) ? row.er20 : -1
}

/** партия Q1: средняя корреляция с вселенной — строки без оценки (мало валидных
 *  пар) в конец, честный прочерк не маскируется под нулевую корреляцию */
function corrKey(row: ScanRow): number {
  return row.corr?.avg != null && Number.isFinite(row.corr.avg) ? row.corr.avg : -1
}

/** партия Q2: композитный ранг — строки без оценки (метрик < 2) в конец */
function compoKey(row: ScanRow): number {
  return row.compo != null && Number.isFinite(row.compo) ? row.compo : -1
}

/** партия X2: бета против IMOEX — строки без оценки (нет полного окна/индекс
 *  недоступен) в конец, честный прочерк не маскируется под безрисковую β=0 */
function betaKey(row: ScanRow): number {
  return row.beta?.beta != null && Number.isFinite(row.beta.beta) ? row.beta.beta : -1
}

/** P(win) badge color buckets: ≥55% bullish teal, ≤45% bearish red, middle —
 *  neutral zinc. Same thresholds as the ML tab's verdict chip so both views
 *  read the same language (consilium: единая шкала вероятности). */
function probWinBadgeClass(p: number): string {
  return p >= 0.55
    ? 'border-teal-600/40 text-teal-300'
    : p <= 0.45
      ? 'border-red-500/30 text-red-300'
      : 'border-zinc-700 text-zinc-300'
}

function SupResCell({ row, step }: { row: ScanRow; step: number }) {
  return (
    <div className="flex flex-col text-[10px] leading-tight">
      <span className="text-teal-400">
        S {row.nearestSup ? `${fmtPrice(row.nearestSup.p, step)} · ${row.nearestSup.sc.toFixed(0)} · ${row.nearestSup.distAtr.toFixed(1)}atr` : '—'}
      </span>
      <span className="text-red-400">
        R {row.nearestRes ? `${fmtPrice(row.nearestRes.p, step)} · ${row.nearestRes.sc.toFixed(0)} · ${row.nearestRes.distAtr.toFixed(1)}atr` : '—'}
      </span>
    </div>
  )
}

function FilterSelect({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: number
  options: { id: number; label: string }[]
  onChange: (id: number) => void
  ariaLabel: string
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(Number(e.target.value))}
      aria-label={ariaLabel}
      className="h-6 rounded border border-zinc-700 bg-zinc-900 px-1 text-[10px] text-zinc-300 outline-none focus:border-zinc-500"
    >
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}
        </option>
      ))}
    </select>
  )
}

function StrSelect<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: {
  value: T
  options: { id: T; label: string }[]
  onChange: (id: T) => void
  ariaLabel: string
}) {
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value as T)}
      aria-label={ariaLabel}
      className="h-6 rounded border border-zinc-700 bg-zinc-900 px-1 text-[10px] text-zinc-300 outline-none focus:border-zinc-500"
    >
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.label}
        </option>
      ))}
    </select>
  )
}

/** Полоса ширины рынка: % бумаг выше SMA20/SMA50. Тон по классической
 *  интерпретации breadth: ≥55% — широкое участие (бычий фон), ≤35% — узкое
 *  (слабый рынок), между — нейтрально. Числитель/знаменатель — честные
 *  счётчики с полного окна средней. */
function BreadthBar({ label, pct, above, total }: { label: string; pct: number | null; above: number; total: number }) {
  const tone = pct == null ? 'bg-zinc-600' : pct >= 55 ? 'bg-teal-500' : pct <= 35 ? 'bg-red-500' : 'bg-zinc-400'
  const text = pct == null ? 'text-zinc-500' : pct >= 55 ? 'text-teal-300' : pct <= 35 ? 'text-red-300' : 'text-zinc-300'
  return (
    <div className="flex min-w-[140px] flex-1 items-center gap-1.5">
      <span className={`text-[10px] tabular-nums ${text}`}>{label}</span>
      <div className="h-1.5 flex-1 overflow-hidden rounded bg-zinc-800">
        <div className={`h-full ${tone}`} style={{ width: `${pct ?? 0}%` }} />
      </div>
      <span className={`text-[10px] tabular-nums ${text}`}>{pct != null ? `${Math.round(pct)}%` : '—'}</span>
      <span className="text-[9px] tabular-nums text-zinc-500">
        {above}/{total}
      </span>
    </div>
  )
}

/** Партия P3: CSV-экспорт СТРОК СКАНЕРА (текущие отфильтрованные+отсортированные
 *  строки — то, что видно на экране, включая «~»-оценку оборота честной
 *  колонкой). Значения — сырые числа (без форматирования UI): файл для
 *  Excel/Python, а не копия экрана. */
function exportScannerCsv(rows: ScanRow[]): void {
  const headers = [
    'Тикер', 'Имя', 'Цена', 'Δ%', 'ATR%', 'Оборот ₽', 'Оборот оценка (~)', 'POC',
    'S', 'S счёт', 'S ATR', 'R', 'R счёт', 'R ATR', 'Уровней S', 'Уровней R',
    'ЭР20', 'RS20 п.п.', '12м %', 'Ср. корр.', 'Топ-сосед', 'Корр. соседа', 'Композит', 'Бета', 'Корр. с IMOEX', 'UI%', 'Худш. день %', 'Martin', 'Оборот/ход ₽', 'P(win)', 'МТФ фон', 'МТФ POC выше', 'Сектор',
    'Событие', 'Время события МСК', 'Детали события',
  ]
  const data = rows.map((r) => [
    r.ticker,
    r.name,
    r.lastClose,
    r.chgPct,
    r.atrPct,
    r.valueRub,
    r.valueRubEst ? 'да' : 'нет',
    r.pocPrice,
    r.nearestSup?.p ?? null,
    r.nearestSup?.sc ?? null,
    r.nearestSup?.distAtr ?? null,
    r.nearestRes?.p ?? null,
    r.nearestRes?.sc ?? null,
    r.nearestRes?.distAtr ?? null,
    r.activeSup,
    r.activeRes,
    r.er20,
    r.rs20,
    r.mom121,
    r.corr?.avg ?? null,
    r.corr?.top?.[0]?.ticker ?? null,
    r.corr?.top?.[0]?.corr ?? null,
    r.compo,
    r.beta?.beta ?? null,
    r.beta?.corrIdx ?? null,
    r.ulcer?.ui ?? null,
    r.ulcer?.maxDD ?? null,
    r.ulcer?.martin ?? null,
    r.liqMove?.rubPerPct ?? null,
    r.probWin != null && Number.isFinite(r.probWin) ? Math.round(r.probWin * 100) : null,
    r.mtf?.iv ?? null,
    r.mtf ? (r.mtf.above ? 'да' : 'нет') : null,
    sectorLabel(sectorOf(r.ticker) ?? '') ?? '',
    r.lastEvent?.type ?? null,
    r.lastEvent ? mskDateTime(r.lastEvent.time) : null,
    r.lastEvent?.detail ?? null,
  ])
  csvDownload(`4c-scan-${new Date().toISOString().slice(0, 10)}.csv`, headers, data)
}

export function ScannerTab({ rows, breadth, loading, onRefresh, watchlist, onToggleWatch, onPickSymbol, scanned = false, skipped = null, corr = null, panic = null, smt = null }: Props) {
  const [savedFilters] = useState(loadScannerFilters)
  const [sortBy, setSortBy] = useState<SortBy>(savedFilters?.sortBy ?? 'ticker')
  const [dir, setDir] = useState<Dir>(savedFilters?.dir ?? 'all')
  const [minValue, setMinValue] = useState(savedFilters?.minValue ?? 0)
  const [minAtr, setMinAtr] = useState(savedFilters?.minAtr ?? 0)
  // min |chgPct| of the day move (0 = no filter) — magnitude only, the side
  // is selected by the gain/loss toggle next to it
  const [minChg, setMinChg] = useState(savedFilters?.minChg ?? 0)
  // max ATR distance to the nearest actionable S/R level (0 = no filter)
  const [maxGap, setMaxGap] = useState(savedFilters?.maxGap ?? 0)
  // multi-TF backdrop filter: keep rows whose senior-TF bias agrees with the
  // trade direction the user is looking for (bull/bear backdrop)
  const [mtf, setMtf] = useState<Mtf>(savedFilters?.mtf ?? 'all')
  // секторный фильтр (партия L): группировка рынка по основному бизнесу эмитента
  // — ротация внутри сектора вместо визуального поиска по 41 строке
  const [sector, setSector] = useState<Sector>(savedFilters?.sector ?? 'all')
  // партия M2: относительная сила — сильнее/слабее медианы вселенной за 20 дней
  const [rs, setRs] = useState<Rs>(savedFilters?.rs ?? 'all')
  // партия M1: минимальная эффективность тренда (ER20 по Кауфману, 0 = без фильтра)
  const [minEr, setMinEr] = useState(savedFilters?.minEr ?? 0)
  // партия Q1: фильтр концентрации (высокая ≥0.6 / низкая ≤0.3 средней корреляции)
  const [corrF, setCorrF] = useState<Corr>(savedFilters?.corr ?? 'all')
  // партия X2: фильтр беты против IMOEX (агрессив ≥1.2 / защит ≤0.8)
  const [betaF, setBetaF] = useState<BetaF>(savedFilters?.beta ?? 'all')
  // auto-refresh: while the tab is open, re-scan every 60s during the trading
  // session (skips hidden tabs and never stacks a second scan on top of one)
  const [auto, setAuto] = useState(savedFilters?.auto ?? false)
  // партия P4: именованные пресеты фильтров (localStorage). Активный пресет —
  // ПРОИЗВОДНОЕ значение: снимок фильтров в момент применения сравнивается с
  // текущими; ручное изменение любого фильтра мгновенно (без эффекта и
  // setState-in-effect) показывает «Пресет: нет» — показывать имя поверх
  // изменившихся фильтров было бы враньём
  const [presets, setPresets] = useState<ScannerPreset[]>(loadPresets)
  const [activePresetSnap, setActivePresetSnap] = useState<ScannerPreset | null>(null)
  const [presetOpen, setPresetOpen] = useState(false)
  const [presetName, setPresetName] = useState('')
  // save on every change; the mount-run rewrites the hydrated blob verbatim —
  // idempotent, no default-overwrite hazard
  useEffect(() => {
    try {
      localStorage.setItem(
        SCAN_FILTERS_LS_KEY,
        JSON.stringify({ sortBy, dir, minValue, minAtr, minChg, maxGap, mtf, sector, rs, minEr, corr: corrF, beta: betaF, auto }),
      )
    } catch {
      // quota/private mode — filters just don't persist
    }
  }, [sortBy, dir, minValue, minAtr, minChg, maxGap, mtf, sector, rs, minEr, corrF, betaF, auto])
  useEffect(() => {
    if (!auto) return
    const t = setInterval(() => {
      // auto-initiated scan: no error toast (no toast spam while the server is down)
      if (document.visibilityState === 'visible' && !loading) onRefresh({ silent: true })
    }, 60_000)
    return () => clearInterval(t)
  }, [auto, loading, onRefresh])

  const view = useMemo(() => {
    let out = rows.filter((r) => {
      if (dir === 'gain' && r.chgPct < 0) return false
      if (dir === 'loss' && r.chgPct >= 0) return false
      if (minValue > 0 && (r.valueRub == null || r.valueRub < minValue)) return false
      if (minAtr > 0 && r.atrPct < minAtr) return false
      if (minChg > 0 && Math.abs(r.chgPct) < minChg) return false
      // proximity to levels: rows without levels (infinite gap) must NOT
      // masquerade as «рядом» — same honesty rule as the МТФ filter below
      if (maxGap > 0 && levelGapKey(r) > maxGap) return false
      // МТФ: rows without senior data are hidden under a bias filter —
      // "no senior data" must not masquerade as agreement
      if (mtf === 'bull' && !(r.mtf && r.mtf.above)) return false
      if (mtf === 'bear' && !(r.mtf && !r.mtf.above)) return false
      // сектор: строка без классификации скрывается только при явном выборе
      // конкретного сектора — при «все» неизвестные тикеры не выпадают
      if (sector !== 'all' && sectorOf(r.ticker) !== sector) return false
      // партия M2 RS: строка без дневной истории (rs20 null) скрывается при
      // активном фильтре — «нет данных» не маскируется под «сильнее/слабее»
      if (rs === 'strong' && !(r.rs20 != null && r.rs20 > 0)) return false
      if (rs === 'weak' && !(r.rs20 != null && r.rs20 < 0)) return false
      // партия M1 ER: неполная история (null) скрывается при активном пороге
      if (minEr > 0 && !(r.er20 != null && r.er20 >= minEr)) return false
      // партия Q1: концентрация — null-строки (мало валидных пар) при активном
      // фильтре скрываются, «нет данных» не маскируется под концентрацию/диверсификатор
      if (corrF === 'high' && !(r.corr?.avg != null && r.corr.avg >= CORR_HIGH_ROW)) return false
      if (corrF === 'low' && !(r.corr?.avg != null && r.corr.avg <= CORR_LOW_ROW)) return false
      // партия X2: бета (null-строки скрываются при активном фильтре)
      if (betaF === 'high' && !(r.beta?.beta != null && r.beta.beta >= BETA_HIGH_ROW)) return false
      if (betaF === 'low' && !(r.beta?.beta != null && r.beta.beta <= BETA_LOW_ROW)) return false
      return true
    })
    out = [...out].sort((a, b) => {
      switch (sortBy) {
        case 'movers':
          return Math.abs(b.chgPct) - Math.abs(a.chgPct)
        case 'turnover':
          return (b.valueRub ?? -1) - (a.valueRub ?? -1)
        case 'volatility':
          return b.atrPct - a.atrPct
        case 'levels':
          return levelGapKey(a) - levelGapKey(b)
        case 'probwin':
          return probWinKey(b) - probWinKey(a)
        case 'rs':
          return rsKey(b) - rsKey(a)
        case 'er':
          return erKey(b) - erKey(a)
        case 'corr':
          return corrKey(b) - corrKey(a)
        case 'compo':
          return compoKey(b) - compoKey(a)
        case 'beta':
          return betaKey(b) - betaKey(a)
        default:
          return a.ticker.localeCompare(b.ticker)
      }
    })
    return out
  }, [rows, sortBy, dir, minValue, minAtr, minChg, mtf, maxGap, sector, rs, minEr, corrF, betaF])

  const filtered = view.length !== rows.length

  // партия P4: активный пресет = имя снимка, чьи фильтры ПОЛНОСТЬЮ совпадают
  // с текущими (производное значение — см. комментарий у activePresetSnap)
  const currentFilters = useMemo(
    () => ({ sortBy, dir, minValue, minAtr, minChg, maxGap, mtf, sector, rs, minEr, corr: corrF, beta: betaF, auto }),
    [sortBy, dir, minValue, minAtr, minChg, maxGap, mtf, sector, rs, minEr, corrF, betaF, auto],
  )
  const filtersEq = (a: ScannerFilters, b: ScannerFilters): boolean =>
    a.sortBy === b.sortBy &&
    a.dir === b.dir &&
    a.minValue === b.minValue &&
    a.minAtr === b.minAtr &&
    a.minChg === b.minChg &&
    a.maxGap === b.maxGap &&
    a.mtf === b.mtf &&
    a.sector === b.sector &&
    a.rs === b.rs &&
    a.minEr === b.minEr &&
    a.corr === b.corr &&
    a.beta === b.beta &&
    a.auto === b.auto
  const activePreset = activePresetSnap !== null && filtersEq(activePresetSnap.f, currentFilters) ? activePresetSnap.name : null

  // партия P4: применение/сохранение/удаление именованных пресетов
  const applyPreset = (p: ScannerPreset): void => {
    setSortBy(p.f.sortBy)
    setDir(p.f.dir)
    setMinValue(p.f.minValue)
    setMinAtr(p.f.minAtr)
    setMinChg(p.f.minChg)
    setMaxGap(p.f.maxGap)
    setMtf(p.f.mtf)
    setSector(p.f.sector)
    setRs(p.f.rs)
    setMinEr(p.f.minEr)
    setCorrF(p.f.corr)
    setBetaF(p.f.beta)
    setAuto(p.f.auto)
    setActivePresetSnap(p)
  }
  const savePreset = (): void => {
    const name = presetName.trim().slice(0, 40)
    if (!name) return
    // автоскан сознательно не входит в пресет: фоновые таймеры —
    // не то, чего ждут от «экрана» фильтров (auto сохраняется отдельно в J3)
    const rec: ScannerPreset = {
      name,
      f: { sortBy, dir, minValue, minAtr, minChg, maxGap, mtf, sector, rs, minEr, corr: corrF, beta: betaF, auto: false },
    }
    const next = [...presets]
    const idx = next.findIndex((p) => p.name === name)
    if (idx >= 0) next[idx] = rec // перезапись по имени — явное обновление экрана
    else {
      if (next.length >= PRESET_MAX) next.shift() // старейший вытесняется (честно сказано в подсказке)
      next.push(rec)
    }
    setPresets(next)
    persistPresets(next)
    setPresetName('')
    setActivePresetSnap(rec)
  }
  const deletePreset = (name: string): void => {
    const next = presets.filter((p) => p.name !== name)
    setPresets(next)
    persistPresets(next)
    if (activePresetSnap?.name === name) setActivePresetSnap(null)
  }

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex items-center justify-between gap-2 pb-2">
        <span className="text-[11px] text-zinc-400">
          Сканер движка по watchlist (последние 1000 баров, текущие настройки)
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            onClick={() => setAuto(!auto)}
            aria-pressed={auto}
            title={auto ? 'Автоскан включён: обновление раз в 60 с' : 'Автоскан выключен: включить обновление раз в 60 с'}
            className={`h-7 px-2 ${
              auto
                ? 'border-teal-600/50 bg-teal-600/10 text-teal-300 hover:bg-teal-600/20'
                : 'border-zinc-700 text-zinc-400 hover:bg-zinc-800'
            }`}
          >
            <Clock className="w-3.5 h-3.5 mr-1" aria-hidden />
            Авто 60с
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={() => exportScannerCsv(view)}
            disabled={view.length === 0}
            title={
              'Экспорт текущих строк сканера (с применёнными фильтрами и сортировкой) в CSV. Разделитель «;», десятичная точка, кодировка UTF-8 — Excel русской локали открывает двойным кликом. Оборот помечен отдельной колонкой «оценка»: это средний дневной оборот по свечам, не биржевой VALTODAY'
            }
            className="h-7 border-zinc-700 text-zinc-300 hover:bg-zinc-800"
          >
            <Download className="w-3.5 h-3.5 mr-1" aria-hidden /> CSV
          </Button>
          <Button size="sm" variant="outline" onClick={() => onRefresh({ force: true })} disabled={loading} className="h-7 border-zinc-700 text-zinc-300 hover:bg-zinc-800">
            <RefreshCw className={`w-3.5 h-3.5 mr-1 ${loading ? 'animate-spin' : ''}`} /> Scan
          </Button>
        </div>
      </div>

      {/* ширина рынка вселенной (партия L): режим рынка одной строкой —
          широкое участие подтверждает тренд, сужение предупреждает */}
      {breadth && (breadth.pct20 != null || breadth.pct50 != null) && (
        <div
          className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5"
          role="group"
          aria-label="Ширина рынка вселенной"
          title={
            'Ширина рынка: доля бумаг вселенной, торгующихся выше своей SMA20/SMA50 ' +
            '(дневные подтверждённые закрытия, ПОЛНОЕ окно средней — бумага с короткой историей не учитывается). ' +
            '≥55% — широкое участие, тренд рынка подтверждается; ≤35% — узкое участие, с покупками осторожно; ' +
            'между — нейтральный режим.'
          }
        >
          <span className="text-[10px] text-zinc-400">Ширина рынка</span>
          <BreadthBar label="SMA20" pct={breadth.pct20} above={breadth.above20} total={breadth.evaluated20} />
          <BreadthBar label="SMA50" pct={breadth.pct50} above={breadth.above50} total={breadth.evaluated50} />
          {breadth.ema10Pct != null && (
            <span
              className="text-[10px] tabular-nums text-zinc-400"
              title={`10-дневная EMA дневной доли бумаг выше SMA50 (партия O1): ${breadth.ema10Pct.toFixed(1)}%. История breadth — ${breadth.historyDays ?? '—'} дн.`}
            >
              EMA10 {Math.round(breadth.ema10Pct)}%
            </span>
          )}
          {breadth.thrust?.active && (
            <Badge
              variant="outline"
              className="text-[9px] px-1 py-0 border-teal-600/50 text-teal-300 bg-teal-500/10"
              title={`Zweig Breadth Thrust: 10-дневная EMA доли бумаг выше SMA50 поднялась с ниже 40% до ≥61.5% за ≤10 торговых дней (последний минимум ниже 40% был ${breadth.thrust.barsAgo ?? '—'} бар(ов) назад). Классический «выстрел» ширины после паники — исторически сильный рыночный фон (Zweig 1986; сигнал редкий)`}
            >
              Thrust
            </Badge>
          )}
          {/* партия V2: рыночный SMT — дивергенция IMOEX-vs-широта */}
          {smt?.state === 'narrow' && (
            <Badge
              variant="outline"
              className="text-[9px] px-1 py-0 border-red-600/50 text-red-300 bg-red-500/10"
              title={
                'Рыночный SMT (партия V2): индекс МосБиржи сделал новый 20-дневный максимум закрытий, а доля бумаг выше SMA50 — НЕТ. ' +
                `Индекс от максимума окна: ${(smt.idxFromHigh ?? 0).toFixed(1)}%, широта: ${(smt.brFromHigh ?? 0).toFixed(1)}%. ` +
                'Классическое «узкое ралли»: рост держат несколько бумаг, участие широты падает — слабый фундамент роста (осторожно с покупками по индексу). ' +
                'Сравнение по ЗАВЕРШЁННЫМ дням, источник индекса — Финам.'
              }
            >
              Узкий рынок
            </Badge>
          )}
          {smt?.state === 'broad' && (
            <Badge
              variant="outline"
              className="text-[9px] px-1 py-0 border-teal-600/50 text-teal-300 bg-teal-500/10"
              title={
                'Рыночный SMT (партия V2): доля бумаг выше SMA50 сделала новый 20-дневный максимум, а индекс — НЕТ. ' +
                `Широта от максимума окна: ${(smt.brFromHigh ?? 0).toFixed(1)}%, индекс: ${(smt.idxFromHigh ?? 0).toFixed(1)}%. ` +
                'Участие опережает индекс — ранний бычий фон. Сравнение по ЗАВЕРШЁННЫМ дням, источник индекса — Финам.'
              }
            >
              Широкое опережение
            </Badge>
          )}
        </div>
      )}

      {/* широта паники вселенной (партия V1): доля бумаг в VixFix-шипе —
          washout-метр уровня рынка; высокое значение = массовая капитуляция,
          историческая зона накопления (как VixFix side=1, но весь рынок) */}
      {panic && panic.pctNow != null && (
        <div
          className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5"
          role="group"
          aria-label="Широта паники вселенной"
          title={
            'Широта паники (партия V1): доля бумаг вселенной, у которых Williams VixFix сейчас в шипе — перцентиль ≥ ' +
            `${panic.thrPctile} в собственном ${panic.windowBars}-барном окне (та же математика, что карточка «Паника продаж» отдельной бумаги). ` +
            `Сейчас в шипе ${panic.spikeNow} из ${panic.evaluated} бумаг. Классический washout-метр (Sentimentrader TCTM: >40% бумаг в перепроданности = высокая паника): ` +
            'высокая доля — массовая капитуляция, исторически зона накопления (покупательский контекст), НЕ сигнал входа; связка с Zweig Thrust: паника готовит почву, thrust подтверждает разворот. ' +
            `Пик последних ${panic.series.length} дней: ${panic.peakPct != null ? Math.round(panic.peakPct) + '%' : '—'}${panic.peakBarsAgo != null ? ` (${panic.peakBarsAgo} дн. назад)` : ''}.`
          }
        >
          <span className="text-[10px] text-zinc-400">Паника рынка</span>
          <div className="h-1.5 min-w-[80px] max-w-[220px] flex-1 overflow-hidden rounded bg-zinc-800">
            <div
              className={`h-full ${panic.pctNow >= 40 ? 'bg-teal-500' : panic.pctNow >= 15 ? 'bg-amber-500' : 'bg-zinc-400'}`}
              style={{ width: `${Math.min(100, panic.pctNow)}%` }}
            />
          </div>
          <span
            className={`text-[10px] tabular-nums ${
              panic.pctNow >= 40 ? 'text-teal-300' : panic.pctNow >= 15 ? 'text-amber-300' : 'text-zinc-300'
            }`}
          >
            в шипе {Math.round(panic.pctNow)}%
          </span>
          <span className="text-[9px] tabular-nums text-zinc-500">
            {panic.spikeNow}/{panic.evaluated}
          </span>
          {panic.peakPct != null && panic.peakPct >= 40 && (
            <Badge
              variant="outline"
              className="text-[9px] px-1 py-0 border-teal-600/50 text-teal-300 bg-teal-500/10"
              title={`Недавняя волна массовой капитуляции: пик ${Math.round(panic.peakPct)}% бумаг в шипе ${panic.peakBarsAgo ?? 0} дн. назад — почва для разворота широты подготовлена`}
            >
              Washout {Math.round(panic.peakPct)}%
            </Badge>
          )}
        </div>
      )}

      {/* концентрация вселенной (партия Q1): насколько бумаги ходят ОДНИМ
          кластером — покупка «пяти разных» бумаг с высокой взаимной
          корреляцией риска не диверсифицирует */}
      {corr && corr.avgPair != null && corr.evaluated >= 5 && (
        <div
          className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-zinc-800 bg-zinc-900/60 px-2.5 py-1.5"
          role="group"
          aria-label="Концентрация вселенной"
          title={
            'Концентрация вселенной: средняя ПАРНАЯ корреляция дневных доходностей по ' +
            `${corr.pairsTotal} валидным парам из ${corr.evaluated} бумаг с полным окном (${corr.windowBars} дневных доходностей; пары по общим торговым дням, минимум 50). ` +
            'Высокая средняя — вселенная ходит одним кластером (систематический риск доминирует), низкая — внутри вселенной есть настоящая диверсификация. ' +
            'Это метрика риска портфеля, не сигнал входа.'
          }
        >
          <span className="text-[10px] text-zinc-400">Концентрация</span>
          <span
            className={`text-[10px] tabular-nums ${corr.avgPair >= 0.5 ? 'text-red-300' : corr.avgPair <= 0.2 ? 'text-teal-300' : 'text-zinc-300'}`}
          >
            ср. парная {corr.avgPair.toFixed(2)}
          </span>
          <span className="text-[10px] tabular-nums text-zinc-400" title="Пар с корреляцией ≥ 0.70 — «ходят вместе»: покупка нескольких бумаг из такого кластера концентрирует риск в одном движении">
            пар ≥0.70: <span className={(corr.pairsHigh ?? 0) > 0 ? 'text-red-300' : 'text-zinc-300'}>{corr.pairsHigh ?? 0}</span>/{corr.pairsTotal}
          </span>
          {/* партия V3: дисперсия 20-дневных ходов — среда разбора против беты */}
          {corr.dispersion && corr.dispersion.p25 != null && corr.dispersion.p75 != null && (
            <span
              className={`text-[10px] tabular-nums ${
                corr.dispersion.p75 - corr.dispersion.p25 >= 10
                  ? 'text-teal-300'
                  : corr.dispersion.p75 - corr.dispersion.p25 <= 4
                    ? 'text-amber-300'
                    : 'text-zinc-300'
              }`}
              title={
                `Разброс 20-дневных ходов (партия V3): квартили r20 вселенной — P25 ${corr.dispersion.p25?.toFixed(1)}%, медиана ${corr.dispersion.median?.toFixed(1)}%, P75 ${corr.dispersion.p75?.toFixed(1)}%. ` +
                'Высокий разброс (IQR ≥ 10 п.п.) — среда кросс-секционных стратегий: бумаги ходят по-разному, у RS/композита есть простор. ' +
                'Низкий (IQR ≤ 4 п.п.) — всё движется одной бетой, относительные сигналы шумят (Solnik; von Reibnitz 2013).'
              }
            >
              разброс r20: P25 {corr.dispersion.p25?.toFixed(1)} · P75 {corr.dispersion.p75?.toFixed(1)}
            </span>
          )}
          <span className="text-[9px] text-zinc-600">окно {corr.windowBars} дн. · бумаг {corr.evaluated}</span>
        </div>
      )}

      {/* sort + filters */}
      {rows.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5 pb-2" role="group" aria-label="Фильтры и сортировка сканера">
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as SortBy)}
            aria-label="Сортировка"
            className="h-6 rounded border border-teal-600/40 bg-zinc-900 px-1 text-[10px] text-teal-300 outline-none focus:border-teal-500"
          >
            {SORT_OPTS.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
          <FilterSelect value={minValue} options={VALUE_OPTS} onChange={setMinValue} ariaLabel="Минимальный оборот" />
          <FilterSelect value={minAtr} options={ATR_OPTS} onChange={setMinAtr} ariaLabel="Минимальная волатильность ATR" />
          <FilterSelect value={minChg} options={CHG_OPTS} onChange={setMinChg} ariaLabel="Минимальное движение за день, %" />
          <FilterSelect value={maxGap} options={GAP_OPTS} onChange={setMaxGap} ariaLabel="Максимальная близость к уровню S/R, в ATR" />
          <StrSelect value={mtf} options={MTF_OPTS} onChange={setMtf} ariaLabel="Фон старшего таймфрейма" />
          <StrSelect value={sector} options={SECTOR_OPTS} onChange={setSector} ariaLabel="Сектор" />
          <StrSelect value={rs} options={RS_OPTS} onChange={setRs} ariaLabel="Относительная сила против вселенной" />
          <FilterSelect value={minEr} options={ER_OPTS} onChange={setMinEr} ariaLabel="Минимальная эффективность тренда ER" />
          {/* партия Q1: фильтр концентрации по средней корреляции */}
          <StrSelect value={corrF} options={CORR_OPTS} onChange={setCorrF} ariaLabel="Концентрация (средняя корреляция с вселенной)" />
          {/* партия X2: бета против IMOEX (агрессив/защит) */}
          <StrSelect value={betaF} options={BETA_OPTS} onChange={setBetaF} ariaLabel="Бета против индекса МосБиржи" />
          {/* партия P4: выбор именованного пресета фильтров */}
          <select
            value={activePreset ?? ''}
            onChange={(e) => {
              const p = presets.find((x) => x.name === e.target.value)
              if (p) applyPreset(p)
            }}
            aria-label="Пресет фильтров"
            className="h-6 rounded border border-zinc-700 bg-zinc-900 px-1 text-[10px] text-zinc-300 outline-none focus:border-zinc-500"
          >
            <option value="">Пресет: нет</option>
            {presets.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name}
              </option>
            ))}
          </select>
          <Popover open={presetOpen} onOpenChange={setPresetOpen}>
            <PopoverTrigger asChild>
              <button
                aria-label="Сохранить пресет фильтров"
                title="Сохранить текущие фильтры сканера как именованный пресет (в браузере): удобные экраны под задачи — «ликвидные в тренде», «рядом с уровнями» и т.п."
                className="h-6 rounded border border-zinc-700 bg-zinc-900 px-1.5 text-[10px] text-zinc-300 hover:text-zinc-100 hover:border-zinc-500 outline-none inline-flex items-center gap-1"
              >
                <BookmarkPlus className="w-3 h-3" aria-hidden />
                Сохранить
              </button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-80 bg-zinc-900 border-zinc-700 p-3 space-y-2">
              <div className="text-[11px] font-medium text-zinc-200">Пресет фильтров сканера</div>
              <div className="flex gap-1.5">
                <Input
                  value={presetName}
                  onChange={(e) => setPresetName(e.target.value)}
                  placeholder="Название пресета"
                  maxLength={40}
                  aria-label="Название пресета"
                  className="h-11 text-sm"
                />
                <Button
                  size="sm"
                  onClick={savePreset}
                  disabled={!presetName.trim()}
                  className="h-11 shrink-0 border border-teal-600/40 bg-teal-600/20 px-3 text-[11px] text-teal-300 hover:bg-teal-600/30"
                >
                  Сохранить
                </Button>
              </div>
              <div className="text-[9px] leading-snug text-zinc-500">
                Сохраняются все фильтры и сортировка (кроме автоскана). До {PRESET_MAX} пресетов — при переполнении вытесняется старейший. Перезапись по тому же имени. Хранятся в браузере (localStorage).
              </div>
              {presets.length > 0 && (
                <div className="space-y-1 max-h-52 overflow-y-auto">
                  {presets.map((p) => (
                    <div key={p.name} className="flex items-center justify-between gap-2 min-h-[44px] rounded border border-zinc-800 bg-zinc-950/40 px-2">
                      <span className="truncate text-[11px] text-zinc-200" title={p.name}>
                        {p.name}
                      </span>
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            applyPreset(p)
                            setPresetOpen(false)
                          }}
                          className="h-8 border-zinc-700 px-2 text-[10px] text-zinc-300 hover:bg-zinc-800"
                        >
                          Применить
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => deletePreset(p.name)}
                          title={`Удалить пресет «${p.name}»`}
                          aria-label={`Удалить пресет ${p.name}`}
                          className="h-8 border-zinc-700 px-1.5 text-red-400 hover:bg-red-950/40"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden />
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {presets.length === 0 && <div className="text-[10px] text-zinc-600">Пресетов ещё нет — настройте фильтры и введите имя выше.</div>}
            </PopoverContent>
          </Popover>
          <div className="flex overflow-hidden rounded border border-zinc-700" role="group" aria-label="Направление">
            {DIR_OPTS.map((o) => (
              <button
                key={o.id}
                onClick={() => setDir(o.id)}
                className={`px-1.5 h-6 text-[10px] transition-colors ${
                  dir === o.id ? 'bg-zinc-700 text-zinc-100' : 'bg-zinc-900 text-zinc-500 hover:text-zinc-300'
                }`}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <ScrollArea className="flex-1 min-h-0">
        <div className="space-y-2 pb-3">
          {view.map((row) => {
            const inWatch = watchlist.includes(row.symbolId)
            const clickable = onPickSymbol != null
            return (
              <div
                key={row.symbolId}
                className={`rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5 transition-colors ${
                  clickable ? 'hover:border-zinc-600 hover:bg-zinc-900/90' : ''
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <button
                      onClick={() => onToggleWatch(row.symbolId, inWatch)}
                      className="text-zinc-500 hover:text-amber-400 transition-colors"
                      title={inWatch ? 'Убрать из watchlist' : 'Добавить в watchlist'}
                      aria-label={inWatch ? `Убрать ${row.ticker} из watchlist` : `Добавить ${row.ticker} в watchlist`}
                    >
                      {inWatch ? <Star className="w-3.5 h-3.5 fill-amber-400 text-amber-400" /> : <StarOff className="w-3.5 h-3.5" />}
                    </button>
                    {clickable ? (
                      <button
                        onClick={() => onPickSymbol(row.symbolId)}
                        className="text-sm font-semibold text-zinc-100 hover:text-teal-300 transition-colors"
                        title={`Открыть ${row.ticker} на графике`}
                        aria-label={`Открыть ${row.ticker} на графике`}
                      >
                        {row.ticker}
                      </button>
                    ) : (
                      <span className="text-sm font-semibold text-zinc-100">{row.ticker}</span>
                    )}
                    <Badge variant="outline" className="text-[9px] px-1 py-0 border-zinc-700 text-zinc-400">
                      {row.source.includes('synthetic') ? 'sim' : 'real'}
                    </Badge>
                    {row.mtf && (
                      <Badge
                        variant="outline"
                        className={`text-[9px] px-1 py-0 tabular-nums ${
                          row.mtf.above
                            ? 'border-teal-600/40 text-teal-300'
                            : 'border-red-500/30 text-red-300'
                        }`}
                        title={
                          `Мульти-ТФ: цена ${row.mtf.above ? 'выше' : 'ниже'} POC объёма старшего ТФ ${row.mtf.iv}` +
                          (row.mtf.distAtr != null ? ` (${row.mtf.distAtr >= 0 ? '+' : ''}${row.mtf.distAtr.toFixed(1)} ATR)` : '') +
                          ' — торговать младший ТФ лучше в согласии с этим фоном'
                        }
                      >
                        {row.mtf.iv} {row.mtf.above ? '▲' : '▼'}
                        {row.mtf.distAtr != null ? ` ${Math.abs(row.mtf.distAtr).toFixed(1)}a` : ''}
                      </Badge>
                    )}
                    {row.formingMega && (
                      <Badge
                        variant="outline"
                        className={`text-[9px] px-1 py-0 tabular-nums ${
                          row.formingMega.side === 'up'
                            ? 'border-amber-600/50 bg-amber-600/10 text-amber-300'
                            : 'border-amber-600/40 text-amber-400/90'
                        }`}
                        title={
                          `Mega Spike формируется «в моменте» на текущей свече: объём ` +
                          `${row.formingMega.ratio.toFixed(2)}x при пороге ${row.formingMega.thr}x. Предварительный сигнал — ` +
                          'подтвердится закрытием бара, может исчезнуть, если закрытие испортится'
                        }
                      >
                        ⚡ Mega {row.formingMega.side === 'up' ? '↑' : '↓'} {row.formingMega.ratio.toFixed(2)}x
                      </Badge>
                    )}
                    {row.probWin != null && Number.isFinite(row.probWin) && (
                      <Badge
                        variant="outline"
                        className={`text-[9px] px-1 py-0 tabular-nums ${probWinBadgeClass(row.probWin)}`}
                        title={
                          'P(win) — ML-модель стратегии (см. вкладку ML): вероятность УСПЕХА сигнала по тройному барьеру — ' +
                          'тейк +1.5 ATR коснётся раньше стопа −1 ATR в пределах 5 дневных баров после последнего подтверждённого ' +
                          'Mega Spike этого тикера. Метка учитывает путь цены, а не только финальное закрытие; модель обучается на ' +
                          'исходах сигналов всей вселенной (4C-признаки + анатомия профиля + диагностика + поток 10m + ширина рынка + ' +
                          'режим волатильности; бленд с kNN-Лоренцом). Оценки нет — когда по тикеру ещё нет сигнала в окне модели, ' +
                          'модель не набрала статистику или она отказалась («нет аналога» — признаки далеко от обучающего облака)'
                        }
                      >
                        P(win) {Math.round(row.probWin * 100)}%
                      </Badge>
                    )}
                    {/* партия C1: флаг согласия двух моделей P(win) */}
                    {row.probAgree != null && row.probWin != null && (
                      <span
                        className={`text-[9px] tabular-nums ${row.probAgree ? 'text-teal-400' : 'text-amber-400'}`}
                        title={
                          row.probAgree
                            ? 'Согласие моделей: логистика и kNN-Лоренц указывают в одну сторону (обе по одну сторону 50%) — оценка устойчивее'
                            : 'Расхождение моделей: логистика и kNN-Лоренц указывают в разные стороны — вероятность неустойчива, отнеситесь скептичнее'
                        }
                      >
                        {row.probAgree ? '✓ согласие' : '✗ расхождение'}
                      </span>
                    )}
                    {/* партия M1: качество тренда по Кауфману — «прямолинейность» хода */}
                    {row.er20 != null && Number.isFinite(row.er20) && (
                      <Badge
                        variant="outline"
                        className={`text-[9px] px-1 py-0 tabular-nums ${
                          row.er20 >= 0.45
                            ? 'border-teal-600/50 text-teal-300'
                            : row.er20 >= 0.3
                              ? 'border-zinc-600 text-zinc-300'
                              : 'border-zinc-700 text-zinc-500'
                        }`}
                        title={
                          `Эффективность тренда (Kaufman ER, 20 дневных баров): ${row.er20.toFixed(2)} из 1.00 — доля чистого хода в пути цены. ` +
                          (row.er20 >= 0.45 ? 'Явный тренд: движение «прямое», пилы мало. ' : row.er20 >= 0.3 ? 'Трендовость заметна. ' : 'Шум доминирует: ход складывается из пилы, тренд слабый. ') +
                          'Направление эффективного хода и окно — в карточке «Качество тренда» вкладки уровней. Обычно полезна вместе с ATR: тот же уровень волатильности может давать совсем разный шум пути.'
                        }
                      >
                        ЭР {row.er20.toFixed(2)}
                      </Badge>
                    )}
                    {/* партия M2: относительная сила против медианы вселенной */}
                    {row.rs20 != null && Number.isFinite(row.rs20) && (
                      <Badge
                        variant="outline"
                        className={`text-[9px] px-1 py-0 tabular-nums ${
                          row.rs20 > 0.5
                            ? 'border-teal-600/50 text-teal-300'
                            : row.rs20 < -0.5
                              ? 'border-red-500/40 text-red-300'
                              : 'border-zinc-600 text-zinc-400'
                        }`}
                        title={
                          `Относительная сила: 20-дневный ход бумаги ${row.rs20 >= 0 ? '+' : ''}${row.rs20.toFixed(1)} п.п. против МЕДИАНЫ 20-дневных ходов всех оценённых бумаг скана ` +
                          '(медиана устойчивее среднего — один выброс не сдвигает базу). Положительная — бумага крепче рынка вселенной, отрицательная — слабее.'
                        }
                      >
                        RS {row.rs20 >= 0 ? '+' : ''}{row.rs20.toFixed(1)}%
                      </Badge>
                    )}
                    {/* партия M2: моментум 12-1 (последний месяц исключён) */}
                    {row.mom121 != null && Number.isFinite(row.mom121) && (
                      <span
                        className={`text-[9px] tabular-nums ${row.mom121 >= 0 ? 'text-teal-400' : 'text-red-300'}`}
                        title={
                          `Моментум 12-1: ${row.mom121 >= 0 ? '+' : ''}${row.mom121.toFixed(0)}% за 12 месяцев БЕЗ последнего месяца ` +
                          '(ход с 252-го бара назад по 21-й назад). Классический фактор momentum: последний месяц исключают — микроструктурный шум/краткосрочный реверс. ' +
                          'Неполное дневное окно — честный прочерк.'
                        }
                      >
                        12м {row.mom121 >= 0 ? '+' : ''}{row.mom121.toFixed(0)}%
                      </span>
                    )}
                    {/* партия Q1: средняя корреляция с вселенной — риск-метрика концентрации */}
                    {row.corr?.avg != null && Number.isFinite(row.corr.avg) && (
                      <Badge
                        variant="outline"
                        className={`text-[9px] px-1 py-0 tabular-nums ${
                          row.corr.avg >= CORR_HIGH_ROW
                            ? 'border-red-500/40 text-red-300'
                            : row.corr.avg <= CORR_LOW_ROW
                              ? 'border-teal-600/50 text-teal-300'
                              : 'border-zinc-600 text-zinc-400'
                        }`}
                        title={
                          `Корреляция с вселенной (окно 60 дневных доходностей, пары по общим торговым дням): средняя парная ${row.corr.avg.toFixed(2)}. ` +
                          (row.corr.top.length > 0
                            ? `Самые синхронные: ${row.corr.top.map((p) => `${p.ticker} ${p.corr.toFixed(2)}`).join(', ')}. `
                            : '') +
                          (row.corr.avg >= CORR_HIGH_ROW
                            ? 'Высокая — бумага ходит вместе с рынком: покупка её вместе с другими из того же кластера НЕ диверсифицирует риск. '
                            : row.corr.avg <= CORR_LOW_ROW
                              ? 'Низкая — диверсификатор: ходит своего рода, разбавляет кластерный риск. '
                              : 'Средняя связь с рынком. ') +
                          'Метрика риска портфеля, не сигнал входа.'
                        }
                      >
                        corr {row.corr.avg.toFixed(2)}
                      </Badge>
                    )}
                    {/* партия Q2: композитный ранг (средний перцентиль 4 метрик) */}
                    {row.compo != null && Number.isFinite(row.compo) && (
                      <Badge
                        variant="outline"
                        className={`text-[9px] px-1 py-0 tabular-nums ${row.compo >= 70 ? 'border-teal-600/50 text-teal-300' : row.compo < 30 ? 'border-zinc-700 text-zinc-500' : 'border-zinc-600 text-zinc-300'}`}
                        title={
                          'Композитный ранг — средний перцентиль ЧЕТЫРЁХ метрик среди оценённых бумаг скана: ' +
                          `RS20 ${row.rs20 != null ? (row.rs20 >= 0 ? '+' : '') + row.rs20.toFixed(1) + ' п.п.' : '—'}, ` +
                          `ЭР20 ${row.er20 != null ? row.er20.toFixed(2) : '—'}, ` +
                          `12м ${row.mom121 != null ? (row.mom121 >= 0 ? '+' : '') + row.mom121.toFixed(0) + '%' : '—'}, ` +
                          'близость к 52-недельному максимуму (close/HH250). ' +
                          'Формула: среднее доступных перцентилей × 100 (midrank для связок; прочерк — метрик меньше двух). Ранжирует «сильных по совокупности» — НЕ заменяет отдельные метрики и не сигнал входа.'
                        }
                      >
                        Q {Math.round(row.compo)}
                      </Badge>
                    )}
                    {/* партия X2: бета против IMOEX (систематический риск) */}
                    {row.beta?.beta != null && Number.isFinite(row.beta.beta) && (
                      <Badge
                        variant="outline"
                        className={`text-[9px] px-1 py-0 tabular-nums ${row.beta.beta >= BETA_HIGH_ROW ? 'border-amber-500/50 text-amber-300' : row.beta.beta <= BETA_LOW_ROW ? 'border-teal-600/50 text-teal-300' : 'border-zinc-600 text-zinc-300'}`}
                        title={
                          `Бета против индекса МосБиржи: ${row.beta.beta.toFixed(2)} — cov(r_бумаги, r_IMOEX) ÷ var(r_IMOEX) по ${row.beta.n} общим торговым дням (то же окно 60 дневных доходностей, что у корреляций). ` +
                          `Синхронность с индексом corrIdx ${row.beta.corrIdx.toFixed(2)}. ` +
                          (row.beta.beta >= BETA_HIGH_ROW
                            ? 'Агрессивная: усиливает ходы индекса — при рыночной просадке упадёт сильнее; размер позиции разумно соразмерно уменьшить. '
                            : row.beta.beta <= BETA_LOW_ROW
                              ? 'Защитная: сглаживает ходы индекса — разбавляет рыночный риск портфеля. '
                              : 'Ходит примерно с рынком. ') +
                          'Риск-метрика для позиционирования, не сигнал входа.'
                        }
                      >
                        β {row.beta.beta.toFixed(2)}
                      </Badge>
                    )}
                    {/* партия Y2: Ulcer Index — downside риск (глубина × длительность просадок) */}
                    {row.ulcer && (
                      <Badge
                        variant="outline"
                        className={`text-[9px] px-1 py-0 tabular-nums ${row.ulcer.ui > 5 ? 'border-amber-500/50 text-amber-300' : row.ulcer.ui <= 2 ? 'border-teal-600/50 text-teal-300' : 'border-zinc-600 text-zinc-300'}`}
                        title={
                          `Ulcer Index ${row.ulcer.ui.toFixed(2)}% за окно ${row.ulcer.windowBars} дневных баров (Martin 1987): каждый день окна взвешен своей просадкой от максимума закрытий — «ожидаемая просадка» глубины × длительности. ` +
                          `Худший день окна ${row.ulcer.maxDD.toFixed(2)}%; ход окна ${(row.ulcer.totalReturn > 0 ? '+' : '') + row.ulcer.totalReturn.toFixed(2)}%; ` +
                          (row.ulcer.martin !== null
                            ? `Martin ratio ${row.ulcer.martin.toFixed(2)} (ход окна ÷ UI — доходность на единицу просадочного риска). `
                            : 'UI ≈ 0 — цена всё окно делала новые максимумы, Martin прочерк. ') +
                          (row.ulcer.ui > 5
                            ? 'Глубокие/долгие просадки — риск-метрика для позиционирования, не сигнал входа.'
                            : row.ulcer.ui <= 2
                              ? 'Просадки окна неглубокие — ход давался спокойно. '
                              : 'Умеренные просадки окна. ') +
                          'Отличие от ATR%: ATR — размах одного бара, UI — сколько «боли» несёт вся серия под максимумом.'
                        }
                      >
                        UI {row.ulcer.ui.toFixed(1)}%
                      </Badge>
                    )}
                    {/* партия Y3: ликвидность хода — ₽ оборота на 1% дневного хода */}
                    {row.liqMove && (
                      <Badge
                        variant="outline"
                        className="text-[9px] px-1 py-0 tabular-nums border-zinc-600 text-zinc-300"
                        title={
                          `Ликвидность хода (по духу Amihud 2002 ILLIQ, медиана вместо среднего): ${fmtVol(row.liqMove.rubPerPct)} ₽ оборота на 1% дневного хода (медиана последних 20 дневных баров, тихие дни <0.2% исключены — делить шум на шум нельзя; ${row.liqMove.n} «говорящих» дней). ` +
                          'Больше ₽ на 1% — день ходит «толстыми» деньгами (ниже цена проскальзывания для объёма); меньше — ходы делаются тонким рынком. Контекст исполнения, не сигнал.'
                        }
                      >
                        {fmtVol(row.liqMove.rubPerPct)} ₽/1%
                      </Badge>
                    )}
                    <span className="text-[11px] tabular-nums text-zinc-300">{fmtPrice(row.lastClose, stepOf(row.symbolId))}</span>
                    <span className={`text-[11px] tabular-nums ${row.chgPct >= 0 ? 'text-teal-400' : 'text-red-400'}`}>{fmtPct(row.chgPct)}</span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 ml-auto">
                    {row.valueRub != null && (
                      <span
                        className="text-[10px] tabular-nums text-amber-300/90"
                        title={
                          row.valueRubEst
                            ? 'Оборот в рублях — ОЦЕНКА: средний дневной оборот за последние 20 баров 1D (объём свечей × закрытие). Биржевая цифра недоступна — живая котировка её не отдала. Годится для ранжирования ликвидности, не для точного учёта'
                            : 'Оборот за сегодня в рублях (биржевые данные Финам Trade API)'
                        }
                      >
                        ₽ {row.valueRubEst ? '~' : ''}{fmtVol(row.valueRub)}
                      </span>
                    )}
                    <span className="text-[10px] text-zinc-500">ATR {fmtPct(row.atrPct, false)}</span>
                    {clickable && <ChevronRight className="w-3.5 h-3.5 text-zinc-600" aria-hidden />}
                  </div>
                </div>
                {/* flex-wrap: with the forming-Mega badge (or long S/R text) the
                    right-side stats must wrap to their own right-aligned line
                    instead of clipping the POC/уровней block */}
                <div className="flex flex-wrap items-center justify-between gap-2 mt-1.5">
                  <SupResCell row={row} step={stepOf(row.symbolId)} />
                  <div className="text-right text-[10px] text-zinc-500 shrink-0 ml-auto">
                    <div>POC <span className="tabular-nums text-zinc-300">{fmtPrice(row.pocPrice, stepOf(row.symbolId))}</span></div>
                    <div>уровней: <span className="text-teal-400">{row.activeSup}S</span>/<span className="text-red-400">{row.activeRes}R</span></div>
                  </div>
                </div>
                {row.lastEvent && (
                  <div className="mt-1.5 text-[10px] text-zinc-500 truncate" title={row.lastEvent.detail}>
                    <span className="text-zinc-400">{EVENT_LABELS[row.lastEvent.type] ?? row.lastEvent.type}</span> · {fmtTime(row.lastEvent.time)}
                  </div>
                )}
              </div>
            )
          })}
          {view.length === 0 && !loading && rows.length > 0 && (
            <div className="text-[11px] text-zinc-600 py-8 text-center">Под фильтры ничего не подошло</div>
          )}
          {rows.length === 0 && !loading && (scanned && (skipped?.noData ?? 0) + (skipped?.synthetic ?? 0) + (skipped?.failed ?? 0) > 0 ? (
            <div className="py-8 px-5 text-center space-y-2">
              <div className="text-[11px] text-zinc-400 font-medium">Скан выполнен, но строк нет: реальные данные недоступны</div>
              <div className="text-[10px] text-zinc-500 leading-snug">
                Провайдеры биржи (Финам → Т-Банк) не отвечают и кеш пуст. Терминал сознательно не считает уровни
                по синтетическим свечам — торговые сигналы по выдуманным данным опасны. Скан вернёт строки, как
                только появятся реальные котировки TQBR.
              </div>
              {(skipped?.noData ?? 0) + (skipped?.synthetic ?? 0) + (skipped?.failed ?? 0) > 0 && (
                <div className="text-[10px] text-zinc-600 tabular-nums">
                  Пропущено тикеров: нет реальных баров — {skipped?.noData}
                  {(skipped?.synthetic ?? 0) > 0 ? <> · синтетика отключена — {skipped?.synthetic}</> : null}
                  {(skipped?.failed ?? 0) > 0 ? <> · ошибка загрузки — {skipped?.failed}</> : null}
                </div>
              )}
              <div>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => onRefresh()}
                  className="h-7 border-zinc-700 text-zinc-300 hover:bg-zinc-800"
                >
                  <RefreshCw className="w-3.5 h-3.5 mr-1" aria-hidden />
                  Повторить скан
                </Button>
              </div>
            </div>
          ) : (
            <div className="text-[11px] text-zinc-600 py-8 text-center">Нажмите Scan для запуска</div>
          ))}
          {loading && rows.length === 0 && (
            <div className="space-y-2">
              {[0, 1].map((i) => (
                <div key={i} className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5 space-y-2">
                  <div className="flex items-center gap-2">
                    <Skeleton className="h-3.5 w-16" />
                    <Skeleton className="h-3.5 w-14" />
                    <Skeleton className="h-3.5 w-10" />
                  </div>
                  <Skeleton className="h-3 w-full" />
                  <Skeleton className="h-3 w-2/3" />
                </div>
              ))}
            </div>
          )}
          {filtered && (
            <div className="text-[10px] text-zinc-600 pt-1">
              Показано {view.length} из {rows.length} · фильтры активны
            </div>
          )}
        </div>
      </ScrollArea>
    </div>
  )
}
