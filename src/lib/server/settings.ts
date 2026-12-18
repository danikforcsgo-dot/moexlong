import fs from 'node:fs'
import path from 'node:path'
import { db } from '@/lib/db'
import { sanitizeParams, sanitizeUi } from '@/lib/params'
import { allSymbols } from '@/lib/universes'
import { DEFAULT_PARAMS, DEFAULT_UI, EngineParams, UiPrefs } from '@/lib/types'

export interface StoredSettings {
  engine: EngineParams
  ui: UiPrefs
}

// ---------------------------------------------------------------------------
// Durable settings backup.
//
// Why: the SQLite AppSettings row was historically wiped whenever a schema
// change ran `prisma db push --accept-data-loss` (table rebuilds) or the
// sandbox regenerated the environment. The trader's saved engine params are
// the most valuable persistent state of the terminal — losing them to an
// infrastructure hiccup is unacceptable. So every save also writes a
// standalone JSON snapshot to /home/z/.secrets/ (the same durable location
// as the Tinkoff token), and boot/first-read restore it whenever the DB row
// is missing, broken, or a freshly auto-created defaults placeholder.
// ---------------------------------------------------------------------------

// Durable backup path (audit, приоритет 2): NO hardcoded sandbox location.
//   1. SETTINGS_BACKUP_FILE env (absolute or cwd-relative);
//   2. <project>/.secrets/app-settings.json (portable default).
// A legacy sandbox file (if present) is migrated to the new location ONCE,
// so the trader's snapshot survives this path change without manual steps.
// legacy sandbox path — только POSIX (на Windows '/home/z/...' = C:\home\z\...)
const LEGACY_SANDBOX_BACKUP = process.platform === 'win32' ? '' : '/home/z/.secrets/app-settings.json'

const SETTINGS_BACKUP = process.env.SETTINGS_BACKUP_FILE?.trim()
  ? path.resolve(process.cwd(), process.env.SETTINGS_BACKUP_FILE.trim())
  : path.resolve(process.cwd(), '.secrets', 'app-settings.json')

// one-time legacy migration: old durable location → new portable one
try {
  if (LEGACY_SANDBOX_BACKUP && !fs.existsSync(SETTINGS_BACKUP) && fs.existsSync(LEGACY_SANDBOX_BACKUP)) {
    fs.mkdirSync(path.dirname(SETTINGS_BACKUP), { recursive: true })
    fs.copyFileSync(LEGACY_SANDBOX_BACKUP, SETTINGS_BACKUP)
    console.log(`[settings] legacy backup migrated: ${LEGACY_SANDBOX_BACKUP} → ${SETTINGS_BACKUP}`)
  }
} catch {
  // best-effort migration — the DB row remains the source of truth
}

interface SettingsBackup {
  engine: EngineParams
  ui: UiPrefs
  savedAt: number // epoch ms of the save the snapshot came from
}

