// Разыменование симлинков в .zcode-site/stage перед деплоем.
//
// ЗАЧЕМ (инцидент 2026-12-17, версии 25–32 = WARMUP_FAILED HTTP 500):
// упаковщик zcode-site обходит stage с дедупликацией по realpath. Симлинк
// .next/node_modules/@prisma/client-<hash> → node_modules/@prisma/client
// «посещает» реальный каталог РАНЬШЕ его собственного пути (.next раньше
// node_modules в readdir-порядке), поэтому node_modules/@prisma/client в
// пакет НЕ попадает. На облаке require('@prisma/client') → MODULE_NOT_FOUND
// → приложение отвечает 500 на каждом запросе (warmup 90 с → WARMUP_FAILED).
// Локальный `zcode-site check` зелёный, потому что симлинк на диске есть.
//
// ФИКС: заменить каждый симлинкstage-дерева РЕАЛЬНОЙ копией цели
// (cp -rL семантика). Проверено симуляцией обхода: после замены пакет полный.
//
// Использование: node scripts/deploy/dereference-stage-symlinks.mjs [stageDir]
import { cpSync, existsSync, lstatSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

const stage = resolve(process.argv[2] ?? join(process.cwd(), '.zcode-site', 'stage'))
if (!existsSync(stage)) { console.error(`[dereference] stage не найдена: ${stage}`); process.exit(1) }

const links = []
const seen = new Set()
function walk(dir) {
  const real = realpathSync(dir)
  if (seen.has(real)) return
  seen.add(real)
  for (const name of readdirSync(dir, { withFileTypes: true }).map((e) => e.name)) {
    const abs = join(dir, name)
    let st
    try { st = lstatSync(abs) } catch { continue }
    if (st.isSymbolicLink()) { links.push(abs); continue }
    if (st.isDirectory()) walk(abs)
  }
}
walk(stage)

if (!links.length) { console.log('[dereference] симлинков нет — чисто'); process.exit(0) }

for (const link of links) {
  const target = realpathSync(link) // бросит, если симлинк битый — и пусть: это ошибка сборки
  const st = statSync(target)
  rmSync(link)
  cpSync(target, link, { recursive: true, verbatimSymlinks: false })
  console.log(`[dereference] ${link.replace(stage + '/', '')} → копия ${target.replace(stage + '/', '')} (${st.isDirectory() ? 'dir' : 'file'})`)
}
console.log(`[dereference] готово: разыменовано ${links.length} симлинк(ов) в ${stage}`)
