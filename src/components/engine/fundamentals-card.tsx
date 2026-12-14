'use client'

// Карточка «Фундаментал» по текущему тикеру: P/E, ROE/ROA, beta, free float,
// капитализация, EPS, дивдоходность, Net Debt/EBITDA, 52 недели.
// Данные: GET /api/fundamentals?secid={TICKER} → T-Bank Invest API
// (InstrumentsService/GetAssetFundamentals). Сервер кеширует ответ 12 ч;
// клиент дублирует module-level cache по тикеру (паттерн use-dividends.ts),
// чтобы переключение вкладок Setup/Дивы не рефетчило.
//
// Честность: null-поля рендерятся «—», пустой fundamentals — честный пустой
// блок, сбой провайдера (HTTP 502 с {error}) — amber-текст без синтетики.
// Ошибки в кеш не пишутся: следующий маунт даст провайдеру ещё одну попытку.

import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { fetchJsonSafe } from '@/lib/client-fetch'
import { Landmark } from 'lucide-react'
import { useEffect, useState } from 'react'

/** Контракт TinkoffFundamentals (клиентская копия, src/lib не трогаем). */
interface TinkoffFundamentals {
  assetUid: string
  currency: string
  marketCapitalization: number | null
  beta: number | null
  freeFloat: number | null
  peRatioTtm: number | null
  roe: number | null
  roa: number | null
  epsTtm: number | null
  dividendYieldTtm: number | null
  forwardDividendYield: number | null
  sharesOutstanding: number | null
  high52: number | null
  low52: number | null
  netDebtToEbitda: number | null
  evToEbitda: number | null
}

interface FundamentalsResponse {
  ticker: string
  fundamentals: TinkoffFundamentals | null
  source: 't-bank' | 'none'
  fetchedAt: number
}

/** state привязан к тикеру: render-guard отсекает payload предыдущего тикера при смене. */
interface CardState {
  ticker: string
  payload: FundamentalsResponse | null
  error: string | null
}

const cache = new Map<string, CardState>()
const inflight = new Map<string, Promise<CardState>>()

/** 'moex:SBER ' → 'SBER' (без префикса, латиница, uppercase — как ждёт маршрут). */
function normTicker(t: string): string {
  return t.trim().replace(/^moex:/i, '').toUpperCase()
}

async function loadFundamentals(secid: string): Promise<CardState> {
  try {
    const data = await fetchJsonSafe<FundamentalsResponse>(
      `/api/fundamentals?secid=${encodeURIComponent(secid)}`,
      { timeoutMs: 15_000, retries: 1 },
    )
    if (data && data.ticker === secid && 'fundamentals' in data) {
      const state: CardState = { ticker: secid, payload: data, error: null }
      cache.set(secid, state)
      return state
    }
    const msg = data && typeof (data as unknown as { error?: unknown }).error === 'string'
      ? (data as unknown as { error: string }).error
      : 'Пустой или некорректный ответ сервера'
    return { ticker: secid, payload: null, error: msg }
  } catch (e) {
    // fetchJsonSafe уже вытащил поле error из JSON-тела 502 в message —
    // показываем его как есть, честная деградация провайдера
    return {
      ticker: secid,
      payload: null,
      error: e instanceof Error ? e.message : 'Не удалось загрузить фундаментал',
    }
  }
}

/* ───────────────────────── форматирование (ru-RU) ───────────────────────── */

function isNum(v: number | null | undefined): v is number {
  return v != null && Number.isFinite(v)
}

/** 5.98e12 → '5,98 трлн ₽'; 62.4e9 → '62,4 млрд ₽'; иначе локаль + ' ₽' */
function fmtCap(v: number | null | undefined): string {
  if (!isNum(v) || v <= 0) return '—'
  if (v >= 1e12) {
    return `${(v / 1e12).toLocaleString('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} трлн ₽`
  }
  if (v >= 1e9) {
    return `${(v / 1e9).toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: 1 })} млрд ₽`
  }
  return `${v.toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽`
}

/** проценты, 1–2 знака; zeroAsNoData: 0 = «нет данных» у Т-Банка → '—' */
function fmtPct(v: number | null | undefined, zeroAsNoData = false): string {
  if (!isNum(v)) return '—'
  if (zeroAsNoData && v === 0) return '—'
  return `${v.toLocaleString('ru-RU', { minimumFractionDigits: 1, maximumFractionDigits: 2 })}%`
}

/** freeFloat — ДОЛЯ 0..1 → проценты без хвостовых нулей */
function fmtFreeFloat(v: number | null | undefined): string {
  if (!isNum(v)) return '—'
  return `${(v * 100).toLocaleString('ru-RU', { maximumFractionDigits: 1 })}%`
}

