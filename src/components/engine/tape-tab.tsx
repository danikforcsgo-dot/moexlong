'use client'

// Вкладка «Стакан и лента»: биржевой стакан L2 + лента сделок с направлением
// (SIDE_BUY/SIDE_SELL) по текущему символу TQBR.
//
// Данные — Финам Trade API (первичный провайдер, директива 2026-12-13):
//   1. WS-поток (live): socket.io-мост mini-services/finam-stream
//      (io('/?XTransformPort=3005') → wss://api.finam.ru/ws) — стакан дельтами,
//      сделки и котировки пушами; на сервере моста стакан лечится REST-снимком
//      раз в 60 с, браузер получает полный снимок на каждое обновление.
//   2. REST-опрос (резерв): /api/orderbook + /api/trades каждые 4 с, когда
//      мост недоступен (падение/перезапуск сервиса, нет соединения).
// Бутстрап-снимок ленты приходит REST'ом: WS INSTRUMENT_TRADES пушит только
// НОВЫЕ сделки, а вне сессии нужен срез прошлой.
//
// Честная деградация: пустой стакан/лента вне сессии — не ошибка, а честные
// данные последней сессии; сбой провайдера — текст с причиной.

import { Badge } from '@/components/ui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { fetchJsonSafe } from '@/lib/client-fetch'
import { findSymbol } from '@/lib/universes'
import { RefreshCw, Wifi, WifiOff } from 'lucide-react'
import { io, type Socket } from 'socket.io-client'
import { useEffect, useRef, useState } from 'react'

interface DepthRow {
  price: number
  size: number
}

interface BookState {
  asks: DepthRow[]
  bids: DepthRow[]
  spread: number | null
  bidVol: number
  askVol: number
  imbalance: number | null
  ts: number
  note: string | null
}

interface Trade {
  tradeId: string
  ts: number
  price: number
  size: number
  side: 'BUY' | 'SELL' | 'UNKNOWN'
}

interface OrderbookResp {
  secid: string
  ts: number
  provider?: 'finam' | 't-bank' // кто отдал стакан: Финам (первичный) или резерв Т-Банк
  asks: Array<{ price: number; sellSize: number }>
  bids: Array<{ price: number; buySize: number }>
  spread: number | null
  bidVol: number
  askVol: number
  imbalance: number | null
  empty: boolean
  note?: string | null
  error?: string
}

interface TradesResp {
  secid: string
  ts: number
  trades: Trade[]
  snapshot: boolean
  note?: string | null
  error?: string
}

interface CorporateResp {
  splits: Array<{ execDate: string; oldRatio: number; newRatio: number }> | null
  bonds: { past: Array<{ date: string; type: string; value: number; currency: string }> | null; future: Array<{ date: string; type: string; value: number; currency: string }> | null } | null
  options: Array<{ symbol: string; type: 'CALL' | 'PUT' | 'UNKNOWN'; strike: number; expirationLastDay: string | null }> | null
  errors?: { splits: string | null; bonds: string | null; options: string | null }
}

interface NewsResp {
  items: Array<{ id: string; title: string; publishedAt: number; source: string }>
  error?: string
}

interface Props {
  ticker: string
}

const REST_POLL_MS = 4_000
const TAPE_CAP = 40

function fmtSize(v: number): string {
  if (!Number.isFinite(v)) return '—'
  if (Math.abs(v) >= 1_000_000) return `${(v / 1_000_000).toLocaleString('ru-RU', { maximumFractionDigits: 2 })}М`
  if (Math.abs(v) >= 10_000) return `${(v / 1_000).toLocaleString('ru-RU', { maximumFractionDigits: 1 })}к`
  return v.toLocaleString('ru-RU', { maximumFractionDigits: 0 })
}

function fmtPrice(v: number, step = 0.01): string {
  // знаков после запятой — по шагу цены бумаги (0.0001 у HYDR/SGZH/IRAO:
  // прежние фиксированные 2 знака сливали разные уровни стакана/ленты)
  const digits = step > 0 && step < 1 ? Math.min(6, Math.max(2, Math.ceil(-Math.log10(step) - 1e-9))) : 2
  return v.toLocaleString('ru-RU', { minimumFractionDigits: digits, maximumFractionDigits: digits })
}

