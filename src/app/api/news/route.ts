// Новости по инструменту — Finam Trade API NewsService (/news/history).
// Живая проба 2026-12-13: /news/sources отвечает 200, но /news/history
// возвращает портальную 404 — метод задокументирован Финамом, но ещё не
// включён на их стороне. Маршрут отдаёт честную причину вместо пустого
// списка: когда Финам включит метод, UI заработает без правок.

import { NextRequest, NextResponse } from 'next/server'
import { parseLimit, readRateLimit } from '@/lib/server/api-guard'
import { findSymbol } from '@/lib/universes'
import { fetchFinamNews } from '@/lib/finam'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const limited = readRateLimit(req)
  if (limited) return limited
  const secid = (req.nextUrl.searchParams.get('secid') ?? '').trim().toUpperCase()
  if (secid && !findSymbol(`moex:${secid}`)) {
    return NextResponse.json({ error: `Неизвестный тикер: ${secid}` }, { status: 400 })
  }
  const limit = parseLimit(req.nextUrl.searchParams.get('limit'), 12, 40)
  try {
    const items = await fetchFinamNews(secid, limit)
    return NextResponse.json({ secid, items, ts: Date.now() })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[news]', msg)
    return NextResponse.json(
      {
        secid,
        items: [],
        error: `Новости Финама недоступны: ${msg.slice(0, 220)}`,
      },
      { status: 502 },
    )
  }
}
