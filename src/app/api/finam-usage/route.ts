// Квоты и права сессии Финама — для статус-карточки в Setup:
//   /usage             — remaining/limit по каждому методу (окно ~60 с)
//   /sessions/details  — срок токена, readonly, торговые счета,
//                        права рыночных данных (quote_level/delay по MIC)
// Оба вызова дешёвые (свои квоты: usage — 200/мин), кеш на слое finam.ts
// 30/60 с. Сбой одной части не топит другую: allSettled + честные ошибки.

import { NextRequest, NextResponse } from 'next/server'
import { privateReadGuard, readRateLimit } from '@/lib/server/api-guard'
import { fetchFinamUsage, fetchFinamSessionInfo, FinamQuota, FinamSessionInfo } from '@/lib/finam'

export const dynamic = 'force-dynamic'

/** Номера счетов — приватные данные: наружу только маскированный хвост. */
function maskAccountId(id: string): string {
  return id.length <= 4 ? '***' : `***${id.slice(-4)}`
}

export async function GET(req: NextRequest) {
  const limited = readRateLimit(req)
  if (limited) return limited
  const auth = privateReadGuard(req)
  if (auth) return auth
  const [usageRes, sessionRes] = await Promise.allSettled([
    fetchFinamUsage(),
    fetchFinamSessionInfo(),
  ])
  const quotas: FinamQuota[] = usageRes.status === 'fulfilled' ? usageRes.value : []
  const rawSession: FinamSessionInfo | null = sessionRes.status === 'fulfilled' ? sessionRes.value : null
  const session: FinamSessionInfo | null = rawSession
    ? { ...rawSession, accountIds: rawSession.accountIds.map(maskAccountId) }
    : null
  const usageError = usageRes.status === 'rejected' ? String(usageRes.reason).slice(0, 220) : null
  const sessionError = sessionRes.status === 'rejected' ? String(sessionRes.reason).slice(0, 220) : null
  if (!quotas.length && !session) {
    // оба слоя не ответили — честный 502 (Финам недоступен/ключ не задан)
    return NextResponse.json(
      { error: `Квоты Финама недоступны: ${usageError ?? sessionError ?? 'нет ответа'}` },
      { status: 502 },
    )
  }
  return NextResponse.json({ ts: Date.now(), quotas, session, usageError, sessionError })
}
