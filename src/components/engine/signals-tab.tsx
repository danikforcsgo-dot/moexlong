'use client'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { EVENT_LABELS, fmtPrice, fmtTime, timeAgo } from '@/lib/format'
import type { SignalRow } from '@/lib/types'
import { csvDownload, mskDateTime } from '@/lib/csv'
import { findSymbol } from '@/lib/universes'
import { Bell, BellOff, Calculator, ChevronDown, ChevronRight, ChevronUp, Download, Eye, EyeOff, Volume2, VolumeX } from 'lucide-react'
import { useMemo, useState } from 'react'

/** Партия I3 (риск-менеджмент): размер позиции от стопа плана сделки.
 *  size = (капитал × риск%) ÷ (вход − стоп), округление вниз до целых лотов;
 *  цель — от TP плана. Чисто клиентский расчёт, никуда не отправляется. */
interface PositionSize {
  shares: number
  riskAmt: number
  tpGain: number
  rMult: number
}

type PlanShape = NonNullable<NonNullable<SignalRow['plan']>>

function sizePosition(plan: PlanShape, capital: number, riskPct: number): PositionSize | null {
  const riskPerShare = plan.entry - plan.sl
  if (!(riskPerShare > 0) || !(capital > 0) || !(riskPct > 0)) return null
  const shares = Math.floor((capital * riskPct) / 100 / riskPerShare)
  const rMult = (plan.tp - plan.entry) / riskPerShare
  if (shares < 1) return { shares: 0, riskAmt: 0, tpGain: 0, rMult }
  return { shares, riskAmt: shares * riskPerShare, tpGain: shares * (plan.tp - plan.entry), rMult }
}

const fmtRub = (v: number): string => `${Math.round(v).toLocaleString('ru-RU')} ₽`

/** Партия K3 (tv-research 2026-12-10): bet sizing из вероятностей — критерий
 *  Келли на вероятности ML-модели (López de Prado «Advances in Financial ML»,
 *  гл. 10): f* = p − (1−p)/R, где p — P(win) сигнала, R — отношение тейк/стоп
 *  плана. Показывается ПОЛОВИНА Келли (консервативная практика), срезанная в
 *  коридор 0.25–3% капитала. Чисто клиентская подсказка: не подставляется в
 *  поле риска автоматически и никуда не отправляется. */
function kellyRiskPct(probWin: number, rMult: number): { pct: number; positive: boolean; probWin: number; rMult: number } | null {
  if (!(rMult > 0) || !(probWin > 0) || !(probWin < 1)) return null
  const f = probWin - (1 - probWin) / rMult
  if (!Number.isFinite(f) || f <= 1e-9) return { pct: 0, positive: false, probWin, rMult } // эпсилон: безубыток — не преимущество
  const half = (f / 2) * 100
  return { pct: Math.min(3, Math.max(0.25, half)), positive: true, probWin, rMult }
}

/** Статус исхода сделки для CSV: null — плана нет (FORMING/старый без барьера). */
function planStatusCsv(r: SignalRow): string | null {
  const p = r.plan
  if (!p) return null
  if (p.status === 'tp') return 'тейк-профит'
  if (p.status === 'sl') return 'стоп-лосс'
  return 'открыта'
}

/** Партия P3: CSV-экспорт ленты сигналов (Mega Spike покупателя). Планы
 *  (вход/TP/SL/Chandelier) выгружаются как есть: у FORMING-строк и старых
 *  сигналов плана нет — честные пустые ячейки вместо нулей; у закрытых сделок
 *  выгружаются статус исхода и число баров до барьера. */
