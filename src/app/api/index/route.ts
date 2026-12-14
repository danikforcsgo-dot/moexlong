import { NextResponse } from 'next/server'
import { fetchMoexIndex } from '@/lib/market'
import { readRateLimit } from '@/lib/server/api-guard'

export const dynamic = 'force-dynamic'

/**
 * IMOEX (Индекс МосБиржи) — market benchmark for the header chip.
 * Always HTTP 200 with `index: null` when no data is available: the UI hides
 * the chip instead of erroring (an unavailable benchmark is not an app error).
 * Server-cached 60s inside fetchMoexIndex; the caller may poll freely.
 */
export async function GET(req: Request) {
  const limited = readRateLimit(req)
  if (limited) return limited
  // defensive guard (audit F14): the index chip must never error the route —
  // an unavailable benchmark is hidden by the UI, not surfaced as a 5xx
  try {
    const idx = await fetchMoexIndex()
    return NextResponse.json({ ts: Date.now(), index: idx })
  } catch (e) {
    // audit: full error to the server log only — the response body never
    // carries e.message (pattern of the other routes), the UI just hides the chip
    console.error('[index]', e)
    return NextResponse.json({ ts: Date.now(), index: null })
  }
}
