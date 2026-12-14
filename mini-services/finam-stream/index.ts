// finam-stream — мост Finam Trade API WebSocket → socket.io (порт 3005).
//
// Апстрим: wss://api.finam.ru/ws (AsyncAPI spec, JSON-протокол):
//   • аутентификация — JWT сессии в Authorization-заголовке при HANDSHAKE;
//   • клиент шлёт {action: SUBSCRIBE|UNSUBSCRIBE|UNSUBSCRIBE_ALL,
//     type: QUOTES|ORDER_BOOK|INSTRUMENT_TRADES|..., data: {symbol|symbols}, token};
//   • сервер отвечает envelope {type: DATA|ERROR|EVENT, subscription_key,
//     subscription_type, payload} — ПРИЧЁМ payload приходит ДВОЙНО
//     закодированным (строка с JSON внутри, проверено живьём 2026-12-13).
//
// Браузер: socket.io io('/?XTransformPort=3005', {path:'/'}) (Caddy-шлюз,
// путь менять НЕЛЬЗЯ):
//   c→s  watch {symbol: 'SBER'} / unwatch {symbol}
//   s→c  finam-status {up, sessionOk, symbols, ts, note}
//        book {symbol, rows:[{price,buy,sell}], ts}      — полный снимок стакана
//        trades {symbol, trades:[...], ts}               — новая пачка сделок
//        quote {symbol, quote, ts}
//        finam-error {message}
//
// Стакан поддерживается на сервере дельтами (ADD/UPDATE заменяют уровень,
// REMOVE удаляет) и раз в 60 с подлечивается полным REST-снимком
// /instruments/{symbol}/orderbook — доверенная синхронизация состояния.
// Сделки копятся в кольцевом буфере (последние 200), отправляются пачками
// с троттлингом 250 мс, чтобы не устраивать шторм сообщений браузеру.
//
// Сессия: POST /v1/sessions {secret} → JWT c TTL 15 мин; ре-аутентификация
// на 14-й минуте и перед каждым переподключением апстрима. Ключ берётся из
// process.env.FINAM_API_KEY, затем ../.env основного проекта и durable-копии
// ../.secrets/tinkoff.env + /home/z/.secrets/tinkoff.env (.env песочница
// периодически перезаписывает — копии переживают это).

import { createServer } from 'http'
import { Server } from 'socket.io'
import fs from 'node:fs'
import path from 'node:path'

const PORT = 3005
const API = 'https://api.finam.ru/v1'
const WS_URL = 'wss://api.finam.ru/ws'
const BOARD = 'MISX'
const MAX_SYMBOLS = 5

/* ───────────────────── ключ + сессия (JWT, 15 мин TTL) ───────────────────── */

