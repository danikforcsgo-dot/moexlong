// Sandbox-resilient HTTP layer.
//
// Production default: certificate verification is ALWAYS ON. The preview
// sandbox terminates outbound TLS through its own CA, so Node's fetch()
// rejects every external HTTPS call with "self signed certificate in
// certificate chain" — when the failure is TLS-related we retry through
// node:https. That fallback runs with verification DISABLED only when the
// operator explicitly opts in via INSECURE_TLS=1 (sandbox-only; audit
// security §3: an unverified channel must never be the silent default).
// STRICT_TLS=1 additionally disables the fallback entirely.
// The legacy MOEX_INSECURE_TLS/MOEX_STRICT_TLS names keep working (the
// MOEX ISS provider was removed from the project 2026-12-13).

import https from 'node:https'
import fs from 'node:fs'
import path from 'node:path'
import tls from 'node:tls'

// Russian national CA (Минцифры) — T-Bank Invest API serves its TLS chain
// from Russian Trusted Root/Sub CA, which is NOT in the Node/Bun default
// (Mozilla) store: Node fetch() rejects it as "self signed certificate".
// The fix (audit security §3 done right — verification stays ON): trust the
// official public certs from gu-st.ru, committed at certs/russian-trusted-ca.pem
// (sha256 root D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:
// 68:B5:BD:70:3E:97:88:CA:8E:CF:31, verified 2026-12-13). NODE_EXTRA_CA_CERTS
// (set in the dev/start scripts) covers fetch() globally; this bundle also
// feeds the node:https fallback below so verification never has to be
// disabled for the T-Bank chain to validate.
let caBundleCache: string[] | null = null
function russianTrustedBundle(): string[] {
  if (caBundleCache) return caBundleCache
  const certs: string[] = []
  try {
    const p = process.env.RU_CA_BUNDLE?.trim() || path.resolve(process.cwd(), 'certs', 'russian-trusted-ca.pem')
    if (fs.existsSync(p)) {
      const text = fs.readFileSync(p, 'utf8')
      for (const m of text.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? []) {
        certs.push(m + '\n')
      }
    }
  } catch {
    // unreadable bundle → fall back to defaults only
  }
  caBundleCache = certs
  return certs
}

export function httpsCaOption(): string[] | undefined {
  const extra = russianTrustedBundle()
  if (extra.length === 0) return undefined
  // passing `ca` REPLACES the store — re-include Node's built-in roots
  return [...tls.rootCertificates, ...extra]
}

export interface HttpResult {
  status: number
  text: string
}

const MAX_RESPONSE_BYTES = 12 * 1024 * 1024

export function isTlsError(err: unknown): boolean {
  if (process.env.STRICT_TLS === '1' || process.env.MOEX_STRICT_TLS === '1') return false
  const parts: string[] = []
  let cur: unknown = err
  for (let depth = 0; cur && depth < 4; depth++) {
    if (cur instanceof Error) {
      parts.push(cur.message)
      cur = (cur as Error & { cause?: unknown }).cause
    } else {
      parts.push(String(cur))
      cur = null
    }
  }
  const msg = parts.join(' ')
  return /self signed|certificate|ERR_TLS|SSL|TLS/i.test(msg)
}

interface ExtraHeaders {
  [h: string]: string
}

