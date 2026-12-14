import { NextResponse } from 'next/server'
import { allSymbols, UNIVERSES } from '@/lib/universes'
import { db } from '@/lib/db'
import { ensureWatchlistDefaults } from '@/lib/server/settings'
import { readRateLimit } from '@/lib/server/api-guard'

export const dynamic = 'force-dynamic'

// Read-лимит как у остальных GET-роутов: ensureWatchlistDefaults делает
// upsert в БД — авто-поллинг без лимита мог бы долбить SQLite впустую.
export async function GET(req: Request) {
  const limited = readRateLimit(req)
  if (limited) return limited
  try {
    await ensureWatchlistDefaults()
    const watch = await db.watchItem.findMany({ orderBy: { createdAt: 'asc' } })
    return NextResponse.json({
      universes: UNIVERSES,
      symbols: allSymbols(),
      watchlist: watch.map((w) => w.symbolId),
    })
  } catch (e) {
    console.error('[symbols]', e)
    return NextResponse.json({ error: 'Внутренняя ошибка сервера' }, { status: 500 })
  }
}
