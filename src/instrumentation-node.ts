// Node.js-only bootstrap: restores provider secrets wiped by sandbox .env
// regeneration, seeds the default watchlist, and starts the background
// refresher. Loaded conditionally from instrumentation.ts (nodejs runtime
// only) — never bundled into the Edge runtime.
import fs from 'node:fs'
import path from 'node:path'
import { ensureRefresher } from './lib/refresher'
import { ensureSignalMonitor } from './lib/signal-monitor'
import { ensureWatchlistDefaults, restoreSettingsFromBackup } from './lib/server/settings'
import { normalizeDatabaseUrl } from './lib/server/db-url'

// Secrets file resolution (audit, приоритет 2): NO hardcoded sandbox path —
//   1. TINKOFF_SECRETS_FILE env (absolute or cwd-relative);
//   2. <project>/.secrets/tinkoff.env (portable default);
//   3. legacy sandbox location, kept ONLY as a read-only fallback so the
//      existing durable secret keeps loading until it is migrated.
const SECRETS_CANDIDATES: string[] = [
  ...(process.env.TINKOFF_SECRETS_FILE?.trim()
    ? [path.resolve(process.cwd(), process.env.TINKOFF_SECRETS_FILE.trim())]
    : []),
  path.resolve(process.cwd(), '.secrets', 'tinkoff.env'),
  // legacy sandbox path — только POSIX: на Windows '/home/z/...' резолвится
  // в C:\home\z\.secrets (файл с токенами вне проекта)
  ...(process.platform === 'win32' ? [] : ['/home/z/.secrets/tinkoff.env']),
]
const SECRETS_FILE = SECRETS_CANDIDATES.find((p) => fs.existsSync(p)) ?? SECRETS_CANDIDATES[0]

// The durable SQLite location is resolved by lib/server/db-url.ts and
// passed to PrismaClient as an EXPLICIT datasourceUrl at construction time
// (lib/db.ts). This late env patch is only a cosmetic sync for any
// non-Prisma reader — the client itself no longer depends on it.
function restoreDatabaseUrl(): void {
  normalizeDatabaseUrl()
}

export function restoreSecrets(): void {
  try {
    if (!fs.existsSync(SECRETS_FILE)) return
    for (const line of fs.readFileSync(SECRETS_FILE, 'utf8').split('\n')) {
      const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
      if (!m) continue
      const [, key, value] = m
      // strip one pair of surrounding quotes — the naive KEY=value parser must
      // accept both dotenv-style TINKOFF_INSECURE_TLS="1" and bare 1; quoted
      // values used to stay literal ("" / "1"), silently disabling the TLS
      // workaround and faking a non-empty token (found 2026-12-10)
      const raw = value.trim()
      const unquoted =
        raw.length >= 2 &&
        ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
          ? raw.slice(1, -1)
          : raw
      if (!process.env[key]) process.env[key] = unquoted
    }
    if (process.env.TINKOFF_TOKEN || process.env.FINAM_API_KEY) {
      const restored: string[] = []
      if (process.env.TINKOFF_TOKEN) restored.push('T-Bank')
      if (process.env.FINAM_API_KEY) restored.push('Finam')
      console.log(`[bootstrap] provider secrets restored from ${SECRETS_FILE} (${restored.join(' + ')})`)
    }
  } catch {
    // unreadable secrets file must never crash the server; the provider
    // chain reports the missing token through its own fast-fail path
  }
  restoreDatabaseUrl()
}

// Self-heal write-through (2026-12-13: ПОТЕРЯ КЛЮЧЕЙ ПОВТОРИЛАСЬ — .env был
// перезаписан песочницей 2026-12-13 10:21, а обе durable-копии tinkoff.env
// к тому моменту отсутствовали, восстанавливать было нечего). Пока в
// окружении есть значение ключа — оно дописывается в durable-хранилища:
// сначала копия внутри проекта, затем /home/z/.secrets (вне зоны перезаписи).
// Любой будущий ключ, попавший в .env/.env.local руками, переживёт
// следующую перезапись .env уже после первого старта сервера. TLS-флаги
// тоже сохраняются: их потеря молча возвращает строгую проверку сертификатов
// и ломает T-Bank в песочнице.
const PERSISTABLE_KEYS = [
  'TINKOFF_TOKEN',
  'FINAM_API_KEY',
  'TINKOFF_INSECURE_TLS',
  'MOEX_INSECURE_TLS',
] as const
// Цель записи — TINKOFF_SECRETS_FILE (start-prod передаёт абсолютный путь от
// корня проекта; standalone server.js уже сделал chdir в .next/standalone,
// поэтому cwd-относительный путь писал бы секреты внутрь сборочного каталога).
const PERSIST_PATHS = [
  process.env.TINKOFF_SECRETS_FILE?.trim()
    ? path.resolve(process.env.TINKOFF_SECRETS_FILE.trim())
    : path.resolve(process.cwd(), '.secrets', 'tinkoff.env'),
  ...(process.platform === 'win32' ? [] : ['/home/z/.secrets/tinkoff.env']),
]

function persistSecretsIfMissing(): void {
  const present = PERSISTABLE_KEYS.filter((k) => process.env[k]?.trim())
  if (!present.length) return
  for (const file of PERSIST_PATHS) {
    try {
      const stored = new Map<string, string>()
      try {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
          if (m) stored.set(m[1], m[2])
        }
      } catch {
        // файла нет или не читается — создадим заново ниже
      }
      let dirty = false
      for (const k of present) {
        const envValue = (process.env[k] ?? '').trim()
        if (stored.get(k)?.trim() !== envValue) {
          stored.set(k, envValue)
          dirty = true
        }
      }
      if (!dirty) continue
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(
        file,
        [...stored].map(([k, v]) => `${k}=${v}`).join('\n') + '\n',
        { mode: 0o600 },
      )
      console.log(`[bootstrap] provider secrets persisted to ${file} (${present.join(' + ')})`)
    } catch {
      // несостоявшаяся запись не должна ронять старт; файл пересоздастся
      // при следующем запуске
    }
  }
}

restoreSecrets()
persistSecretsIfMissing()

// Audit (data §1): ensureRefresher() had ZERO call sites — the 20s maintenance
// loop (quote snapshot + rotating candle refresh into SQLite) was dead code,
// so the restart-proof cache only filled when a UI request happened to kick
// it. Start it here, exactly where the module header says it should run.
try {
  ensureRefresher()
} catch {
  // a failed refresher start must never crash the server boot
}

// Buyer Mega Spike monitor: whole-universe sweep every 30s → /api/signals
// (the user asked for automatic signals instead of clicking through charts).
try {
  ensureSignalMonitor()
} catch {
  // a failed monitor start must never crash the server boot
}

// Seed the default watchlist at boot instead of relying solely on the
// write-inside-GET in /api/symbols and /api/watchlist (audit F10).
try {
  void ensureWatchlistDefaults().catch(() => {})
} catch {
  // non-fatal: the GET routes still seed on demand
}

// Settings durability (user request): a destructive `db push` / sandbox
// rebuild must never cost the trader their saved engine params. The durable
// backup at /home/z/.secrets/app-settings.json wins over a missing or
// placeholder DB row — restore it BEFORE any request auto-creates defaults.
try {
  void restoreSettingsFromBackup().catch(() => {})
} catch {
  // non-fatal: loadSettings retries the restore on first read
}
