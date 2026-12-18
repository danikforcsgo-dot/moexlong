'use client'

// ML-вкладка правой панели терминала: прогнозы Vol.SML на 5 баров, точность
// прошлых прогнозов, доверие экспертам, покупатели vs продавцы (CVD-стеки),
// волны (price × CVD) и стратегическая модель.
// Данные: POST /api/ml {symbolId} (relative path). Модель обучается только на
// дневных барах — интервал 1D зашит в API, prop interval оставлен для
// симметрии с другими вкладками и на запрос не влияет.
// Самодостаточна: не читает localStorage и не трогает engine params.

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { fetchJsonSafe } from '@/lib/client-fetch'
import { fmtPrice, fmtTime, timeAgo } from '@/lib/format'
import { findSymbol } from '@/lib/universes'
import { Activity, Brain, RefreshCw, Scale, Target, TrendingUp, Waves } from 'lucide-react'
import { useEffect, useState } from 'react'

export interface MlTabProps {
  symbolId: string
  /** ML-модель обучается только на 1D — интервал на запрос не влияет */
  interval: string
}

// ---- локальные типы ответа /api/ml ----

type MlCall = 'up' | 'down' | null

interface MlForecast {
  horizon: number
  priceUp: number | null
  priceCall: MlCall
  flowUp: number | null
  flowCall: MlCall
  strong: boolean
}

interface MlRecord {
  scored: number
  hits: number
  countHits: number
  brainOnly: number
  countOnly: number
  recent: boolean[]
  pValue: number
  significant: boolean
}

interface MlSplit {
  winner: 'logit' | 'calib' | 'net' | null
  valid: { logit: boolean; calib: boolean; net: boolean }
  losses: { logit: number; calib: number; net: number }
  width: number
  teacher: '10m' | 'clv' | null
  buyShare: number | null
  buyVol: number | null
  sellVol: number | null
  volume: number | null
}

interface MlBrain {
  forecasts: MlForecast[]
  priceRecord: MlRecord
  flowRecord: MlRecord
  priceTrust: number[]
  flowTrust: number[]
  trainedBars: number
}

interface MlWaves {
  kindCounts: number[]
  formingKind: number | null
  recentWaves: { x: number; y: number; kind: number }[]
  currentKind: number | null
}

interface MlStrategySignal {
  symbolId: string
  ticker: string
  barTime: number
  price: number
  prob: number | null
  probLogit: number | null
  probKnn: number | null
  agree: boolean | null
  abstain: boolean // «нет аналога»: признаки далеко от обучающего облака
  resolved: boolean
  outcomeUp: boolean | null
  hit: 'PT' | 'SL' | 'TIME' | null // какой барьер решил исход resolved-строки
  anat: 'D' | 'B' | 'P' | 'DZ' | null // форма профиля в момент сигнала
}

interface MlCalibBucket {
  lo: number
  hi: number
  n: number
  wins: number
  pMean: number
}

interface MlStrategy {
  valid: boolean
  trained: number
  scored: number
  accuracy: number | null
  brier: number | null
  confBand: number | null
  base: number | null
  library: number
  knnOn: boolean
  lowData: boolean
  calibration: MlCalibBucket[]
  signals: MlStrategySignal[]
  deal?: { n: number; medMfe: number | null; medMae: number | null; medBars: number | null } | null
  weekday?: { wd: number; label: string; n: number; wins: number; rate: number }[]
  /** Партия P2: equity-кривая по сигналам (бэктест тройного барьера в R). */
  equity?: {
    n: number
    totalR: number
    winRate: number | null
    pf: number | null
    maxDD: number
    maxWinStreak: number
    maxLossStreak: number
    first: number | null
    last: number | null
    points: { t: number; ticker: string; hit: string; r: number; cum: number }[]
  } | null
  /** Партия Q3: пермутационная важность признаков (ΔBrier, сортировка по убыванию). */
  pfi?: { name: string; dBrier: number; brierPerm: number }[] | null
  /** Партия W3: PSI-дрейф признаков (свежие сигналы vs обучающая библиотека). */
  psi?: { name: string; psi: number; baseN: number; recentN: number }[] | null
  updatedAtMs: number
}

interface MlMri {
  valid: boolean
  m: number | null
  pReal: number | null
  acc: number | null // out-of-sample точность разделения реальное/случайное
  rows: number
  win: number
}

interface MlResponse {
  symbolId: string
  ticker: string
  interval: '1D'
  updatedAtMs: number
  trainedBars: number
  barsAvailable: number
  firstBarTime: number | null
  lastBarTime: number | null
  lastBarClose: number | null
  split: MlSplit
  brain: MlBrain
  waves: MlWaves
  cvdSeries: { t: number; p: number; cvd: number; buy: number; sell: number }[]
  lastFlat: { price: number | null; cvd: number | null } | null
  mri: MlMri
  strategy: MlStrategy | null
  symbolProb: number | null
  symbolAbstain: boolean
}

// ---- константы отображения ----

const WAVE_KINDS = ['бычья конвергенция', 'бычья дивергенция', 'медвежья конвергенция', 'медвежья дивергенция'] as const
const WAVE_SHORT = ['б. конвергенция', 'б. дивергенция', 'м. конвергенция', 'м. дивергенция'] as const
const WAVE_DOT = ['bg-teal-400', 'bg-lime-400', 'bg-rose-400', 'bg-orange-400'] as const
const WAVE_TEXT = ['text-teal-400', 'text-lime-400', 'text-rose-400', 'text-orange-400'] as const
const WAVE_HEX = ['#2dd4bf', '#a3e635', '#fb7185', '#fb923c'] as const

const WINNER_LABELS: Record<string, string> = { logit: 'Логит', calib: 'Калибровка', net: 'Сеть' }

const ANAT_LABELS: Record<string, string> = {
  D: 'D-форма',
  B: 'B-форма',
  P: 'P-форма',
  DZ: 'Двойная зона',
}

const TRUST_ROWS: { label: string; short: string }[] = [
  { label: 'История', short: 'History' },
  { label: 'Последовательность', short: 'CTW' },
  { label: 'Нейросеть', short: 'NN' },
  { label: 'Недавнее', short: 'PTW' },
]

const BUY_HEX = '#14b8a6' // teal-500
const SELL_HEX = '#f43f5e' // rose-500
const CVD_HEX = '#d4d4d8' // zinc-300
const AXIS_HEX = '#3f3f46' // zinc-700

// ---- мелкие хелперы ----

function pctOf(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return `${Math.round(v * 100)}%`
}

function barWidth(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '0%'
  return `${Math.min(100, Math.max(0, Math.round(v * 100)))}%`
}

/** подпись вызова: «Рост NN%» / «Падение NN%» (у падения число = 1 - up) */
function callLabel(up: number | null, call: MlCall, upWord: string, downWord: string): string {
  if (up === null || !Number.isFinite(up)) return '—'
  if (call === 'down') return `${downWord} ${Math.round((1 - up) * 100)}%`
  return `${upWord} ${Math.round(up * 100)}%`
}

