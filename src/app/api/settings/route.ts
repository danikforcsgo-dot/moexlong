import { NextRequest, NextResponse } from 'next/server'
import { loadSettings, saveSettings } from '@/lib/server/settings'
import { mutatingGuardWithLimit, readJsonBody, readRateLimit } from '@/lib/server/api-guard'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const limited = readRateLimit(req)
  if (limited) return limited
  try {
    const s = await loadSettings()
    return NextResponse.json(s)
  } catch (e) {
    console.error('[settings]', e)
    return NextResponse.json({ error: 'Внутренняя ошибка сервера' }, { status: 500 })
  }
}

export async function PUT(req: NextRequest) {
  const guarded = mutatingGuardWithLimit(req, 'settings', 30)
  if (guarded) return guarded
  try {
    const parsed = await readJsonBody(req)
    if (!parsed.ok) {
      return NextResponse.json({ error: 'Некорректный JSON: ожидался объект' }, { status: 400 })
    }
    const body = parsed.body as { engine?: unknown; ui?: unknown }
    // durability guard (consilium 2-d #1): sanitizeParams({}) returns full
    // DEFAULT_PARAMS, so an empty/missing payload would overwrite BOTH the
    // saved DB row AND the durable backup with factory defaults — one stray
    // PUT used to kill the whole settings persistence chain. Reject instead.
    const badPayload =
      body.engine == null ||
      typeof body.engine !== 'object' ||
      Array.isArray(body.engine) ||
      body.ui == null ||
      typeof body.ui !== 'object' ||
      Array.isArray(body.ui)
    if (badPayload) {
      return NextResponse.json(
        { error: 'Некорректный payload: ожидались непустые объекты engine и ui' },
        { status: 400 },
      )
    }
    // empty objects (consilium 3-b #7): sanitizeParams({}) silently returns
    // full DEFAULT_PARAMS, so {engine:{},ui:{}} passed the shape check above
    // and wiped the trader's saved params (scoreMin=36/profLb=250 included).
    // An object PRESENT but with zero keys is a caller bug — reject it.
    const engineObj = body.engine as Record<string, unknown>
    const uiObj = body.ui as Record<string, unknown>
    if (Object.keys(engineObj).length === 0) {
      return NextResponse.json({ error: 'Пустой объект engine недопустим' }, { status: 400 })
    }
    if (Object.keys(uiObj).length === 0) {
      return NextResponse.json({ error: 'Пустой объект ui недопустим' }, { status: 400 })
    }
    // Частичный payload (например, {engine:{profLb:500}}) раньше затирал
    // остальные сохранённые поля дефолтами: мержим поверх текущих настроек.
    const current = await loadSettings()
    const s = await saveSettings({ ...current.engine, ...engineObj }, { ...current.ui, ...uiObj })
    return NextResponse.json(s)
  } catch (e) {
    console.error('[settings]', e)
    return NextResponse.json({ error: 'Внутренняя ошибка сервера' }, { status: 500 })
  }
}
