import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { findSymbol } from '@/lib/universes'
import { ensureWatchlistDefaults } from '@/lib/server/settings'
import { mutatingGuardWithLimit, readJsonBody, readRateLimit } from '@/lib/server/api-guard'

export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  // Read-лимит как в /api/symbols (аудит 2026-12-15): ensureWatchlistDefaults
  // делает upsert в БД — авто-поллинг без лимита долбил SQLite впустую.
  const limited = readRateLimit(req)
  if (limited) return limited
  try {
    await ensureWatchlistDefaults()
    const watch = await db.watchItem.findMany({ orderBy: { createdAt: 'asc' } })
    return NextResponse.json({ watchlist: watch.map((w) => w.symbolId) })
  } catch (e) {
    console.error('[watchlist]', e)
    return NextResponse.json({ error: 'Внутренняя ошибка сервера' }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  const guarded = mutatingGuardWithLimit(req, 'watchlist', 60)
  if (guarded) return guarded
  try {
    const parsed = await readJsonBody(req)
    if (!parsed.ok) return NextResponse.json({ error: 'Некорректный JSON: ожидался объект' }, { status: 400 })
    const body = parsed.body as { symbolId?: unknown }
    const symbolId = typeof body.symbolId === 'string' ? body.symbolId : ''
    if (!findSymbol(symbolId)) return NextResponse.json({ error: 'Unknown symbol' }, { status: 400 })
    await db.watchItem.upsert({
      where: { symbolId },
      create: { symbolId },
      update: {},
    })
    const watch = await db.watchItem.findMany({ orderBy: { createdAt: 'asc' } })
    return NextResponse.json({ watchlist: watch.map((w) => w.symbolId) })
  } catch (e) {
    console.error('[watchlist]', e)
    return NextResponse.json({ error: 'Внутренняя ошибка сервера' }, { status: 500 })
  }
}

export async function DELETE(req: NextRequest) {
  const guarded = mutatingGuardWithLimit(req, 'watchlist', 60)
  if (guarded) return guarded
  try {
    const symbolId = req.nextUrl.searchParams.get('symbolId') ?? ''
    // validation (audit F11): an arbitrary string used to silently no-op
    if (!findSymbol(symbolId)) {
      return NextResponse.json({ error: `Unknown symbol ${symbolId}` }, { status: 400 })
    }
    await db.watchItem.deleteMany({ where: { symbolId } })
    const watch = await db.watchItem.findMany({ orderBy: { createdAt: 'asc' } })
    return NextResponse.json({ watchlist: watch.map((w) => w.symbolId) })
  } catch (e) {
    console.error('[watchlist]', e)
    return NextResponse.json({ error: 'Внутренняя ошибка сервера' }, { status: 500 })
  }
}
