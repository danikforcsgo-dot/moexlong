'use client'

// Provider status card for the Setup tab: live state of the market-data
// providers (Finam primary / T-Bank reserve) as observed by the running
// server — not a synthetic health page. The user asked to SEE the Tinkoff
// API status; this card shows it honestly: state badge, last ok/fail time,
// the classified failure reason (no token / rejected / network) and a
// «Проверить сейчас» button that fires one light probe per provider.

import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchJsonSafe } from '@/lib/client-fetch'
import { SectionTitle } from '@/components/engine/param-row'
import { RefreshCw } from 'lucide-react'

interface ProviderStatus {
  id: 'finam' | 'tinkoff'
  primary: boolean
  configured: boolean
  state: 'ok' | 'paused' | 'no-token' | 'auth' | 'other' | 'idle'
  detail: string
  lastOkAt: number | null
  lastFailAt: number | null
}

interface ProbeResult {
  id: 'finam' | 'tinkoff'
  ok: boolean
  ms: number
  detail: string
}

interface Resp {
  ts: number
  providers: ProviderStatus[]
  probes?: ProbeResult[]
}

const META: Record<ProviderStatus['id'], { name: string; role: string }> = {
  finam: { name: 'Финам Trade API', role: 'основной провайдер' },
  tinkoff: { name: 'Т-Банк Invest API', role: 'резервный провайдер' },
}

const BADGE: Record<ProviderStatus['state'], { label: string; cls: string }> = {
  ok: { label: 'ЖИВОЙ', cls: 'bg-teal-500/15 text-teal-300 border-teal-500/30' },
  paused: { label: 'ПАУЗА', cls: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
  'no-token': { label: 'КЛЮЧ НЕ ЗАДАН', cls: 'bg-zinc-500/15 text-zinc-400 border-zinc-600/40' },
  auth: { label: 'ТОКЕН ОТКЛОНЁН', cls: 'bg-red-500/15 text-red-300 border-red-500/30' },
  other: { label: 'НЕДОСТУПЕН', cls: 'bg-red-500/15 text-red-300 border-red-500/30' },
  idle: { label: 'ОЖИДАНИЕ', cls: 'bg-zinc-500/15 text-zinc-400 border-zinc-600/40' },
}

function timeAgo(ts: number | null): string {
  if (!ts) return '—'
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (s < 5) return 'только что'
  if (s < 60) return `${s} с назад`
  const m = Math.round(s / 60)
  if (m < 60) return `${m} мин назад`
  return `${Math.round(m / 60)} ч назад`
}

export function ProvidersStatus() {
  const [data, setData] = useState<Resp | null>(null)
  const [probing, setProbing] = useState(false)
  const alive = useRef(true)

  const load = useCallback(async (withProbe = false) => {
    try {
      const resp = await fetchJsonSafe<Resp>(`/api/providers${withProbe ? '?probe=1' : ''}`, {
        timeoutMs: withProbe ? 25_000 : 10_000,
        retries: 0,
      })
      if (alive.current && resp && Array.isArray(resp.providers)) setData(resp)
    } catch {
      // status stays on the last known state; the next poll retries
    }
  }, [])

  useEffect(() => {
    alive.current = true
    // deferred to a macrotask: load() flips state after its fetch resolves, but
    // the rule flags any sync setState reachable from the effect body
    // (react-hooks/set-state-in-effect) — same pattern as dividends-tab
    const t = setTimeout(() => void load(false), 0)
    const poll = setInterval(() => void load(false), 30_000)
    return () => {
      alive.current = false
      clearTimeout(t)
      clearInterval(poll)
    }
  }, [load])

  const probe = () => {
    setProbing(true)
    void load(true).finally(() => setProbing(false))
  }

  const rows = data?.providers ?? []

  return (
    <div>
      <SectionTitle>Провайдеры данных</SectionTitle>
      <div className="space-y-2">
        {rows.length === 0 && (
          <div className="text-[10px] text-zinc-500 py-2">Загрузка статуса провайдеров…</div>
        )}
        {rows.map((p) => {
          const meta = META[p.id]
          const badge = BADGE[p.state] ?? BADGE.idle
          const pr = data?.probes?.find((x) => x.id === p.id)
          return (
            <div
              key={p.id}
              className="rounded-md border border-zinc-800 bg-zinc-900/60 px-3 py-2"
              role="status"
              aria-label={`Статус провайдера ${meta.name}: ${badge.label}`}
            >
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[11px] font-semibold text-zinc-200">{meta.name}</span>
                <span
                  className={`text-[9px] font-bold px-1.5 py-0.5 rounded border ${badge.cls}`}
                >
                  {badge.label}
                </span>
                {p.primary ? (
                  <span className="text-[9px] text-teal-400/80 border border-teal-500/30 bg-teal-500/10 px-1 py-px rounded">
                    приоритет 1
                  </span>
                ) : (
                  <span className="text-[9px] text-zinc-500 border border-zinc-700 bg-zinc-800/60 px-1 py-px rounded">
                    резерв
                  </span>
                )}
                {!p.configured && (
                  <span className="text-[9px] text-zinc-500">(ключ не настроен в .env)</span>
                )}
              </div>
              <div className="mt-1 text-[10px] leading-snug text-zinc-500">
                {p.detail}
              </div>
              <div className="mt-0.5 text-[10px] text-zinc-600">
                последний успех: {timeAgo(p.lastOkAt)}
                {p.lastFailAt ? ` · последний отказ: ${timeAgo(p.lastFailAt)}` : ''}
                {pr ? ` · проба: ${pr.ok ? 'ok' : 'fail'} ${pr.ms} мс — ${pr.detail}` : ''}
              </div>
            </div>
          )
        })}
        <div className="flex items-center gap-2 pt-1">
          <button
            type="button"
            onClick={probe}
            disabled={probing}
            className="inline-flex items-center gap-1.5 text-[10px] font-semibold text-teal-300 hover:text-teal-200 disabled:opacity-50 border border-zinc-800 bg-zinc-900/70 rounded px-2 py-1"
            aria-label="Проверить провайдеров сейчас"
          >
            <RefreshCw className={`w-3 h-3 ${probing ? 'animate-spin' : ''}`} aria-hidden />
            {probing ? 'Проверяю…' : 'Проверить сейчас'}
          </button>
          <span className="text-[9px] text-zinc-600">
            автообновление 30 с · проба не тратит квоту рыночных данных
          </span>
        </div>
      </div>
    </div>
  )
}
