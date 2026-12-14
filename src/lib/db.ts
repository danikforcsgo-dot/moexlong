import { PrismaClient } from '@prisma/client'
import { normalizeDatabaseUrl } from '@/lib/server/db-url'

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
}

// Prisma pins the connection URL at CONSTRUCTION time: env mutation after
// `new PrismaClient()` never affects the client. So the URL is resolved
// HERE, before the client exists (see lib/server/db-url.ts — connection_limit=1
// + socket_timeout=15 against the durable app DB; audit P1008 fix). Module
// import order (instrumentation bootstrap vs route bundles) no longer matters.
const datasourceUrl = normalizeDatabaseUrl()

export const db =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: ['error'],
    datasourceUrl,
  })

// Cache on globalThis UNCONDITIONALLY (audit P1008 §production): the
// instrumentation bundle and the route bundles are separate module
// registries in production standalone — globalThis is the only shared
// registry, and two PrismaClients on one SQLite file double the writer
// contention this module exists to prevent.
globalForPrisma.prisma = db
