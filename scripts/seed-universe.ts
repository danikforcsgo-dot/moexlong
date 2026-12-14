// One-off: validate the expanded MOEX universe against the T-Bank Invest API
// and persist ticker→FIGI/lot mappings into SymbolMeta so the app (and every
// future restart) skips the FindInstrument burst for 41 tickers.
// Run: bun run scripts/seed-universe.ts
import { PrismaClient } from '@prisma/client'
import { readFileSync } from 'node:fs'
import https from 'node:https'

const db = new PrismaClient()

// load token from the non-volatile secrets store (same as instrumentation)
function loadToken(): string {
  const raw = readFileSync('/home/z/.secrets/tinkoff.env', 'utf8')
  const m = raw.match(/^TINKOFF_TOKEN=(.*)$/m)
  return m ? m[1].trim() : ''
}

const TOKEN = process.env.TINKOFF_TOKEN ?? loadToken()
if (!TOKEN) {
  console.error('No TINKOFF_TOKEN found')
  process.exit(1)
}

const API = 'invest-public-api.tinkoff.ru'
const API_PATH = '/rest'

function post(method: string, body: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const req = https.request(
      {
        hostname: API,
        port: 443,
        path: `${API_PATH}/${method}`,
        method: 'POST',
        // sandbox TLS interception — opt-in only, mirroring the app itself:
        // lib/tinkoff.ts and lib/http.ts verify certs UNLESS the env flag is
        // explicitly set (audit 2-d: the hardcode ignored the project's own
        // security model)
        rejectUnauthorized: process.env.TINKOFF_INSECURE_TLS !== '1' ? true : false,
        timeout: 10_000,
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'User-Agent': '4CEngineWeb/1.0',
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }))
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function quo(v: { units?: string | number; nano?: number } | undefined): number {
  if (!v) return 0
  return Number(v.units ?? 0) + (v.nano ?? 0) / 1e9
}

const NEW_TICKERS = [
  'TATN', 'VTBR', 'T', 'NVTK', 'LKOH', 'ROSN', 'PLZL', 'GMKN', 'YDEX', 'VKCO',
  'OZON', 'MOEX', 'ALRS', 'AFKS', 'X5', 'CHMF', 'AFLT', 'MGNT', 'SPBE', 'SIBN',
  'NLMK', 'SNGSP', 'MAGN', 'RUAL', 'IRAO', 'CNRU', 'MTLR', 'TRNFP', 'PHOR',
  'POSI', 'FLOT', 'MTSS', 'HYDR', 'SVCB', 'SNGS', 'RTKM', 'SGZH', 'FESH', 'BELU',
  // ЗАПРЕЩЕНО расширять этот список: вселенная в src/lib/universes.ts
  // ЗАМОРОЖЕНА пользователем (2026-12-09) — 41 тикер, новые не добавлять.
  // (Попытка расширения на 15 имён была полностью отозвана пользователем.)
]

interface Instrument {
  ticker: string
  figi: string
  classCode: string
  instrumentType: string
  lot?: number
  name?: string
  currency?: string
}

async function main() {
  const found = new Map<string, Instrument>()
  const failed: string[] = []

  for (const t of NEW_TICKERS) {
    const { status, text } = await post(
      'tinkoff.public.invest.api.contract.v1.InstrumentsService/FindInstrument',
      { query: t, instrumentKind: 'INSTRUMENT_TYPE_SHARE', instrumentStatus: 'INSTRUMENT_STATUS_BASE' },
    )
    if (status !== 200) {
      console.error(`${t}: HTTP ${status} ${text.slice(0, 120)}`)
      failed.push(t)
      await sleep(1200)
      continue
    }
    const list = (JSON.parse(text).instruments ?? []) as Instrument[]
    const match =
      list.find((i) => i.ticker === t && i.classCode === 'TQBR') ??
      list.find((i) => i.ticker === t && i.classCode !== 'TQCB')
    if (!match) {
      console.error(`${t}: no TQBR match, candidates: ${list.slice(0, 3).map((i) => `${i.ticker}@${i.classCode}`).join(', ') || 'none'}`)
      failed.push(t)
    } else {
      found.set(t, match)
      console.log(`${t}: OK figi=${match.figi} classCode=${match.classCode} lot=${match.lot} name=${match.name} price=${quo(match.lastPrice as never)}`)
    }
    await sleep(1200) // ~50 rpm
  }

  console.log(`\nresolved: ${found.size}/${NEW_TICKERS.length}, failed: ${failed.join(', ') || 'none'}`)

  if (found.size > 0) {
    const { status, text } = await post(
      'tinkoff.public.invest.api.contract.v1.MarketDataService/GetLastPrices',
      { figi: [...found.values()].map((i) => i.figi) },
    )
    const prices = new Map<string, number>()
    if (status === 200) {
      for (const lp of (JSON.parse(text).lastPrices ?? []) as { figi: string; price: { units: string; nano: number } }[]) {
        prices.set(lp.figi, quo(lp.price))
      }
    }
    for (const [t, inst] of found) {
      const last = prices.get(inst.figi)
      console.log(`${t}: last=${last ?? '?'}`)
      await db.symbolMeta.upsert({
        where: { id: `moex:${t}` },
        create: {
          id: `moex:${t}`,
          universe: 'moex',
          ticker: t,
          name: inst.name ?? t,
          currency: 'RUB',
          priceStep: 0.01,
          source: 't-bank',
          figi: inst.figi,
          lot: inst.lot ?? 1,
        },
        update: { figi: inst.figi, lot: inst.lot ?? 1, name: inst.name ?? t },
      })
    }
    console.log('SymbolMeta rows upserted with figi/lot')
  }
  await db.$disconnect()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
