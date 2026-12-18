// Client-side resilient fetch layer.
//
// Why it exists: inside a dev sandbox a JSON endpoint can fail in several ugly
// ways — the dev server recompiles/restarts mid-request (connection cut → EMPTY
// body), the gateway resets the socket on a long request, or a proxy answers
// with a non-JSON error page. Calling res.json() on any of those throws the
// cryptic "Failed to execute 'json' on 'Response': Unexpected end of JSON
// input". This helper:
//   1. reads the body as TEXT first, then JSON.parse in a guarded try/catch;
//   2. retries transient failures (empty/broken body, 5xx, network, timeout);
//   3. surfaces server {error} bodies when they ARE valid JSON;
//   4. raises Russian-language errors the UI can show as-is.
//
// Abort semantics are preserved: when the caller's external signal aborts, the
// helper re-throws a DOMException('AbortError') exactly like native fetch —
// existing "if (signal.aborted) return" checks keep working.

export class ApiError extends Error {
  readonly status: number
  /** transient (5xx / 429 / empty body / network) — safe to retry */
  readonly retryable: boolean
  constructor(message: string, status = 0, retryable = false) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.retryable = retryable
  }
}

const sleep = (ms: number, signal?: AbortSignal | null) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'))
      return
    }
    const onAbort = () => {
      clearTimeout(t)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

function statusHint(status: number): string {
  switch (status) {
    case 400:
      return 'Некорректный запрос (400)'
    case 401:
      return 'Требуется авторизация (401)'
    case 403:
      return 'Доступ запрещён (403)'
    case 404:
      return 'Метод API не найден (404)'
    case 422:
      return 'Недостаточно данных для расчёта (422)'
    case 429:
      return 'Слишком частые запросы — подождите пару секунд (429)'
    case 500:
      return 'Внутренняя ошибка сервера (500)'
    case 502:
      return 'Сервер вернул недопустимый ответ (502) — повторите попытку'
    case 503:
      return 'Сервис временно недоступен (503)'
    case 504:
      return 'Сервер не уложился во время ожидания (504)'
    default:
      return `Ошибка HTTP ${status}`
  }
}

function isNetworkError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e)
  return /fetch failed|Failed to fetch|network|ECONN|ERR_SOCKET|socket|ENOTFOUND|EAI_AGAIN/i.test(msg)
}

export interface SafeJsonOptions extends Omit<RequestInit, 'signal'> {
  /** per-attempt timeout; 0 disables (default 30 000) */
  timeoutMs?: number
  /** extra attempts AFTER the first (default 1 → 2 total) */
  retries?: number
  /** base pause before a retry, scaled by attempt number (default 900) */
  retryDelayMs?: number
  /** external cancellation signal (same semantics as native fetch) */
  signal?: AbortSignal | null
}

export async function fetchJsonSafe<T = unknown>(url: string, opts: SafeJsonOptions = {}): Promise<T> {
  const { timeoutMs = 30_000, retries = 1, retryDelayMs = 900, signal: external, ...init } = opts
  // опциональный API-токен (аудит, приоритет 3): когда оператор задал
  // NEXT_PUBLIC_API_TOKEN, клиент автоматически сопровождает запросы
  // заголовком x-api-token — серверная проверка в lib/server/api-guard.ts
  const headers = new Headers(init.headers ?? {})
  const token = process.env.NEXT_PUBLIC_API_TOKEN
  if (token && !headers.has('x-api-token')) headers.set('x-api-token', token)
  let lastErr: Error = new ApiError('Неизвестная ошибка сети')

  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    const controller = new AbortController()
    const onAbort = () => controller.abort()
    if (external) {
      if (external.aborted) controller.abort()
      else external.addEventListener('abort', onAbort, { once: true })
    }
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : null
    try {
      const res = await fetch(url, { ...init, headers, signal: controller.signal })
      // body as TEXT first — an empty/truncated body must not explode inside
      // the Response.json() decoder with an unreadable browser message
      const text = await res.text()
      let data: unknown
      let parsed = false
      if (text.trim().length > 0) {
        try {
          data = JSON.parse(text)
          parsed = true
        } catch {
          parsed = false
        }
      }
      if (!res.ok) {
        const apiMsg =
          parsed && data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string'
            ? (data as { error: string }).error
            : null
        throw new ApiError(apiMsg ?? statusHint(res.status), res.status, res.status >= 500 || res.status === 429)
      }
      if (!parsed) {
        // 200 OK with an empty/garbage body — dev-server restart mid-request,
        // proxy reset etc. Transient: worth one more attempt.
        throw new ApiError('Сервер вернул пустой или повреждённый ответ — терминал перезапускается. Повторите попытку.', 200, true)
      }
      return data as T
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e))
      // caller cancelled — rethrow the native abort shape, NEVER retry
      if (external?.aborted) {
        throw new DOMException('Aborted', 'AbortError')
      }
      // our own timeout abort surfaces as AbortError too — translate it into
      // an actionable message instead of a bare "signal is aborted"
      if (e instanceof DOMException && e.name === 'AbortError') {
        lastErr = new ApiError(`Сервер не ответил за ${Math.round(timeoutMs / 1000)} с — повторите попытку`, 0, true)
      } else if (isNetworkError(lastErr)) {
        // socket reset / connection refused mid-request — the raw browser
        // text ("Failed to fetch") is meaningless to a trader
        lastErr = new ApiError('Нет связи с сервером — соединение оборвалось. Повторите попытку.', 0, true)
      }
      const retryable = lastErr instanceof ApiError ? lastErr.retryable : isNetworkError(lastErr)
      if (attempt > retries || !retryable) break
      // пауза перед повтором прерывается внешним abort (смена тикера/вкладки
      // не должна ждать 0.9–2.7с и блокировать single-flight следующего запроса)
      if (external?.aborted) throw new DOMException('Aborted', 'AbortError')
      await sleep(retryDelayMs * attempt, external)
    } finally {
      if (timer) clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
    }
  }
  throw lastErr
}
