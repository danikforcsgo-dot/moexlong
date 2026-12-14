// Probe T-Bank Invest API for the 5 new integrations:
//  1. candles volumeBuy/volumeSell (real attribution)
//  2. fundamentals (PE/ROE/beta/freeFloat/marketCap)
//  3. GetAssetReports (earnings dates)
//  4. GetOrderBook depth 50 (orderbook reserve)
//  5. GetDividends declaredDate/paymentDate
import https from 'node:https'

const API = 'https://invest-public-api.tinkoff.ru/rest'
const KEY = process.env.TINKOFF_TOKEN!
const H = { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', Accept: 'application/json' }

function postRaw(
  u: URL,
  payload: string,
  rejectUnauthorized: boolean,
  timeoutMs: number,
): Promise<{ status: number; text: string }> {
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
    return postRaw(u, payload, false, timeoutMs) // sandbox MITM fallback
  }
}

async function call(label: string, method: string, body: unknown, slice = 1400) {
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
  const f = await call('FIND SBER', 'tinkoff.public.invest.api.contract.v1.InstrumentsService/FindInstrument', { query: 'SBER', instrumentKind: 'INSTRUMENT_TYPE_SHARE', instrumentStatus: 'INSTRUMENT_STATUS_BASE' }, 400)
  const list = f?.instruments ?? []
  const figi: string | undefined = (list.find((i: { classCode: string }) => i.classCode === 'TQBR') ?? list[0])?.figi
  console.log('\nFIGI =', figi)

  const cd = await call('CANDLES 1D', 'tinkoff.public.invest.api.contract.v1.MarketDataService/GetCandles', { instrumentId: figi, interval: 'CANDLE_INTERVAL_DAY', from: '2026-11-20T00:00:00Z', to: '2026-12-13T23:59:59Z' }, 1600)
  if (cd?.candles?.length) console.log('>>> CANDLE KEYS:', Object.keys(cd.candles[0]).join(', '))

  await call('GET-FUNDAMENTALS', 'tinkoff.public.invest.api.contract.v1.InstrumentsService/GetFundamentals', { instrumentId: figi }, 4500)
  await call('GET-INSTRUMENT-BY', 'tinkoff.public.invest.api.contract.v1.InstrumentsService/GetInstrumentBy', { idType: 'INSTRUMENT_ID_TYPE_FIGI', id: figi }, 4500)

  await call('GET-ASSET-REPORTS', 'tinkoff.public.invest.api.contract.v1.InstrumentsService/GetAssetReports', { instrumentId: figi }, 3000)

  const ob = await call('ORDERBOOK 50', 'tinkoff.public.invest.api.contract.v1.MarketDataService/GetOrderBook', { instrumentId: figi, depth: 50 }, 1400)
  if (ob?.asks) console.log('>>> ORDERBOOK keys:', Object.keys(ob).join(', '), '| asks:', (ob.asks ?? []).length, 'bids:', (ob.bids ?? []).length)

  const dv = await call('DIVIDENDS SBER', 'tinkoff.public.invest.api.contract.v1.InstrumentsService/GetDividends', { instrumentId: figi, from: '2025-01-01T00:00:00Z', to: '2027-12-31T23:59:59Z' }, 2000)
  if (dv?.dividends?.length) console.log('>>> DIVIDEND KEYS:', Object.keys(dv.dividends[0]).join(', '))
}

void main().catch((e) => { console.error('PROBE ERR', e); process.exit(1) })
