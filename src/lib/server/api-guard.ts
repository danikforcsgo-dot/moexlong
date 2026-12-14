// Guard для мутирующих запросов: браузер присылает неоспоримый (forbidden header)
// заголовок Sec-Fetch-Site. cross-site = CSRF из чужого сайта в открытом браузере
// пользователя — отклоняем. Отсутствие заголовка (curl, скрипты) и same-origin — пропускаем.
export function isCrossSiteRequest(req: Request): boolean {
  return req.headers.get('sec-fetch-site') === 'cross-site'
}
export function crossSiteResponse(): Response {
  return Response.json({ error: 'Запрос отклонён: сторонний источник запроса' }, { status: 403 })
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
  if (provided !== expected) {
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
const buckets = new Map<string, number[]>()
let lastSweep = 0

function rateLimit(req: Request, group: string, limit: number): Response | null {
  const ip =
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('x-real-ip')?.trim() ||
    'local'
  const key = `${group}|${ip}`
  const now = Date.now()
  const hits = (buckets.get(key) ?? []).filter((t) => now - t < WINDOW_MS)
  if (hits.length >= limit) {
    buckets.set(key, hits)
    return Response.json(
      { error: 'Слишком много запросов к этой группе API — подождите немного (429)' },
      { status: 429 },
    )
  }
  hits.push(now)
  buckets.set(key, hits)
  // периодическая уборка пустых бакетов — карта не должна расти вечность
  if (buckets.size > 4096 && now - lastSweep > 60_000) {
    lastSweep = now
    for (const [k, v] of buckets) {
      const alive = v.filter((t) => now - t < WINDOW_MS)
      if (alive.length === 0) buckets.delete(k)
      else buckets.set(k, alive)
    }
  }
  return null
}

/** Мутации: cross-site + токен + щедрый лимит на группу роута. */
export function mutatingGuardWithLimit(req: Request, group: string, limit = 60): Response | null {
  const guarded = mutatingGuard(req)
  if (guarded) return guarded
  return rateLimit(req, group, limit)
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
