// Sandbox persistence guard (created after the TINKOFF_TOKEN loss incident).
//
// WHY: the sandbox bootstrap regenerates /home/z/my-project/.env on every
// environment restart (observed 2026-12-06 08:18 UTC: fresh .env with only
// DATABASE_URL). Any TINKOFF_TOKEN / FINAM_API_KEY saved to .env is silently wiped, and the
// provider chain degrades with no way to recover the secrets from project
// files (generic KEY=value loader in instrumentation-node.ts covers both keys).
//
// FIX: keep a durable copy of the provider secrets OUTSIDE the regenerated
// path (/home/z/.secrets/tinkoff.env, mode 0600 — /home/z persists across
// sandbox restarts) and restore missing variables into process.env once per
// server process, before any route handler runs. Values already present in
// the real environment always win — this only fills gaps.
//
// NOTE: the node-only logic lives in instrumentation-node.ts and is imported
// conditionally on NEXT_RUNTIME, so the Edge bundle never sees node:fs.

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./instrumentation-node')
  }
}
