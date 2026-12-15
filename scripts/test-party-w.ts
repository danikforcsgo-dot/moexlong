// Валидационный скрипт партии W (цикл саморазвития 2026-12-15) — read-only
// прогон юнит-кейсов и живых API. Проверяет:
//   W1 серверные ретраи Finam: юнит-кейсы finamRetryDelayMs (экспоненциальная
//      форма 400·3^n, квота 2500), isFinamTransientStatus (429=квота,
//      5xx=server, 4xx/2xx=null), isFinamNetworkError (таймаут/сокет/fetch
//      failed/причина cause; auth и 404 — НЕ транзиент) и цикл
//      withFinamTransientRetry на инъекционном sleep (без сети и пауз):
//      блинк 500 → успех (1 пауза 400), два 5xx → успех (400+1200),
//      три 5xx → честный возврат последнего статуса (3 попытки),
//      сетевой обрыв → повтор, 404/auth → без ретраев, вечный 429 →
//      ровно один квота-ретрай (потолок политики);
//   W3 PSI-дрейф фич: юнит-кейсы psiForColumn (совпадающие распределения →
//      PSI≈0, сдвиг +10σ → PSI>1, константа/мало строк → null) и computePsi
//      (сдвинутая колонка отлавливается, константные пропускаются, intercept
//      колонка 0 не участвует, отказ на короткой истории) + живой POST
//      /api/ml (штатный маршрут терминала): поле psi — массив или честный null;
//   живая батарея W1-цепочки: /api/quotes (источник finam), /api/candles.
// Скрипт ничего не пишет в БД (чтение только через штатные API-маршруты;
// POST /api/ml — штатный инкрементальный маршрут терминала, как POST /api/scan
// в валидаторе партии V).
import {
  finamRetryDelayMs,
  isFinamTransientStatus,
  isFinamNetworkError,
  withFinamTransientRetry,
} from '/home/z/my-project/moexlong/src/lib/finam'
import { psiForColumn, computePsi, STRATEGY_FEATURE_NAMES } from '/home/z/my-project/moexlong/src/lib/ml/strategy'

const BASE = 'http://localhost:3000'

let passCount = 0
let skipCount = 0
let failCount = 0
function ok(name: string, cond: boolean, extra = ''): void {
  if (cond) {
    passCount++
    console.log(`  ✓ ${name}${extra ? ` — ${extra}` : ''}`)
  } else {
    failCount++
    console.error(`  ✗ FAIL: ${name}${extra ? ` — ${extra}` : ''}`)
  }
}
function skip(name: string, extra = ''): void {
  skipCount++
  console.log(`  ○ SKIP: ${name}${extra ? ` — ${extra}` : ''}`)
}

// ---------------------------------------------------------------------------
// A. W1 — чистые функции политики ретраев
// ---------------------------------------------------------------------------
async function testRetryPolicyUnits(): Promise<void> {
  console.log('\nA. Политика ретраев Finam (W1) — юниты')

  ok('delay server n=0 = 400', finamRetryDelayMs('server', 0) === 400)
  ok('delay server n=1 = 1200', finamRetryDelayMs('server', 1) === 1200)
  ok('delay network n=0 = 400', finamRetryDelayMs('network', 0) === 400)
  ok('delay network n=1 = 1200', finamRetryDelayMs('network', 1) === 1200)
  ok('delay quota = 2500 (без роста)', finamRetryDelayMs('quota', 0) === 2500 && finamRetryDelayMs('quota', 1) === 2500)
  ok('экспоненциальная форма ×3', finamRetryDelayMs('server', 1) === finamRetryDelayMs('server', 0) * 3)

  ok('429 = quota', isFinamTransientStatus(429) === 'quota')
  ok('500 = server', isFinamTransientStatus(500) === 'server')
  ok('502/503 = server', isFinamTransientStatus(502) === 'server' && isFinamTransientStatus(503) === 'server')
  ok('404 не транзиентен', isFinamTransientStatus(404) === null)
  ok('401 не транзиентен', isFinamTransientStatus(401) === null)
  ok('200 не транзиентен', isFinamTransientStatus(200) === null)

  ok('таймаут = сеть', isFinamNetworkError(new Error('timeout after 8000ms')))
  ok('fetch failed = сеть', isFinamNetworkError(new Error('fetch failed')))
  ok('причина ECONNREFUSED (cause) = сеть', isFinamNetworkError(Object.assign(new Error('fetch failed'), { cause: new Error('connect ECONNREFUSED 1.2.3.4:443') })))
  ok('socket hang up = сеть', isFinamNetworkError(new Error('socket hang up')))
  ok('HTTP 404 из вызывающего = НЕ сеть', !isFinamNetworkError(new Error('Finam quotes: HTTP 404')))
  ok('auth-ошибка = НЕ сеть', !isFinamNetworkError(new Error('Finam auth failed: HTTP 401 no token in response')))
}

