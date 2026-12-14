// DB integrity check: all key columns must use the 'moex:' prefix only.
const { PrismaClient } = require('@prisma/client');
const db = new PrismaClient();
const J = (v) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? Number(x) : x));
(async () => {
  const prefixes = async (table, col) => {
    const rows = await db.$queryRawUnsafe(`SELECT DISTINCT substr(${col},1,5) AS p FROM ${table}`);
    return rows.map((r) => r.p);
  };
  console.log('Candle prefixes:', await prefixes('Candle', 'symbolId'));
  console.log('EngineEvent prefixes:', await prefixes('EngineEvent', 'symbolId'));
  console.log('AnalysisCache prefixes:', await prefixes('AnalysisCache', 'symbolId'));
  console.log('WatchItem:', JSON.stringify(await db.$queryRawUnsafe('SELECT symbolId FROM WatchItem')));
  const meta = await db.$queryRawUnsafe('SELECT id, universe, source FROM SymbolMeta ORDER BY id LIMIT 60');
  console.log("SymbolMeta count:", meta.length, J(meta.slice(0, 8)));
  const badMeta = meta.filter((m) => !String(m.id).startsWith('moex:'));
  console.log('SymbolMeta bad prefix rows:', badMeta.length);
  // per-key bar counts (top 5) for sanity
  const counts = await db.$queryRawUnsafe(
    "SELECT symbolId, COUNT(*) c FROM Candle GROUP BY symbolId ORDER BY c DESC LIMIT 5",
  );
  console.log("Top Candle counts:", J(counts));
  await db.$disconnect();
})().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