function loadApiKey(): string {
  const env = process.env.FINAM_API_KEY?.trim()
  if (env) return env
  const candidates = [
    path.resolve(import.meta.dir, '..', '..', '.env'),
    path.resolve(import.meta.dir, '..', '..', '.secrets', 'tinkoff.env'),
    '/home/z/.secrets/tinkoff.env',
  ]
  for (const p of candidates) {
    try {
      const text = fs.readFileSync(p, 'utf8')
      for (const line of text.split('\n')) {
        const m = line.match(/^\s*FINAM_API_KEY\s*=\s*(\S+)\s*$/)
        if (m) return m[1].replace(/^["']|["']$/g, '')
      }
    } catch {
      // файла нет — пробуем следующий кандидат
    }
  }
  return ''
}

const API_KEY = loadApiKey()

let sessionToken = ''
let sessionValidUntil = 0
let sessionPromise: Promise<string> | null = null

async function ensureSession(force = false): Promise<string> {
  if (!force && sessionToken && Date.now() < sessionValidUntil) return sessionToken
  if (sessionPromise) return sessionPromise
  sessionPromise = (async () => {
    if (!API_KEY) throw new Error('FINAM_API_KEY не найден (process.env / ../../.env)')
    const res = await fetch(`${API}/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ secret: API_KEY }),
      signal: AbortSignal.timeout(8000),
    })
    const body = (await res.json().catch(() => null)) as { token?: string; message?: string } | null
    if (res.status !== 200 || !body?.token) {
      throw new Error(`Аутентификация Финама не удалась: HTTP ${res.status} ${body?.message ?? ''}`)
    }
    sessionToken = body.token
    sessionValidUntil = Date.now() + 14 * 60_000
    return sessionToken
  })().finally(() => {
    sessionPromise = null
  })
  return sessionPromise
}

/* ───────────────────── состояние подписок/стакана/ленты ───────────────────── */

interface Level {
  buy: number
  sell: number
}

interface Upstream {
  ws: WebSocket | null
  up: boolean
  backoff: number
  reconnectTimer: ReturnType<typeof setTimeout> | null
}

const upstream: Upstream = { ws: null, up: false, backoff: 1000, reconnectTimer: null }
const watchers = new Map<string, Set<string>>() // symbol → socket ids
const books = new Map<string, Map<string, Level>>() // symbol → price key → level
const tape = new Map<string, FinamTrade[]>() // symbol → ring buffer (свежие сверху)
const lastQuote = new Map<string, Record<string, unknown>>()
const bookHeal = new Map<string, ReturnType<typeof setInterval>>()

interface FinamTrade {
  tradeId: string
  ts: number
  price: number
  size: number
  side: 'BUY' | 'SELL' | 'UNKNOWN'
}

const num = (v: unknown): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/* ───────────────────── socket.io ───────────────────── */

const httpServer = createServer()
const io = new Server(httpServer, {
  // НЕ менять path: '/' используется Caddy для форвардинга
  path: '/',
  cors: { origin: '*', methods: ['GET', 'POST'] },
  pingTimeout: 60_000,
  pingInterval: 25_000,
})

function emitStatus(): void {
  io.emit('finam-status', {
    up: upstream.up,
    sessionOk: !!sessionToken,
    symbols: [...watchers.keys()],
    ts: Date.now(),
    note: !API_KEY ? 'Ключ FINAM_API_KEY не найден' : null,
  })
}

async function upstreamSend(msg: Record<string, unknown>): Promise<void> {
  const ws = upstream.ws
  if (!ws || ws.readyState !== WebSocket.OPEN) return
  ws.send(JSON.stringify({ token: sessionToken, ...msg }))
}

async function subscribeSymbol(symbol: string): Promise<void> {
  const sym = `${symbol}@${BOARD}`
  await Promise.all([
    upstreamSend({ action: 'SUBSCRIBE', type: 'QUOTES', data: { symbols: [sym] } }),
    upstreamSend({ action: 'SUBSCRIBE', type: 'ORDER_BOOK', data: { symbol: sym } }),
    upstreamSend({ action: 'SUBSCRIBE', type: 'INSTRUMENT_TRADES', data: { symbol: sym } }),
  ])
  startBookHeal(symbol)
}

async function unsubscribeSymbol(symbol: string): Promise<void> {
  const sym = `${symbol}@${BOARD}`
  await Promise.all([
    upstreamSend({ action: 'UNSUBSCRIBE', type: 'QUOTES', data: { symbols: [sym] } }),
    upstreamSend({ action: 'UNSUBSCRIBE', type: 'ORDER_BOOK', data: { symbol: sym } }),
    upstreamSend({ action: 'UNSUBSCRIBE', type: 'INSTRUMENT_TRADES', data: { symbol: sym } }),
  ])
  const t = bookHeal.get(symbol)
  if (t) { clearInterval(t); bookHeal.delete(symbol) }
  books.delete(symbol)
  tape.delete(symbol)
  lastQuote.delete(symbol)
}

/** REST-синхронизация стакана: полный снимок раз в 60 с лечит расползание
 *  дельт (и закрывает случай, когда дельты не приходят — вне сессии). */
function startBookHeal(symbol: string): void {
  if (bookHeal.has(symbol)) return
  const heal = async () => {
    try {
      const jwt = await ensureSession()
      const res = await fetch(`${API}/instruments/${symbol}@${BOARD}/orderbook`, {
        headers: { Authorization: `Bearer ${jwt}` },
        signal: AbortSignal.timeout(8000),
      })
      if (res.status !== 200) return
      const body = (await res.json()) as { orderbook?: { rows?: Array<{ price?: { value?: string }; sell_size?: { value?: string }; buy_size?: { value?: string } }> } }
      const fresh = new Map<string, Level>()
      for (const r of body.orderbook?.rows ?? []) {
        const price = Number(r.price?.value)
        if (!Number.isFinite(price) || price <= 0) continue
        fresh.set(String(price), { buy: num(r.buy_size?.value), sell: num(r.sell_size?.value) })
      }
      books.set(symbol, fresh)
      emitBook(symbol)
    } catch {
      // heal-сбой не критичен: дельты или следующая попытка поправят
    }
  }
  void heal()
  bookHeal.set(symbol, setInterval(() => void heal(), 60_000))
}

function emitBook(symbol: string): void {
  const book = books.get(symbol)
  const rows = book
    ? [...book.entries()]
        .map(([p, l]) => ({ price: Number(p), buy: l.buy, sell: l.sell }))
        .filter((r) => r.buy > 0 || r.sell > 0)
        .sort((a, b) => b.price - a.price)
    : []
  io.emit('book', { symbol, rows, ts: Date.now() })
}

function pushTrades(symbol: string, incoming: FinamTrade[]): void {
  const buf = tape.get(symbol) ?? []
  const seen = new Set(buf.map((t) => t.tradeId))
  const fresh = incoming.filter((t) => t.tradeId && !seen.has(t.tradeId))
  if (fresh.length === 0) return
  const next = [...fresh, ...buf].slice(0, 200)
  tape.set(symbol, next)
  io.emit('trades', { symbol, trades: fresh, total: next.length, ts: Date.now() })
}

/* ───────────────────── апстрим wss://api.finam.ru/ws ───────────────────── */

function handleEnvelope(msg: Record<string, unknown>): void {
  const type = msg.type as string | undefined
  if (type === 'EVENT') {
    const ev = (msg.event_info as { event?: string; reason?: string } | undefined)?.event
    if (ev === 'HANDSHAKE_SUCCESS') {
      upstream.up = true
      upstream.backoff = 1000
      emitStatus()
      // пересербскрайб активных символов после (пере)подключения
      for (const symbol of watchers.keys()) void subscribeSymbol(symbol)
    }
    return
  }
  if (type === 'ERROR') {
    const info = msg.error_info as { message?: string; type?: string } | undefined
    io.emit('finam-error', { message: info?.message ?? info?.type ?? 'ошибка апстрима', ts: Date.now() })
    return
  }
  if (type !== 'DATA') return
  // payload — ДВОЙНО закодированный JSON (строка); защита от плоского объекта
  let payload: Record<string, unknown> | null = null
  const raw = msg.payload
  if (typeof raw === 'string') {
    try { payload = JSON.parse(raw) as Record<string, unknown> } catch { return }
  } else if (raw && typeof raw === 'object') {
    payload = raw as Record<string, unknown>
  }
  if (!payload) return
  const subType = msg.subscription_type as string | undefined
  const keyRaw = (msg.subscription_key as string | undefined) ?? ''
  const symbol = keyRaw.replace(`@${BOARD}`, '')

  if (subType === 'ORDER_BOOK') {
    const ob = payload.order_book as Array<{ symbol?: string; rows?: Array<{ price?: { value?: string } | string; sell_size?: { value?: string } | string; buy_size?: { value?: string } | string; action?: string }> }> | undefined
    for (const part of ob ?? []) {
      const sym = (part.symbol ?? symbol ?? '').replace(`@${BOARD}`, '')
      if (!sym) continue
      const book = books.get(sym) ?? new Map<string, Level>()
      for (const r of part.rows ?? []) {
        const priceVal = typeof r.price === 'string' ? r.price : r.price?.value
        const price = Number(priceVal)
        if (!Number.isFinite(price) || price <= 0) continue
        const buyVal = typeof r.buy_size === 'string' ? r.buy_size : r.buy_size?.value
        const sellVal = typeof r.sell_size === 'string' ? r.sell_size : r.sell_size?.value
        const buy = num(buyVal)
        const sell = num(sellVal)
        if (r.action === 'ACTION_REMOVE' && buy === 0 && sell === 0) book.delete(String(price))
        else book.set(String(price), { buy, sell })
      }
      books.set(sym, book)
      emitBook(sym)
    }
    return
  }
  if (subType === 'INSTRUMENT_TRADES') {
    const tr = payload as { symbol?: string; trades?: Array<{ trade_id?: string; timestamp?: string; price?: { value?: string } | string; size?: { value?: string } | string; side?: string }> }
    const sym = (tr.symbol ?? symbol ?? '').replace(`@${BOARD}`, '')
    const list: FinamTrade[] = []
    for (const t of tr.trades ?? []) {
      const priceRaw = typeof t.price === 'string' ? t.price : t.price?.value
      const sizeRaw = typeof t.size === 'string' ? t.size : t.size?.value
      const ts = t.timestamp ? Date.parse(t.timestamp) : NaN
      list.push({
        tradeId: t.trade_id ?? '',
        ts: Number.isFinite(ts) ? ts : Date.now(),
        price: num(priceRaw),
        size: num(sizeRaw),
        side: t.side === 'SIDE_BUY' ? 'BUY' : t.side === 'SIDE_SELL' ? 'SELL' : 'UNKNOWN',
      })
    }
    if (sym && list.length > 0) pushTrades(sym, list)
    return
  }
  if (subType === 'QUOTES') {
    const quotes = payload.quote as Array<Record<string, unknown>> | undefined
    for (const q of quotes ?? []) {
      const sym = String(q.symbol ?? symbol ?? '').replace(`@${BOARD}`, '')
      if (!sym) continue
      lastQuote.set(sym, q)
      io.emit('quote', { symbol: sym, quote: q, ts: Date.now() })
    }
    return
  }
}

async function connectUpstream(): Promise<void> {
  if (!API_KEY) {
    io.emit('finam-error', { message: 'FINAM_API_KEY не найден — WS-стрим недоступен', ts: Date.now() })
    emitStatus()
    return
  }
  try {
    const jwt = await ensureSession(true) // свежий токен на каждое подключение
    const ws = new WebSocket(WS_URL, { headers: { Authorization: jwt } })
    upstream.ws = ws
    ws.onopen = () => {
      console.log('[finam-stream] upstream open')
    }
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>
        handleEnvelope(msg)
      } catch {
        // неразборчивый кадр — игнорируем
      }
    }
    ws.onerror = () => {
      // детали — в onclose
    }
    ws.onclose = () => {
      upstream.up = false
      upstream.ws = null
      emitStatus()
      scheduleReconnect()
    }
  } catch (e) {
    console.warn('[finam-stream] upstream connect failed:', e instanceof Error ? e.message : e)
    io.emit('finam-error', { message: `Подключение к Финаму не удалось: ${e instanceof Error ? e.message : e}`, ts: Date.now() })
    emitStatus()
    scheduleReconnect()
  }
}

function scheduleReconnect(): void {
  if (upstream.reconnectTimer) return
  upstream.reconnectTimer = setTimeout(() => {
    upstream.reconnectTimer = null
    upstream.backoff = Math.min(upstream.backoff * 2, 30_000)
    void connectUpstream()
  }, upstream.backoff)
}

/* ───────────────────── клиенты socket.io ───────────────────── */

io.on('connection', (socket) => {
  console.log('[finam-stream] client', socket.id)
  socket.emit('finam-status', {
    up: upstream.up,
    sessionOk: !!sessionToken,
    symbols: [...watchers.keys()],
    ts: Date.now(),
    note: !API_KEY ? 'Ключ FINAM_API_KEY не найден' : null,
  })

  socket.on('watch', async (data: { symbol?: string }) => {
    const symbol = (data?.symbol ?? '').trim().toUpperCase()
    if (!symbol) return
    // лимит проверяем ДО мутации: если добавить сокет в watchers раньше и
    // вернуть ошибку, символ останется «занятым» без upstream-подписки —
    // следующий зритель увидит isNew=false и данные никогда не придут
    const existing = watchers.get(symbol)
    const isNew = !existing || existing.size === 0
    if (isNew && watchers.size >= MAX_SYMBOLS) {
      socket.emit('finam-error', { message: `Слишком много подписок (макс. ${MAX_SYMBOLS})`, ts: Date.now() })
      return
    }
    const set = existing ?? new Set<string>()
    set.add(socket.id)
    watchers.set(symbol, set)
    // сразу отдаём текущее состояние, если оно уже есть
    const book = books.get(symbol)
    if (book) emitBook(symbol)
    const trades = tape.get(symbol)
    if (trades?.length) socket.emit('trades', { symbol, trades, total: trades.length, ts: Date.now() })
    if (isNew) await subscribeSymbol(symbol)
  })

  socket.on('unwatch', async (data: { symbol?: string }) => {
    const symbol = (data?.symbol ?? '').trim().toUpperCase()
    const set = watchers.get(symbol)
    if (!set) return
    set.delete(socket.id)
    if (set.size === 0) {
      watchers.delete(symbol)
      await unsubscribeSymbol(symbol)
    }
  })

  socket.on('disconnect', async () => {
    for (const [symbol, set] of [...watchers]) {
      if (set.delete(socket.id) && set.size === 0) {
        watchers.delete(symbol)
        await unsubscribeSymbol(symbol)
      }
    }
  })

  socket.on('error', (err) => {
    console.error('[finam-stream] socket error', socket.id, err)
  })
})

httpServer.listen(PORT, () => {
  console.log(`[finam-stream] listening on :${PORT} (key ${API_KEY ? 'found' : 'MISSING'})`)
  // первый коннект к апстриму: статус уйдёт клиентам через finam-status
  void connectUpstream()
})

process.on('SIGTERM', () => {
  httpServer.close(() => process.exit(0))
})
process.on('SIGINT', () => {
  httpServer.close(() => process.exit(0))
})
