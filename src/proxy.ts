import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'

// Торговые данные не должны кэшироваться промежуточными узлами.
// Next 16.5: конвенция middleware.ts объявлена устаревшей (⚠ в dev.log,
// аудит 4.7) — файл переименован в proxy.ts, экспорт proxy вместо middleware.
export function proxy(_req: NextRequest) {
  const res = NextResponse.next()
  res.headers.set('Cache-Control', 'no-store')
  return res
}

export const config = { matcher: ['/api/:path*'] }