function readBackup(): SettingsBackup | null {
  let text: string
  try {
    text = fs.readFileSync(SETTINGS_BACKUP, 'utf8')
  } catch (e) {
    // ENOENT = the backup has never been written yet — normal, stay silent.
    // ANY OTHER read failure (EACCES, EISDIR, …) used to be swallowed as
    // "no backup", hiding a broken durable path from the operator
    // (consilium 3-b #8) — surface it instead.
    const code = (e as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') return null
    console.warn('[settings] backup read failed', e instanceof Error ? e.message : String(e))
    return null
  }
  try {
    const parsed = JSON.parse(text) as SettingsBackup
    if (!parsed || typeof parsed !== 'object') return null
    if (!parsed.engine || !parsed.ui) return null
    if (typeof parsed.savedAt !== 'number' || !Number.isFinite(parsed.savedAt)) return null
    return parsed
  } catch {
    // missing/unparseable/corrupt backup content — DB remains the source of truth
    return null
  }
}

// warn-once flag (consilium 3-b #8): a permanently broken backup path would
// otherwise print a warning on EVERY save — one line per process is enough.
let backupWarned = false
let backupWriteSeq = 0

function writeBackup(engine: EngineParams, ui: UiPrefs, savedAt = Date.now()): void {
  try {
    const payload: SettingsBackup = { engine, ui, savedAt }
    // the .secrets dir may not exist on a fresh machine (path is now
    // operator-configurable) — create it before the atomic replace
    fs.mkdirSync(path.dirname(SETTINGS_BACKUP), { recursive: true })
    // atomic replace: tmp file + rename, so a mid-write kill never truncates;
    // unique tmp name (pid+counter) — fixed `${backup}.tmp` raced between
    // concurrent saves/processes and could publish a half-written mix
    const tmp = `${SETTINGS_BACKUP}.${process.pid}.${++backupWriteSeq}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 })
    fs.renameSync(tmp, SETTINGS_BACKUP)
  } catch (e) {
    // backup is best-effort hardening — never let it break the actual save,
    // but the operator must see WHY the durable snapshot stopped updating
    if (!backupWarned) {
      backupWarned = true
      console.warn('[settings] backup write failed', e instanceof Error ? e.message : String(e))
    }
  }
}

/**
 * Recursively key-sorted JSON — order-independent deep-equality for param
 * objects. The old Object.keys()-sorted stringify silently dropped nested
 * values whose keys were not in the top-level whitelist ({a:{b:1}} was
 * "equal" to {a:{b:2}}), weakening placeholder detection if a param ever
 * becomes nested (consilium 2-d #3). DEFAULT_PARAMS is flat today; this
 * keeps the comparison correct tomorrow.
 */
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  const rec = v as Record<string, unknown>
  const keys = Object.keys(rec).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(',')}}`
}

/** key-sorted JSON — order-independent deep-equality for param objects */
function normFlat(o: Record<string, unknown>): string {
  return stableStringify(o)
}

/** true when the DB row is a boot-auto-created defaults placeholder (or
 *  unparseable garbage) rather than something the trader actually saved */
function isPlaceholderRow(engineJson: string | null | undefined): boolean {
  if (!engineJson) return true
  try {
    const raw = JSON.parse(engineJson) as Record<string, unknown>
    return normFlat(raw) === normFlat(DEFAULT_PARAMS as unknown as Record<string, unknown>)
  } catch {
    return true
  }
}

/**
 * Restore the trader's last saved settings from the durable backup when the
 * DB row cannot represent them. Called at server boot and from loadSettings.
 *
 * Decision matrix (backup exists):
 *  - DB row missing                     → restore
 *  - DB row placeholder/garbage         → restore (a fresh auto-created
 *    defaults row must never shadow the real saved settings)
 *  - DB row is real saved settings      → newer of the two wins; the losing
 *    side is re-synced so DB and backup converge
 */
export async function restoreSettingsFromBackup(): Promise<boolean> {
  const backup = readBackup()
  if (!backup) return false
  let row: { engine: string; ui: string; updatedAt: Date } | null = null
  try {
    row = await db.appSettings.findUnique({
      where: { id: 'default' },
      select: { engine: true, ui: true, updatedAt: true },
    })
  } catch (e) {
    // a FAILED read (Prisma P2021/P2022/P1001/timeout…) is NOT the same as a
    // missing row: the old catch treated any error as "no row" and upserted
    // the backup over the DB — a transient DB outage silently rolled the
    // trader's newer saved settings back (consilium 3-b #8). Skip the restore
    // entirely; the backup stays on disk for the next successful attempt.
    console.warn('[settings] restore skipped: DB read failed', e instanceof Error ? e.message : String(e))
    return false
  }

  const engine = sanitizeParams(backup.engine)
  const ui = sanitizeUi(backup.ui)

  if (row) {
    const rowIsReal = !isPlaceholderRow(row.engine)
    const rowAt = row.updatedAt ? new Date(row.updatedAt).getTime() : 0
    if (rowIsReal && rowAt >= backup.savedAt) {
      // DB is ahead: keep it, but converge the backup to match (covers
      // saves made while the backup file was deleted/absent). One query for
      // BOTH fields — two separate reads could straddle a concurrent save and
      // snapshot a mixed engine/ui chimera (consilium 2-d #5).
      try {
        const engineDb = sanitizeParams(JSON.parse(row.engine) as Record<string, unknown>)
        const uiDb = sanitizeUi(JSON.parse(row.ui) as Record<string, unknown>)
        writeBackup(engineDb, uiDb, rowAt)
      } catch {
        // best-effort sync only
      }
      return false
    }
  }

  try {
    await db.appSettings.upsert({
      where: { id: 'default' },
      create: { id: 'default', engine: JSON.stringify(engine), ui: JSON.stringify(ui) },
      update: { engine: JSON.stringify(engine), ui: JSON.stringify(ui) },
    })
    // honest reason: missing row / auto-created placeholder / a real row that
    // is simply OLDER than the backup (the old log always claimed placeholder,
    // even for a real row — consilium 2-d #2)
    const reason = !row
      ? 'missing'
      : !isPlaceholderRow(row.engine)
        ? 'real but older than backup'
        : 'a defaults placeholder'
    console.log(
      `[settings] restored from durable backup (saved ${new Date(backup.savedAt).toISOString()}) — DB row was ${reason}`,
    )
    return true
  } catch {
    // DB unavailable at boot — the backup stays on disk for the next attempt
    return false
  }
}

export async function loadSettings(): Promise<StoredSettings> {
  let row = await db.appSettings.findUnique({ where: { id: 'default' } })
  if (!row) {
    // row missing → the durable backup must get the FIRST word, before the
    // defaults auto-create below turns a wiped row into a silent reset
    await restoreSettingsFromBackup()
    row = await db.appSettings.findUnique({ where: { id: 'default' } })
  }
  if (!row) {
    // upsert вместо create: два параллельных первых чтения (GET settings +
    // анализ/скан) гоняли create по unique id → P2002 → 500
    row = await db.appSettings.upsert({
      where: { id: 'default' },
      create: {
        id: 'default',
        engine: JSON.stringify(DEFAULT_PARAMS),
        ui: JSON.stringify(DEFAULT_UI),
      },
      update: {},
    })
  }
  try {
    const raw = JSON.parse(row.engine) as Record<string, unknown>
    // One-time legacy migration (audit #1): settings blobs written before the
    // extensions-audit carried fkOn/sqzOn/pocOn = true ONLY because the old
    // DEFAULT_PARAMS had them on — the row was auto-created at first boot,
    // not deliberately chosen in the UI. That build predates the new climax
    // baseline keys, so their absence marks a legacy blob; the extension
    // switches are re-resolved against the CURRENT defaults (OFF = Pine
    // parity). A settings blob saved after this fix keeps its stored values.
    if (!('clxBaseExcl' in raw)) {
      delete raw.fkOn
      delete raw.sqzOn
      delete raw.pocOn
    }
    return {
      engine: sanitizeParams(raw),
      ui: sanitizeUi(JSON.parse(row.ui)),
    }
  } catch {
    // corrupt row → try the durable backup before falling back to defaults
    if (await restoreSettingsFromBackup()) {
      const backup = readBackup()
      if (backup) {
        return { engine: sanitizeParams(backup.engine), ui: sanitizeUi(backup.ui) }
      }
    }
    return { engine: { ...DEFAULT_PARAMS }, ui: { ...DEFAULT_UI } }
  }
}

export async function saveSettings(engineRaw: unknown, uiRaw: unknown): Promise<StoredSettings> {
  const engine = sanitizeParams(engineRaw)
  const ui = sanitizeUi(uiRaw)
  const row = await db.appSettings.upsert({
    where: { id: 'default' },
    create: { id: 'default', engine: JSON.stringify(engine), ui: JSON.stringify(ui) },
    update: { engine: JSON.stringify(engine), ui: JSON.stringify(ui) },
  })
  // durable snapshot: survives destructive db pushes, DB-file recreation and
  // sandbox rebuilds (writeBackup is atomic and best-effort). The snapshot is
  // stamped with the row's OWN updatedAt: stamping with Date.now() after the
  // write made backup.savedAt strictly newer than the row, so every boot took
  // the backup-wins branch even for identical content (consilium 2-d #2).
  writeBackup(engine, ui, new Date(row.updatedAt).getTime() || Date.now())
  return { engine, ui }
}

// Метка в AppSettings (id 'watchlist-seeded', не пересекается с 'default'):
// сид watchlist выполняется РОВНО один раз за жизнь БД. Прежняя проверка
// count()===0 заново засевала все 41 бумагу после того, как пользователь
// осознанно снял последнюю звезду.
const WATCHLIST_SEEDED_ID = 'watchlist-seeded'

export async function ensureWatchlistDefaults(): Promise<void> {
  try {
    const seeded = await db.appSettings.findUnique({ where: { id: WATCHLIST_SEEDED_ID }, select: { id: true } })
    if (seeded) return
    const count = await db.watchItem.count()
    if (count === 0) {
      // Fresh database → seed the watchlist with the whole MOEX universe (41
      // TQBR names): the user pasted the board list explicitly and the scanner
      // screens the watchlist, so an empty list would render the scanner dead
      // on arrival. Users can unstar any ticker afterwards (stored per-row).
      try {
        await db.watchItem.createMany({
          data: allSymbols().map((s) => ({ symbolId: s.symbolId, note: 'default' })),
        })
      } catch {
        // boot seeding (instrumentation) and a GET /api/symbols or /api/watchlist
        // request can race the same empty table: the loser hits the unique
        // constraint (P2002) — the list is already seeded by the winner, which IS
        // the desired state (consilium 2-d #6; the loser used to 500)
      }
    }
    await db.appSettings.upsert({
      where: { id: WATCHLIST_SEEDED_ID },
      create: { id: WATCHLIST_SEEDED_ID, engine: '{}', ui: '{}' },
      update: {},
    })
  } catch {
    // DB недоступна — следующий запрос/бут повторит; список не критичен
  }
}
