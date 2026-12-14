// Probe #2 — fix the failing calls
const API = 'https://api.finam.ru/v1'
const KEY = process.env.FINAM_API_KEY!

async function main() {
  const a = await fetch(`${API}/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: KEY }),
  })
  const sess = (await a.json()) as { token?: string }
  if (!sess.token) { console.log('AUTH FAIL', a.status); return }
  const tok = sess.token

  const get = async (label: string, path: string, opts?: { post?: unknown; noAuth?: boolean }) => {
    const t0 = Date.now()
    const res = await fetch(`${API}${path}`, {
      method: opts?.post ? 'POST' : 'GET',
      headers: opts?.noAuth ? { 'Content-Type': 'application/json' } : { Authorization: tok, 'Content-Type': 'application/json' },
      body: opts?.post ? JSON.stringify(opts.post) : undefined,
    })
    const text = await res.text()
    console.log(`\n=== ${label} [${Date.now() - t0}ms HTTP ${res.status}]`)
    try { console.log(JSON.stringify(JSON.parse(text)).slice(0, 1200)) } catch { console.log(text.slice(0, 300)) }
  }

  // past-dividends variations
  await get('PAST-DIVS SBER minimal', '/past-dividends?symbol=SBER@MISX&limit=5')
  await get('PAST-DIVS SBER 2025', '/past-dividends?symbol=SBER@MISX&date_from.year=2025&date_from.month=1&date_from.day=1&date_to.year=2026&date_to.month=12&date_to.day=31&sort_direction=DESC&limit=5')
  // news variations
  await get('NEWS no filter', '/news/history?limit=3')
  await get('NEWS sources=finam', '/news/history?filter.sources=finam&limit=3')
  await get('NEWS symbol list', '/news/history?filter.symbols=SBER%40MISX&limit=3')
  // sessions/details without Authorization header (token only in body)
  await get('SESSION DETAILS body-token', '/sessions/details', { post: { token: tok }, noAuth: true })
}

void main().catch((e) => { console.error('PROBE ERR', e); process.exit(1) })