function httpsRequest(
  url: string,
  method: 'GET' | 'POST',
  body: string | null,
  extra: ExtraHeaders | undefined,
  timeoutMs: number,
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const req = https.request(
      {
        hostname: u.hostname,
        port: 443,
        path: u.pathname + u.search,
        method,
        // SECURITY (audit): verification ON by default; the sandbox MITM
        // workaround requires the explicit INSECURE_TLS=1 opt-in (legacy
        // MOEX_INSECURE_TLS name still honored). The Russian Trusted CA
        // bundle is appended so T-Bank's national-CA chain validates.
        rejectUnauthorized: !(process.env.INSECURE_TLS === '1' || process.env.MOEX_INSECURE_TLS === '1'),
        ...(httpsCaOption() ? { ca: httpsCaOption() } : {}),
        timeout: timeoutMs,
        headers: {
          'User-Agent': '4CEngineWeb/1.0',
          Accept: 'application/json',
          ...(method === 'POST'
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body ?? '') }
            : {}),
          ...extra,
        },
      },
      (res) => {
        const status = res.statusCode ?? 0
        const chunks: Buffer[] = []
        let size = 0
        let oversized = false
        res.on('data', (c: Buffer) => {
          if (oversized) return
          size += c.length
          if (size > MAX_RESPONSE_BYTES) {
            // не копим и не отдаём обрезанный JSON: рвём поток и честно падаем
            oversized = true
            res.destroy(new Error(`response body exceeds ${MAX_RESPONSE_BYTES} bytes`))
            return
          }
          chunks.push(c)
        })
        res.on('end', () => {
          if (!oversized) resolve({ status, text: Buffer.concat(chunks).toString('utf8') })
        })
        // аудит 2-b: обрыв сокета после заголовков эмитится как error на
        // IncomingMessage — без обработчика промис висел бы навсегда
        res.on('error', reject)
      },
    )
    req.on('timeout', () => req.destroy(new Error(`timeout after ${timeoutMs}ms`)))
    req.on('error', reject)
    // POST-вариант (Finam Trade API): тот же TLS-фолбэк и лимит тела, что и
    // у GET — отличия только в методе/теле/заголовках
    if (method === 'POST' && body != null) req.write(body)
    req.end()
  })
}

function httpsGet(url: string, timeoutMs: number): Promise<HttpResult> {
  return httpsRequest(url, 'GET', null, undefined, timeoutMs)
}

function httpsPost(url: string, body: string, extra: ExtraHeaders | undefined, timeoutMs: number): Promise<HttpResult> {
  return httpsRequest(url, 'POST', body, extra, timeoutMs)
}

/** Чтение тела fetch() с тем же лимитом MAX_RESPONSE_BYTES, что и в https-фолбэке:
 *  превышение рвёт поток и бросает ошибку вместо тихого обрезания/переполнения. */
async function readFetchTextLimited(res: Response): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      size += value.byteLength
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {})
        throw new Error(`response body exceeds ${MAX_RESPONSE_BYTES} bytes`)
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // поток уже закрыт/отменён
    }
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')
}

export async function fetchText(url: string, timeoutMs = 15000, extra?: ExtraHeaders): Promise<HttpResult> {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'User-Agent': '4CEngineWeb/1.0', Accept: 'application/json', ...extra },
    })
    return { status: res.status, text: await readFetchTextLimited(res) }
  } catch (err) {
    if (!isTlsError(err)) throw err
    // fall through to https fallback
  }
  return httpsGet(url, timeoutMs)
}

/** POST JSON — Finam Trade API (аутентификация сессии) отвечает POST-ом;
 *  тот же TLS-фолбэк-паттерн, что у fetchText. Возвращает статус и тело БЕЗ
 *  броска на не-200: вызывающий различает 401 «ключ отклонён» от сетевой
 *  ошибки (обработка в lib/finam.ts). */
export async function fetchTextPost(
  url: string,
  body: string,
  extra?: ExtraHeaders,
  timeoutMs = 10000,
): Promise<HttpResult> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'User-Agent': '4CEngineWeb/1.0',
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...extra,
      },
      body,
    })
    return { status: res.status, text: await readFetchTextLimited(res) }
  } catch (err) {
    if (!isTlsError(err)) throw err
  }
  return httpsPost(url, body, extra, timeoutMs)
}

export async function fetchJson<T>(url: string, timeoutMs = 15000, extra?: ExtraHeaders): Promise<T> {
  const { status, text } = await fetchText(url, timeoutMs, extra)
  if (status !== 200) {
    throw new Error(`HTTP ${status} from ${new URL(url).host}${new URL(url).pathname}`)
  }
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error(`Bad JSON from ${new URL(url).host}${new URL(url).pathname}`)
  }
}