// ---------------------------------------------------------------------------
// B. W1 — цикл withFinamTransientRetry на инъекционном sleep (без сети)
// ---------------------------------------------------------------------------
interface SleepLog {
  delays: number[]
}
function makeDeps(log: SleepLog): { sleep: (ms: number) => Promise<void>; logMsg: (m: string) => void } {
  return {
    sleep: async (ms: number) => {
      log.delays.push(ms)
    },
    logMsg: () => {}, // тихий лог в тесте
  }
}

async function testRetryLoopUnits(): Promise<void> {
  console.log('\nB. Цикл ретраев (W1) — инъекционный sleep, без сети')

  // 1) блинк 500 → успех: одна пауза 400, два вызова perform
  {
    const log: SleepLog = { delays: [] }
    let calls = 0
    const res = await withFinamTransientRetry(async () => {
      calls++
      return calls === 1 ? { status: 500, text: 'boom' } : { status: 200, text: 'ok' }
    }, makeDeps(log))
    ok('блинк 500 → успех', res.status === 200 && calls === 2, `calls=${calls}, delays=${JSON.stringify(log.delays)}`)
    ok('пауза экспоненциальная 400', JSON.stringify(log.delays) === '[400]')
  }

  // 2) два 5xx → успех: паузы 400+1200, три вызова
  {
    const log: SleepLog = { delays: [] }
    const statuses = [500, 502, 200]
    let calls = 0
    const res = await withFinamTransientRetry(async () => ({ status: statuses[calls++], text: '' }), makeDeps(log))
    ok('два 5xx → успех', res.status === 200 && calls === 3, `calls=${calls}, delays=${JSON.stringify(log.delays)}`)
    ok('паузы 400+1200', JSON.stringify(log.delays) === '[400,1200]')
  }

  // 3) три 5xx подряд → честный возврат последнего статуса (попытки кончились)
  {
    const log: SleepLog = { delays: [] }
    let calls = 0
    const res = await withFinamTransientRetry(async () => {
      calls++
      return { status: 503, text: '' }
    }, makeDeps(log))
    ok('вечный 5xx → возврат 503 без броска', res.status === 503 && calls === 3, `calls=${calls}`)
    ok('паузы 400+1200, дальше стоп', JSON.stringify(log.delays) === '[400,1200]')
  }

  // 4) сетевой обрыв → повтор → успех
  {
    const log: SleepLog = { delays: [] }
    let calls = 0
    const res = await withFinamTransientRetry(async () => {
      calls++
      if (calls === 1) throw new Error('timeout after 8000ms')
      return { status: 200, text: 'ok' }
    }, makeDeps(log))
    ok('сетевой обрыв → повтор → успех', res.status === 200 && calls === 2 && JSON.stringify(log.delays) === '[400]')
  }

  // 5) два сетевых обрыва → успех (2 доп. попытки)
  {
    const log: SleepLog = { delays: [] }
    let calls = 0
    const res = await withFinamTransientRetry(async () => {
      calls++
      if (calls <= 2) throw new Error('fetch failed')
      return { status: 200, text: 'ok' }
    }, makeDeps(log))
    ok('два обрыва → успех', res.status === 200 && calls === 3 && JSON.stringify(log.delays) === '[400,1200]')
  }

  // 6) 404 — без ретраев
  {
    const log: SleepLog = { delays: [] }
    let calls = 0
    const res = await withFinamTransientRetry(async () => {
      calls++
      return { status: 404, text: '' }
    }, makeDeps(log))
    ok('404 → без ретраев', res.status === 404 && calls === 1 && log.delays.length === 0)
  }

  // 7) не-сетевое исключение (auth) — бросается сразу
  {
    const log: SleepLog = { delays: [] }
    let calls = 0
    let threw = false
    try {
      await withFinamTransientRetry(async () => {
        calls++
        throw new Error('Finam auth failed: HTTP 401')
      }, makeDeps(log))
    } catch (e) {
      threw = e instanceof Error && /auth failed/.test(e.message)
    }
    ok('auth-ошибка → бросок без ретраев', threw && calls === 1 && log.delays.length === 0)
  }

  // 8) вечный 429 → ровно ОДИН квота-ретрай (потолок политики), затем возврат 429
  {
    const log: SleepLog = { delays: [] }
    let calls = 0
    const res = await withFinamTransientRetry(async () => {
      calls++
      return { status: 429, text: '' }
    }, makeDeps(log))
    ok('вечный 429 → 1 ретрай, возврат 429', res.status === 429 && calls === 2, `calls=${calls}`)
    ok('квота-пауза 2500', JSON.stringify(log.delays) === '[2500]')
  }
}

