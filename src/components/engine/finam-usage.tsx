'use client'

// Finam quota/session/report card for the Setup tab.
//
// Пользователь запросил (2026-12-13) видимость квот (usage), прав сессии и
// брокерских отчётов Финама. Карточка читает /api/finam-usage (60 с опрос)
// и умеет запустить отчёт POST /api/finam-report с поллингом статуса до
// готовности. Всё честно: ошибка провайдера/квоты — текст с причиной,
// никаких заглушек. Read-only токен без торговых счетов получает точное
// объяснение от сервера (503) — карточка показывает его как есть.

import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchJsonSafe } from '@/lib/client-fetch'
import { SectionTitle } from '@/components/engine/param-row'
import { FileText, RefreshCw } from 'lucide-react'

interface Quota {
  name: string
  limit: number
  remaining: number
  resetTime: string | null
}

interface SessionInfo {
  createdAt: string
  expiresAt: string
  readonly: boolean
  accountIds: string[]
  permissions: Array<{ mic: string; quoteLevel: string; delayMinutes: number }>
}

interface UsageResp {
  quotas: Quota[]
  session: SessionInfo | null
  usageError: string | null
  sessionError: string | null
  ts: number
}

interface ReportInfo {
  reportId: string
  status: 'NOT_FOUND' | 'PENDING' | 'IN_PROGRESS' | 'SUCCESS' | 'ERROR' | 'UNKNOWN'
  dateBegin: string | null
  dateEnd: string | null
  accountId: string
  url: string
}

const STATUS_RU: Record<ReportInfo['status'], string> = {
  NOT_FOUND: 'не найден',
  PENDING: 'в очереди',
  IN_PROGRESS: 'генерируется',
  SUCCESS: 'готов',
  ERROR: 'ошибка генерации',
  UNKNOWN: 'статус неизвестен',
}

/** Короткое имя квоты: 'ReportsService.getAccountReportInfo' → 'ReportsService.getAccountReportInfo'
 *  оставляем как есть (имя метода = квота), но в одну строку мельче. */
function shortQuota(name: string): string {
  return name.replace(/^([A-Za-z]+Service)\./, '$1·')
}

function fmtReset(iso: string | null): string {
  if (!iso) return 'окно не начато'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  const s = Math.max(0, Math.round((ms - Date.now()) / 1000))
  if (s < 90) return `сброс через ${s} с`
  return `сброс через ${Math.round(s / 60)} мин`
}

