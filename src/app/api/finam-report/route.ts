// Брокерские отчёты Финама (/v1/report): запуск генерации по торговому
// счёту за период (до 92 дней) и статус/ссылка готового отчёта.
//   POST {days?}  — запустить отчёт по первому счёту из токена
//   GET  ?id=...  — статус генерации (NOT_FOUND/PENDING/IN_PROGRESS/SUCCESS/ERROR)
// Отчёт — документ брокера (сделки/комиссии), ссылка на файл отдаёт сам
// Финам (url из /report/{id}/info). В токене без торговых счетов — честный
// 503: аналитический терминал такую ошибку показывает, не выдумывает данные.

import { NextRequest, NextResponse } from 'next/server'
import { mutatingGuardWithLimit, privateReadGuard, readJsonBody, readRateLimit } from '@/lib/server/api-guard'
import { fetchFinamReportInfo, fetchFinamReportStart, fetchFinamSessionInfo } from '@/lib/finam'

export const dynamic = 'force-dynamic'

const MAX_DAYS = 92
// id отчёта Финама — безопасный токен; точки/слэши не пропускаем, чтобы
// encodeURIComponent('..') не превращал путь /report/../info
const REPORT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

function mskDateIso(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000)
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Moscow' }).format(d)
}

function maskAccountId(id: string): string {
  return id.length <= 4 ? '***' : `***${id.slice(-4)}`
}

export async function POST(req: NextRequest) {
  const limited = mutatingGuardWithLimit(req, 'finam-report', 12)
  if (limited) return limited
  let days = MAX_DAYS
  const parsed = await readJsonBody(req)
  if (!parsed.ok) {
    return NextResponse.json({ error: 'Некорректный JSON: ожидался объект' }, { status: 400 })
  }
  const n = Number(parsed.body.days)
  if (Number.isFinite(n) && n > 0) days = Math.min(Math.floor(n), MAX_DAYS)
  try {
    const session = await fetchFinamSessionInfo()
    const accountId = session.accountIds[0]
    if (!accountId) {
      return NextResponse.json(
        { error: 'В токене Финама нет торговых счетов — брокерский отчёт недоступен (это read-only API-токен)' },
        { status: 503 },
      )
    }
    const reportId = await fetchFinamReportStart(accountId, mskDateIso(-days), mskDateIso(0))
    // accountId наружу не отдаём (UI его не использует) — только маску
    return NextResponse.json({ reportId, accountId: maskAccountId(accountId), days })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[finam-report POST]', msg)
    return NextResponse.json({ error: `Отчёт не запущен (Финам): ${msg.slice(0, 200)}` }, { status: 502 })
  }
}

export async function GET(req: NextRequest) {
  const limited = readRateLimit(req)
  if (limited) return limited
  const auth = privateReadGuard(req)
  if (auth) return auth
  const id = (req.nextUrl.searchParams.get('id') ?? '').trim()
  if (!id) {
    return NextResponse.json({ error: 'Не задан идентификатор отчёта (?id=...)' }, { status: 400 })
  }
  if (!REPORT_ID_RE.test(id)) {
    return NextResponse.json({ error: 'Некорректный идентификатор отчёта' }, { status: 400 })
  }
  try {
    const info = await fetchFinamReportInfo(id)
    return NextResponse.json({ info: { ...info, accountId: maskAccountId(info.accountId || '') } })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.error('[finam-report GET]', msg)
    return NextResponse.json({ error: `Статус отчёта недоступен (Финам): ${msg.slice(0, 200)}` }, { status: 502 })
  }
}
