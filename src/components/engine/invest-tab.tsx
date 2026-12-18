'use client'

// Инвест-система усреднения (партия Z) — 9-я вкладка «Инвест».
//
// Философия (запрос пользователя 2026-12-17): инвестирование подразумевает
// усреднение. Стоп-лосса НЕТ — падение ниже средней входа это сигнал
// ДОЛИТЬСЯ, а не выйти. Сигналы двух видов:
//   «где купить»   — свежий MEGA_UP на последнем подтверждённом баре (+ P(win) ML);
//   «где усреднить» — позиция системы ниже средней входа на порог усреднения.
// Бэктест: вход/доливка по open следующего дня, тейк-лимит от средней,
// дивиденды за вычетом НДФЛ, комиссия с обеих сторон. Всё честно: только
// подтверждённые дневные бары, никакого взгляда в будущее.
// Плюс локальный калькулятор «Мои позиции» (localStorage, без бэкенда).

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { csvDownload } from '@/lib/csv'
import { fetchJsonSafe } from '@/lib/client-fetch'
import { fmtPct, fmtPrice } from '@/lib/format'
import {
  DEFAULT_INVEST_PARAMS,
  INVEST_PRESETS,
  type InvestHolding,
  type InvestParams,
  type InvestResult,
  type InvestTrade,
  type EntrySignalNow,
  type AvgSignalNow,
  type LastCloseRow,
  type MonthlyCell,
} from '@/lib/invest/portfolio'
import { RefreshCw, TrendingUp, Wallet } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

/* ─────────────────────────── форматтеры ─────────────────────────── */

function fmtRub(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return Math.round(v).toLocaleString('ru-RU') + ' ₽'
}
function fmtSignedRub(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—'
  return (v > 0 ? '+' : '') + Math.round(v).toLocaleString('ru-RU') + ' ₽'
}
function fmtDate(ms: number | null | undefined): string {
  if (!ms) return '—'
  return new Date(ms).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit', timeZone: 'Europe/Moscow' })
}
const MONTHS_RU = ['Янв', 'Фев', 'Мар', 'Апр', 'Май', 'Июн', 'Июл', 'Авг', 'Сен', 'Окт', 'Ноя', 'Дек']

/* ─────────────────────────── API-типы (клиентская копия) ───────────── */

type ApiResponse = InvestResult & { error?: string }

/* ─────────────────────────── мой портфель (localStorage) ──────────── */

interface MyPosition {
  symbolId: string
  avgPrice: number
}
const MY_KEY = '4c-engine:my-positions:v1'

function loadMyPositions(): MyPosition[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(MY_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as MyPosition[]
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (p) => typeof p === 'object' && p != null && typeof p.symbolId === 'string' && Number.isFinite(p.avgPrice) && p.avgPrice > 0,
    )
  } catch {
    return []
  }
}

/* ─────────────────────────── графики (SVG) ────────────────────────── */

