// WS probe: wss://api.finam.ru/ws handshake + QUOTES/ORDER_BOOK subscribe
const KEY = process.env.FINAM_API_KEY!

async function main() {
  const a = await fetch('https://api.finam.ru/v1/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: KEY }),
  })
  const sess = (await a.json()) as { token?: string }
  if (!sess.token) { console.log('AUTH FAIL'); return }
  const tok = sess.token

  await new Promise<void>((resolve) => {
    let done = false
    const ws = new WebSocket('wss://api.finam.ru/ws', {
      headers: { Authorization: tok },
    })
    const timer = setTimeout(() => {
      if (!done) { console.log('WS TIMEOUT after 15s'); ws.close(); resolve() }
    }, 15000)
    ws.onopen = () => {
      console.log('WS OPEN')
      ws.send(JSON.stringify({ action: 'SUBSCRIBE', type: 'QUOTES', data: { symbols: ['SBER@MISX'] }, token: tok }))
      ws.send(JSON.stringify({ action: 'SUBSCRIBE', type: 'ORDER_BOOK', data: { symbol: 'SBER@MISX' }, token: tok }))
    }
    let count = 0
    ws.onmessage = (ev) => {
      count++
      console.log('MSG', String(ev.data).slice(0, 500))
      if (count >= 4 && !done) { done = true; clearTimeout(timer); ws.close(); resolve() }
    }
    ws.onerror = (e) => {
      console.log('WS ERROR', (e as ErrorEvent).message ?? String(e))
      if (!done) { done = true; clearTimeout(timer); resolve() }
    }
    ws.onclose = (ev) => {
      console.log('WS CLOSE code=', ev.code, 'reason=', ev.reason, 'total msgs', count)
      if (!done) { done = true; clearTimeout(timer); resolve() }
    }
  })
}
void main().catch((e) => { console.error('ERR', e); process.exit(1) })
