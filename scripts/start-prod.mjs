// Cross-platform production starter (аудит, приоритет 1.4): replaces the
// Unix-only `NODE_ENV=production bun .next/standalone/server.js | tee`.
// Runs the Next standalone server with NODE_ENV=production on any OS.
//
// ВАЖНО: Next standalone server.js делает process.chdir(.next/standalone),
// поэтому относительные пути (db/custom.db, .secrets/) указывали бы внутрь
// сборочного каталога: локальный `bun run start` открывал КОПИЮ БД момента
// сборки вместо <проект>/db/custom.db и писал секреты в standalone/.secrets.
// Поэтому стартер заранее передаёт абсолютные пути от корня проекта.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const server = path.join(root, '.next', 'standalone', 'server.js')

if (!existsSync(server)) {
  console.error('[start-prod] .next/standalone/server.js not found — run `bun run build` first')
  process.exit(1)
}

process.env.NODE_ENV = 'production'
// Trust the Russian national CA (Минцифры) — T-Bank Invest API serves its TLS
// certificate chain from Russian Trusted Root/Sub CA, which is not in the
// Node/Bun default (Mozilla) store. Public certs from the official source
// gu-st.ru are committed at certs/russian-trusted-ca.pem (2026-12-13).
const caBundle = path.join(root, 'certs', 'russian-trusted-ca.pem')
if (existsSync(caBundle) && !process.env.NODE_EXTRA_CA_CERTS) {
  process.env.NODE_EXTRA_CA_CERTS = caBundle
}
// Абсолютные пути от корня проекта (env оператора имеет приоритет; относительный
// путь из .env резолвим от корня, а не от .next/standalone после chdir)
if (!process.env.APP_DB_FILE?.trim()) process.env.APP_DB_FILE = path.join(root, 'db', 'custom.db')
process.env.APP_DB_FILE = path.resolve(root, process.env.APP_DB_FILE.trim())
process.env.TINKOFF_SECRETS_FILE = path.resolve(
  root,
  process.env.TINKOFF_SECRETS_FILE?.trim() || path.join('.secrets', 'tinkoff.env'),
)
process.env.SETTINGS_BACKUP_FILE = path.resolve(
  root,
  process.env.SETTINGS_BACKUP_FILE?.trim() || path.join('.secrets', 'app-settings.json'),
)
const port = process.env.PORT ?? '3000'

const child = spawn(process.execPath, [server], {
  stdio: 'inherit',
  env: { ...process.env, NODE_ENV: 'production', PORT: port },
})
child.on('error', (err) => {
  console.error('[start-prod] failed to spawn server:', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
// Пробрасываем сигналы остановки и не маскируем смерть по сигналу кодом 0
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (!child.killed) child.kill(sig)
  })
}
child.on('exit', (code, signal) => {
  if (signal) process.exit(1)
  process.exit(code ?? 1)
})