function exportSignalsCsv(rows: SignalRow[]): void {
  const headers = [
    'Тикер', 'Тип', 'ТФ', 'Бар (unix sec)', 'Бар МСК', 'Цена сигнала', 'P(win) %',
    'Вход', 'TP', 'SL', 'Chandelier', 'ATR', 'Баров в сделке', 'Статус плана', 'Баров до выхода', 'Детали', 'Замечен монитор',
  ]
  const data = rows.map((r) => [
    r.ticker,
    r.type,
    r.interval,
    r.barTime,
    mskDateTime(r.barTime),
    r.price,
    r.probWin != null && Number.isFinite(r.probWin) ? Math.round(r.probWin * 100) : null,
    r.plan?.entry ?? null,
    r.plan?.tp ?? null,
    r.plan?.sl ?? null,
    r.plan?.chand ?? null,
    r.plan?.atr ?? null,
    r.plan?.barsHeld ?? null,
    planStatusCsv(r),
    r.plan?.exitBars ?? null,
    r.detail,
    mskDateTime(r.createdAt),
  ])
  csvDownload(`4c-signals-${new Date().toISOString().slice(0, 10)}.csv`, headers, data)
}

interface Props {
  rows: SignalRow[]
  loading: boolean
  /** unix ms — rows newer than this are highlighted as fresh */
  lastSeenAt: number
  soundOn: boolean
  notifyOn: boolean
  onToggleSound: () => void
  onToggleNotify: () => void
  onPickSymbol: (symbolId: string, interval: string) => void
  onRefresh: () => void
}

/** Auto-monitor feed: buyer Mega Spikes detected by the background sweep over
 *  the whole universe (lib/signal-monitor.ts). Clicking a row opens that
 *  ticker on its signal timeframe.
 *  1D-only feed (user request: ТФ 1h и 10m удалены из сигналов) — interval
 *  filter removed, the sweep and the DB only carry 1D rows. */