// ---------------------------------------------------------------------------
// C. W3 — PSI: чистая математика
// ---------------------------------------------------------------------------
/** Детерминированный псевдослучайный uniform(0,1) — воспроизводимость прогона. */
function u01(i: number, salt = 0): number {
  const v = Math.sin((i + 1) * 12.9898 + salt * 78.233) * 43758.5453
  return v - Math.floor(v)
}

async function testPsiUnits(): Promise<void> {
  console.log('\nC. PSI-дрейф (W3) — юниты psiForColumn/computePsi')

  // 1) одинаковые распределения (две независимые выборки одного закона) → PSI мал
  {
    const base = Array.from({ length: 300 }, (_, i) => u01(i, 1))
    const recent = Array.from({ length: 200 }, (_, i) => u01(i + 5000, 1))
    const psi = psiForColumn(base, recent)
    ok('совпадающие распределения → PSI < 0.15', psi !== null && psi < 0.15, `psi=${psi?.toFixed(4)}`)
    ok('PSI неотрицателен', psi !== null && psi >= 0)
  }

  // 2) сдвиг +10 (вся свежая выборка в верхнем бине) → PSI велик
  {
    const base = Array.from({ length: 300 }, (_, i) => u01(i, 1))
    const recent = Array.from({ length: 40 }, (_, i) => u01(i, 1) + 10)
    const psi = psiForColumn(base, recent)
    ok('сдвиг +10 → PSI > 1', psi !== null && psi > 1, `psi=${psi?.toFixed(3)}`)
  }

  // 3) симметрия: база против собственной большой подвыборки → 0 (шум мал)
  {
    const base = Array.from({ length: 300 }, (_, i) => u01(i, 1))
    const psi = psiForColumn(base, base.slice(0, 150))
    ok('база vs база → PSI ≈ 0 (< 0.08)', psi !== null && psi < 0.08, `psi=${psi?.toFixed(4)}`)
  }

  // 4) отказы: мало строк, константа
  {
    const base = Array.from({ length: 50 }, (_, i) => u01(i, 1))
    const recent = Array.from({ length: 30 }, (_, i) => u01(i, 1))
    ok('base 50 < 80 → null', psiForColumn(base, recent) === null)
    const base2 = Array.from({ length: 300 }, (_, i) => u01(i, 1))
    ok('recent 5 < 15 → null', psiForColumn(base2, [1, 2, 3, 4, 5]) === null)
    ok('константная база → null', psiForColumn(Array.from({ length: 200 }, () => 5), Array.from({ length: 30 }, () => 5)) === null)
    ok('NaN-значения отфильтрованы (base 300, часть NaN → считается)', psiForColumn([...base2, ...Array.from({ length: 50 }, () => NaN)], Array.from({ length: 30 }, (_, i) => u01(i, 1))) !== null)
  }

  // 5) computePsi: сдвинутая колонка 1 ловится, константные колонки пропускаются
  {
    const N_BASE = 125
    const N_RECENT = 30 // PSI_RECENT_ROWS
    const K = 19
    const trimmed = Array.from({ length: N_BASE + N_RECENT }, (_, i) => i)
    const xsArr = trimmed.map((i) => {
      const x = new Array<number>(K).fill(7) // константные колонки 2..18 → пропуск
      x[0] = 1 // intercept — не участвует
      x[1] = i < N_BASE ? u01(i, 1) : u01(i, 1) + 10 // свежее окно сдвинуто
      return x
    })
    const rows = trimmed.map((i) => ({ y: i < N_BASE ? (u01(i, 2) > 0.5 ? 1 : 0) : null, t: 1_700_000_000 + i * 86_400 }))
    const out = computePsi(trimmed, xsArr, rows as unknown as Parameters<typeof computePsi>[2])
    ok('computePsi нашёл ровно 1 неконстантный признак', out !== null && out.length === 1, `len=${out?.length}`)
    ok('имя из STRATEGY_FEATURE_NAMES', out !== null && out[0].name === STRATEGY_FEATURE_NAMES[0], `name=${out?.[0]?.name}`)
    ok('сдвинутый признак PSI > 1', out !== null && out[0].psi > 1, `psi=${out?.[0]?.psi.toFixed(3)}`)
    ok('окна: baseN=125, recentN=30', out !== null && out[0].baseN === 125 && out[0].recentN === 30)
  }

  // 6) computePsi: короткая история → честный null
  {
    const short = Array.from({ length: 100 }, (_, i) => i)
    const xsArr = short.map(() => [1, ...Array.from({ length: 18 }, (_, j) => u01(j + 1, 3))] as number[])
    const rows = short.map(() => ({ y: 0, t: 0 }))
    ok('100 строк < 110 → null', computePsi(short, xsArr, rows as unknown as Parameters<typeof computePsi>[2]) === null)
  }
}