function EquityChart({ equity, basketReturnPct }: { equity: InvestResult['equity']; basketReturnPct: number | null }) {
  const W = 640
  const H = 150
  const PAD = 4
  if (equity.length < 2) return <div className="text-[11px] text-zinc-500">Недостаточно данных</div>
  const vs = equity.map((p) => p.v)
  let minV = Math.min(...vs)
  let maxV = Math.max(...vs)
  // линия корзины в тех же координатах, если есть
  const bFirst = equity.find((p) => p.b != null)?.b ?? null
  const bLast = equity[equity.length - 1].b
  if (bFirst != null && bLast != null) {
    minV = Math.min(minV, bFirst, bLast)
    maxV = Math.max(maxV, bFirst, bLast)
  }
  if (maxV <= minV) maxV = minV + 1
  const x = (i: number) => PAD + (i / (equity.length - 1)) * (W - 2 * PAD)
  const y = (v: number) => H - PAD - ((v - minV) / (maxV - minV)) * (H - 2 * PAD)
  const line = vs.map((v, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')
  const area = `${line} L${x(equity.length - 1).toFixed(1)},${H - PAD} L${x(0).toFixed(1)},${H - PAD} Z`
  const firstB = equity.find((p) => p.b != null)
  let basketLine = ''
  if (firstB && firstB.b != null) {
    const bStart = firstB.b
    const bEnd = bLast ?? bStart
    basketLine = `M${x(equity.findIndex((p) => p.b != null)).toFixed(1)},${y(bStart).toFixed(1)} L${x(equity.length - 1).toFixed(1)},${y(bEnd).toFixed(1)}`
  }
  const final = vs[vs.length - 1]
  return (
    <div className="space-y-1">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-[150px]" role="img" aria-label="Кривая капитала">
        <path d={area} fill="rgba(45,212,191,0.08)" />
        {basketLine && <path d={basketLine} stroke="#71717b" strokeWidth="1" strokeDasharray="4 3" fill="none" />}
        <path d={line} stroke="#2dd4bf" strokeWidth="1.6" fill="none" />
      </svg>
      <div className="flex flex-wrap items-center justify-between gap-x-3 text-[10px] text-zinc-500">
        <span className="text-teal-300">портфель: {fmtRub(final)}</span>
        <span className="text-zinc-400">корзина 41 бумаг: {basketReturnPct != null ? fmtPct(basketReturnPct) : '—'} (пунктир)</span>
        <span>{fmtDate(equity[0].t)} → {fmtDate(equity[equity.length - 1].t)}</span>
      </div>
    </div>
  )
}

function DrawdownChart({ drawdown }: { drawdown: InvestResult['drawdown'] }) {
  const W = 640
  const H = 70
  const PAD = 3
  if (drawdown.length < 2) return null
  const minD = Math.min(-1, ...drawdown.map((p) => p.d))
  const x = (i: number) => PAD + (i / (drawdown.length - 1)) * (W - 2 * PAD)
  const y = (d: number) => PAD + (d / minD) * (H - 2 * PAD)
  const line = drawdown.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.d).toFixed(1)}`).join(' ')
  const area = `${line} L${x(drawdown.length - 1).toFixed(1)},${H - PAD} L${x(0).toFixed(1)},${H - PAD} Z`
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-[70px]" role="img" aria-label="Просадка капитала">
      <path d={area} fill="rgba(244,63,94,0.12)" />
      <path d={line} stroke="#fb7185" strokeWidth="1.2" fill="none" />
    </svg>
  )
}

function MonthlyHeatmap({ monthly }: { monthly: MonthlyCell[] }) {
  const years = useMemo(() => [...new Set(monthly.map((c) => c.y))].sort(), [monthly])
  const byKey = useMemo(() => {
    const m = new Map<string, number | null>()
    for (const c of monthly) m.set(`${c.y}-${c.m}`, c.r)
    return m
  }, [monthly])
  if (!years.length) return null
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[10px] border-collapse">
        <thead>
          <tr>
            <th className="text-left text-zinc-500 font-normal pr-1 sticky left-0 bg-[#0d1117]">Год</th>
            {MONTHS_RU.map((m) => (
              <th key={m} className="text-zinc-500 font-normal px-0.5 text-center">{m}</th>
            ))}
            <th className="text-zinc-400 font-normal pl-1 text-center">Год</th>
          </tr>
        </thead>
        <tbody>
          {years.map((y) => {
            const cells = MONTHS_RU.map((_, m) => byKey.get(`${y}-${m}`) ?? null)
            const yearVals = cells.filter((v): v is number => v != null)
            const yearSum = yearVals.length ? yearVals.reduce((a, b) => a * (1 + b / 100), 1) * 100 - 100 : null
            return (
              <tr key={y}>
                <td className="text-zinc-400 pr-1 whitespace-nowrap sticky left-0 bg-[#0d1117]">{y}</td>
                {cells.map((v, m) => {
                  const tone =
                    v == null
                      ? 'text-zinc-700'
                      : v >= 5
                        ? 'bg-teal-500/25 text-teal-200'
                        : v >= 1.5
                          ? 'bg-teal-500/12 text-teal-300'
                          : v > -1.5
                            ? 'text-zinc-400'
                            : v > -5
                              ? 'bg-rose-500/12 text-rose-300'
                              : 'bg-rose-500/25 text-rose-200'
                  return (
                    <td key={m} className={`px-0.5 text-center tabular-nums ${tone}`}>
                      {v == null ? '·' : `${v > 0 ? '+' : ''}${v.toFixed(0)}`}
                    </td>
                  )
                })}
                <td className={`pl-1 text-center tabular-nums font-medium ${yearSum != null && yearSum < 0 ? 'text-rose-300' : 'text-teal-300'}`}>
                  {yearSum == null ? '—' : `${yearSum > 0 ? '+' : ''}${yearSum.toFixed(0)}%`}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/* ─────────────────────────── карточки статистики ──────────────────── */

function StatCard({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: 'teal' | 'rose' | 'amber' | 'zinc' }) {
  const color =
    tone === 'teal' ? 'text-teal-300' : tone === 'rose' ? 'text-rose-300' : tone === 'amber' ? 'text-amber-300' : 'text-zinc-200'
  return (
    <div className="rounded-md border border-zinc-800 bg-zinc-900/60 px-2 py-1.5" title={hint}>
      <div className="text-[9px] uppercase tracking-wide text-zinc-500 leading-tight">{label}</div>
      <div className={`text-[13px] font-medium tabular-nums ${color}`}>{value}</div>
    </div>
  )
}

/* ─────────────────────────── поля формы ──────────────────────────── */

function NumField({
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
  hint,
}: {
  label: string
  value: number
  onChange: (v: number) => void
  min: number
  max: number
  step?: number
  hint?: string
}) {
  // raw-буфер ввода (как NumRow в param-row): без него Number('')=0
  // клампился к min на каждом стирании символа и поле нельзя было перенабрать
  const [raw, setRaw] = useState<string | null>(null)
  return (
    <label className="flex flex-col gap-0.5" title={hint}>
      <span className="text-[10px] text-zinc-500 leading-tight">{label}</span>
      <input
        type="number"
        value={raw ?? (Number.isFinite(value) ? value : 0)}
        min={min}
        max={max}
        step={step}
        onChange={(e) => {
          const next = e.target.value
          setRaw(next)
          const v = Number(next)
          // коммитим сразу, как только введённое число в допустимом диапазоне
          if (next.trim() !== '' && Number.isFinite(v) && v >= min && v <= max) onChange(v)
        }}
        onBlur={() => {
          if (raw !== null) {
            if (raw.trim() !== '') {
              const v = Number(raw)
              if (Number.isFinite(v)) onChange(Math.min(max, Math.max(min, v)))
            }
            setRaw(null)
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
        }}
        className="h-9 w-full rounded-md border border-zinc-800 bg-zinc-900 px-2 text-[12px] tabular-nums text-zinc-200 focus:outline-none focus:border-teal-700"
      />
    </label>
  )
}

function ToggleField({ label, value, onChange, hint }: { label: string; value: boolean; onChange: (v: boolean) => void; hint?: string }) {
  return (
    <label className="flex items-center gap-1.5 h-9 cursor-pointer select-none" title={hint}>
      <input
        type="checkbox"
        checked={value}
        onChange={(e) => onChange(e.target.checked)}
        className="h-4 w-4 accent-teal-600 rounded border-zinc-700 bg-zinc-900"
      />
      <span className="text-[11px] text-zinc-300 leading-none">{label}</span>
    </label>
  )
}

/* ─────────────────────────── основная вкладка ────────────────────── */

interface Props {
  onPickSymbol: (symbolId: string) => void
  /** наверх (page.tsx): готовый расчёт системы — маркеры покупок на графике.
   *  null после ошибки не шлём: последний валидный расчёт остаётся на графике. */
  onResult?: (data: InvestResult | null) => void
}

export function InvestTab({ onPickSymbol, onResult }: Props) {
  const [params, setParams] = useState<InvestParams>({ ...DEFAULT_INVEST_PARAMS })
  const [data, setData] = useState<InvestResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [firstLoadDone, setFirstLoadDone] = useState(false)
  const [myPositions, setMyPositions] = useState<MyPosition[]>([])
  const [myTicker, setMyTicker] = useState('')
  const [myPrice, setMyPrice] = useState('')
  const busyRef = useRef(false)
  // колбэк наверх через ref: load() мемоизирован с пустыми зависимостями,
  // а родитель может передать нестабильную функцию — читаем свежий проп всегда
  const onResultRef = useRef(onResult)
  useEffect(() => {
    onResultRef.current = onResult
  }, [onResult])

  const closeBySymbol = useMemo(() => {
    const m = new Map<string, LastCloseRow>()
    if (data) for (const c of data.lastCloses) m.set(c.symbolId, c)
    return m
  }, [data])

  const load = useCallback(async (p: InvestParams) => {
    if (busyRef.current) return
    busyRef.current = true
    setLoading(true)
    setError(null)
    try {
      const qs = new URLSearchParams({
        capital: String(p.capital),
        tranche: String(p.tranchePct),
        maxpos: String(p.maxPositions),
        maxw: String(p.maxWeightPct),
        avgstep: String(p.avgStepPct),
        maxadds: String(p.maxAdds),
        tp: String(p.tpPct),
        tstop: String(p.timeStopBars),
        comm: String(p.commBps),
        divtax: String(p.divTaxPct),
        divs: p.includeDividends ? '1' : '0',
        fbasket: p.filterBasket ? '1' : '0',
        fsym: p.filterSymbol ? '1' : '0',
      })
      const res = await fetchJsonSafe<ApiResponse>(`/api/invest?${qs.toString()}`, { timeoutMs: 120_000 })
      if (res.error) throw new Error(res.error)
      setData(res)
      onResultRef.current?.(res)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось рассчитать портфель')
    } finally {
      setLoading(false)
      setFirstLoadDone(true)
      busyRef.current = false
    }
  }, [])

  // первый расчёт при открытии вкладки
  useEffect(() => {
    setMyPositions(loadMyPositions())
    void load({ ...DEFAULT_INVEST_PARAMS })
  }, [load])

  const saveMy = (rows: MyPosition[]) => {
    setMyPositions(rows)
    try {
      window.localStorage.setItem(MY_KEY, JSON.stringify(rows))
    } catch {
      // приватный режим — калькулятор живёт до перезагрузки страницы
    }
  }

  const s = data?.stats
  const meta = data?.meta
  // параметры, которыми РЕАЛЬНО посчитан показанный результат (для подписей
  // «пора усреднять», фильтров и футера) — не текущие значения формы
  const rp = data?.params ?? params

  const tradesCsv = () => {
    if (!data) return
    const headers = [
      'Тикер', 'Вход', 'Доливок', 'Первая покупка', 'Средняя', 'Кол-во', 'Выход', 'Причина', 'Цена выхода', 'PnL ₽', 'PnL %', 'Дивиденды ₽', 'Комиссии ₽', 'Баров',
    ]
    const rows = data.trades.map((t: InvestTrade) => [
      t.ticker, fmtDate(t.entryTime), t.adds, t.firstEntry, t.avgEntry, t.qty, fmtDate(t.exitTime),
      t.exitReason === 'tp' ? 'тейк' : 'время', t.exitPrice, Math.round(t.pnl), t.pnlPct, Math.round(t.dividends), Math.round(t.commissions), t.holdBars,
    ])
    csvDownload('invest-trades.csv', headers, rows)
  }

  return (
    <div className="h-full overflow-y-auto pr-0.5 space-y-3">
      {/* заголовок */}
      <div>
        <div className="flex items-center gap-1.5">
          <TrendingUp className="w-3.5 h-3.5 text-teal-300" aria-hidden="true" />
          <h3 className="text-[13px] font-medium text-zinc-100">Инвест-система усреднения</h3>
        </div>
        <p className="mt-0.5 text-[10px] text-zinc-500 leading-snug">
          Long-only по сигналам MEGA_UP: покупка по открытию следующего дня, доливки при падении закрытия от средней входа, тейк-лимит от средней.
          Стоп-лосса нет — это осознанный выбор инвестора-усреднителя.
          Покупки системы видны прямо на графике бумаги: кликните тикер в любой таблице ниже —{" "}
          <span className="text-teal-300">зелёный треугольник под свечой</span> — покупка (залитый — вход, контурный — долив),{" "}
          <span className="text-rose-300">розовый над свечой</span> — продажа.
        </p>
      </div>

      {/* пресеты + пересчёт */}
      <div className="flex flex-wrap gap-1.5">
        {INVEST_PRESETS.map((p) => (
          <Button
            key={p.id}
            variant="outline"
            size="sm"
            title={p.hint}
            disabled={loading}
            className="h-8 px-2.5 text-[11px] border-zinc-800 bg-zinc-900 hover:bg-zinc-800"
            onClick={() => {
              setParams({ ...p.params })
              void load({ ...p.params })
            }}
          >
            {p.label}
          </Button>
        ))}
        <Button
          size="sm"
          className="h-8 px-2.5 text-[11px] bg-teal-700 hover:bg-teal-600 text-white"
          disabled={loading}
          onClick={() => void load(params)}
        >
          <RefreshCw className={`w-3 h-3 mr-1 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          {loading ? 'Считаю…' : 'Пересчитать'}
        </Button>
      </div>

      {/* параметры */}
      <div className="grid grid-cols-3 gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/40 p-2">
        <NumField label="Капитал, ₽" value={params.capital} min={100_000} max={100_000_000} step={50_000} onChange={(v) => setParams({ ...params, capital: v })} />
        <NumField label="Транш, % капитала" value={params.tranchePct} min={0.5} max={25} step={0.5} onChange={(v) => setParams({ ...params, tranchePct: v })} hint="Размер каждой покупки (вход и доливка)" />
        <NumField label="Макс. бумаг" value={params.maxPositions} min={1} max={41} onChange={(v) => setParams({ ...params, maxPositions: Math.round(v) })} />
        <NumField label="Макс. вес, %" value={params.maxWeightPct} min={5} max={100} onChange={(v) => setParams({ ...params, maxWeightPct: v })} hint="Потолок доли одной бумаги в капитале" />
        <NumField label="Шаг усреднения, %" value={params.avgStepPct} min={1} max={50} onChange={(v) => setParams({ ...params, avgStepPct: v })} hint="Падение закрытия от средней входа, дающее доливку" />
        <NumField label="Макс. доливок" value={params.maxAdds} min={0} max={10} onChange={(v) => setParams({ ...params, maxAdds: Math.round(v) })} />
        <NumField label="Тейк от средней, %" value={params.tpPct} min={2} max={100} onChange={(v) => setParams({ ...params, tpPct: v })} />
        <NumField label="Тайм-стоп, баров" value={params.timeStopBars} min={0} max={500} onChange={(v) => setParams({ ...params, timeStopBars: Math.round(v) })} hint="0 = без тайм-стопа (бэктест: тайм-стопы режут усреднение в минус)" />
        <NumField label="Комиссия, bp/стор." value={params.commBps} min={0} max={100} onChange={(v) => setParams({ ...params, commBps: v })} />
        <NumField label="НДФЛ на дивы, %" value={params.divTaxPct} min={0} max={35} onChange={(v) => setParams({ ...params, divTaxPct: v })} />
        <div className="flex flex-col gap-1 justify-center">
          <ToggleField label="Дивиденды" value={params.includeDividends} onChange={(v) => setParams({ ...params, includeDividends: v })} hint="Учитывать дивиденды (за вычетом НДФЛ) в капитале" />
        </div>
        <div className="flex flex-col gap-1 justify-center">
          <ToggleField label="Фильтр: корзина > SMA50" value={params.filterBasket} onChange={(v) => setParams({ ...params, filterBasket: v })} hint="Новые входы только когда равновзвешенная корзина вселенной выше своей SMA50" />
          <ToggleField label="Фильтр: бумага > SMA20" value={params.filterSymbol} onChange={(v) => setParams({ ...params, filterSymbol: v })} hint="Новые входы только когда закрытие бумаги выше своей SMA20" />
        </div>
      </div>

      {/* загрузка / ошибка */}
      {!data && loading && (
        <div className="space-y-1.5">
          <Skeleton className="h-16 w-full" />
          <p className="text-[10px] text-zinc-500">
            Первый расчёт собирает историю 41 бумаги и прогоняет движок (~40–90 сек). Дальше — кеш на 10 минут.
          </p>
        </div>
      )}
      {error && <p className="text-[11px] text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-md px-2 py-1.5">{error}</p>}

      {/* статистика */}
      {s && meta && (
        <div className="grid grid-cols-3 gap-1.5">
          <StatCard label="Итог" value={fmtPct(s.totalReturnPct)} tone={s.totalReturnPct >= 0 ? 'teal' : 'rose'} hint="Общая доходность за период бэктеста" />
          <StatCard label="CAGR" value={s.cagrPct != null ? fmtPct(s.cagrPct) : '—'} tone="teal" hint="Годовая сложная доходность" />
          <StatCard label="Max просадка" value={fmtPct(s.maxDrawdownPct, false)} tone="rose" hint="Максимальное падение капитала от пика (без стоп-лосса!)" />
          <StatCard label="Корзина 41" value={s.basketReturnPct != null ? fmtPct(s.basketReturnPct) : '—'} tone="zinc" hint="Равновзвешенная корзина вселенной за тот же период (бенчмарк)" />
          <StatCard label="Sharpe" value={s.sharpe != null ? s.sharpe.toFixed(2) : '—'} hint="Дневные доходности, ×√252" />
          <StatCard label="Sortino" value={s.sortino != null ? s.sortino.toFixed(2) : '—'} />
          <StatCard label="Сделок закрыто" value={String(s.nTrades)} hint="Закрытые сделки — выход только по тейку/тайм-стопу" />
          <StatCard label="Винрейт закрытых" value={`${s.winRatePct.toFixed(0)}%`} tone="amber" hint="Почти всегда 100%: без стопа убыточные сделки не закрываются, а висят в «портфеле сейчас»" />
          <StatCard label="Профит-фактор" value={s.profitFactor != null ? s.profitFactor.toFixed(2) : '—'} />
          <StatCard label="Доливок всего" value={String(s.totalAdds)} hint="Сколько раз система усреднялась" />
          <StatCard label="Средняя ниже входа" value={s.avgImprovePct != null ? `−${s.avgImprovePct.toFixed(1)}%` : '—'} tone="teal" hint="Насколько доливки в среднем снизили цену входа закрытых сделок" />
          <StatCard label="Ср. удержание" value={s.avgHoldBars != null ? `${s.avgHoldBars.toFixed(0)} дн` : '—'} />
          <StatCard label="Дивиденды (после НДФЛ)" value={fmtRub(s.totalDividends)} tone="amber" />
          <StatCard label="Комиссии" value={fmtRub(s.totalCommissions)} />
          <StatCard label="Ср. экспозиция" value={s.avgExposurePct != null ? `${s.avgExposurePct.toFixed(0)}%` : '—'} hint="Средняя доля капитала в позициях" />
          <StatCard label="Позиций сейчас" value={String(s.nHoldings)} hint="Открытые позиции системы на последнем баре" />
          <StatCard label="В бумагах / кэш" value={`${fmtRub(s.investedNowRub)} / ${fmtRub(s.cashNowRub)}`} />
        </div>
      )}

      {/* кривая капитала + просадка */}
      {data && (
        <div className="space-y-1.5">
          <div className="text-[11px] text-zinc-400 font-medium">Кривая капитала и просадка</div>
          <EquityChart equity={data.equity} basketReturnPct={data.stats.basketReturnPct} />
          <DrawdownChart drawdown={data.drawdown} />
        </div>
      )}

      {/* помесячно */}
      {data && data.monthly.length > 0 && (
        <div className="space-y-1">
          <div className="text-[11px] text-zinc-400 font-medium">Доходность по месяцам, %</div>
          <MonthlyHeatmap monthly={data.monthly} />
        </div>
      )}

      {/* сигналы сейчас */}
      {data && (
        <div className="space-y-2">
          <div className="text-[11px] text-zinc-400 font-medium">Сигналы сейчас</div>

          {/* где купить */}
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-2">
            <div className="text-[11px] text-teal-300 font-medium mb-1">Где купить — свежие MEGA_UP</div>
            {data.entrySignals.length === 0 ? (
              <p className="text-[10px] text-zinc-500">На последнем подтверждённом баре ({fmtDate(meta?.toMs)}) новых MEGA_UP нет. Лента сигналов — во вкладке «Сигналы».</p>
            ) : (
              <table className="w-full text-[11px]">
                <tbody>
                  {data.entrySignals.map((sg: EntrySignalNow) => (
                    <tr
                      key={sg.symbolId}
                      className="cursor-pointer hover:bg-zinc-800/50"
                      onClick={() => onPickSymbol(sg.symbolId)}
                      title="Клик — открыть график бумаги"
                    >
                      <td className="py-1 pr-2 font-medium text-zinc-100 whitespace-nowrap">{sg.ticker}</td>
                      <td className="py-1 pr-2 text-zinc-400 whitespace-nowrap">{sg.name}</td>
                      <td className="py-1 pr-2 text-right tabular-nums text-zinc-300">{fmtPrice(sg.price)}</td>
                      <td className="py-1 pr-2 text-right tabular-nums text-zinc-500">{fmtDate(sg.signalTime)}</td>
                      <td className="py-1 pr-2 text-right">
                        {sg.probWin != null ? (
                          <Badge variant="outline" className={`text-[9px] px-1 h-4 ${sg.probWin >= 0.5 ? 'text-teal-300 border-teal-800' : 'text-zinc-400 border-zinc-700'}`}>
                            P(win) {(sg.probWin * 100).toFixed(0)}%
                          </Badge>
                        ) : (
                          <span className="text-[9px] text-zinc-600">P(win) —</span>
                        )}
                      </td>
                      <td className="py-1 text-right text-[9px]">
                        {sg.held ? (
                          <span className="text-amber-300">уже в портфеле</span>
                        ) : (
                          <>
                            {rp.filterBasket && <span className={sg.basketOk ? 'text-teal-300' : 'text-rose-300'}>корзина{sg.basketOk ? '✓' : '✗'}</span>}
                            {rp.filterSymbol && <span className={`ml-1 ${sg.symOk ? 'text-teal-300' : 'text-rose-300'}`}>SMA20{sg.symOk ? '✓' : '✗'}</span>}
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {/* где усреднить */}
          <div className="rounded-lg border border-amber-900/60 bg-amber-500/5 p-2">
            <div className="text-[11px] text-amber-300 font-medium mb-1">Где усреднить — позиции ниже порога</div>
            {data.avgSignals.length === 0 ? (
              <p className="text-[10px] text-zinc-500">
                Сейчас ни одна позиция системы не ниже порога усреднения ({rp.avgStepPct}% от средней) — или лимит доливок исчерпан.
              </p>
            ) : (
              <table className="w-full text-[11px]">
                <tbody>
                  {data.avgSignals.map((sg: AvgSignalNow) => (
                    <tr
                      key={sg.symbolId}
                      className="cursor-pointer hover:bg-zinc-800/50"
                      onClick={() => onPickSymbol(sg.symbolId)}
                      title="Клик — открыть график бумаги"
                    >
                      <td className="py-1 pr-2 font-medium text-zinc-100 whitespace-nowrap">{sg.ticker}</td>
                      <td className="py-1 pr-2 text-zinc-500 whitespace-nowrap">средняя {fmtPrice(sg.avgEntry)}</td>
                      <td className="py-1 pr-2 text-zinc-500 whitespace-nowrap">цена {fmtPrice(sg.lastClose)}</td>
                      <td className="py-1 pr-2 text-right tabular-nums text-rose-300">{fmtPct(sg.dropPct)}</td>
                      <td className="py-1 pr-2 text-right text-[10px] text-zinc-500 whitespace-nowrap">доливок ост. {sg.addsLeft}</td>
                      <td className="py-1 text-right tabular-nums text-amber-300 whitespace-nowrap">≈{fmtRub(sg.nextTrancheRub)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {/* портфель сейчас */}
      {data && (
        <div className="space-y-1">
          <div className="text-[11px] text-zinc-400 font-medium">Портфель сейчас — {data.holdings.length} поз.</div>
          {data.holdings.length === 0 ? (
            <p className="text-[10px] text-zinc-500">Система вне рынка — закрытых позиций нет.</p>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-zinc-800">
              <table className="w-full text-[10px]">
                <thead>
                  <tr className="bg-zinc-900/80 text-zinc-500">
                    <th className="text-left font-normal px-1.5 py-1">Тикер</th>
                    <th className="text-right font-normal px-1 py-1">Средняя</th>
                    <th className="text-right font-normal px-1 py-1">Цена</th>
                    <th className="text-right font-normal px-1 py-1">Тек. %</th>
                    <th className="text-right font-normal px-1 py-1">Вес</th>
                    <th className="text-right font-normal px-1 py-1">Доливок</th>
                    <th className="text-right font-normal px-1 py-1">Триггер уср.</th>
                    <th className="text-left font-normal px-1.5 py-1">Статус</th>
                  </tr>
                </thead>
                <tbody>
                  {data.holdings.map((h: InvestHolding) => (
                    <tr
                      key={h.symbolId}
                      className="border-t border-zinc-800/70 cursor-pointer hover:bg-zinc-800/50"
                      onClick={() => onPickSymbol(h.symbolId)}
                    >
                      <td className="px-1.5 py-1 font-medium text-zinc-100">{h.ticker}</td>
                      <td className="px-1 py-1 text-right tabular-nums text-zinc-300">{fmtPrice(h.avgEntry)}</td>
                      <td className="px-1 py-1 text-right tabular-nums text-zinc-300">{fmtPrice(h.lastClose)}</td>
                      <td className={`px-1 py-1 text-right tabular-nums ${h.unrealizedPct >= 0 ? 'text-teal-300' : 'text-rose-300'}`}>{fmtPct(h.unrealizedPct)}</td>
                      <td className="px-1 py-1 text-right tabular-nums text-zinc-500">{h.weightPct.toFixed(1)}%</td>
                      <td className="px-1 py-1 text-right tabular-nums text-zinc-400">{h.adds}/{h.adds + h.addsLeft}</td>
                      <td className="px-1 py-1 text-right tabular-nums text-zinc-500">{fmtPrice(h.avgTriggerPrice)}</td>
                      <td className="px-1.5 py-1">
                        {h.avgNow ? (
                          <span className="text-amber-300">усреднять</span>
                        ) : h.addsLeft === 0 ? (
                          <span className="text-zinc-600">лимит доливок</span>
                        ) : (
                          <span className="text-zinc-500">держать (тейк {fmtPrice(h.tpPrice)})</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* мои позиции */}
      <div className="space-y-1.5 rounded-lg border border-zinc-800 bg-zinc-900/40 p-2">
        <div className="flex items-center gap-1.5">
          <Wallet className="w-3 h-3 text-teal-300" aria-hidden="true" />
          <span className="text-[11px] text-zinc-300 font-medium">Мои позиции — калькулятор усреднения</span>
        </div>
        <p className="text-[10px] text-zinc-500 leading-snug">
          Локальный список (сохраняется в браузере, на сервер не уходит). «Пора усреднять» — цена ниже средней входа на выбранный шаг.
        </p>
        {myPositions.length > 0 && (
          <table className="w-full text-[10px]">
            <tbody>
              {myPositions.map((mp) => {
                const lc = closeBySymbol.get(mp.symbolId)
                const trig = mp.avgPrice * (1 - rp.avgStepPct / 100)
                const now = lc ? lc.close <= trig : false
                const chg = lc ? (lc.close / mp.avgPrice - 1) * 100 : null
                return (
                  <tr key={mp.symbolId} className="border-t border-zinc-800/70">
                    <td className="py-1 pr-1.5 font-medium text-zinc-100 cursor-pointer hover:text-teal-300" onClick={() => lc && onPickSymbol(mp.symbolId)}>{lc?.ticker ?? mp.symbolId.replace('moex:', '')}</td>
                    <td className="py-1 pr-1.5 text-right tabular-nums text-zinc-400">средняя {fmtPrice(mp.avgPrice)}</td>
                    <td className="py-1 pr-1.5 text-right tabular-nums text-zinc-300">{lc ? fmtPrice(lc.close) : '—'}</td>
                    <td className={`py-1 pr-1.5 text-right tabular-nums ${chg != null && chg < 0 ? 'text-rose-300' : 'text-teal-300'}`}>{chg != null ? fmtPct(chg) : '—'}</td>
                    <td className="py-1 pr-1.5 text-right tabular-nums text-zinc-500">триггер {fmtPrice(trig)}</td>
                    <td className="py-1 pr-1.5 text-right">
                      {now ? <span className="text-amber-300 font-medium">пора усреднять ≈{fmtRub((rp.capital * rp.tranchePct) / 100)}</span> : <span className="text-zinc-600">ждать</span>}
                    </td>
                    <td className="py-1 text-right">
                      <button
                        className="text-zinc-600 hover:text-rose-300 text-[11px] px-1 h-6"
                        aria-label={`Удалить ${mp.symbolId}`}
                        onClick={() => saveMy(myPositions.filter((x) => x.symbolId !== mp.symbolId))}
                      >
                        ✕
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
        <div className="flex flex-wrap gap-1.5 items-end">
          <label className="flex flex-col gap-0.5">
            <span className="text-[10px] text-zinc-500">Тикер</span>
            <select
              value={myTicker}
              onChange={(e) => setMyTicker(e.target.value)}
              className="h-8 rounded-md border border-zinc-800 bg-zinc-900 px-1.5 text-[11px] text-zinc-200"
            >
              <option value="">—</option>
              {(data?.lastCloses ?? []).map((c) => (
                <option key={c.symbolId} value={c.symbolId}>{c.ticker}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-0.5">
            <span className="text-[10px] text-zinc-500">Средняя цена, ₽</span>
            <input
              type="number"
              value={myPrice}
              onChange={(e) => setMyPrice(e.target.value)}
              placeholder="0.00"
              className="h-8 w-24 rounded-md border border-zinc-800 bg-zinc-900 px-2 text-[11px] tabular-nums text-zinc-200"
            />
          </label>
          <Button
            variant="outline"
            size="sm"
            className="h-8 px-2 text-[11px] border-zinc-800 bg-zinc-900 hover:bg-zinc-800"
            onClick={() => {
              const price = Number(myPrice)
              if (!myTicker || !Number.isFinite(price) || price <= 0) return
              if (myPositions.some((p) => p.symbolId === myTicker)) return
              saveMy([...myPositions, { symbolId: myTicker, avgPrice: price }])
              setMyTicker('')
              setMyPrice('')
            }}
          >
            Добавить
          </Button>
        </div>
      </div>

      {/* сделки */}
      {data && data.trades.length > 0 && (
        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <div className="text-[11px] text-zinc-400 font-medium">Закрытые сделки — {data.trades.length}</div>
            <button className="text-[10px] text-teal-300 hover:text-teal-200 h-7 px-1" onClick={tradesCsv}>
              CSV
            </button>
          </div>
          <div className="overflow-x-auto rounded-lg border border-zinc-800 max-h-72 overflow-y-auto">
            <table className="w-full text-[10px]">
              <thead className="sticky top-0">
                <tr className="bg-zinc-900 text-zinc-500">
                  <th className="text-left font-normal px-1.5 py-1">Тикер</th>
                  <th className="text-right font-normal px-1 py-1">Вход</th>
                  <th className="text-right font-normal px-1 py-1">Дол.</th>
                  <th className="text-right font-normal px-1 py-1">Средняя</th>
                  <th className="text-right font-normal px-1 py-1">Выход</th>
                  <th className="text-right font-normal px-1 py-1">Прич.</th>
                  <th className="text-right font-normal px-1 py-1">PnL %</th>
                  <th className="text-right font-normal px-1 py-1">PnL ₽</th>
                  <th className="text-right font-normal px-1 py-1">Дивы</th>
                  <th className="text-right font-normal px-1.5 py-1">Дн.</th>
                </tr>
              </thead>
              <tbody>
                {[...data.trades].reverse().map((t: InvestTrade) => (
                  <tr
                    key={`${t.symbolId}-${t.exitTime}`}
                    className="border-t border-zinc-800/70 cursor-pointer hover:bg-zinc-800/50"
                    onClick={() => onPickSymbol(t.symbolId)}
                  >
                    <td className="px-1.5 py-1 font-medium text-zinc-100">{t.ticker}</td>
                    <td className="px-1 py-1 text-right tabular-nums text-zinc-400">{fmtDate(t.entryTime)}</td>
                    <td className="px-1 py-1 text-right tabular-nums text-zinc-400">{t.adds}</td>
                    <td className="px-1 py-1 text-right tabular-nums text-zinc-300">{fmtPrice(t.avgEntry)}</td>
                    <td className="px-1 py-1 text-right tabular-nums text-zinc-400">{fmtDate(t.exitTime)}</td>
                    <td className="px-1 py-1 text-right text-zinc-500">{t.exitReason === 'tp' ? 'тейк' : 'время'}</td>
                    <td className={`px-1 py-1 text-right tabular-nums ${t.pnl > 0 ? 'text-teal-300' : 'text-rose-300'}`}>{fmtPct(t.pnlPct)}</td>
                    <td className={`px-1 py-1 text-right tabular-nums ${t.pnl > 0 ? 'text-teal-300' : 'text-rose-300'}`}>{fmtSignedRub(t.pnl)}</td>
                    <td className="px-1 py-1 text-right tabular-nums text-amber-300/80">{t.dividends > 0 ? fmtRub(t.dividends) : '—'}</td>
                    <td className="px-1.5 py-1 text-right tabular-nums text-zinc-500">{t.holdBars}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* честные подписи */}
      {meta && (
        <p className="text-[9px] text-zinc-600 leading-snug border-t border-zinc-800/60 pt-2">
          Бэктест: {fmtDate(meta.fromMs)}–{fmtDate(meta.toMs)}, {meta.symbols} бумаг замороженной вселенной, {meta.tradingDays} торговых дней,
          комиссия {rp.commBps} bp с каждой стороны, дивиденды за вычетом НДФЛ {rp.divTaxPct}% ({meta.divsMatched} событий, из них
          нормализовано под сплиты {meta.divsAdjusted}). Без стоп-лосса: закрытые сделки почти всегда «в плюс» — убытки копятся в открытых
          позициях, следите за просадкой и «портфелем сейчас». Прошлые результаты не гарантируют будущих. Не является инвестиционной рекомендацией.
        </p>
      )}
    </div>
  )
}
