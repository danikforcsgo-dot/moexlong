import { NextRequest, NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { findSymbol } from '@/lib/universes'
import { ensureWatchlistDefaults } from '@/lib/server/settings'
import { mutatingGuardWithLimit } from '@/lib/server/api-guard'

export const dynamic = 'force-dynamic'

export async function GET() {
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
    const body = (await req.json().catch(() => ({}))) as { symbolId?: string }
    const symbolId = body.symbolId ?? ''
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
