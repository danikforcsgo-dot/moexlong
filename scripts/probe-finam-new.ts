// Live probe of the NEW Finam endpoints (2026-12-13): orderbook, trades,
// dividends past/future, splits, bonds, options, news, usage, sessions/details.
// One-off diagnostic — not part of the app runtime.

const API = 'https://api.finam.ru/v1'
const KEY = process.env.FINAM_API_KEY!

async function main() {
  const a = await fetch(`${API}/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: KEY }),
  })
  const sess = (await a.json()) as { token?: string }
  if (!sess.token) {
    console.log('AUTH FAIL', a.status)
    return
  }
  const tok = sess.token
  console.log('AUTH OK, token len', tok.length)

  const get = async (label: string, path: string, post?: unknown) => {
    const t0 = Date.now()
    const res = await fetch(`${API}${path}`, {
      method: post ? 'POST' : 'GET',
      headers: { Authorization: tok, 'Content-Type': 'application/json' },
      body: post ? JSON.stringify(post) : undefined,
    })
    const text = await res.text()
    const ms = Date.now() - t0
    let body: unknown = null
    try { body = JSON.parse(text) } catch { /* raw */ }
    console.log(`\n=== ${label} [${ms}ms HTTP ${res.status}]`)
    const s = JSON.stringify(body)
    console.log(s ? s.slice(0, 1400) : text.slice(0, 400))
  }

  await get('ORDERBOOK SBER', '/instruments/SBER@MISX/orderbook')
  await get('TRADES SBER', '/instruments/SBER@MISX/trades/latest')
  await get('FUTURE-DIVS SBER', '/future-dividends?symbol=SBER@MISX&sort_direction=ASC&limit=5')
  await get('PAST-DIVS SBER', '/past-dividends?symbol=SBER@MISX&date_from.year=2023&date_to.year=2027&sort_direction=DESC&limit=5')
  await get('PAST-DIVS MTSS', '/past-dividends?symbol=MTSS@MISX&date_from.year=2023&date_to.year=2027&sort_direction=DESC&limit=3')
  await get('FUTURE-DIVS MTSS', '/future-dividends?symbol=MTSS@MISX&sort_direction=ASC&limit=3')
  await get('SPLITS PAST SIBN', '/splits/past?symbol=SIBN@MISX&sort_direction=DESC&limit=5')
  await get('SPLITS FUTURE SBER', '/splits/future?symbol=SBER@MISX&sort_direction=ASC&limit=5')
  await get('BONDS FUTURE OFZ', '/bonds/future?symbol=SU26238RMFS4@MISX&sort_direction=ASC&limit=5')
  await get('OPTIONS SBER', '/assets/SBER@MISX/options')
  await get('NEWS SBER', '/news/history?filter.symbols=SBER@MISX&limit=3')
  await get('NEWS SOURCES', '/news/sources')
  await get('USAGE', '/usage')
  await get('SESSION DETAILS', '/sessions/details', { token: tok })
}

void main().catch((e) => { console.error('PROBE ERR', e); process.exit(1) })