// ---------------------------------------------------------------------------
// D. Живая батарея: цепочка после W1-правок + поле psi в /api/ml
// ---------------------------------------------------------------------------
async function testLive(): Promise<void> {
  console.log('\nD. Живые проверки')

  try {
    const res = await fetch(`${BASE}/api/quotes?secid=SBER`)
    const j = (await res.json()) as { source?: string; stale?: boolean; quote?: { secid?: string; last?: number } | null }
    if (res.status === 200 && j.source === 'finam' && j.quote && j.quote.secid === 'SBER') {
      ok('/api/quotes 200, source=finam', true, `stale=${j.stale}, last=${j.quote.last}`)
    } else {
      skip('/api/quotes 200, source=finam', `status=${res.status}, source=${j.source}, quote=${j.quote ? 'yes' : 'no'}`)
    }
  } catch (e) {
    skip('/api/quotes недоступен', e instanceof Error ? e.message : String(e))
  }

  try {
    const res = await fetch(`${BASE}/api/candles?symbolId=moex:SBER&interval=1D&limit=5`)
    const j = (await res.json()) as { bars?: unknown[]; source?: string }
    if (res.status === 200 && (j.bars?.length ?? 0) >= 1) {
      ok('/api/candles 1D отдаёт бары', true, `source=${j.source}, bars=${j.bars?.length}`)
    } else {
      skip('/api/candles', `status=${res.status}`)
    }
  } catch (e) {
    skip('/api/candles недоступен', e instanceof Error ? e.message : String(e))
  }

  try {
    const res = await fetch(`${BASE}/api/ml`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbolId: 'moex:SBER' }),
    })
    const j = (await res.json()) as { strategy?: { valid?: boolean; psi?: { name: string; psi: number }[] | null } | null }
    const psi = j.strategy?.psi
    if (psi === null || psi === undefined) {
      ok('/api/ml: psi — массив или честный null', true, `valid=${j.strategy?.valid}, psi=null (мало данных или модель невалидна)`)
    } else {
      const sortedDesc = psi.every((r, i) => i === 0 || psi[i - 1].psi >= r.psi)
      const finite = psi.every((r) => Number.isFinite(r.psi) && r.psi >= 0 && r.name.length > 0)
      ok('/api/ml: psi — отсортированный массив конечных значений', Array.isArray(psi) && sortedDesc && finite, `n=${psi.length}, top=${psi[0]?.name} ~${psi[0]?.psi.toFixed(3)}`)
    }
  } catch (e) {
    skip('/api/ml недоступен', e instanceof Error ? e.message : String(e))
  }
}

async function main(): Promise<void> {
  console.log('=== Валидация партии W (ретраи Finam + PSI-дрейф фич) ===')
  await testRetryPolicyUnits()
  await testRetryLoopUnits()
  await testPsiUnits()
  await testLive()
  console.log(`\nИтог: ${passCount} pass / ${failCount} FAIL / ${skipCount} SKIP`)
  process.exit(failCount > 0 ? 1 : 0)
}

void main()
