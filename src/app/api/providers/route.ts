import { NextRequest, NextResponse } from 'next/server'
import { getQuoteProviderStatuses, probeQuoteProviders, ensureProvidersProbed } from '@/lib/market'
import { mutatingGuard, readRateLimit } from '@/lib/server/api-guard'

export const dynamic = 'force-dynamic'

/**
 * GET /api/providers — live status of the market-data providers for the
 * Setup tab card. Two layers:
 *   base: what the LIVE request/refresher chain actually observed this
 *         process (last ok/fail per provider, fail class, config presence —
 *         never any secret values);
 *   ?probe=1: also fire one light on-demand probe per provider right now
 *         (Finam: a single SBER quote; T-Bank: GetAccounts auth check) and
 *         merge the results — resets pause windows on success.
 * Always HTTP 200: a provider being down is NOT an app error, the UI renders
 * the state as an honest badge.
 */
export async function GET(req: NextRequest) {
  const limited = readRateLimit(req)
  if (limited) return limited
  const probe = req.nextUrl.searchParams.get('probe') === '1'
  if (probe) {
    // probe расходует квоту провайдеров (побочный эффект) — при заданном
    // APP_API_TOKEN требуем токен как для мутаций
    const guard = mutatingGuard(req)
    if (guard) return guard
  }
  try {
    // авто-проба idle-провайдеров (раз в минуту, single-flight): карточка
    // перестаёт врать «фоновый опрос проверит» — опрос реально происходит
    await ensureProvidersProbed().catch(() => {})
    const probes = probe ? await probeQuoteProviders() : null
    const statuses = getQuoteProviderStatuses()
    return NextResponse.json({
      ts: Date.now(),
      providers: statuses,
      ...(probes ? { probes } : {}),
    })
  } catch (e) {
    // full error to the server log only (pattern of the other routes)
    console.error('[providers]', e)
    return NextResponse.json({ ts: Date.now(), providers: getQuoteProviderStatuses() })
  }
}
