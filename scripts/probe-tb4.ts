// Probe #4: verify GetAssetFundamentals with assetUid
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

async function post(url: string, body: unknown, timeoutMs = 12000): Promise<{ status: number; text: string }> {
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

async function main() {
  const SBER_ASSET_UID = '40d89385-a03a-4659-bf4e-d3ecba011782'
  const SBER_FIGI = 'BBG004730N88'

  const r1 = await post(`${API}/tinkoff.public.invest.api.contract.v1.InstrumentsService/GetAssetFundamentals`, { assets: [SBER_ASSET_UID] })
  console.log('FUNDAMENTALS assetUid: HTTP', r1.status)
  const j = JSON.parse(r1.text) as { fundamentals?: Record<string, unknown>[] }
  const f = j.fundamentals?.[0]
  if (f) {
    const interesting = ['asset_uid', 'currency', 'market_capitalization', 'beta', 'free_float', 'pe_ratio_ttm', 'roe', 'roa', 'shares_outstanding', 'dividend_yield_daily_ttm', 'eps_ttm', 'high_price_last_52_weeks', 'low_price_last_52_weeks', 'forward_annual_dividend_yield']
    for (const k of interesting) console.log(`  ${k} =`, f[k])
    console.log('  ALL KEYS:', Object.keys(f).join(', '))
  } else console.log('  body:', r1.text.slice(0, 400))

  const r2 = await post(`${API}/tinkoff.public.invest.api.contract.v1.InstrumentsService/GetAssetFundamentals`, { assets: [SBER_FIGI] })
  console.log('\nFUNDAMENTALS figi: HTTP', r2.status, '| has fundamentals:', !!(JSON.parse(r2.text) as { fundamentals?: unknown }).fundamentals)
}

void main().catch((e) => { console.error('PROBE ERR', e); process.exit(1) })
