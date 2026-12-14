// Probe #3: fundamentals — GetFundamentals/GetShare with proper ids
import https from 'node:https'

const API = 'https://invest-public-api.tinkoff.ru/rest'
const KEY = process.env.TINKOFF_TOKEN!
const H = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' }

function postRaw(u: URL, payload: string, rejectUnauthorized: boolean, timeoutMs: number): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { hostname: u.hostname, port: 443, path: u.pathname, method: 'POST', rejectUnauthorized, timeout: timeoutMs, headers: { ...H, 'Content-Length': Buffer.byteLength(payload) } },
      (r) => {
        const chunks: Buffer[] = []
        let size = 0
        r.on('data', (c: Buffer) => { size += c.length; if (size <= 8 * 1024 * 1024) chunks.push(c) })
        r.on('end', () => resolve({ status: r.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

async function post(url: string, body: unknown, timeoutMs = 10000): Promise<{ status: number; text: string }> {
  const u = new URL(url)
  const payload = JSON.stringify(body)
  try {
    const res = await fetch(url, { method: 'POST', headers: H, body: payload, signal: AbortSignal.timeout(timeoutMs) })
    return { status: res.status, text: await res.text() }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (!/certificate|TLS|SSL|tls/i.test(msg)) throw e
    return postRaw(u, payload, false, timeoutMs)
  }
}

async function call(label: string, method: string, body: unknown, slice = 2600) {
  const t0 = Date.now()
  try {
    const { status, text } = await post(`${API}/${method}`, body)
    console.log(`\n=== ${label} [${Date.now() - t0}ms HTTP ${status}]`)
    try {
      const j = JSON.parse(text)
      console.log(JSON.stringify(j).slice(0, slice))
      return j
    } catch {
      console.log(text.slice(0, 300))
      return null
    }
  } catch (e) {
    console.log(`\n=== ${label} [${Date.now() - t0}ms] ERR ${e instanceof Error ? e.message : e}`)
    return null
  }
}

async function main() {
  const SBER_FIGI = 'BBG004730N88'
  const SBER_UID = 'e6123145-9665-43e0-8413-cd61b8aa9b13'
  const SBER_ASSET_UID = '40d89385-a03a-4659-bf4e-d3ecba011782'

  await call('GetFundamentals uid', 'tinkoff.public.invest.api.contract.v1.InstrumentsService/GetFundamentals', { instrumentId: SBER_UID }, 4000)
  await call('GetFundamentals figi+from/to', 'tinkoff.public.invest.api.contract.v1.InstrumentsService/GetFundamentals', { instrumentId: SBER_FIGI, from: '2025-01-01T00:00:00Z', to: '2026-12-31T23:59:59Z' }, 4000)
  await call('GetShare figi', 'tinkoff.public.invest.api.contract.v1.InstrumentsService/GetShare', { idType: 'INSTRUMENT_ID_TYPE_FIGI', id: SBER_FIGI }, 5000)
  await call('GetShare uid', 'tinkoff.public.invest.api.contract.v1.InstrumentsService/GetShare', { idType: 'INSTRUMENT_ID_TYPE_UID', id: SBER_UID }, 5000)
  await call('AssetsService/GetAssetBy uid', 'tinkoff.public.invest.api.contract.v1.AssetsService/GetAssetBy', { idType: 'ASSET_ID_TYPE_UID', id: SBER_ASSET_UID }, 5000)
  await call('AssetsService/GetAssetFundamentals assetuid', 'tinkoff.public.invest.api.contract.v1.AssetsService/GetAssetFundamentals', { idType: 'ASSET_ID_TYPE_UID', id: SBER_ASSET_UID }, 5000)
}

void main().catch((e) => { console.error('PROBE ERR', e); process.exit(1) })
