// Regenerates the offline dividend seed snapshot (src/data/dividends-seed.json)
// from the primary live provider (T-Bank InstrumentsService/GetDividends).
//
// Run when the snapshot should be refreshed (e.g. quarterly — new declared
// payouts appear, issuers start/stop paying):
//   bun run scripts/gen-dividend-seed.ts
//
// The seed is the LAST layer of the dividend chain in lib/dividends.ts:
// it is served (with an honest degraded flag) when both T-Bank and MOEX ISS
// are unreachable, so it should cover 2019 → +3 years for the whole frozen
// 41-ticker universe. NOTE: the script does NOT touch the database — the
// ticker→FIGI mapping is read from SymbolMeta (persisted at runtime).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'

// restore secrets like the dev server does (bootstrap restoreSecrets)
try {
  for (const line of readFileSync(new URL('../.secrets/tinkoff.env', import.meta.url), 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"(.*)"$/, '$1').trim()
  }
} catch {
  // no secrets file — T-Bank will fail fast and the script reports it
}
process.env.TINKOFF_INSECURE_TLS = '1'

import { fetchTinkoffDividends } from '../src/lib/tinkoff'
import { allSymbols } from '../src/lib/universes'

const FROM = '2019-01-01T00:00:00Z'
const TO = '2029-01-01T00:00:00Z'

async function main(): Promise<void> {
  const symbols = allSymbols()
  console.log('symbols:', symbols.length)
  const bySymbol: Record<string, unknown[]> = {}
  let failed = 0
  let empty = 0
  let total = 0
  for (const s of symbols) {
    try {
      const events = await fetchTinkoffDividends(s.ticker, FROM, TO)
      bySymbol[s.symbolId] = events
      total += events.length
      if (events.length === 0) empty++
      console.log(`${s.ticker}: ${events.length} events`)
    } catch (e) {
      failed++
      bySymbol[s.symbolId] = []
      console.log(`${s.ticker}: FAIL ${(e as Error).message.slice(0, 80)}`)
    }
  }
  const out = {
    generatedAt: new Date().toISOString(),
    source: 't-bank',
    range: ['2019-01-01', '2029-01-01'],
    bySymbol,
  }
  const dir = new URL('../src/data/', import.meta.url)
  mkdirSync(dir, { recursive: true })
  writeFileSync(new URL('../src/data/dividends-seed.json', import.meta.url), JSON.stringify(out, null, 1) + '\n')
  console.log(`done: ${symbols.length} symbols, ${total} events, empty=${empty}, failed=${failed}`)
  if (failed > 0) process.exitCode = 1
}

void main()
