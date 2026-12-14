// Cross-platform replacement for the Unix-only `cp -r` chain (аудит,
// приоритет 1.4): copies static assets into the standalone output after
// `next build`. Works on Windows/Linux/macOS via node:fs.cpSync.
import { cpSync, existsSync } from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const staticDir = path.join(root, '.next', 'static')
const standaloneDir = path.join(root, '.next', 'standalone')
const publicDir = path.join(root, 'public')

if (!existsSync(standaloneDir)) {
  console.error('[copy-standalone] .next/standalone not found — run `next build` first')
  process.exit(1)
}

// .next/static → .next/standalone/.next/static
cpSync(staticDir, path.join(standaloneDir, '.next', 'static'), { recursive: true })

// public → .next/standalone/public (optional: an app without public/ is valid)
if (existsSync(publicDir)) {
  cpSync(publicDir, path.join(standaloneDir, 'public'), { recursive: true })
}

console.log('[copy-standalone] static/public copied into .next/standalone')
