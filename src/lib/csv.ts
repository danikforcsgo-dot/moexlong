// Партия P3 (цикл саморазвития 2026-12-12): клиентский CSV-экспорт
// (сканер / сигналы / свечи). Формат: UTF-8 с BOM (Excel узнаёт кодировку),
// разделитель «;» — файл открывается русской локалью Excel двойным кликом;
// десятичная точка сохраняется как есть (универсальный обмен с Python/Sheets).

export type CsvCell = string | number | null | undefined

/** Экранирование ячейки: кавычки/разделитель/переводы строк — по RFC 4180. */
export function csvEscape(v: CsvCell): string {
  if (v === null || v === undefined) return ''
  if (typeof v === 'number') {
    // NaN/Infinity — честный прочерк, а не мусорная строка в файле
    return Number.isFinite(v) ? String(v) : ''
  }
  let s = v
  // CSV/формульная инъекция (Excel): строки, начинающиеся с = + - @ (или
  // таба/CR), нейтрализуем апострофом; чистые числа (−5, +1.5, 1e-3) не трогаем
  const numeric = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/
  if (/^[=+\-@\t\r]/.test(s) && !numeric.test(s)) s = `'${s}`
  if (/[",;\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`
  return s
}

/** Собирает CSV-строку (BOM + заголовки + строки, CRLF). */
export function csvBuild(headers: string[], rows: CsvCell[][]): string {
  const lines = [headers.map(csvEscape).join(';')]
  for (const r of rows) lines.push(r.map(csvEscape).join(';'))
  return '\ufeff' + lines.join('\r\n')
}

/** Скачивает CSV в браузере: Blob → object URL → программный клик. Только
 *  клиент (используется из обработчиков кнопок — SSR не задет). */
export function csvDownload(filename: string, headers: string[], rows: CsvCell[][]): void {
  if (typeof window === 'undefined') return
  try {
    const blob = new Blob([csvBuild(headers, rows)], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    // revoke в следующем тике: некоторые браузеры читают ссылку асинхронно
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch {
    // private mode / quota — экспорт просто не выполняется, приложение живёт
  }
}

/** Дата-время бара в МСК 'YYYY-MM-DD HH:MM' — колонка для человека рядом
 *  с unix-временем (машинной колонкой) в CSV. */
export function mskDateTime(secOrMs: number): string {
  const ms = secOrMs < 1e11 ? secOrMs * 1000 : secOrMs // unix sec → ms
  return new Date(ms + 3 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ')
}