function callTone(call: MlCall): string {
  if (call === 'up') return 'text-teal-300'
  if (call === 'down') return 'text-rose-300'
  return 'text-zinc-400'
}

function callBar(call: MlCall): string {
  if (call === 'up') return 'bg-teal-400'
  if (call === 'down') return 'bg-rose-400'
  return 'bg-zinc-500'
}

function kindLabel(kind: number | null): string {
  if (kind === null || kind < 0 || kind >= WAVE_KINDS.length) return '—'
  return WAVE_KINDS[kind]
}

function kindTextClass(kind: number | null): string {
  if (kind === null || kind < 0 || kind >= WAVE_TEXT.length) return 'text-zinc-500'
  return WAVE_TEXT[kind]
}

function kindHex(kind: number): string {
  return kind >= 0 && kind < WAVE_HEX.length ? WAVE_HEX[kind] : '#71717a'
}

function clampUnit(v: number): number {
  return Number.isFinite(v) ? Math.min(1, Math.max(-1, v)) : 0
}

// ---- скелет загрузки (в стиле signals-tab) ----

function MlSkeleton() {
  return (
    <div className="space-y-2.5">
      <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5 space-y-2">
        <Skeleton className="h-3.5 w-44" />
        <div className="grid grid-cols-5 gap-1.5">
          {[0, 1, 2, 3, 4].map((i) => (
            <Skeleton key={i} className="h-14 w-full" />
          ))}
        </div>
      </div>
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5 space-y-2">
          <div className="flex items-center gap-2">
            <Skeleton className="h-3.5 w-36" />
            <Skeleton className="h-3.5 w-12" />
          </div>
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-2/3" />
        </div>
      ))}
    </div>
  )
}

// ---- 2) прогноз на 5 баров ----