export function SignalsTab({ rows, loading, lastSeenAt, soundOn, notifyOn, onToggleSound, onToggleNotify, onPickSymbol, onRefresh }: Props) {
  const freshCount = rows.filter((r) => r.createdAt > lastSeenAt).length
  // сделки, закрывшиеся по барьеру плана (стоп/тейк), уходят из активной
  // ленты — по умолчанию скрыты, кнопкой можно показать историю
  const [hideClosed, setHideClosed] = useState(true)
  const { openRows, closedRows } = useMemo(() => {
    const open: SignalRow[] = []
    const closed: SignalRow[] = []
    for (const r of rows) (r.plan && r.plan.status !== 'open' ? closed : open).push(r)
    return { openRows: open, closedRows: closed }
  }, [rows])
  const visibleRows = hideClosed ? openRows : [...openRows, ...closedRows]
  // партия I3: калькулятор позиции (локальное состояние, автосейв настроек не затрагивается)
  const [calcOpen, setCalcOpen] = useState(false)
  const [capital, setCapital] = useState('100000')
  const [riskPct, setRiskPct] = useState('1')
  const capitalN = Number.parseFloat(capital.replace(',', '.'))
  const riskN = Number.parseFloat(riskPct.replace(',', '.'))
  const calcValid = Number.isFinite(capitalN) && capitalN > 0 && Number.isFinite(riskN) && riskN > 0 && riskN <= 100

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex items-center justify-between gap-2 pb-2">
        <span className="text-[11px] text-zinc-400">
          Автосигналы по всем акциям терминала (ТФ 1D): Mega Spike покупателя — формируется и подтверждён, проверка каждые 30 с
        </span>
        <div className="flex items-center gap-1.5 shrink-0">
          {freshCount > 0 && (
            <span className="text-[10px] text-teal-300" title="Новые сигналы, ещё не открытые вами">
              новых: {freshCount}
            </span>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => exportSignalsCsv(rows)}
            disabled={rows.length === 0}
            title={
              'Экспорт ленты сигналов в CSV: тикер, тип, время бара (unix и МСК), цена, P(win), план сделки (вход/TP/SL/Chandelier), статус исхода (открыта/стоп/тейк). Разделитель «;», десятичная точка, UTF-8. У строк без плана (FORMING / сигнал старше ~15 баров) поля плана пустые'
            }
            className="h-7 px-2 border-zinc-700 text-zinc-400 hover:bg-zinc-800"
          >
            <Download className="w-3.5 h-3.5" aria-hidden />
            <span className="sr-only">Экспорт сигналов в CSV</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={onToggleSound}
            aria-pressed={soundOn}
            title={soundOn ? 'Звуковой сигнал включён — щёлкните, чтобы выключить' : 'Звуковой сигнал выключен — щёлкните, чтобы включить'}
            className={`h-7 px-2 ${soundOn ? 'border-teal-600/50 bg-teal-600/10 text-teal-300 hover:bg-teal-600/20' : 'border-zinc-700 text-zinc-400 hover:bg-zinc-800'}`}
          >
            {soundOn ? <Volume2 className="w-3.5 h-3.5" aria-hidden /> : <VolumeX className="w-3.5 h-3.5" aria-hidden />}
            <span className="sr-only">{soundOn ? 'Выключить звук' : 'Включить звук'}</span>
          </Button>
          <Button
            size="sm"
            variant="outline"
            onClick={onToggleNotify}
            aria-pressed={notifyOn}
            title={notifyOn ? 'Уведомления браузера включены' : 'Показывать всплывающие уведомления браузера, даже когда вкладка не активна'}
            className={`h-7 px-2 ${notifyOn ? 'border-teal-600/50 bg-teal-600/10 text-teal-300 hover:bg-teal-600/20' : 'border-zinc-700 text-zinc-400 hover:bg-zinc-800'}`}
          >
            {notifyOn ? <Bell className="w-3.5 h-3.5" aria-hidden /> : <BellOff className="w-3.5 h-3.5" aria-hidden />}
            <span className="sr-only">{notifyOn ? 'Выключить уведомления' : 'Включить уведомления'}</span>
          </Button>
        </div>
      </div>

      {/* партия I3: калькулятор позиции — размер лота от стопа плана сделки */}
      <div className="pb-2">
        <button
          onClick={() => setCalcOpen(!calcOpen)}
          className="w-full flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/40 px-2.5 min-h-[44px] text-left hover:border-zinc-600 hover:bg-zinc-900/80 transition-colors"
          aria-expanded={calcOpen}
          title="Размер позиции по плану сделки: сколько лотов брать при заданном капитале и риске на сделку"
        >
          <Calculator className="w-3.5 h-3.5 shrink-0 text-zinc-400" aria-hidden />
          <span className="text-[11px] text-zinc-300">Калькулятор позиции</span>
          <span className="text-[10px] text-zinc-500 truncate">размер лота от стопа плана</span>
          {calcOpen ? <ChevronUp className="w-3.5 h-3.5 shrink-0 text-zinc-500" aria-hidden /> : <ChevronDown className="w-3.5 h-3.5 shrink-0 text-zinc-500" aria-hidden />}
        </button>
        {calcOpen && (
          <div className="mt-1.5 rounded-md border border-zinc-800 bg-zinc-900/40 px-2.5 py-2 space-y-2">
            <div className="flex gap-2">
              <div className="flex-1 min-w-0">
                <label htmlFor="calc-capital" className="block text-[10px] text-zinc-500 mb-1">Капитал, ₽</label>
                <Input
                  id="calc-capital"
                  type="number"
                  inputMode="decimal"
                  min={0}
                  value={capital}
                  onChange={(e) => setCapital(e.target.value)}
                  className="h-11 text-sm tabular-nums"
                  placeholder="100000"
                />
              </div>
              <div className="w-28 shrink-0">
                <label htmlFor="calc-risk" className="block text-[10px] text-zinc-500 mb-1">Риск, %</label>
                <Input
                  id="calc-risk"
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={100}
                  step="0.1"
                  value={riskPct}
                  onChange={(e) => setRiskPct(e.target.value)}
                  className="h-11 text-sm tabular-nums"
                  placeholder="1"
                />
              </div>
            </div>
            <div className="text-[10px] text-zinc-600 leading-snug">
              Размер = (капитал × риск%) ÷ (вход − стоп) плана сделки, округление вниз до целых лотов; цель — от TP плана (+1.5 ATR).
              Подсказка ½-Келли под планом сделки — рекомендуемый риск из P(win) модели и R плана; в поле она не подставляется автоматически.
              Расчёт локальный, никуда не отправляется и не сохраняется.
            </div>
          </div>
        )}
      </div>

      {/* закрытые сделки (стоп/тейк) скрыты из активной ленты, кнопка показывает историю */}
      {closedRows.length > 0 && (
        <button
          onClick={() => setHideClosed(!hideClosed)}
          className="w-full flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900/40 px-2.5 mb-2 min-h-[44px] text-left hover:border-zinc-600 hover:bg-zinc-900/80 transition-colors"
          aria-pressed={!hideClosed}
          title="Сделки, закрывшиеся по стоп-лоссу или тейк-профиту, не показываются в активной ленте"
        >
          {hideClosed ? <Eye className="w-3.5 h-3.5 shrink-0 text-zinc-400" aria-hidden /> : <EyeOff className="w-3.5 h-3.5 shrink-0 text-zinc-400" aria-hidden />}
          <span className="text-[11px] text-zinc-300">
            {hideClosed ? `скрыто закрытых сделок: ${closedRows.length} — показать` : `скрыть закрытые сделки (${closedRows.length})`}
          </span>
        </button>
      )}

      <ScrollArea className="flex-1 min-h-0">
        <div className="space-y-2 pb-3">
          {visibleRows.map((row) => {
            const fresh = row.createdAt > lastSeenAt
            const forming = row.type === 'MEGA_UP_FORMING'
            const plan = forming ? null : row.plan ?? null
            // сделка закрыта барьером плана (стоп/тейк) — история, не активный сигнал
            const closed = !!(plan && plan.status !== 'open')
            const exitBars = plan?.exitBars ?? null
            // партия K3: ½-Kelly подсказка риска из P(win) и R плана — видна
            // при раскрытом калькуляторе, сама ничего не подставляет
            const probWinNum = row.probWin
            let kelly: ReturnType<typeof kellyRiskPct> = null
            if (calcOpen && plan && !closed && probWinNum != null && Number.isFinite(probWinNum)) {
              const riskPerShare = plan.entry - plan.sl
              if (riskPerShare > 0) kelly = kellyRiskPct(probWinNum, (plan.tp - plan.entry) / riskPerShare)
            }
            const size = plan && !closed && calcOpen && calcValid ? sizePosition(plan, capitalN, riskN) : null
            return (
              <button
                key={row.id}
                onClick={() => onPickSymbol(row.symbolId, row.interval)}
                className={`w-full text-left rounded-lg border p-2.5 transition-colors hover:border-zinc-600 hover:bg-zinc-900/90 ${
                  closed
                    ? 'border-zinc-800 bg-zinc-900/60 opacity-60'
                    : fresh
                      ? forming
                        ? 'border-amber-600/50 bg-amber-600/[0.07]'
                        : 'border-teal-600/50 bg-teal-600/[0.07]'
                      : 'border-zinc-800 bg-zinc-900/60'
                }`}
                title={`Открыть ${row.ticker} на графике (${row.interval})`}
                aria-label={`${EVENT_LABELS[row.type] ?? row.type}: ${row.ticker}, ${row.interval} — открыть график`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${closed ? 'bg-zinc-600' : `animate-pulse ${forming ? 'bg-amber-400' : 'bg-teal-400'}`}`}
                      aria-hidden
                    />
                    <span className="text-sm font-semibold text-zinc-100">{row.ticker}</span>
                    <Badge
                      variant="outline"
                      className={`text-[9px] px-1 py-0 ${forming ? 'border-amber-600/40 text-amber-300' : 'border-teal-600/40 text-teal-300'}`}
                    >
                      {row.interval}
                    </Badge>
                    <span className={`text-[10px] truncate ${forming ? 'text-amber-300/90' : 'text-zinc-500'}`}>
                      {EVENT_LABELS[row.type] ?? row.type}
                    </span>
                    {closed && plan && (
                      <Badge
                        variant="outline"
                        className={`text-[9px] px-1 py-0 shrink-0 ${plan.status === 'sl' ? 'border-red-500/40 text-red-300' : 'border-teal-600/40 text-teal-300'}`}
                        title={
                          plan.status === 'sl'
                            ? `Сделка закрылась по стоп-лоссу: цена коснулась уровня ${plan.sl}${exitBars != null ? ` через ${exitBars} дн после сигнала` : ''}`
                            : `Сделка закрылась по тейк-профиту: цена коснулась уровня ${plan.tp}${exitBars != null ? ` через ${exitBars} дн после сигнала` : ''}`
                        }
                      >
                        {plan.status === 'sl' ? 'стоп-лосс' : 'тейк-профит'}
                      </Badge>
                    )}
                    {fresh && (
                      <Badge
                        variant="outline"
                        className={`text-[9px] px-1 py-0 ${
                          forming
                            ? 'border-amber-500/50 text-amber-200 bg-amber-500/10'
                            : 'border-teal-500/50 text-teal-200 bg-teal-500/10'
                        }`}
                      >
                        new
                      </Badge>
                    )}
                    {!forming && row.probWin != null && Number.isFinite(row.probWin) && (
                      <Badge
                        variant="outline"
                        className={`text-[9px] px-1 py-0 tabular-nums ${
                          row.probWin >= 0.55
                            ? 'border-teal-600/40 text-teal-300'
                            : row.probWin <= 0.45
                              ? 'border-red-500/30 text-red-300'
                              : 'border-zinc-700 text-zinc-300'
                        }`}
                        title={
                          `P(win) — ML-модель стратегии: вероятность УСПЕХА ЭТОГО сигнала по тройному барьеру — тейк +1.5 ATR ` +
                          `раньше стопа −1 ATR в пределах 5 дневных баров (обучена на исходах Mega Spike всей вселенной; ` +
                          `подробности, Brier и калибровка — во вкладке ML)`
                        }
                      >
                        P(win) {Math.round(row.probWin * 100)}%
                      </Badge>
                    )}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {/* per-symbol price step: low-price tickers (HYDR/SGZH/IRAO,
                        step 0.0001) need 4 decimals — the chart already shows
                        them, the feed must not contradict it (audit 2-c/H5) */}
                    <span className="text-[11px] tabular-nums text-zinc-300">{fmtPrice(row.price, findSymbol(row.symbolId)?.priceStep ?? 0.01)}</span>
                    <ChevronRight className="w-3.5 h-3.5 text-zinc-600" aria-hidden />
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 mt-1 text-[10px] text-zinc-500">
                  <span className="truncate" title={row.detail}>{row.detail}</span>
                  <span className="shrink-0">
                    бар {fmtTime(row.barTime * 1000, row.interval !== '1D')} · {timeAgo(row.createdAt)}
                  </span>
                </div>
                {/* партия H1: план сделки по тройному барьеру (TP/SL/Chandelier) */}
                {!forming && row.plan && (
                  <div
                    className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] tabular-nums rounded-md border border-zinc-800/80 bg-zinc-950/40 px-2 py-1"
                    title={
                      'План сделки по тройному барьеру (те же правила, что и в ML-метке): тейк = вход + 1.5·ATR(14) сигнального бара, ' +
                      `стоп = вход − 1.0·ATR, Chandelier-стоп = максимум хаев со сигнала − 3·ATR для ведения позиции. ` +
                      `Вход ${row.plan.entry} по закрытию сигнального бара. Вертикаль времени метки — 5 баров. ` +
                      (closed
                        ? plan?.status === 'sl'
                          ? `Сделка ЗАКРЫТА по стопу${exitBars != null ? ` — барьер коснулся через ${exitBars} дн после сигнала` : ''}.`
                          : `Сделка ЗАКРЫТА по тейку${exitBars != null ? ` — барьер коснулся через ${exitBars} дн после сигнала` : ''}.`
                        : `В сделке ${row.plan.barsHeld} дн — барьер ещё не коснулся.`)
                    }
                  >
                    <span className="text-zinc-500">вход <span className="text-zinc-300">{fmtPrice(row.plan.entry, findSymbol(row.symbolId)?.priceStep ?? 0.01)}</span></span>
                    <span className="text-teal-400">TP {fmtPrice(row.plan.tp, findSymbol(row.symbolId)?.priceStep ?? 0.01)}</span>
                    <span className="text-red-400">SL {fmtPrice(row.plan.sl, findSymbol(row.symbolId)?.priceStep ?? 0.01)}</span>
                    <span className="text-amber-400" title="Chandelier-стоп: максимум хаев со сигнала минус 3·ATR — трейлинг для ведения позиции">trail {fmtPrice(row.plan.chand, findSymbol(row.symbolId)?.priceStep ?? 0.01)}</span>
                    <span className="text-zinc-600">
                      ·{' '}
                      {closed
                        ? `закрыта по ${plan?.status === 'sl' ? 'стопу' : 'тейку'}${exitBars != null ? ` через ${exitBars} дн` : ''}`
                        : `${row.plan.barsHeld} дн в сделке`}
                    </span>
                  </div>
                )}
                {/* партия K3: ½-Kelly подсказка риска (bet sizing из вероятностей) */}
                {kelly && (
                  <div
                    className="mt-0.5 text-[10px] tabular-nums text-zinc-500"
                    title={
                      'Критерий Келли на вероятности ML-модели: f* = P(win) − (1−P(win))/R, где R — отношение тейка к стопу плана сделки. ' +
                      'Показана половина Келли (консервативная практика), срезанная в коридор 0.25–3% капитала. ' +
                      'Подсказка не подставляется в поле риска автоматически — вбейте её сами, если согласны.'
                    }
                  >
                    {kelly.positive ? (
                      <>
                        ½-Kelly подсказка: риск <span className="text-amber-300">{kelly.pct.toFixed(2)}%</span> капитала
                        {' '}(P(win) {Math.round(kelly.probWin * 100)}% · R {kelly.rMult.toFixed(2)})
                      </>
                    ) : (
                      <>½-Kelly: при P(win) {Math.round(kelly.probWin * 100)}% и R {kelly.rMult.toFixed(2)} математического преимущества нет — по модели размер ставки нулевой</>
                    )}
                  </div>
                )}
                {/* партия I3: размер позиции по калькулятору (если раскрыт) */}
                {size && (
                  <div
                    className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] tabular-nums"
                    title="Калькулятор позиции: размер лота от стопа плана при заданных капитале и риске на сделку"
                  >
                    {size.shares > 0 ? (
                      <>
                        <span className="text-zinc-400">позиция <span className="text-zinc-200">{size.shares.toLocaleString('ru-RU')} шт</span></span>
                        <span className="text-red-300">риск −{fmtRub(size.riskAmt)}</span>
                        <span className="text-teal-300">цель +{fmtRub(size.tpGain)}</span>
                        <span className="text-zinc-500">{size.rMult.toFixed(2)}R</span>
                      </>
                    ) : (
                      <span className="text-amber-300">капитала мало даже на 1 лот при таком риске</span>
                    )}
                  </div>
                )}
              </button>
            )
          })}
          {visibleRows.length === 0 && !loading && (
            <div className="py-8 px-5 text-center space-y-2">
              <div className="text-[11px] text-zinc-400 font-medium">{rows.length > 0 ? 'Активных сигналов нет' : 'Сигналов пока нет'}</div>
              <div className="text-[10px] text-zinc-500 leading-snug">
                {rows.length > 0
                  ? 'Все сигналы ленты уже закрылись по стопу или тейку плана — показать историю можно кнопкой «скрыто закрытых сделок» выше.'
                  : 'Монитор прогоняет движок по всем акциям каждые 30 секунд (ТФ 1D). Два вида сигналов: «формируется» — аномальный объём уже виден на текущей свече, до закрытия дня (полый треугольник на графике; предварительный — может исчезнуть, если закрытие испортится), и подтверждённый Mega Spike — свеча закрылась с аномальным объёмом вверх (вероятный крупный покупатель). Звук и уведомления — кнопками выше.'}
              </div>
            </div>
          )}
          {loading && rows.length === 0 && (
            <div className="space-y-2">
              {[0, 1, 2].map((i) => (
                <div key={i} className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-2.5 space-y-2">
                  <div className="flex items-center gap-2">
                    <Skeleton className="h-3.5 w-14" />
                    <Skeleton className="h-3.5 w-10" />
                    <Skeleton className="h-3.5 w-16" />
                  </div>
                  <Skeleton className="h-3 w-full" />
                </div>
              ))}
            </div>
          )}
        </div>
      </ScrollArea>
    </div>
  )
}
