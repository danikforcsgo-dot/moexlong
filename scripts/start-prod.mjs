// Cross-platform production starter (аудит, приоритет 1.4): replaces the
// Unix-only `NODE_ENV=production bun .next/standalone/server.js | tee`.
// Runs the Next standalone server with NODE_ENV=production on any OS.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

const root = process.cwd()
const server = path.join(root, '.next', 'standalone', 'server.js')

if (!existsSync(server)) {
  console.error('[start-prod] .next/standalone/server.js not found — run `bun run build` first')
  process.exit(1)
}

process.env.NODE_ENV = process.env.NODE_ENV ?? 'production'
// Trust the Russian national CA (Минцифры) — T-Bank Invest API serves its TLS
// certificate chain from Russian Trusted Root/Sub CA, which is not in the
// Node/Bun default (Mozilla) store. Public certs from the official source
// gu-st.ru are committed at certs/russian-trusted-ca.pem (2026-12-13).
const caBundle = path.join(root, 'certs', 'russian-trusted-ca.pem')
if (existsSync(caBundle) && !process.env.NODE_EXTRA_CA_CERTS) {
  process.env.NODE_EXTRA_CA_CERTS = caBundle
}
const port = process.env.PORT ?? '3000'

const child = spawn(process.execPath, [server], {
  stdio: 'inherit',
  env: { ...process.env, NODE_ENV: 'production', PORT: port },
})
child.on('exit', (code) => process.exit(code ?? 0))
