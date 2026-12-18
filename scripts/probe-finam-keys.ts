// Сравнение двух FINAM_API_KEY (из .env и из .secrets/tinkoff.env) —
// печатает только статус и длины, НИКОГДА не печатает сами ключи.
const API = 'https://api.finam.ru/v1'

function readEnvFile(path: string): Record<string, string> {
  const fs = require('fs')
  const out: Record<string, string> = {}
  if (!fs.existsSync(path)) return out
  for (const line of fs.readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (m) out[m[1]] = m[2].trim()
  }
  return out
}

async function tryAuth(label: string, key: string) {
  const res = await fetch(`${API}/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: key }),
  })
  let token = ''
  let msg = ''
  try {
    const j = JSON.parse(await res.text()) as { token?: string; message?: string }
    token = j.token ?? ''
    msg = j.message ?? ''
  } catch { msg = 'non-json' }
  console.log(`${label}: len=${key.length} -> HTTP ${res.status} token=${token ? 'YES' : 'no'} ${msg.slice(0, 120)}`)
  return token
}

async function main() {
  const dotenv = readEnvFile('.env')
  const secenv = readEnvFile('.secrets/tinkoff.env')
  const kA = dotenv.FINAM_API_KEY ?? ''
  const kB = secenv.FINAM_API_KEY ?? ''
  console.log(`.env FINAM_API_KEY len=${kA.length}; .secrets/tinkoff.env FINAM_API_KEY len=${kB.length}; same=${kA === kB}`)

  const tokA = await tryAuth('A (.env)          ', kA)
  const tokB = await tryAuth('B (.secrets/tinkoff)', kB)

  // если оба токена живы — проверим один реальный запрос последней котировки
  const tok = tokA || tokB
  if (tok) {
    const q = await fetch(`${API}/instruments/SBER@MISX/quotes/latest`, { headers: { Authorization: tok } })
    const text = await q.text()
    console.log(`quote SBER@MISX (token from ${tokA ? 'A' : 'B'}): HTTP ${q.status} ${text.slice(0, 160)}`)
  }
  if (kA === kB) console.log('ВЫВОД: ключи совпадают — причина 429 не в расхождении файлов.')
  else if (tokA && !tokB) console.log('ВЫВОД: рабочий ключ в .env, сервер использует НЕрабочий из .secrets/tinkoff.env.')
  else if (!tokA && tokB) console.log('ВЫВОД: рабочий ключ в .secrets/tinkoff.env, в .env — не рабочий.')
  else if (!tokA && !tokB) console.log('ВЫВОД: оба ключа отклонены (429/ошибка) — квота или блокировка.')
  else console.log('ВЫВОД: оба ключа валидны — 429 это лимит частоты, а не невалидный ключ.')
}

void main().catch((e) => { console.error('PROBE ERR', e); process.exit(1) })
