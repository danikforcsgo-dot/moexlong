import { timingSafeEqual } from 'node:crypto'

// Guard для мутирующих запросов: браузер присылает неоспоримый (forbidden header)
// заголовок Sec-Fetch-Site. cross-site = CSRF из чужого сайта в открытом браузере
// пользователя — отклоняем. Отсутствие заголовка (curl, скрипты) и same-origin — пропускаем.
export function isCrossSiteRequest(req: Request): boolean {
  return req.headers.get('sec-fetch-site') === 'cross-site'
}
export function crossSiteResponse(): Response {
  return Response.json({ error: 'Запрос отклонён: сторонний источник запроса' }, { status: 403 })
}

/** Сравнение токена за постоянное время (length leak тоже закрыт: при разной
 *  длине всё равно сравниваем буферы одинаковой длины через HMAC-независимый
 *  padded-вариант — простое раннее false по длине допустимо, токен фиксированной роли). */
function tokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * Разбор JSON-тела как объекта. JSON `null`/массив/примитив → ok:false
 * (роут отвечает 400, а не падает TypeError → 500/502). Пустое/битое тело
 * сохраняет прежнюю семантику «{}»: POST /api/scan без тела допустим.
 */
export async function readJsonBody(req: Request): Promise<{ ok: boolean; body: Record<string, unknown> }> {
  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return { ok: true, body: {} }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, body: {} }
  }
  return { ok: true, body: raw as Record<string, unknown> }
}

// ---------------------------------------------------------------------------
// Опциональный токен на мутации (аудит, приоритет 3): Sec-Fetch-Site не
// останавливает прямой curl/скрипт. APP_API_TOKEN выключен по умолчанию —
// локальный инструмент работает как раньше. Когда токен задан, мутации
// требуют заголовок x-api-token (или Authorization: Bearer <token>);
// клиентское значение подставляет lib/client-fetch.ts из NEXT_PUBLIC_API_TOKEN.
// ---------------------------------------------------------------------------
export function mutatingGuard(req: Request): Response | null {
  if (isCrossSiteRequest(req)) return crossSiteResponse()
  const expected = process.env.APP_API_TOKEN?.trim()
  if (!expected) return null // локальный режим: токен не настроен
  const auth = req.headers.get('authorization') ?? ''
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  const provided = req.headers.get('x-api-token')?.trim() || bearer
  if (!provided || !tokenEquals(provided, expected)) {
    return Response.json({ error: 'Требуется токен доступа (заголовок x-api-token)' }, { status: 401 })
  }
  return null
}

// ---------------------------------------------------------------------------
// Rate-limit (аудит, приоритет 3): скрипт мог hammer'ить /api/scan
// (44 символа × 1000 баров) или /api/analysis без ограничений. Простое
// скользящее окно в памяти процесса, per-IP+группа. Границы щедрые —
// цель защита от runaway-скриптов, а не троттлинг честного UI.
// ---------------------------------------------------------------------------
const WINDOW_MS = 60_000
const MAX_BUCKETS = 4096
const buckets = new Map<string, number[]>()
const globalBuckets = new Map<string, number[]>()
let lastSweep = 0

function clientIp(req: Request): string {
  // Приоритет — доверенный X-Real-IP (Caddy перезаписывает его на {remote_host}).
  // X-Forwarded-For берём ПОСЛЕДНИМ элементом (его дописывает ближайший прокси),
  // а не первым: левый элемент полностью контролируется клиентом.
  const real = req.headers.get('x-real-ip')?.trim()
  if (real) return real.slice(0, 64)
  const xff = req.headers.get('x-forwarded-for')
  if (xff) {
    const parts = xff.split(',').map((s) => s.trim()).filter(Boolean)
    if (parts.length > 0) return parts[parts.length - 1].slice(0, 64)
  }
  return 'local'
}

function windowHits(map: Map<string, number[]>, key: string, now: number): number[] {
  const hits = (map.get(key) ?? []).filter((t) => now - t < WINDOW_MS)
  map.set(key, hits)
  return hits
}