function fmtTime(ts: number): string {
  return new Date(ts).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function bookFromWsRows(rows: Array<{ price: number; buy: number; sell: number }>): BookState | null {
  if (!rows) return null
  const bids: DepthRow[] = rows
    .filter((r) => r.buy > 0)
    .sort((a, b) => b.price - a.price)
    .slice(0, 10)
    .map((r) => ({ price: r.price, size: r.buy }))
  const asks: DepthRow[] = rows
    .filter((r) => r.sell > 0)
    .sort((a, b) => a.price - b.price)
    .slice(0, 10)
    .map((r) => ({ price: r.price, size: r.sell }))
  const spread = bids[0] && asks[0] ? asks[0].price - bids[0].price : null
  const bidVol = bids.reduce((s, r) => s + r.size, 0)
  const askVol = asks.reduce((s, r) => s + r.size, 0)
  const imbalance = bidVol + askVol > 0 ? (bidVol - askVol) / (bidVol + askVol) : null
  return { asks, bids, spread, bidVol, askVol, imbalance, ts: Date.now(), note: rows.length === 0 ? 'Стакан пуст: рынок закрыт или заявок нет' : null }
}

export function TapeTab({ ticker }: Props) {
  const [mode, setMode] = useState<'ws' | 'rest' | 'connecting'>('connecting')
  const [book, setBook] = useState<BookState | null>(null)
  const [trades, setTrades] = useState<Trade[]>([])
  const [tapeNote, setTapeNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loadTick, setLoadTick] = useState(0) // кнопка «Обновить»
  // alive — только «компонент смонтирован» (для async-хендлеров corp/news);
  // эффект [ticker] использует собственный локальный disposed (сброс общего
  // ref во втором эффекте делал старые таймеры/запросы «живыми» после смены тикера)
  const alive = useRef(true)
  const tickerRef = useRef(ticker)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    tickerRef.current = ticker
  }, [ticker])

  // корпоративные события/опционы/новости — ленивые под-блоки
  const [corp, setCorp] = useState<CorporateResp | null>(null)
  const [corpLoading, setCorpLoading] = useState(false)
  const [news, setNews] = useState<NewsResp | null>(null)
  const [newsLoading, setNewsLoading] = useState(false)
  // провайдер стакана: Финам (первичный) или резерв Т-Банк — бейдж в шапке;
  // WS-мост всегда Финам, REST-срез отвечает провайдером (об/книга-фолбэк)
  const [obProvider, setObProvider] = useState<'finam' | 't-bank' | null>(null)

  useEffect(() => {
    let disposed = false
    setMode('connecting')
    setBook(null)
    setTrades([])
    setTapeNote(null)
    setError(null)
    setObProvider(null)
    // корп. события/новости принадлежат тикеру — сбрасываем при смене
    setCorp(null)
    setNews(null)
    setCorpLoading(false)
    setNewsLoading(false)

    let socket: Socket | null = null
    let restTimer: ReturnType<typeof setInterval> | null = null
    let t6: ReturnType<typeof setTimeout> | null = null
    let wsBookAt = 0

    const applyTrades = (list: Trade[], note: string | null) => {
      if (disposed) return
      setTapeNote(note)
      setTrades((prev) => {
        const seen = new Set(prev.map((x) => x.tradeId))
        const fresh = list.filter((x) => x.tradeId && !seen.has(x.tradeId))
        return [...fresh, ...prev].slice(0, TAPE_CAP)
      })
    }

    const restPoll = async (): Promise<void> => {
      if (disposed) return
      try {
        const [ob, tr] = await Promise.allSettled([
          fetchJsonSafe<OrderbookResp>(`/api/orderbook?secid=${encodeURIComponent(ticker)}`, { timeoutMs: 12_000, retries: 0 }),
          fetchJsonSafe<TradesResp>(`/api/trades?secid=${encodeURIComponent(ticker)}&limit=${TAPE_CAP}`, { timeoutMs: 12_000, retries: 0 }),
        ])
        if (disposed) return
        if (ob.status === 'fulfilled' && ob.value && !ob.value.error) {
          const v = ob.value
          const bids: DepthRow[] = v.bids.map((r) => ({ price: r.price, size: r.buySize }))
          const asks: DepthRow[] = v.asks.map((r) => ({ price: r.price, size: r.sellSize }))
          setBook({
            asks,
            bids,
            spread: v.spread,
            bidVol: v.bidVol,
            askVol: v.askVol,
            imbalance: v.imbalance,
            ts: v.ts,
            note: v.note ?? null,
          })
          setObProvider(v.provider ?? 'finam')
          setError(null)
        } else if (ob.status === 'fulfilled' && ob.value?.error) {
          setError(ob.value.error)
        } else if (ob.status === 'rejected') {
          setError(ob.reason instanceof Error ? ob.reason.message : String(ob.reason))
        }
        if (tr.status === 'fulfilled' && tr.value && !tr.value.error) {
          applyTrades(tr.value.trades, tr.value.note ?? null)
        }
      } catch {
        // сетевой сбой — следующий тик повторит
      }
    }

    const startRestFallback = (): void => {
      if (disposed || restTimer) return
      setMode('rest')
      void restPoll()
      restTimer = setInterval(() => void restPoll(), REST_POLL_MS)
    }

    const bootstrap = async (): Promise<void> => {
      // первичный REST-снимок ленты: WS пушит только новые сделки
      try {
        const tr = await fetchJsonSafe<TradesResp>(`/api/trades?secid=${encodeURIComponent(ticker)}&limit=${TAPE_CAP}`, { timeoutMs: 12_000, retries: 0 })
        if (!disposed && tr && !tr.error && tr.trades.length > 0) {
          applyTrades(tr.trades, tr.note ?? null)
        }
      } catch {
        // WS-поток всё равно подольёт новые сделки
      }
    }

    const t0 = setTimeout(() => {
      if (disposed) return
      // 1) WS-мост (live поток)
      try {
        socket = io('/?XTransformPort=3005', {
          path: '/',
          transports: ['websocket', 'polling'],
          forceNew: true,
          reconnection: true,
          reconnectionAttempts: 6,
          reconnectionDelay: 1500,
          timeout: 8000,
        })
        socket.on('connect', () => {
          if (disposed) return
          setMode('ws')
          setError(null)
          socket?.emit('watch', { symbol: ticker })
          void bootstrap()
        })
        socket.on('disconnect', () => {
          if (!disposed) setMode('connecting')
          startRestFallback()
        })
        socket.on('connect_error', () => startRestFallback())
        socket.on('finam-status', (d: { up?: boolean }) => {
          if (disposed || !d) return
          if (d.up) setMode('ws')
        })
        socket.on('finam-error', (d: { message?: string }) => {
          if (!disposed && d?.message) setError(`Поток Финама: ${d.message}`)
        })
        socket.on('book', (d: { symbol?: string; rows?: Array<{ price: number; buy: number; sell: number }> }) => {
          if (disposed || d?.symbol !== ticker || !d.rows) return
          wsBookAt = Date.now()
          const b = bookFromWsRows(d.rows)
          if (b) setBook(b)
        })
        socket.on('trades', (d: { symbol?: string; trades?: Trade[] }) => {
          if (disposed || d?.symbol !== ticker || !d.trades?.length) return
          applyTrades(d.trades, null)
        })
        // мост может не подняться (сервис перезапускается) — страховка:
        // за 6 с без WS-данных стакана включаем REST-опрос; таймер чистится
        // в cleanup (раньше неочищенный таймер старого тикера срабатывал уже
        // после смены тикера и запускал REST-опрос чужой бумаги)
        t6 = setTimeout(() => {
          if (!disposed && !wsBookAt && !restTimer) startRestFallback()
        }, 6_000)
      } catch {
        startRestFallback()
      }
    }, 0)

    return () => {
      disposed = true
      clearTimeout(t0)
      if (t6) clearTimeout(t6)
      if (restTimer) clearInterval(restTimer)
      if (socket) {
        socket.emit('unwatch', { symbol: ticker })
        socket.disconnect()
      }
    }
  }, [ticker])

  // кнопка «Обновить»: рестарт опроса сразу
  useEffect(() => {
    if (loadTick === 0) return
    let cancelled = false
    const t = setTimeout(() => {
      // перезапуск эффект-цепочки лениво: простая подгрузка REST поверх текущего режима
      void (async () => {
        try {
          const ob = await fetchJsonSafe<OrderbookResp>(`/api/orderbook?secid=${encodeURIComponent(ticker)}`, { timeoutMs: 12_000, retries: 0 })
          if (!cancelled && alive.current && ob && !ob.error) {
            setBook({
              asks: ob.asks.map((r) => ({ price: r.price, size: r.sellSize })),
              bids: ob.bids.map((r) => ({ price: r.price, size: r.buySize })),
              spread: ob.spread,
              bidVol: ob.bidVol,
              askVol: ob.askVol,
              imbalance: ob.imbalance,
              ts: ob.ts,
              note: ob.note ?? null,
            })
          }
          const tr = await fetchJsonSafe<TradesResp>(`/api/trades?secid=${encodeURIComponent(ticker)}&limit=${TAPE_CAP}`, { timeoutMs: 12_000, retries: 0 })
          if (!cancelled && alive.current && tr && !tr.error) {
            setTapeNote(tr.note ?? null)
            setTrades(tr.trades.slice(0, TAPE_CAP))
          }
        } catch {
          // ошибка уже видна из поллинга
        }
      })()
    }, 0)
    return () => {
      cancelled = true
      clearTimeout(t)
    }
  }, [loadTick, ticker])

  const loadCorp = async (): Promise<void> => {
    const reqTicker = ticker
    setCorpLoading(true)
    try {
      const resp = await fetchJsonSafe<CorporateResp>(`/api/corporate?secid=${encodeURIComponent(reqTicker)}`, { timeoutMs: 20_000, retries: 1 })
      if (alive.current && tickerRef.current === reqTicker) setCorp(resp)
    } catch {
      if (alive.current && tickerRef.current === reqTicker) {
        setCorp({ splits: null, bonds: null, options: null, errors: { splits: 'нет ответа', bonds: null, options: null } })
      }
    } finally {
      if (alive.current && tickerRef.current === reqTicker) setCorpLoading(false)
    }
  }

  const loadNews = async (): Promise<void> => {
    const reqTicker = ticker
    setNewsLoading(true)
    try {
      const resp = await fetchJsonSafe<NewsResp>(`/api/news?secid=${encodeURIComponent(reqTicker)}&limit=10`, { timeoutMs: 15_000, retries: 0 })
      if (alive.current && tickerRef.current === reqTicker) setNews(resp)
    } catch (e) {
      if (alive.current && tickerRef.current === reqTicker) {
        setNews({ items: [], error: e instanceof Error ? e.message : 'нет ответа' })
      }
    } finally {
      if (alive.current && tickerRef.current === reqTicker) setNewsLoading(false)
    }
  }

  const maxDepthSize = Math.max(1, ...(book?.asks ?? []).map((r) => r.size), ...(book?.bids ?? []).map((r) => r.size))
  const priceStep = findSymbol(`moex:${ticker}`)?.priceStep ?? 0.01
  const modeBadge =
    mode === 'ws'
      ? { label: 'WS-поток', cls: 'border-teal-500/40 bg-teal-500/10 text-teal-300', icon: <Wifi className="w-3 h-3" aria-hidden /> }
      : mode === 'rest'
        ? { label: 'REST-опрос', cls: 'border-amber-500/40 bg-amber-500/10 text-amber-300', icon: <WifiOff className="w-3 h-3" aria-hidden /> }
        : { label: 'подключение…', cls: 'border-zinc-700 bg-zinc-800/60 text-zinc-400', icon: <RefreshCw className="w-3 h-3 animate-spin" aria-hidden /> }

  return (
    <div className="space-y-2 pb-3">
      {/* header */}
      <div className="flex items-center gap-2">
        <div className="flex-1 min-w-0">
          <div className="text-[12px] font-semibold text-zinc-200">
            Стакан · Лента сделок <span className="text-teal-300">{ticker}</span>
          </div>
          <div className="text-[10px] text-zinc-500 leading-tight">
            {/* честный провайдер стакана: WS-мост — всегда Финам; REST-срез может
                приходить из резерва Т-Банка (orderbook-фолбэк в /api/orderbook) */}
            {mode === 'ws'
              ? 'Финам Trade API · L2 + сделки с направлением (BUY/SELL)'
              : obProvider === 't-bank'
                ? 'Резерв Т-Банк · L2 (depth 50) · сделки Финам (BUY/SELL)'
                : 'Финам Trade API · L2 + сделки с направлением (BUY/SELL)'}
          </div>
        </div>
        <span className={`inline-flex items-center gap-1 text-[9px] font-bold px-1.5 py-0.5 rounded border ${modeBadge.cls}`} role="status" aria-label={`Режим данных: ${modeBadge.label}`}>
          {modeBadge.icon}
          {modeBadge.label}
        </span>
        <button
          type="button"
          onClick={() => setLoadTick((n) => n + 1)}
          className="text-zinc-400 hover:text-teal-300 transition-colors p-1 rounded border border-zinc-800 bg-zinc-900/70"
          title="Обновить срез REST"
          aria-label="Обновить данные стакана и ленты"
        >
          <RefreshCw className="w-3 h-3" aria-hidden />
        </button>
      </div>

      {error && (
        <div className="rounded-md border border-amber-500/30 bg-amber-500/5 px-2.5 py-2 text-[11px] text-amber-300 leading-snug">{error}</div>
      )}

      {/* ─── Depth L2 ─── */}
      <div className="rounded-md border border-zinc-800 bg-zinc-900/60 overflow-hidden">
        <div className="px-2.5 pt-2 pb-1 flex items-center justify-between">
          <span className="text-[10px] font-semibold text-zinc-400">Стакан (top-10 × top-10)</span>
          {book?.ts && <span className="text-[9px] text-zinc-600">{fmtTime(book.ts)}</span>}
        </div>
        {!book ? (
          <div className="px-2.5 pb-2.5 space-y-1">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-4 w-full" />
            ))}
          </div>
        ) : book.asks.length === 0 && book.bids.length === 0 ? (
          <div className="px-2.5 pb-2.5 text-[11px] text-zinc-500 leading-snug">
            {book.note ?? 'Стакан пуст — биржевых заявок нет (вне торговой сессии)'}
          </div>
        ) : (
          <div className="pb-1.5">
            {/* asks: худший сверху, лучший у спреда */}
            {[...book.asks].reverse().map((r) => (
              <div key={`a${r.price}`} className="relative flex items-center px-2.5 h-5 text-[11px] tabular-nums">
                <div className="absolute inset-y-0 right-2.5 bg-red-500/10" style={{ width: `${(r.size / maxDepthSize) * 55}%` }} aria-hidden />
                <span className="relative w-20 text-red-300/90">{fmtPrice(r.price, priceStep)}</span>
                <span className="relative ml-auto text-zinc-400" title="Объём предложения">{fmtSize(r.size)}</span>
              </div>
            ))}
            {/* spread row */}
            <div className="flex items-center px-2.5 h-6 text-[11px] border-y border-zinc-800 bg-zinc-900/80 tabular-nums">
              <span className="text-teal-300 font-semibold">{book.bids[0] ? fmtPrice(book.bids[0].price, priceStep) : '—'}</span>
              <span className="mx-auto text-zinc-500">
                спред{' '}
                <span className="text-zinc-300">{book.spread != null ? fmtPrice(book.spread, priceStep) : '—'}</span>
                {book.spread != null && book.asks[0] && book.bids[0] ? (
                  <span className="text-zinc-600">
                    {' '}
                    ({((book.spread / ((book.asks[0].price + book.bids[0].price) / 2)) * 100).toFixed(2)}%)
                  </span>
                ) : null}
              </span>
              <span className="text-red-300/90 font-semibold">{book.asks[0] ? fmtPrice(book.asks[0].price, priceStep) : '—'}</span>
            </div>
            {/* bids: лучший сверху */}
            {book.bids.map((r) => (
              <div key={`b${r.price}`} className="relative flex items-center px-2.5 h-5 text-[11px] tabular-nums">
                <div className="absolute inset-y-0 right-2.5 bg-teal-500/10" style={{ width: `${(r.size / maxDepthSize) * 55}%` }} aria-hidden />
                <span className="relative w-20 text-teal-300/90">{fmtPrice(r.price, priceStep)}</span>
                <span className="relative ml-auto text-zinc-400" title="Объём спроса">{fmtSize(r.size)}</span>
              </div>
            ))}
            {/* imbalance */}
            {book.imbalance != null && (
              <div className="px-2.5 py-1.5 border-t border-zinc-800">
                <div className="flex items-center justify-between text-[9px] text-zinc-500 mb-1">
                  <span>дисбаланс bid/ask: <span className={book.imbalance > 0 ? 'text-teal-300' : 'text-red-300'}>{(book.imbalance * 100).toFixed(1)}%</span></span>
                  <span className="tabular-nums">спрос {fmtSize(book.bidVol)} · предл. {fmtSize(book.askVol)}</span>
                </div>
                <div className="h-1.5 rounded-full bg-red-500/25 overflow-hidden" role="img" aria-label={`Дисбаланс спроса/предложения ${(book.imbalance * 100).toFixed(1)}%`}>
                  <div className="h-full bg-teal-500/60" style={{ width: `${Math.round(((book.imbalance + 1) / 2) * 100)}%` }} />
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* ─── Лента сделок ─── */}
      <div className="rounded-md border border-zinc-800 bg-zinc-900/60 overflow-hidden">
        <div className="px-2.5 pt-2 pb-1 flex items-center justify-between">
          <span className="text-[10px] font-semibold text-zinc-400">Лента сделок (последние {TAPE_CAP})</span>
          {trades.length > 0 && (
            <span className="text-[9px] tabular-nums text-zinc-500">
              куплено <span className="text-teal-300">{fmtSize(trades.reduce((s, t) => (t.side === 'BUY' ? s + t.size : s), 0))}</span> · продано{' '}
              <span className="text-red-300">{fmtSize(trades.reduce((s, t) => (t.side === 'SELL' ? s + t.size : s), 0))}</span>
            </span>
          )}
        </div>
        {tapeNote && <div className="px-2.5 pb-1 text-[10px] text-amber-400/80 leading-snug">{tapeNote}</div>}
        {trades.length === 0 ? (
          <div className="px-2.5 pb-2.5 text-[11px] text-zinc-500 leading-snug">
            Сделок пока нет — вне сессии Финам может отдавать пустой срез; новые сделки появятся с началом торгов.
          </div>
        ) : (
          <div className="max-h-64 overflow-y-auto px-1.5 pb-1.5 tape-scroll">
            {trades.map((t) => (
              <div key={t.tradeId || `${t.ts}-${t.price}-${t.size}`} className="flex items-center gap-1.5 px-1 h-6 text-[11px] tabular-nums border-b border-zinc-800/50 last:border-0">
                <span className="text-zinc-600 w-[58px] shrink-0">{fmtTime(t.ts)}</span>
                <Badge
                  variant="outline"
                  className={`text-[8px] px-1 py-0 shrink-0 ${t.side === 'BUY' ? 'border-teal-500/40 text-teal-300 bg-teal-500/10' : t.side === 'SELL' ? 'border-red-500/40 text-red-300 bg-red-500/10' : 'border-zinc-700 text-zinc-400'}`}
                >
                  {t.side === 'BUY' ? 'КУПЛЮ' : t.side === 'SELL' ? 'ПРОДАЖА' : '—'}
                </Badge>
                <span className={`ml-auto w-20 text-right ${t.side === 'SELL' ? 'text-red-200/90' : 'text-teal-200/90'}`}>{fmtPrice(t.price, priceStep)}</span>
                <span className="text-zinc-400 w-16 text-right" title="Объём, штук">{fmtSize(t.size)}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ─── Опционы / корп. события ─── */}
      <details className="rounded-md border border-zinc-800 bg-zinc-900/60 overflow-hidden">
        <summary
          className="px-2.5 py-2 text-[11px] font-semibold text-zinc-300 cursor-pointer select-none hover:text-teal-300"
          onClick={() => {
            // ленивая загрузка при первом раскрытии
            if (!corp && !corpLoading) void loadCorp()
          }}
        >
          Опционы и корп. события {ticker}
          {corpLoading && <RefreshCw className="w-3 h-3 animate-spin text-teal-400 inline ml-2" aria-hidden />}
        </summary>
        <div className="px-2.5 pb-2.5 space-y-2">
          {corp?.options && corp.options.length > 0 ? (
            <div>
              <div className="text-[10px] text-zinc-500 pb-1">Опционная цепочка ({corp.options.length} серий, ближайшая экспирация):</div>
              <div className="max-h-44 overflow-y-auto tape-scroll">
                <table className="w-full text-[10px] tabular-nums">
                  <thead>
                    <tr className="text-zinc-600">
                      <th className="text-left font-medium">CALL</th>
                      <th className="text-right font-medium">страйк</th>
                      <th className="text-right font-medium">PUT</th>
                    </tr>
                  </thead>
                  <tbody>
                    {corp.options
                      .filter((o) => o.strike > 0)
                      .sort((a, b) => a.strike - b.strike)
                      .slice(0, 30)
                      .map((o) => {
                        const pair = corp.options?.find((x) => x.strike === o.strike && x.type === (o.type === 'CALL' ? 'PUT' : 'CALL'))
                        return (
                          <tr key={o.symbol}>
                            <td className="text-teal-300/80">{o.type === 'CALL' ? o.symbol : (pair?.symbol ?? '—')}</td>
                            <td className="text-right text-zinc-300">{fmtPrice(o.strike, priceStep)}</td>
                            <td className="text-right text-red-300/80">{o.type === 'PUT' ? o.symbol : (pair?.symbol ?? '—')}</td>
                          </tr>
                        )
                      })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <div className="text-[10px] text-zinc-500">
              {corp?.errors?.options ? `Опционы недоступны: ${corp.errors.options}` : `Опционных серий на ${ticker} нет (или не возвращены Финамом)`}
            </div>
          )}
          {corp?.splits && corp.splits.length > 0 && (
            <div>
              <div className="text-[10px] text-zinc-500 pb-1">Сплиты/конвертации:</div>
              {corp.splits.map((s) => (
                <div key={s.execDate} className="text-[11px] text-zinc-300 tabular-nums">
                  {s.execDate} · {s.oldRatio} → {s.newRatio}
                </div>
              ))}
            </div>
          )}
          {corp?.bonds && (corp.bonds.future?.length ?? 0) > 0 && (
            <div>
              <div className="text-[10px] text-zinc-500 pb-1">Будущие события (купон/амортизация/офер):</div>
              {corp.bonds.future!.slice(0, 8).map((b) => (
                <div key={`${b.date}-${b.type}`} className="text-[11px] text-zinc-300 tabular-nums">
                  {b.date} · {b.type === 'COUPON' ? 'купон' : b.type === 'AMORTIZATION' ? 'амортизация' : b.type === 'OFFER' ? 'оферта' : b.type.toLowerCase()} · {b.value} {b.currency}
                </div>
              ))}
            </div>
          )}
          {corp && (corp.splits?.length ?? 0) === 0 && (corp.bonds?.future?.length ?? 0) === 0 && (corp.bonds?.past?.length ?? 0) === 0 && (
            <div className="text-[10px] text-zinc-500 leading-snug">
              Сплитов и облигационных событий нет — {ticker} акция без корп. конвертаций (календарь облигаций применим к облигациям).
            </div>
          )}
        </div>
      </details>

      {/* ─── Новости ─── */}
      <details className="rounded-md border border-zinc-800 bg-zinc-900/60 overflow-hidden">
        <summary
          className="px-2.5 py-2 text-[11px] font-semibold text-zinc-300 cursor-pointer select-none hover:text-teal-300"
          onClick={() => {
            if (!news && !newsLoading) void loadNews()
          }}
        >
          Новости {ticker}
          {newsLoading && <RefreshCw className="w-3 h-3 animate-spin text-teal-400 inline ml-2" aria-hidden />}
        </summary>
        <div className="px-2.5 pb-2.5">
          {news?.error ? (
            <div className="text-[10px] text-amber-400/80 leading-snug">
              {news.error}
              <div className="text-zinc-600 mt-1">Метод задокументирован Финамом, но пока не включён на их стороне — проверится автоматически при следующем раскрытии.</div>
            </div>
          ) : news && news.items.length > 0 ? (
            <div className="space-y-1">
              {news.items.map((n) => (
                <div key={n.id} className="text-[11px] leading-snug">
                  <span className="text-zinc-600 tabular-nums mr-1">{fmtTime(n.publishedAt)}</span>
                  <span className="text-zinc-300">{n.title}</span>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-[10px] text-zinc-500">Новостей нет или лента ещё не загружена.</div>
          )}
        </div>
      </details>

      <div className="text-[10px] text-zinc-600 leading-snug px-0.5">
        Live-поток через WebSocket-мост Финама; при недоступности моста — REST-опрос раз в {REST_POLL_MS / 1000} с. Данные только реальные биржевые.
      </div>
    </div>
  )
}
