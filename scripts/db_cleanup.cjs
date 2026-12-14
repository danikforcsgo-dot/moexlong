// DB cleanup (Candle cache maintenance):
// 1) delete legacy Candle rows whose symbolId has no '@interval' suffix (dead keys)
// 2) detect @1D caches polluted by synthetic bars (bars on RU market holidays
//    that ISS would never produce) and delete those keys for a clean re-fetch
//
// DRY-RUN BY DEFAULT (consilium 3-b #6): without --apply the script only
// PRINTS the deletion plan and exits — nothing is written. Deletion used to
// run on every invocation, so any stray/automated run silently purged the
// whole cached series. Pass --apply to execute the plan for real.
//
// NOTE: the old SymbolMeta relabel `synthetic -> moex-iss` was REMOVED on
// purpose: rewriting source labels violates the provenance guard in
// src/lib/data.ts (a source tag is a fact about how the data arrived, not a
// wish) and let fabricated bars masquerade as ISS data.
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient();
const APPLY = process.argv.includes('--apply');
const J = (v) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? Number(x) : x));

// UTC-seconds of Moscow-midnight for holidays in 2024-2026 when TQBR was closed
// (bar open stamped 00:00 MSK = 21:00 UTC prev day). Jan 1-8 (NY holidays),
// plus fixed celebration days. We probe the whole Jan 1-7 window.
const holidayUtc = [];
for (const y of [2024, 2025, 2026]) {
  for (const d of [1, 2, 3, 4, 5, 6, 7]) {
    holidayUtc.push(Math.floor(Date.UTC(y, 0, d, 21, 0, 0) / 1000) - 86400); // MSK midnight of Jan d
  }
}

(async () => {
  // ---- plan (read-only) ----
  const keys = await db.$queryRawUnsafe('SELECT DISTINCT symbolId FROM Candle');
  const legacyKeys = [];
  const polluted = [];
  for (const { symbolId } of keys) {
    if (!symbolId.includes('@')) {
      legacyKeys.push(symbolId);
      continue;
    }
    if (symbolId.endsWith('@1D')) {
      const rows = await db.$queryRawUnsafe(
        'SELECT COUNT(*) c FROM Candle WHERE symbolId = ? AND time IN (' +
          holidayUtc.map(() => '?').join(',') + ')',
        symbolId,
        ...holidayUtc,
      );
      if (Number(rows[0].c) > 0) polluted.push({ symbolId, holidayBars: Number(rows[0].c) });
    }
  }

  // ---- dry-run: print the plan and stop ----
  if (!APPLY) {
    console.log('DRY-RUN — nothing deleted. Re-run with --apply to execute this plan:');
    console.log('legacy keys to delete (no @interval suffix):', J(legacyKeys));
    console.log('polluted @1D keys to purge:', J(polluted));
    await db.$disconnect();
    return;
  }

  // ---- apply ----
  let legacyDeleted = 0;
  for (const symbolId of legacyKeys) {
    const res = await db.candle.deleteMany({ where: { symbolId } });
    legacyDeleted += res.count;
  }
  console.log('legacy rows deleted:', legacyDeleted);
  for (const p of polluted) {
    const res = await db.candle.deleteMany({ where: { symbolId: p.symbolId } });
    console.log('purged', p.symbolId, '->', res.count, 'bars (will re-fetch from ISS)');
  }
  const after = await db.$queryRawUnsafe('SELECT symbolId, COUNT(*) c FROM Candle GROUP BY symbolId ORDER BY symbolId');
  console.log('final keys:', J(after));
  await db.$disconnect();
})().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
