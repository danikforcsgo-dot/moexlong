// Cross-platform replacement for the Unix-only `cp -r` chain (аудит,
// приоритет 1.4): copies static assets into the standalone output after
// `next build`. Works on Windows/Linux/macOS via node:fs.cpSync.
//
// Также чистит артефакт от секретов/локальной БД: Next копирует `.env*` в
// `.next/standalone` и трассирует файлы проекта — в деплой-пакет не должны
// попадать ключи (TINKOFF_TOKEN/FINAM_API_KEY) и build-time снимок SQLite
// (локальный `bun run start` теперь читает <проект>/db/custom.db по
// абсолютному APP_DB_FILE из scripts/start-prod.mjs).
import { cpSync, existsSync, readdirSync, rmSync } from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const staticDir = path.join(root, '.next', 'static')
const standaloneDir = path.join(root, '.next', 'standalone')
const publicDir = path.join(root, 'public')

if (!existsSync(standaloneDir)) {
  console.error('[copy-standalone] .next/standalone not found — run `next build` first')
  process.exit(1)
}
if (!existsSync(staticDir)) {
  console.error('[copy-standalone] .next/static not found — run `next build` first')
  process.exit(1)
}

// Чистим целевые каталоги от прошлых сборок (старые чанки/файлы копились)
const staticTarget = path.join(standaloneDir, '.next', 'static')
rmSync(staticTarget, { recursive: true, force: true })
cpSync(staticDir, staticTarget, { recursive: true })

if (existsSync(publicDir)) {
  const publicTarget = path.join(standaloneDir, 'public')
  rmSync(publicTarget, { recursive: true, force: true })
  cpSync(publicDir, publicTarget, { recursive: true })
}

// Санитайзер standalone: никаких секретов и локальной БД в артефакте
const removed = []
const drop = (p, recursive = true) => {
  if (!existsSync(p)) return
  rmSync(p, { recursive, force: true })
  removed.push(path.relative(standaloneDir, p) || path.basename(p))
}
drop(path.join(standaloneDir, '.secrets'))
for (const name of readdirSync(standaloneDir)) {
  if (name === '.env' || name.startsWith('.env.')) drop(path.join(standaloneDir, name), false)
}
const standaloneDb = path.join(standaloneDir, 'db')
if (existsSync(standaloneDb)) {
  for (const name of readdirSync(standaloneDb)) {
    if (/\.db(-journal|-wal|-shm)?$/i.test(name)) drop(path.join(standaloneDb, name), false)
  }
}
for (const name of readdirSync(standaloneDir)) {
  if (name.endsWith('.log')) drop(path.join(standaloneDir, name), false)
}
if (removed.length > 0) {
  console.log(`[copy-standalone] sanitized standalone output: removed ${removed.join(', ')}`)
}
console.log('[copy-standalone] static/public copied into .next/standalone')