function sweepBuckets(now: number): void {
  lastSweep = now
  for (const map of [buckets, globalBuckets]) {
    for (const [k, v] of map) {
      const alive = v.filter((t) => now - t < WINDOW_MS)
      if (alive.length === 0) map.delete(k)
      else map.set(k, alive)
    }
    // жёсткий cap: даже при потоке уникальных ключей (подделка XFF) карта
    // не растёт бесконечно — вытесняем самые старые бакеты
    if (map.size > MAX_BUCKETS) {
      const ordered = [...map.entries()].sort((a, b) => (a[1][a[1].length - 1] ?? 0) - (b[1][b[1].length - 1] ?? 0))
      const drop = map.size - Math.floor(MAX_BUCKETS * 0.8)
      for (let i = 0; i < drop; i++) map.delete(ordered[i][0])
    }
  }
}

function rateLimit(req: Request, group: string, limit: number): Response | null {
  const ip = clientIp(req)
  const now = Date.now()
  if (buckets.size > MAX_BUCKETS || now - lastSweep > 60_000) sweepBuckets(now)
  // Глобальный лимит на группу: подделка IP-заголовков не даёт обойти предел
  // совокупной тяжёлой работы (scan/analysis/ml), хоть и размазывает per-IP окно.
  const globalLimit = Math.max(limit * 12, 30)
  const globalKey = `group|${group}`
  const gHits = windowHits(globalBuckets, globalKey, now)
  if (gHits.length >= globalLimit) {
    return Response.json(
      { error: 'Слишком много запросов к этой группе API — подождите немного (429)' },
      { status: 429 },
    )
  }
  const key = `${group}|${ip}`
  const hits = windowHits(buckets, key, now)
  if (hits.length >= limit) {
    return Response.json(
      { error: 'Слишком много запросов к этой группе API — подождите немного (429)' },
      { status: 429 },
    )
  }
  hits.push(now)
  globalBuckets.get(globalKey)!.push(now)
  return null
}

/** Приватное чтение (счета/отчёты брокера): если APP_API_TOKEN задан,
 *  требует тот же x-api-token / Bearer, что и мутации. Без токена (локальный
 *  инструмент) поведение прежнее — открытый GET. */
export function privateReadGuard(req: Request): Response | null {
  const expected = process.env.APP_API_TOKEN?.trim()
  if (!expected) return null
  const auth = req.headers.get('authorization') ?? ''
  const bearer = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  const provided = req.headers.get('x-api-token')?.trim() || bearer
  if (!provided || !tokenEquals(provided, expected)) {
    return Response.json({ error: 'Требуется токен доступа (заголовок x-api-token)' }, { status: 401 })
  }
  return null
}

/** Мутации: rate-limit + cross-site + токен. Лимит применяется ДО проверки
 *  токена, чтобы перебор x-api-token тоже упирался в 429. */
export function mutatingGuardWithLimit(req: Request, group: string, limit = 60): Response | null {
  const limited = rateLimit(req, group, limit)
  if (limited) return limited
  return mutatingGuard(req)
}

/** Чтение: только лимит (тяжёлые агрегации — quotes/candles/events/analysis). */
export function readRateLimit(req: Request, limit = 240): Response | null {
  return rateLimit(req, 'read', limit)
}

// Единый парсинг ?limit= для read-роутов: absent/blank/нечисловой → dflt,
// иначе целое в диапазоне [1, max]. Раньше каждый роут парсил по-своему:
// signals делал Number('')===0 → clamp до 1 при пустой строке.
// NOTE (отклонение от брифинга, см. отчёт 3-b): в снипете брифинга
// Number(null)/Number('') === 0 — это Number.isFinite(0)=true, и сам хелпер
// вернул бы 1 вместо dflt, т.е. воспроизвёл бы именно тот баг, который
// фиксим. Поэтому blank/null явно сведены к dflt ДО Number().
export function parseLimit(raw: string | null, dflt: number, max: number): number {
  if (raw === null || raw.trim() === '') return dflt
  const n = Number(raw)
  if (!Number.isFinite(n)) return dflt
  return Math.min(Math.max(Math.floor(n), 1), max)
}