export function FinamUsageCard() {
  const [data, setData] = useState<UsageResp | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const alive = useRef(true)

  // отчёты: ид + статус + опросник
  const [reportBusy, setReportBusy] = useState(false)
  const [reportError, setReportError] = useState<string | null>(null)
  const [report, setReport] = useState<ReportInfo | null>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const load = useCallback(async () => {
    try {
      const resp = await fetchJsonSafe<UsageResp>('/api/finam-usage', { timeoutMs: 12_000, retries: 0 })
      if (alive.current) {
        setData(resp)
        setLoadError(null)
      }
    } catch (e) {
      if (alive.current) setLoadError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    alive.current = true
    // deferred to a macrotask: load() flips state after its fetch resolves,
    // но правило react-hooks/set-state-in-effect требует несинхронного пути
    // (тот же паттерн, что в providers-status)
    const t = setTimeout(() => void load(), 0)
    const poll = setInterval(() => void load(), 60_000)
    return () => {
      alive.current = false
      clearTimeout(t)
      clearInterval(poll)
      if (pollRef.current) clearInterval(pollRef.current)
    }
  }, [load])

  const requestReport = async () => {
    setReportBusy(true)
    setReportError(null)
    let reportId = ''
    try {
      const started = await fetchJsonSafe<{ reportId: string; days: number }>('/api/finam-report', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ days: 92 }),
        timeoutMs: 20_000,
        retries: 0,
      })
      reportId = started.reportId
    } catch (e) {
      if (alive.current) {
        setReportError(e instanceof Error ? e.message : String(e))
        setReport(null)
        setReportBusy(false)
      }
      return
    }
    // после await компонент мог размонтироваться — не создаём интервал-сироту
    // (cleanup уже прошёл, и этот setInterval жил бы вечно)
    if (!alive.current) return
    setReportBusy(false)
    // поллинг статуса: раз в 4 с, максимум 22 попытки (~88 с), потом честная
    // остановка — в том числе при сетевых ошибках (раньше лимит проверялся
    // только в try, и при 502/сети интервал опрашивал сервер бесконечно)
    let attempts = 0
    let inFlight = false
    const stopPoll = (): void => {
      if (pollRef.current) clearInterval(pollRef.current)
      pollRef.current = null
    }
    if (pollRef.current) clearInterval(pollRef.current)
    pollRef.current = setInterval(async () => {
      if (inFlight) return
      attempts += 1
      if (attempts > 22) {
        stopPoll()
        return
      }
      inFlight = true
      try {
        const st = await fetchJsonSafe<{ info: ReportInfo }>(
          `/api/finam-report?id=${encodeURIComponent(reportId)}`,
          { timeoutMs: 12_000, retries: 0 },
        )
        if (!alive.current) {
          stopPoll()
          return
        }
        setReport(st.info)
        if (st.info.status === 'SUCCESS' || st.info.status === 'ERROR' || attempts >= 22) stopPoll()
      } catch {
        // сетевой сбой/502: лимит попыток всё равно останавливает опрос
        if (attempts >= 22) stopPoll()
      } finally {
        inFlight = false
      }
    }, 4_000)
  }

  const quotas = data?.quotas ?? []
  const session = data?.session ?? null
  // ссылка отчёта приходит от провайдера: разрешаем только https (никаких
  // javascript:/относительных путей в href)
  const safeReportUrl = report && report.status === 'SUCCESS' && /^https:\/\//i.test(report.url) ? report.url : null

  return (
    <div>
      <SectionTitle>Квоты и сессия Финама</SectionTitle>
      <div className="rounded-md border border-zinc-800 bg-zinc-900/60 px-3 py-2 space-y-2">
        {loadError && (
          <div className="text-[10px] text-red-400" role="alert">
            Квоты недоступны: {loadError}
          </div>
        )}
        {!loadError && quotas.length === 0 && !data && (
          <div className="text-[10px] text-zinc-500 py-1">Загрузка квот…</div>
        )}
        {!loadError && data && quotas.length === 0 && data.usageError && (
          <div className="text-[10px] text-amber-400">{data.usageError}</div>
        )}
        {quotas.length > 0 && (
          <div className="space-y-1 max-h-44 overflow-y-auto pr-1" aria-label="Квоты методов Финама">
            {quotas.map((q) => {
              const usedPct = q.limit > 0 ? Math.round(((q.limit - q.remaining) / q.limit) * 100) : 0
              const hot = usedPct >= 80
              return (
                <div key={q.name} className="flex items-center gap-2">
                  <span className="text-[9px] text-zinc-400 font-mono truncate flex-1" title={q.name}>
                    {shortQuota(q.name)}
                  </span>
                  <span className={`text-[9px] tabular-nums ${hot ? 'text-amber-400' : 'text-zinc-500'}`}>
                    {q.remaining}/{q.limit}
                  </span>
                  <span className="w-14 h-1 rounded bg-zinc-800 overflow-hidden shrink-0" aria-hidden>
                    <span
                      className={`block h-full ${hot ? 'bg-amber-400' : 'bg-teal-500'}`}
                      style={{ width: `${Math.min(100, usedPct)}%` }}
                    />
                  </span>
                  <span className="text-[8px] text-zinc-600 w-20 shrink-0">{fmtReset(q.resetTime)}</span>
                </div>
              )
            })}
          </div>
        )}

        {session && (
          <div className="pt-1 border-t border-zinc-800 text-[10px] leading-relaxed text-zinc-400">
            <div>
              Токен сессии до{' '}
              <span className="text-zinc-200">
                {session.expiresAt ? new Date(session.expiresAt).toLocaleTimeString('ru-RU', { hour12: false, timeZone: 'Europe/Moscow' }) : '—'}
              </span>
              {session.readonly && <span className="ml-1 text-zinc-500">(read-only)</span>}
              {' · '}счетов в токене: <span className="text-zinc-200">{session.accountIds.length}</span>
            </div>
            {session.permissions.length > 0 && (
              <div className="text-zinc-500">
                Права данных:{' '}
                {session.permissions
                  .slice(0, 4)
                  .map((p) => `${p.mic}: ${p.quoteLevel.replace(/^QUOTE_LEVEL_/, '')}${p.delayMinutes ? ` (+${p.delayMinutes}м)` : ''}`)
                  .join(', ')}
              </div>
            )}
          </div>
        )}
        {!session && data?.sessionError && (
          <div className="text-[10px] text-amber-400">Сессия: {data.sessionError}</div>
        )}

        {/* Брокерские отчёты: запуск + поллинг + ссылка (когда Финам готовит файл) */}
        <div className="pt-1 border-t border-zinc-800">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void requestReport()}
              disabled={reportBusy || !!pollRef.current}
              className="inline-flex items-center gap-1.5 text-[10px] font-semibold text-teal-300 hover:text-teal-200 disabled:opacity-50 border border-zinc-800 bg-zinc-900/70 rounded px-2 py-1"
              aria-label="Запросить брокерский отчёт за 92 дня"
            >
              <FileText className="w-3 h-3" aria-hidden />
              {reportBusy || pollRef.current ? 'Жду отчёт…' : 'Отчёт за 92 дня'}
            </button>
            <button
              type="button"
              onClick={() => void load()}
              className="inline-flex items-center gap-1 text-[10px] text-zinc-500 hover:text-zinc-300 border border-zinc-800 bg-zinc-900/70 rounded px-2 py-1"
              aria-label="Обновить квоты"
            >
              <RefreshCw className="w-3 h-3" aria-hidden />
              Обновить
            </button>
            <span className="text-[9px] text-zinc-600">квоты: окно ~60 с · автообновление 60 с</span>
          </div>
          {reportError && (
            <div className="mt-1 text-[10px] text-amber-400" role="alert">
              {reportError}
            </div>
          )}
          {report && (
            <div className="mt-1 text-[10px] text-zinc-400">
              Отчёт {report.reportId.slice(0, 12)}… — {STATUS_RU[report.status]}
              {safeReportUrl && (
                <>
                  {' · '}
                  <a
                    href={safeReportUrl}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="text-teal-300 hover:text-teal-200 underline underline-offset-2"
                  >
                    скачать файл
                  </a>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