/** 328.24 → '328,24'; null → '—' */
function fmtPrice(v: number | null | undefined): string {
  if (!isNum(v)) return '—'
  return v.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** 2 знака */
function fmt2(v: number | null | undefined): string {
  return fmtPrice(v)
}

function MetricCell({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className="min-w-0">
      <div className="text-zinc-500 text-[10px] leading-none">{label}</div>
      <div className="text-zinc-200 text-[11px] tabular-nums mt-1 truncate" title={title ?? value}>
        {value}
      </div>
    </div>
  )
}

function MetricsSkeleton() {
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-3 gap-y-2.5" aria-label="Загрузка фундаментала">
      {[0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => (
        <div key={i} className="space-y-1.5">
          <Skeleton className="h-2.5 w-16" />
          <Skeleton className="h-3 w-12" />
        </div>
      ))}
    </div>
  )
}

/* ─────────────────────────────── component ─────────────────────────────── */

/** Параллельная проводка передаёт symbolId (может быть 'moex:XXX' и null) —
 * компонент принимает оба имени и нормализует сам; пусто → карточка не рендерится. */
interface FundamentalsCardProps {
  ticker?: string | null
  symbolId?: string | null
}

export function FundamentalsCard({ ticker, symbolId }: FundamentalsCardProps) {
  const raw = ticker ?? symbolId ?? ''
  const [state, setState] = useState<CardState | null>(() => cache.get(normTicker(raw)) ?? null)

  useEffect(() => {
    const secid = normTicker(raw)
    if (!secid) return
    let alive = true
    const apply = (s: CardState): void => {
      if (alive) setState(s)
    }
    const pending = inflight.get(secid)
    if (pending) {
      void pending.then(apply)
      return () => {
        alive = false
      }
    }
    const cached = cache.get(secid)
    if (cached) {
      // микротаск вместо синхронного setState в теле эффекта
      // (react-hooks/set-state-in-effect — паттерн use-dividends.ts)
      void Promise.resolve().then(() => apply(cached))
      return () => {
        alive = false
      }
    }
    const task = loadFundamentals(secid)
    inflight.set(secid, task)
    void task.then(apply).finally(() => {
      inflight.delete(secid)
    })
    return () => {
      alive = false
    }
  }, [raw])

  // render-level guard: при смене тикера state ещё держит payload предыдущего —
  // показ скора чужого тикера был бы гонкой (как в use-dividends.ts)
  const secid = normTicker(raw)
  if (!secid) return null
  const shown = state && state.ticker === secid ? state : null
  const f = shown?.payload?.fundamentals ?? null

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 space-y-2">
      {/* header */}
      <div className="flex items-center gap-1.5">
        <Landmark className="w-3.5 h-3.5 text-teal-400 shrink-0" aria-hidden />
        <span className="text-[12px] font-semibold text-zinc-200 truncate">Фундаментал {secid}</span>
        <Badge variant="outline" className="text-[9px] px-1.5 py-0 border-zinc-700 text-zinc-400 ml-auto shrink-0">
          Т-Банк API
        </Badge>
      </div>

      {/* первая загрузка */}
      {shown === null && <MetricsSkeleton />}

      {/* сбой провайдера: честная деградация, без синтетики */}
      {shown?.error && (
        <div className="text-[10px] text-amber-300/80 leading-snug" role="alert">
          {shown.error}
        </div>
      )}

      {/* бумага без фундаментала: легитимный ответ, не ошибка */}
      {shown && !shown.error && f === null && (
        <div className="text-[11px] text-zinc-500 leading-snug py-1">
          Т-Банк не возвращает фундаментал по этой бумаге
        </div>
      )}

      {f !== null && (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-3 gap-y-2.5">
          <MetricCell label="P/E (TTM)" value={fmt2(f.peRatioTtm)} />
          <MetricCell label="ROE" value={fmtPct(f.roe)} />
          <MetricCell label="ROA" value={fmtPct(f.roa)} />
          <MetricCell label="Beta" value={fmt2(f.beta)} />
          <MetricCell label="Free Float" value={fmtFreeFloat(f.freeFloat)} />
          <MetricCell label="Капитализация" value={fmtCap(f.marketCapitalization)} />
          <MetricCell label="EPS (TTM)" value={isNum(f.epsTtm) ? `${fmt2(f.epsTtm)} ₽` : '—'} />
          <MetricCell label="Див. доходность (TTM)" value={fmtPct(f.dividendYieldTtm, true)} />
          <MetricCell
            label="Net Debt/EBITDA"
            // 0 у Т-Банка почти всегда «нет данных», не честный ноль
            value={isNum(f.netDebtToEbitda) && f.netDebtToEbitda !== 0 ? fmt2(f.netDebtToEbitda) : '—'}
          />
          <MetricCell
            label="52 нед. (макс/мин)"
            value={`${fmtPrice(f.high52)} / ${fmtPrice(f.low52)}`}
            title="Максимум / минимум за 52 недели"
          />
        </div>
      )}

      {/* foot */}
      <div className="text-[10px] text-zinc-600 leading-snug">
        Источник: Т-Банк Invest API (GetAssetFundamentals), кеш 12 ч. Пусто — Т-Банк не заполняет эту бумагу.
      </div>
    </div>
  )
}