function ForecastCard({ brain }: { brain: MlBrain }) {
  const forecasts = brain.forecasts ?? []
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5 space-y-2">
      <div
        className="flex items-center gap-1.5 text-[11px] font-semibold text-zinc-200"
        title="На каждый следующий дневной бар модель даёт вероятность роста закрытия (верхний бар) и направления денежного потока (нижний бар). Жёлтая точка — сильный вызов."
      >
        <TrendingUp className="w-3.5 h-3.5 text-zinc-400" aria-hidden />
        Прогноз на 5 баров
      </div>
      {forecasts.length === 0 ? (
        <div className="text-[10px] text-zinc-500 py-2">Прогнозов пока нет — модель собирает статистику</div>
      ) : (
        <div className="grid grid-cols-5 gap-1.5">
          {forecasts.map((f) => {
            const priceText = callLabel(f.priceUp, f.priceCall, 'Рост', 'Падение')
            const flowText = callLabel(f.flowUp, f.flowCall, 'Покуп', 'Прод')
            return (
              <div
                key={f.horizon}
                className="rounded-md border border-zinc-800/80 bg-zinc-900/40 p-1 space-y-1 min-w-0"
                title={`Горизонт +${f.horizon} бар(а): цена — ${priceText}, поток — ${flowText}`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="text-[10px] font-semibold tabular-nums text-zinc-300">+{f.horizon}</span>
                  {f.strong && (
                    <span
                      className="w-1 h-1 rounded-full bg-amber-400 shrink-0"
                      title="Сильный прогноз: модель уверена в вызове"
                      aria-hidden
                    />
                  )}
                </div>
                <div className="h-1 rounded bg-zinc-800 overflow-hidden">
                  <div className={`h-full ${callBar(f.priceCall)}`} style={{ width: barWidth(f.priceUp) }} />
                </div>
                <div className={`text-[9px] leading-tight whitespace-nowrap ${callTone(f.priceCall)}`}>{priceText}</div>
                <div className="h-0.5 rounded bg-zinc-800 overflow-hidden">
                  <div className={`h-full ${callBar(f.flowCall)}`} style={{ width: barWidth(f.flowUp) }} />
                </div>
                <div className={`text-[9px] leading-tight whitespace-nowrap ${callTone(f.flowCall)}`}>{flowText}</div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

// ---- 3) точность прошлых прогнозов ----

function RecordLine({ label, rec }: { label: string; rec: MlRecord }) {
  const scored = rec.scored
  const hitPct = scored > 0 ? Math.round((rec.hits / scored) * 100) : null
  const coinPct = scored > 0 ? Math.round((rec.countHits / scored) * 100) : null
  return (
    <div
      className="text-[10px] text-zinc-300 min-w-0"
      title={`Верных направленных прогнозов: ${rec.hits} из ${scored}. «Монета» — случайное совпадение 50/50 для сравнения. «Значимо» — биномиальный тест p < 0.05: результат не похож на везение.`}
    >
      <span className="text-zinc-400">{label}:</span>{' '}
      <span className="tabular-nums text-zinc-100">
        {rec.hits} из {scored} ({hitPct !== null ? `${hitPct}%` : '—'})
      </span>{' '}
      <span className="text-zinc-500">· монета:</span>{' '}
      <span className="tabular-nums text-zinc-400">{coinPct !== null ? `${coinPct}%` : '—'}</span>
      {rec.significant && (
        <Badge variant="outline" className="ml-1.5 text-[9px] px-1 py-0 border-amber-500/40 text-amber-300">
          значимо (p&lt;0.05)
        </Badge>
      )}
    </div>
  )
}

function RecordCard({ brain }: { brain: MlBrain }) {
  const recent = (brain.priceRecord.recent ?? []).slice(-10)
  const okCount = recent.filter(Boolean).length
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5 space-y-2">
      <div
        className="flex items-center gap-1.5 text-[11px] font-semibold text-zinc-200"
        title="Проверка на уже завершённых барах: сколько раз модель угадала направление цены и потока против монетки"
      >
        <Target className="w-3.5 h-3.5 text-zinc-400" aria-hidden />
        Точность (прошлые прогнозы)
      </div>
      <div className="flex items-start justify-between gap-2">
        <div className="space-y-1 min-w-0">
          <RecordLine label="Цена" rec={brain.priceRecord} />
          <RecordLine label="Поток" rec={brain.flowRecord} />
        </div>
        {recent.length > 0 && (
          <div
            className="flex items-center gap-1 shrink-0 pt-1"
            title={`Последние 10 прогнозов цены: яркая точка — верно, серая — мимо (${okCount} из ${recent.length})`}
            aria-label={`Последние 10 прогнозов цены: ${okCount} верных из ${recent.length}`}
          >
            {recent.map((ok, i) => (
              <span key={i} className={`w-1.5 h-1.5 rounded-full shrink-0 ${ok ? 'bg-teal-400' : 'bg-zinc-600'}`} aria-hidden />
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

// ---- 4) доверие экспертам ----

function TrustRow({ label, short, value }: { label: string; short: string; value: number | undefined }) {
  const pct = value !== undefined && Number.isFinite(value) ? Math.round(value * 100) : 0
  return (
    <div className="flex items-center gap-1.5 min-w-0">
      <span className="w-[96px] shrink-0 text-[9px] text-zinc-400 truncate" title={`${label} (${short})`}>
        {label}
      </span>
      <div className="flex-1 h-1.5 rounded bg-zinc-800 overflow-hidden min-w-0">
        <div className="h-full bg-teal-500/60" style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
      </div>
      <span className="w-8 shrink-0 text-right text-[9px] tabular-nums text-zinc-400">{pct}%</span>
    </div>
  )
}

function TrustCard({ brain }: { brain: MlBrain }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5 space-y-2">
      <div
        className="flex items-center gap-1.5 text-[11px] font-semibold text-zinc-200"
        title="Итоговый прогноз — взвешенная смесь четырёх экспертов. Полоса показывает вес каждого (сумма = 100%): История (History) — бэктест, Последовательность (CTW) — закономерность, Нейросеть (NN) — обучение, Недавнее (PTW) — свежие результаты"
      >
        <Scale className="w-3.5 h-3.5 text-zinc-400" aria-hidden />
        Доверие экспертам
      </div>
      <div className="space-y-1.5">
        <div className="text-[10px] text-zinc-500" title="Веса экспертов в прогнозе цены">
          Цена:
        </div>
        {TRUST_ROWS.map((row, i) => (
          <TrustRow key={row.label} label={row.label} short={row.short} value={brain.priceTrust?.[i]} />
        ))}
      </div>
      <div className="space-y-1.5">
        <div className="text-[10px] text-zinc-500" title="Веса экспертов в прогнозе потока">
          Поток:
        </div>
        {TRUST_ROWS.map((row, i) => (
          <TrustRow key={row.label} label={row.label} short={row.short} value={brain.flowTrust?.[i]} />
        ))}
      </div>
    </div>
  )
}

// ---- 5) покупатели vs продавцы (CVD-стеки) ----

function FlowCard({
  series,
  buyShare,
  lastBarTime,
  lastBarClose,
  step,
}: {
  series: MlResponse['cvdSeries']
  buyShare: number | null
  lastBarTime: number | null
  lastBarClose: number | null
  step: number
}) {
  const H = 64
  const W = 100
  const MID = 32
  const HALF = 28 // максимум половина-высоты стека (2px сверху/снизу запас)
  const bars = (series ?? []).slice(-90)
  const n = bars.length
  const sideMax = Math.max(
    0,
    ...bars.flatMap((d) => [Number.isFinite(d.buy) ? d.buy : 0, Number.isFinite(d.sell) ? d.sell : 0]),
  )
  const finiteCvd = bars.filter((d) => Number.isFinite(d.cvd))
  const cvdMin = finiteCvd.length > 0 ? Math.min(...finiteCvd.map((d) => d.cvd)) : 0
  const cvdMax = finiteCvd.length > 0 ? Math.max(...finiteCvd.map((d) => d.cvd)) : 0
  const cvdSpan = cvdMax - cvdMin

  const slot = n > 0 ? W / n : W
  const gap = n > 0 ? Math.min(0.6, slot * 0.25) : 0
  const barW = Math.max(0.4, slot - gap)

  const cvdPoints = bars
    .map((d, i) => {
      if (!Number.isFinite(d.cvd)) return null
      const x = i * slot + slot / 2
      const y = cvdSpan > 0 ? 4 + (1 - (d.cvd - cvdMin) / cvdSpan) * (H - 8) : H / 2
      return `${x.toFixed(2)},${y.toFixed(2)}`
    })
    .filter((pt): pt is string => pt !== null)
    .join(' ')

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5 space-y-2">
      <div className="flex items-center gap-1.5 text-[11px] font-semibold text-zinc-200">
        <span className="truncate">Покупатели vs продавцы (последние ~90 дней)</span>
      </div>
      {n === 0 ? (
        <div className="text-[10px] text-zinc-500 py-3 text-center">Нет данных по потоку</div>
      ) : (
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          className="w-full h-16"
          role="img"
          aria-label="Стек покупок (вверх, бирюзовый) и продаж (вниз, розовый) по дневным барам с линией кумулятивной дельты CVD"
        >
          {bars.map((d, i) => {
            const x = i * slot + gap / 2
            const buyH = sideMax > 0 && Number.isFinite(d.buy) ? (d.buy / sideMax) * HALF : 0
            const sellH = sideMax > 0 && Number.isFinite(d.sell) ? (d.sell / sideMax) * HALF : 0
            return (
              <g key={`${i}-${d.t}`}>
                {buyH > 0 && <rect x={x} y={MID - buyH} width={barW} height={buyH} fill={BUY_HEX} fillOpacity={0.7} />}
                {sellH > 0 && <rect x={x} y={MID} width={barW} height={sellH} fill={SELL_HEX} fillOpacity={0.7} />}
              </g>
            )
          })}
          {cvdPoints.length > 0 && (
            <polyline
              points={cvdPoints}
              fill="none"
              stroke={CVD_HEX}
              strokeOpacity={0.55}
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
      )}
      <div className="flex items-center justify-between gap-2 text-[10px] text-zinc-500">
        <span className="min-w-0 truncate" title="Последний дневной бар: дата (МСК) и закрытие, отформатировано по шагу цены тикера">
          {lastBarTime !== null ? `бар ${fmtTime(lastBarTime * 1000)}` : 'бар —'}
          {lastBarClose !== null ? ` · закрытие ${fmtPrice(lastBarClose, step)}` : ''}
        </span>
        <span className="shrink-0 text-zinc-300" title="Доля покупателей в окне: buyVol / volume. Выше 50% — перевес покупателя">
          доля покупателей: {pctOf(buyShare)}
        </span>
      </div>
    </div>
  )
}

// ---- 6) волны (price × CVD) ----

function WavesCard({ waves }: { waves: MlWaves }) {
  const cur = waves.currentKind ?? null
  const forming = waves.formingKind ?? null
  const points = waves.recentWaves ?? []
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5 space-y-2">
      <div
        className="flex items-center gap-1.5 text-[11px] font-semibold text-zinc-200"
        title="Волны — расхождения цены и денежного потока (CVD). Бычья конвергенция: оба вверх; бычья дивергенция: цена вниз, поток вверх; медвежьи — зеркально"
      >
        <Waves className="w-3.5 h-3.5 text-zinc-400" aria-hidden />
        Волны (price × CVD)
      </div>
      <div className="flex items-start gap-2.5">
        <div className="flex-1 min-w-0 space-y-1.5">
          <div className="flex items-center gap-1.5 text-[10px] min-w-0">
            <span className="text-zinc-500 shrink-0">Текущий бар:</span>
            <span className={`truncate ${kindTextClass(cur)}`} title={cur !== null ? kindLabel(cur) : undefined}>
              {kindLabel(cur)}
            </span>
          </div>
          <div className="flex items-center gap-1.5 text-[10px] min-w-0">
            <span className="text-zinc-500 shrink-0">Формируется:</span>
            <span className={`truncate ${kindTextClass(forming)}`} title={forming !== null ? kindLabel(forming) : undefined}>
              {kindLabel(forming)}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 pt-0.5">
            {WAVE_KINDS.map((label, i) => (
              <span key={label} className="flex items-center gap-1.5 text-[10px] text-zinc-400 min-w-0" title={label}>
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${WAVE_DOT[i]}`} aria-hidden />
                <span className="truncate">{WAVE_SHORT[i]}</span>
                <span className="tabular-nums text-zinc-200 shrink-0">{waves.kindCounts?.[i] ?? 0}</span>
              </span>
            ))}
          </div>
        </div>
        <svg
          width={100}
          height={64}
          viewBox="0 0 100 64"
          className="shrink-0 rounded border border-zinc-800/60 bg-zinc-950/40"
          role="img"
          aria-label="Карта последних волн: x — расхождение цены и CVD (−1..1), y — направление и сила; цвета соответствуют видам волн"
        >
          <line x1={50} y1={4} x2={50} y2={60} stroke={AXIS_HEX} strokeWidth={1} />
          <line x1={4} y1={32} x2={96} y2={32} stroke={AXIS_HEX} strokeWidth={1} />
          {points.map((w, i) => (
            <circle
              key={i}
              cx={50 + clampUnit(w.x) * 46}
              cy={32 - clampUnit(w.y) * 28}
              r={2}
              fill={kindHex(w.kind)}
            />
          ))}
        </svg>
      </div>
    </div>
  )
}

// ---- 7) стратегическая модель ----

const HIT_LABELS: Record<string, { text: string; cls: string; tip: string }> = {
  PT: { text: 'исход: тейк', cls: 'text-teal-400', tip: 'Профит-барьер (+1.5 ATR) коснулся раньше стопа — сигнал сработал' },
  SL: { text: 'исход: стоп', cls: 'text-rose-400', tip: 'Стоп-барьер (−1 ATR) коснулся раньше профита — сигнал не сработал' },
}

function hitLabel(s: MlStrategySignal): { text: string; cls: string; tip: string } {
  if (s.hit === 'PT') return HIT_LABELS.PT
  if (s.hit === 'SL') return HIT_LABELS.SL
  // вертикаль времени: знак терминального шага через 5 баров
  return s.outcomeUp
    ? { text: 'исход: рост (время)', cls: 'text-teal-400/80', tip: 'За 5 баров ни один барьер не коснулся, но закрытие через 5 баров выше входа' }
    : { text: 'исход: падение (время)', cls: 'text-rose-400/80', tip: 'За 5 баров ни один барьер не коснулся, и закрытие через 5 баров ниже входа' }
}

/** Партия P2 (цикл саморазвития 2026-12-12): equity-кривая по сигналам —
 *  честный бэктест ПРАВИЛ сигнала (тройной барьер, те же барьеры, что в метке
 *  ML): каждая разрешённая сделка — +1.5R / −1R / терминальный ход в R.
 *  Спарклайн кривой + просадка + серии. Честные оговорки: это кривая по
 *  ПОСЛЕДОВАТЕЛЬНОСТИ сигналов вселенной, не портфельная симуляция
 *  (пересечения позиций не моделируются); окно — сигналы последних ~120 дней. */
function EquityMini({ equity }: { equity: NonNullable<MlStrategy['equity']> }) {
  const pts = equity.points
  const n = pts.length
  // спарклайн по индексам сделок (x) и накопленному R (y); кромки — с запасом
  const cums = pts.map((p) => p.cum)
  let lo = Math.min(0, ...cums)
  let hi = Math.max(0, ...cums)
  if (hi - lo < 1e-9) {
    lo -= 1
    hi += 1
  } else {
    const pad = (hi - lo) * 0.08
    lo -= pad
    hi += pad
  }
  const xAt = (i: number): number => (n > 1 ? (i / (n - 1)) * 100 : 50)
  const yAt = (v: number): number => 30 - ((v - lo) / (hi - lo)) * 28 // viewBox 0..32, поля сверху/снизу
  const path = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${xAt(i).toFixed(2)} ${yAt(p.cum).toFixed(2)}`).join(' ')
  const zeroY = yAt(0)
  const up = equity.totalR >= 0
  const line = up ? '#2dd4bf' : '#fb7185'
  const windowLabel =
    equity.first !== null && equity.last !== null
      ? `${fmtTime(equity.first * 1000)} — ${fmtTime(equity.last * 1000)}`
      : '—'
  return (
    <div
      className="rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2 py-1.5"
      title={
        'Equity по сигналам — бэктест ПРАВИЛ сигнала на подтверждённой истории: сделка = вход по закрытию сигнального бара, ' +
        'исход по тройному барьеру (тейк +1.5·ATR / стоп −1.0·ATR / вертикаль 5 баров — терминальный ход в единицах риска). ' +
        'Барьеры ищутся только на барах ПОСЛЕ сигнала — взгляда в будущее нет. Это кривая по ПОСЛЕДОВАТЕЛЬНОСТИ сигналов, ' +
        'не портфельная симуляция: параллельные позиции не моделируются; окно — сигналы последних ~120 дней.'
      }
    >
      <div className="flex items-center justify-between gap-2 text-[10px]">
        <span className="text-zinc-400">
          Equity по сигналам{' '}
          <span className={`tabular-nums font-semibold ${up ? 'text-teal-300' : 'text-red-300'}`}>
            {up ? '+' : ''}
            {equity.totalR.toFixed(1)} R
          </span>
        </span>
        <span className="text-zinc-600 tabular-nums">{windowLabel}</span>
      </div>
      <svg viewBox="0 0 100 32" preserveAspectRatio="none" className="mt-1 h-10 w-full" role="img" aria-label={`Equity-кривая: ${n} сделок, итог ${equity.totalR.toFixed(1)} R`}>
        {/* ноль — базовая линия безрисковой плоскости */}
        <line x1="0" y1={zeroY.toFixed(2)} x2="100" y2={zeroY.toFixed(2)} stroke="#52525b" strokeWidth="0.4" strokeDasharray="2 2" />
        <path d={path} fill="none" stroke={line} strokeWidth="0.8" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] tabular-nums">
        <span className="text-zinc-400">
          сделок <span className="text-zinc-200">{equity.n}</span>
        </span>
        <span className="text-zinc-400">
          вин-рейт{' '}
          <span className={equity.winRate !== null && equity.winRate >= 0.5 ? 'text-teal-300' : 'text-red-300'}>
            {equity.winRate !== null ? `${Math.round(equity.winRate * 100)}%` : '—'}
          </span>
        </span>
        <span
          className="text-zinc-400"
          title="Profit Factor: сумма выигрышей ÷ сумма проигрышей (в R). >1 — правила исторически зарабатывают больше, чем теряют; null — проигрышей не было"
        >
          PF{' '}
          <span className={equity.pf !== null && equity.pf > 1 ? 'text-teal-300' : 'text-red-300'}>
            {equity.pf !== null && Number.isFinite(equity.pf) ? equity.pf.toFixed(2) : '—'}
          </span>
        </span>
        <span className="text-zinc-400" title="Максимальная просадка кривой от пика, в единицах риска (R)">
          просадка <span className="text-red-300">−{equity.maxDD.toFixed(1)} R</span>
        </span>
        <span className="text-zinc-400" title="Длиннейшие серии выигрышей/проигрышей подряд — оценка «толщины» психологической нагрузки правил">
          серии <span className="text-teal-300">+{equity.maxWinStreak}</span>/<span className="text-red-300">−{equity.maxLossStreak}</span>
        </span>
      </div>
    </div>
  )
}

/** Партия Q3 (tv-research 2026-12-13): пермутационная важность признаков P(win).
 *  ДИАГНОСТИКА прозрачности, не изменение модели: признак перемешивается в
 *  истории сигналов (детерминированный сдвиг), модель переобучается по той же
 *  честной prequential-схеме с purge, ΔBrier = насколько портится Brier.
 *  Шкала бара — от максимального ПОЛОЖИТЕЛЬНОГО Δ (отрицательный Δ = признак
 *  скорее мешает, рисуется нулевым баром с честной пометкой «≈0/мешает»). */
function PfiMini({ pfi }: { pfi: NonNullable<MlStrategy['pfi']> }) {
  const shown = [...pfi].sort((a, b) => b.dBrier - a.dBrier).slice(0, 8)
  const maxPos = Math.max(...shown.map((p) => p.dBrier), 1e-6)
  return (
    <div
      className="rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2 py-1.5 space-y-1"
      title={
        'Важность признаков P(win) — пермутационная диагностика (PFI, Molnar «Interpretable ML»): значения признака перемешиваются ' +
        'в истории сигналов (детерминированный сдвиг на полвыборки), модель переобучается по ТОЙ ЖЕ prequential-схеме с purge перекрывающихся меток, ' +
        'и ΔBrier показывает, насколько выросла ошибка Brier. Большой положительный Δ — признак реально несёт информацию; ' +
        '≈0 — почти не влияет; отрицательный — скорее мешает. Диагностика интерпретации, не гарантия качества'
      }
    >
      <div className="text-[10px] text-zinc-400">
        Важность признаков PFI <span className="text-zinc-600">(Δ Brier при перемешивании)</span>
      </div>
      {shown.map((p) => {
        const w = p.dBrier <= 0 ? 0 : Math.max(2, Math.round((p.dBrier / maxPos) * 100))
        return (
          <div key={p.name} className="flex items-center gap-1.5" title={`${p.name}: Brier с перемешанным признаком ${p.brierPerm.toFixed(4)}, Δ ${p.dBrier >= 0 ? '+' : ''}${p.dBrier.toFixed(4)}${p.dBrier <= 0 ? ' — признак не несёт информации в текущей выборке (или мешает)' : ''}`}>
            <span className="w-[132px] shrink-0 truncate text-[9px] text-zinc-400">{p.name}</span>
            <div className="h-1.5 flex-1 overflow-hidden rounded bg-zinc-800">
              <div className={p.dBrier > 0 ? 'h-full bg-teal-500/70' : 'h-full bg-zinc-600'} style={{ width: `${w}%` }} />
            </div>
            <span className={`w-[52px] shrink-0 text-right text-[9px] tabular-nums ${p.dBrier > 0 ? 'text-teal-300' : 'text-zinc-500'}`}>
              {p.dBrier >= 0 ? '+' : ''}{p.dBrier.toFixed(3)}
            </span>
          </div>
        )
      })}
    </div>
  )
}

/** Партия W3: PSI-дрейф признаков P(win) — мониторинг дрейфа распределений
 *  (Population Stability Index, стандартная практика продакшн-ML). ДИАГНОСТИКА,
 *  не изменение модели: распределение признака у свежих сигналов (последние
 *  30 строк) сравнивается с обучающей библиотекой (разрешённые строки до
 *  окна). Децильные бины по базе, PSI = Σ(p−q)ln(p/q) с 0.5-псевдосчётом —
 *  значения «~». Шкала: <0.1 стабильно, 0.1–0.25 смещение, >0.25 сильный
 *  сдвиг (признак «перестал быть похож на обучение» — сигнал к пересмотру). */
function PsiMini({ psi }: { psi: NonNullable<MlStrategy['psi']> }) {
  const shown = [...psi].sort((a, b) => b.psi - a.psi).slice(0, 8)
  const maxPsi = Math.max(...shown.map((p) => p.psi), 0.26)
  const tone = (v: number): string => (v > 0.25 ? 'bg-amber-500/80 text-amber-200' : v >= 0.1 ? 'bg-yellow-600/60 text-yellow-200' : 'bg-teal-500/70 text-teal-100')
  return (
    <div
      className="rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2 py-1.5 space-y-1"
      title={
        'Дрейф признаков P(win) — PSI (Population Stability Index, Siddiqui; стандарт продакшн-ML): распределение признака у последних ~30 сигналов ' +
        'вселенной сравнивается с обучающей библиотекой (децильные бины по базе). PSI = Σ(p−q)·ln(p/q), 0.5-псевдосчёт в пустых бинах — значения «~». ' +
        '<0.1 — распределение стабильно (зелёный); 0.1–0.25 — заметное смещение (жёлтый: модель видит рынок, не похожий на обучение); ' +
        '>0.25 — сильный сдвиг (оранжевый): прогнозы P(win) на таких признаках стоит воспринимать с осторожностью. Диагностика, не гарантия'
      }
    >
      <div className="text-[10px] text-zinc-400">
        Дрейф признаков PSI <span className="text-zinc-600">(свежие сигналы vs обучение, ~)</span>
      </div>
      {shown.map((p) => {
        const w = Math.max(2, Math.round((p.psi / maxPsi) * 100))
        const label = p.psi > 0.25 ? 'сдвиг' : p.psi >= 0.1 ? 'смещение' : 'стабильно'
        return (
          <div key={p.name} className="flex items-center gap-1.5" title={`${p.name}: PSI ~${p.psi.toFixed(3)} — ${label}. База ${p.baseN} разрешённых строк, свежее окно ${p.recentN} сигналов`}>
            <span className="w-[132px] shrink-0 truncate text-[9px] text-zinc-400">{p.name}</span>
            <div className="h-1.5 flex-1 overflow-hidden rounded bg-zinc-800">
              <div className={`h-full ${p.psi > 0.25 ? 'bg-amber-500/80' : p.psi >= 0.1 ? 'bg-yellow-600/60' : 'bg-teal-500/70'}`} style={{ width: `${w}%` }} />
            </div>
            <span className="w-[52px] shrink-0 text-right text-[9px] tabular-nums text-zinc-300">~{p.psi.toFixed(2)}</span>
            <span className={`w-[64px] shrink-0 rounded px-1 text-center text-[8px] leading-4 ${tone(p.psi)}`}>{label}</span>
          </div>
        )
      })}
    </div>
  )
}

function StrategyCard({
  strategy,
  symbolProb,
  symbolAbstain,
  ticker,
}: {
  strategy: MlStrategy | null
  symbolProb: number | null
  symbolAbstain: boolean
  ticker: string
}) {
  const valid = strategy !== null && strategy.valid
  const top = valid ? [...strategy.signals].sort((a, b) => b.barTime - a.barTime).slice(0, 5) : []
  const probTone =
    symbolProb !== null && Number.isFinite(symbolProb)
      ? symbolProb >= 0.55
        ? 'text-teal-300'
        : symbolProb <= 0.45
          ? 'text-rose-300'
          : 'text-zinc-100'
      : 'text-zinc-100'
  const accTone =
    strategy !== null && strategy.accuracy !== null && Number.isFinite(strategy.accuracy) && strategy.accuracy >= 0.5
      ? 'text-teal-300'
      : 'text-zinc-100'
  // Brier: 0 — идеально, 0.25 — монета; меньше монеты — модель полезна
  const brier = strategy?.brier
  const brierTone = brier !== null && brier !== undefined && Number.isFinite(brier) && brier < 0.25 ? 'text-teal-300' : 'text-zinc-100'
  const band = strategy?.confBand
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5 space-y-2">
      <div
        className="flex items-center gap-1.5 text-[11px] font-semibold text-zinc-200"
        title="Модель P(win) по сигналам движка (Mega Spike покупателя): вероятность того, что тейк-барьер +1.5 ATR коснётся раньше стопа −1 ATR в пределах 5 баров (тройной барьер — метка учитывает путь цены). Признаки: 4C-движок, анатомия профиля, диагностика бара, доля покупателей 10m-учителя, ширина рынка, режим волатильности. Вторая модель — kNN с метрикой Лоренца; итог — бленд с сжатием к базовой вероятности."
      >
        <Brain className="w-3.5 h-3.5 text-zinc-400" aria-hidden />
        P(win): стратегическая модель
      </div>
      {!valid ? (
        <div className="space-y-1">
          <div className="text-[11px] text-zinc-400 leading-snug">
            Модель ещё обучается — нужно ≥15 сигналов с исходами
          </div>
          <div className="text-[10px] text-zinc-500" title="Накоплено сигналов всего / из них с известным исходом по тройному барьеру">
            накоплено сигналов: {strategy?.trained ?? 0} · с исходами: {strategy?.scored ?? 0}
          </div>
        </div>
      ) : (
        <>
          <div className="flex items-baseline gap-2 flex-wrap">
            <span
              className={`text-2xl font-bold tabular-nums ${probTone}`}
              title="Вероятность успеха свежего Mega Spike покупателя по тройному барьеру: тейк +1.5 ATR раньше стопа −1 ATR за ≤5 баров. ≥55% — перевес за сигнал, ≤45% — против, между — неопределённость"
            >
              {symbolProb !== null && Number.isFinite(symbolProb) ? `${Math.round(symbolProb * 100)}%` : '—'}
            </span>
            {symbolAbstain && (
              <Badge
                variant="outline"
                className="text-[9px] px-1 py-0 border-amber-500/40 text-amber-300"
                title="Отказ «нет аналога»: признаки этого сигнала далеко от обучающего облака (Mahalanobis > 97.5-перцентиля) — честный прочерк вместо ненадёжной цифры"
              >
                нет аналога
              </Badge>
            )}
            {strategy.lowData && (
              <Badge
                variant="outline"
                className="text-[9px] px-1 py-0 border-amber-500/40 text-amber-300"
                title={`Мало данных: ${strategy.scored} исходов < 30 — показания сильно сжаты к базовой вероятности и не стоит воспринимать как уверенные`}
              >
                мало данных
              </Badge>
            )}
            {symbolProb === null && !symbolAbstain && (
              <span className="text-[10px] text-zinc-500" title="Свежего сигнала Mega Spike по этому тикеру ещё не было">
                нет свежего сигнала по {ticker}
              </span>
            )}
          </div>
          {band !== null && band !== undefined && Number.isFinite(band) && (
            <div
              className="text-[10px] text-zinc-500"
              title={`80%-conformal полоса: в 80% прошлых случаев исход укладывался в P(win) ± ${Math.round(band * 100)}%. Полоса шире — модель менее точна`
              }
            >
              полоса 80%: ±{Math.round(band * 100)}%
            </div>
          )}
          <div className="text-[10px] text-zinc-400 leading-snug">
            вероятность успеха сигнала: тейк +1.5 ATR раньше стопа −1 ATR за ≤5 баров
          </div>
          <div
            className="text-[10px] text-zinc-400"
            title="Доля верных направлений среди разрешённых сигналов (prequential: прогноз до обучения на строке, сжатие к базе учтено)"
          >
            Точность:{' '}
            <span className={`tabular-nums ${accTone}`}>
              {strategy.accuracy !== null && Number.isFinite(strategy.accuracy)
                ? `${Math.round(strategy.accuracy * 100)}%`
                : '—'}
            </span>{' '}
            из {strategy.scored} сигналов
            {strategy.base !== null && Number.isFinite(strategy.base) && (
              <span className="text-zinc-500" title="Базовая вероятность исхода по вселенной — точность полезно сравнивать с ней">
                {' '}· база:{' '}
                <span className="tabular-nums text-zinc-400">{Math.round(strategy.base * 100)}%</span>
              </span>
            )}
          </div>
          <div
            className="text-[10px] text-zinc-400"
            title="Brier score среднеквадратичной ошибки вероятностей: 0 — идеально, 0.25 — монета. Меньше монеты — вероятности полезны"
          >
            Brier:{' '}
            <span className={`tabular-nums ${brierTone}`}>
              {brier !== null && brier !== undefined && Number.isFinite(brier) ? brier.toFixed(3) : '—'}
            </span>{' '}
            <span className="text-zinc-500">(монета 0.250)</span>
            {strategy.knnOn && (
              <span className="text-zinc-500" title={`Вторая модель активна: kNN-Лоренц на ${strategy.library} сигналах с исходами (соседи ±7 дней пуржатся), итог — бленд с логистикой`}>
                {' '}· kNN: вкл ({strategy.library})
              </span>
            )}
          </div>
          {strategy.calibration?.some((b) => b.n > 0) && (
            <div
              className="grid grid-cols-5 gap-1"
              title="Калибровка: для каждой корзины прогнозов — фактическая доля успехов. Факт близок к корзине — вероятности откалиброваны"
            >
              {strategy.calibration.map((b) => {
                const winPct = b.n > 0 ? Math.round((b.wins / b.n) * 100) : null
                const lo = Math.round(b.lo * 100)
                const hi = Math.round(b.hi * 100)
                return (
                  <div
                    key={b.lo}
                    className="rounded border border-zinc-800/80 bg-zinc-900/40 px-1 py-0.5 text-center"
                    title={`Прогнозы ${lo}–${hi}%: ${b.n} сигналов, успехов ${b.n > 0 ? Math.round((b.wins / b.n) * 100) : 0}%${b.n > 0 ? `, средний прогноз ${Math.round(b.pMean * 100)}%` : ''}`}
                  >
                    <div className="text-[9px] text-zinc-500 whitespace-nowrap">
                      {lo}–{hi}%
                    </div>
                    <div className={`text-[10px] tabular-nums ${winPct === null ? 'text-zinc-600' : 'text-zinc-200'}`}>
                      {winPct === null ? '—' : `${winPct}%`}
                    </div>
                    <div className="text-[9px] text-zinc-600 tabular-nums">n={b.n}</div>
                  </div>
                )
              })}
            </div>
          )}
          {strategy.deal && strategy.deal.n > 0 && (
            <div
              className="rounded-md border border-zinc-800/80 bg-zinc-900/40 px-2 py-1.5"
              title="Партия H2 — путь исходов сделок по тройному барьеру: MFE — лучшее развитие хода в нашу сторону (в ATR от входа), MAE — худший ход против; медианы по разрешённым сигналам окна. Вертикаль времени метки — 5 баров. Вин-рейт по дню недели — сезонность сигналов (малые выборки — не статистика)"
            >
              <div className="text-[10px] text-zinc-400">
                Путь сделок (n={strategy.deal.n}): медианный MFE{' '}
                <span className="text-teal-300 tabular-nums">{strategy.deal.medMfe != null ? `+${strategy.deal.medMfe.toFixed(2)} ATR` : '—'}</span> · MAE{' '}
                <span className="text-red-300 tabular-nums">{strategy.deal.medMae != null ? strategy.deal.medMae.toFixed(2) + ' ATR' : '—'}</span> · баров до барьера{' '}
                <span className="text-zinc-200 tabular-nums">{strategy.deal.medBars != null ? strategy.deal.medBars.toFixed(1) : '—'}</span>
              </div>
              {(strategy.weekday?.length ?? 0) > 0 && (
                <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] tabular-nums">
                  {strategy.weekday!.map((w) => (
                    <span key={w.wd} className="text-zinc-400" title={`Сигналов в ${w.label}: ${w.n}, из них успехов (тейк коснулся раньше стопа): ${w.wins}. Малые выборки — ориентир, не статистика`}>
                      {w.label}:{' '}
                      <span className={w.rate >= 0.5 ? 'text-teal-300' : 'text-red-300'}>{Math.round(w.rate * 100)}%</span>{' '}
                      <span className="text-zinc-600">({w.n})</span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
          {strategy.equity && strategy.equity.n > 1 && <EquityMini equity={strategy.equity} />}
          {strategy.pfi && strategy.pfi.length > 0 && <PfiMini pfi={strategy.pfi} />}
          {strategy.psi && strategy.psi.length > 0 && <PsiMini psi={strategy.psi} />}
          {top.length > 0 && (
            <div className="space-y-1 pt-0.5">
              {top.map((s, i) => (
                <div key={`${s.symbolId}-${s.barTime}-${i}`} className="flex items-center justify-between gap-2 text-[10px] min-w-0">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="text-zinc-200 font-medium shrink-0">{s.ticker}</span>
                    {s.anat && ANAT_LABELS[s.anat] && (
                      <span
                        className="text-[9px] text-zinc-500 border border-zinc-800 rounded px-1 py-px shrink-0"
                        title={`Форма профиля в момент сигнала: ${ANAT_LABELS[s.anat]} — признак анатомии в модели P(win)`}
                      >
                        {ANAT_LABELS[s.anat]}
                      </span>
                    )}
                    <span
                      className="tabular-nums text-zinc-400 shrink-0"
                      title={
                        s.abstain
                          ? `Отказ: нет аналога (сырая оценка модели ${s.prob !== null ? `${Math.round(s.prob * 100)}%` : '—'})`
                          : `Вероятность успеха, выданная моделью на этом сигнале${s.probLogit !== null ? ` · логит ${Math.round(s.probLogit * 100)}%` : ''}${s.probKnn !== null ? ` · kNN ${Math.round(s.probKnn * 100)}%` : ''}${s.agree !== null ? ` · ${s.agree ? 'согласие ✓' : 'расхождение ✗'}` : ''}`
                      }
                    >
                      {!s.abstain && s.prob !== null && Number.isFinite(s.prob) ? `${Math.round(s.prob * 100)}%` : '—'}
                    </span>
                    <span className="text-zinc-600 truncate" title="Дата сигнала (МСК)">
                      {fmtTime(s.barTime * 1000)}
                    </span>
                  </div>
                  {s.resolved ? (
                    (() => {
                      const h = hitLabel(s)
                      return (
                        <span className={`${h.cls} shrink-0`} title={h.tip}>
                          {h.text}
                        </span>
                      )
                    })()
                  ) : (
                    <span className="text-zinc-500 shrink-0" title="Исход по тройному барьеру ещё не решён — барьеры не коснулись, 5 баров не прошли">
                      ждёт исхода
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}

// ---- 8) предсказуемость окна (MRI-lite) ----

function MriCard({ mri }: { mri: MlMri | null | undefined }) {
  const mRaw = mri?.m
  const valid = mri?.valid === true && mRaw != null && Number.isFinite(mRaw)
  const m: number | null = valid ? (mRaw as number) : null
  const acc = mri?.acc
  // урок Unbroke Grader: если модель НЕ отличает реальное от случайного
  // (out-of-sample ≈ монета), шкала M неинформативна — честно это и сказать
  const informative = acc !== null && acc !== undefined && Number.isFinite(acc) && acc >= 0.6
  const tone =
    m === null || !informative
      ? 'text-zinc-400'
      : m >= 1.5
        ? 'text-orange-300'
        : m <= 0.67
          ? 'text-zinc-400'
          : 'text-zinc-200'
  const verdict =
    m === null
      ? 'не хватает баров (нужно ≥ 245 баров истории: модель учится без окон, перекрывающих прогноз)'
      : !informative
        ? `модель не отличает реальное от случайного (out-of-sample ${acc != null ? Math.round(acc * 100) : '—'}% ≈ монета) — шкала M неинформативна`
        : m >= 1.5
          ? 'рынок типичнее монеты — поведение НЕ похоже на случайный блуждатель'
          : m <= 0.67
            ? 'похоже на случайный блуждатель — сигналы стоит принимать с осторожностью'
            : 'на грани между рынком и монетой'
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5 space-y-2">
      <div
        className="flex items-center gap-1.5 text-[11px] font-semibold text-zinc-200"
        title="MRI-lite: логистическая модель отличает реальные 64-барные окна дневных шагов от их «случайных близнецов» (каждые 4 бара монетка решает — переворачивать ли отрезок: волатильность сохраняется, порядок исчезает). M = p/(1−p) — во сколько раз текущее окно типичнее реального рынка, чем случайного. Направления НЕ даёт — только режим предсказуемости"
      >
        <Activity className="w-3.5 h-3.5 text-zinc-400" aria-hidden />
        Предсказуемость окна (MRI-lite)
      </div>
      <div className="flex items-baseline gap-2 flex-wrap">
        <span className={`text-xl font-bold tabular-nums ${tone}`} title="M = во сколько раз текущее окно типичнее реального рынка, чем случайного. Шкала 0.1–10">
          {m !== null ? `${m.toFixed(1)}×` : '—'}
        </span>
        <span className="text-[10px] text-zinc-400 leading-snug">{verdict}</span>
      </div>
      {acc != null && Number.isFinite(acc) && (
        <div className="text-[9px] text-zinc-600" title="Out-of-sample точность (holdout по времени с эмбарго 16 пар ≈ 64 бара) — способность отличать реальные окна от случайных. ≈50% означает «не отличает»">
          точность out-of-sample: {Math.round(acc * 100)}% (монета 50%)
        </div>
      )}
      <div className="h-1.5 rounded bg-zinc-800 overflow-hidden relative" title="Позиция M на шкале 0.1–10 (лог-масштаб): чем правее — тем сильнее окно отличается от случайного">
        {m !== null && (
          <div
            className="absolute top-0 h-full w-1 rounded bg-orange-400"
            style={{ left: `${Math.min(96, Math.max(0, ((Math.log(m) - Math.log(0.1)) / (Math.log(10) - Math.log(0.1))) * 100))}%` }}
          />
        )}
      </div>
      <div className="text-[9px] text-zinc-600 flex justify-between">
        <span>монета (M=1)</span>
        <span>сильная структура (M=10)</span>
      </div>
    </div>
  )
}

// ---- основной компонент ----

/** осевший результат одного запроса; requestKey = `${symbolId}:${tick}` */
interface MlState {
  requestKey: string
  status: 'ready' | 'error'
  data: MlResponse | null
  error: string | null
}

export function MlTab({ symbolId, interval }: MlTabProps) {
  const [state, setState] = useState<MlState>({ requestKey: '', status: 'ready', data: null, error: null })
  const [tick, setTick] = useState(0)

  const requestKey = `${symbolId}:${tick}`
  // запрос для текущей пары (symbolId, tick) ещё не осел — крутится спиннер
  const pending = state.requestKey !== requestKey
  // данные именно текущего тикера (API эхом возвращает symbolId): при смене
  // тикера цифры прошлого не показываются ни одного кадра
  const data = state.data !== null && state.data.symbolId === symbolId ? state.data : null
  const error = !pending && state.status === 'error' ? state.error : null

  // загрузка при монтировании, смене symbolId и по тику (кнопка/авто);
  // setState — только в колбэках промиса, не синхронно в теле эффекта
  useEffect(() => {
    const controller = new AbortController()
    let alive = true
    fetchJsonSafe<MlResponse>(`/api/ml`, {
      // POST (аудит): маршрут мутирует состояние обучения — GET больше не
      // обрабатывается сервером
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ symbolId }),
      signal: controller.signal,
      cache: 'no-store',
      timeoutMs: 25_000,
    })
      .then((d) => {
        if (!alive || controller.signal.aborted) return
        setState({ requestKey, status: 'ready', data: d, error: null })
      })
      .catch((e: unknown) => {
        if (!alive || controller.signal.aborted) return
        setState((prev) => ({
          requestKey,
          status: 'error',
          // прежние данные того же тикера сохраняем: неудачный фоновый
          // рефреш не должен стирать последний корректный ответ
          data: prev.data,
          error: e instanceof Error ? e.message : String(e),
        }))
      })
    return () => {
      alive = false
      controller.abort()
    }
  }, [symbolId, tick, requestKey])

  // автообновление раз в 60 с, только пока вкладка смонтирована и документ видим
  useEffect(() => {
    const id = setInterval(() => {
      if (document.hidden) return
      setTick((t) => t + 1)
    }, 60_000)
    return () => clearInterval(id)
  }, [])

  const refresh = () => setTick((t) => t + 1)
  const step = findSymbol(symbolId)?.priceStep ?? 0.01

  const teacherLabel = data
    ? data.split.teacher === '10m'
      ? '10m'
      : data.split.teacher === 'clv'
        ? 'CLV'
        : '—'
    : '…'
  const winnerLabel = data ? (data.split.winner !== null ? (WINNER_LABELS[data.split.winner] ?? '—') : '—') : '…'

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* 1) шапка */}
      <div className="flex items-start justify-between gap-2 pb-2">
        <div className="min-w-0 space-y-0.5">
          <div
            className="text-[11px] font-semibold text-zinc-100 truncate"
            title="Vol.SML: объёмная модель направления. Прогнозы — вероятности роста закрытия и потока на 5 дневных баров вперёд"
          >
            Машинное обучение · Vol.SML (наш лад)
          </div>
          <div
            className="text-[10px] text-zinc-500 truncate"
            title={`Учитель — источник меток направления для обучения (10m-разметка или CLV); победитель — классификатор с лучшим лоссом на валидации${data ? `. Обучено баров: ${data.trainedBars}` : ''}`}
          >
            {data
              ? `ТФ 1D · обучено баров: ${data.trainedBars} · учитель: ${teacherLabel} · победитель: ${winnerLabel}`
              : 'ТФ 1D · загрузка…'}
          </div>
          {data && (
            <div className="text-[10px] text-zinc-500" title="Когда сервер последний раз пересчитал модель">
              обновлено {timeAgo(data.updatedAtMs)}
            </div>
          )}
        </div>
        <Button
          size="sm"
          variant="outline"
          onClick={refresh}
          disabled={pending}
          aria-label="Обновить данные машинного обучения"
          title="Перезапросить /api/ml вручную"
          className="h-7 px-2 shrink-0 border-zinc-700 text-zinc-400 hover:bg-zinc-800"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${pending ? 'animate-spin' : ''}`} aria-hidden />
          Обновить
        </Button>
      </div>

      <ScrollArea className="flex-1 min-h-0">
        <div className="space-y-2.5 pb-3">
          {pending && data === null && <MlSkeleton />}

          {pending && data !== null && (
            <div className="text-[10px] text-zinc-500 px-0.5" role="status">
              Обновление данных ML…
            </div>
          )}

          {!pending && error !== null && data === null && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/5 p-2.5 space-y-2" role="alert">
              <div className="text-[11px] font-medium text-rose-300">Не удалось загрузить данные ML</div>
              <div className="text-[10px] text-zinc-300 leading-snug break-words">{error}</div>
              <Button
                size="sm"
                variant="outline"
                onClick={refresh}
                aria-label="Повторить загрузку данных машинного обучения"
                className="h-7 px-2 border-zinc-700 text-zinc-400 hover:bg-zinc-800"
              >
                <RefreshCw className="w-3.5 h-3.5" aria-hidden />
                Повторить
              </Button>
            </div>
          )}

          {error !== null && data !== null && (
            <div
              className="rounded-md border border-amber-500/30 bg-amber-500/5 px-2 py-1.5 text-[10px] text-amber-200/90"
              role="alert"
            >
              Обновление не удалось: {error}
            </div>
          )}

          {data !== null && (
            <>
              <ForecastCard brain={data.brain} />
              <RecordCard brain={data.brain} />
              <TrustCard brain={data.brain} />
              <FlowCard
                series={data.cvdSeries}
                buyShare={data.split.buyShare}
                lastBarTime={data.lastBarTime}
                lastBarClose={data.lastBarClose}
                step={step}
              />
              <WavesCard waves={data.waves} />
              <MriCard mri={data.mri} />
              <StrategyCard
                strategy={data.strategy}
                symbolProb={data.symbolProb}
                symbolAbstain={data.symbolAbstain === true}
                ticker={data.ticker}
              />
            </>
          )}

          {/* 8) футер */}
          <div className="text-[10px] text-zinc-600 leading-snug">
            Обучение персистентно (переживает рестарты). Прогнозы — вероятностные оценки, не торговые рекомендации.
          </div>
        </div>
      </ScrollArea>
    </div>
  )
}
