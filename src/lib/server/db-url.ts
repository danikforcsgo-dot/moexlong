// Runtime SQLite URL resolution.
//
// WHY THIS EXISTS (audit, приоритет 1 — P1008 «Socket timeout»):
//   Prisma pins DATABASE_URL at PrismaClient CONSTRUCTION time; mutating
//   process.env afterwards has no effect on an already-created client. The
//   old bootstrap (instrumentation-node.ts) patched process.env only AFTER
//   its import graph had already evaluated lib/db.ts — so the client was
//   built against whatever .env happened to contain, WITHOUT
//   connection_limit=1. Parallel writers (refresher + signal-monitor +
//   scan/analysis) then collided on the SQLite file and produced the
//   observed P1008 avalanches (487 errors / 2 min in the operator's run).
//
//   The fix: every consumer constructs the client through lib/db.ts, which
//   resolves and passes datasourceUrl EXPLICITLY at construction. Module
//   import order no longer matters. The client is also cached on globalThis
//   unconditionally — instrumentation and route bundles (two module
//   registries in production standalone) share ONE PrismaClient per process.
//
// Paths (audit, приоритет 2 — жёсткая привязка к sandbox-путям):
//   No absolute sandbox paths here. Resolution order:
//     1. APP_DB_FILE env (absolute or cwd-relative) — explicit operator override;
//     2. DATABASE_URL from .env — absolutized against process.cwd() (Prisma
//        resolves relative `file:` URLs against the SCHEMA dir at generate
//        time, which is ambiguous at runtime);
//     3. fallback <cwd>/db/custom.db — the app's durable cache DB.
//   connection_limit=1 + socket_timeout=15 are ALWAYS enforced: one
//   serialized SQLite connection cannot take writer locks against itself,
//   and the longer socket timeout absorbs refresher/monitor bursts instead
//   of failing them as P1008.
import fs from 'node:fs'
import path from 'node:path'

/** Absolute filesystem path of the SQLite file the app runs on. */
export function appDbFilePath(): string {
  const override = process.env.APP_DB_FILE?.trim()
  if (override) return path.resolve(process.cwd(), override)
  const raw = process.env.DATABASE_URL?.trim() ?? ''
  if (raw.startsWith('file:')) {
    const filePart = raw.slice(5).split('?')[0]
    if (filePart) {
      const resolved = path.isAbsolute(filePart) ? filePart : path.resolve(process.cwd(), filePart)
      // the configured DB file must actually exist — a regenerated .env that
      // points at a non-existent location must NOT silently fork the app onto
      // an empty database (the historical sandbox failure mode)
      if (fs.existsSync(resolved)) return resolved
    }
  }
  return path.resolve(process.cwd(), 'db', 'custom.db')
}

/**
 * Resolve the effective SQLite connection URL and keep process.env.DATABASE_URL
 * in sync (the Prisma CLI and any env-reader must agree with the runtime).
 * Returns the URL to pass as PrismaClient({ datasourceUrl }).
 */
export function normalizeDatabaseUrl(): string {
  const file = appDbFilePath()
  const raw = process.env.DATABASE_URL?.trim() ?? ''
  const query = raw.startsWith('file:') && raw.includes('?') ? raw.slice(raw.indexOf('?') + 1) : ''
  const params = new URLSearchParams(query)
  // serialize every query through ONE SQLite connection: parallel writers
  // produced "Socket timeout" lock failures (observed in dev.log)
  if (!params.get('connection_limit')) params.set('connection_limit', '1')
  // wait for the pool up to 15s before failing a queued query as P1008
  if (!params.get('socket_timeout')) params.set('socket_timeout', '15')
  const url = `file:${file}?${params.toString()}`
  process.env.DATABASE_URL = url
  return url
}
