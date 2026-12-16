'use client'

import { Badge } from '@/components/ui/badge'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Skeleton } from '@/components/ui/skeleton'
import { fmtPct, fmtPrice, fmtTime, fmtVol, TIER_TONE } from '@/lib/format'
import type { AnalysisResult, AnatomyKind, BrokenLvlOut, FlowContext, HtfContext, LvlOut, ProfileAnatomyOut } from '@/lib/types'
import { Activity, ArrowDownRight, ArrowUpRight, CalendarDays, Combine, Compass, Flag, Gauge, Hash, History, Layers, Magnet, Percent, Ruler, ShieldCheck, Target, Zap } from 'lucide-react'
import { useState } from 'react'

interface LevelCardProps {
  lv: LvlOut
  currency: string
  atr: number
  lastClose: number
  fp: (v: number) => string
}

function LevelCard({ lv, currency, atr, lastClose, fp }: LevelCardProps) {
  const flowTot = lv.buyV + lv.sellV
  const touchTot = lv.tBuyV + lv.tSellV
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 hover:border-zinc-700 transition-colors">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1 text-sm font-semibold tabular-nums ${
              lv.supp ? 'text-teal-400' : 'text-red-400'
            }`}
          >
            {lv.supp ? <ArrowUpRight className="w-4 h-4" /> : <ArrowDownRight className="w-4 h-4" />}
            {fp(lv.p)}
          </span>
          <span className="text-[10px] text-zinc-500">{currency}</span>
          {lv.rnd && <Badge variant="outline" className="text-[9px] px-1 py-0 border-zinc-600 text-zinc-400">round</Badge>}
          {lv.sweptB > 0 && <Badge variant="outline" className="text-[9px] px-1 py-0 border-zinc-600 text-zinc-400">swept</Badge>}
          {lv.strong && !lv.sweptB && <Badge variant="outline" className="text-[9px] px-1 py-0 border-teal-600/40 text-teal-300">strong</Badge>}
          {lv.near && <Badge variant="outline" className="text-[9px] px-1 py-0 border-amber-500/40 text-amber-300">near</Badge>}
          {lv.faded && <Badge variant="outline" className="text-[9px] px-1 py-0 border-zinc-700 text-zinc-500">fade</Badge>}
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-sm font-bold tabular-nums text-zinc-100">{lv.sc.toFixed(0)}</span>
          <Badge variant="outline" className={`text-[9px] px-1.5 py-0 ${TIER_TONE[lv.tier]}`}>{lv.tier}</Badge>
        </div>
      </div>
      <div className="grid grid-cols-4 gap-x-2 gap-y-1 mt-2 text-[10px] text-zinc-400">
        <div><span className="text-zinc-500">Tests:</span> <span className="tabular-nums text-zinc-200">{lv.tests}</span></div>
        <div><span className="text-zinc-500">Bounces:</span> <span className="tabular-nums text-zinc-200">{lv.bounces}</span></div>
        <div><span className="text-zinc-500">Deep:</span> <span className="tabular-nums text-zinc-200">{lv.deepT}</span></div>
        <div><span className="text-zinc-500">Stacks:</span> <span className="tabular-nums text-zinc-200">x{lv.stacks}{lv.weakStacks > 0 ? ` (+${lv.weakStacks}w)` : ''}</span></div>
        <div><span className="text-zinc-500">Evidence:</span> <span className="tabular-nums text-zinc-200">{Math.round(lv.evid * 100)}%</span></div>
        <div><span className="text-zinc-500">Node:</span> <span className="tabular-nums text-zinc-200">{fp(lv.node)}</span></div>
        <div><span className="text-zinc-500">Raw:</span> <span className="tabular-nums text-zinc-200">{fp(lv.raw)}</span></div>
        <div><span className="text-zinc-500">{lv.supp ? 'Buy' : 'Sell'} press:</span> <span className="tabular-nums text-zinc-200">{Math.round(lv.dir * 100)}%</span></div>
        {flowTot > 0 && (
          <>
            <div className="col-span-2"><span className="text-zinc-500">Swing flow:</span> <span className="text-teal-400">{Math.round((lv.buyV / flowTot) * 100)}%</span> / <span className="text-red-400">{Math.round((lv.sellV / flowTot) * 100)}%</span> <span className="text-zinc-500">({fmtVol(flowTot)})</span></div>
            <div className="col-span-2"><span className="text-zinc-500">Δ:</span> <span className={lv.buyV - lv.sellV >= 0 ? 'text-teal-400' : 'text-red-400'}>{fmtVol(Math.abs(lv.buyV - lv.sellV))} {lv.buyV - lv.sellV >= 0 ? 'buy' : 'sell'}</span></div>
          </>
        )}
        {touchTot > 0 && (
          <div className="col-span-4"><span className="text-zinc-500">Touch flow:</span> <span className="text-teal-400">{Math.round((lv.tBuyV / touchTot) * 100)}%</span> / <span className="text-red-400">{Math.round((lv.tSellV / touchTot) * 100)}%</span></div>
        )}
        <div className="col-span-4 text-zinc-500">
          Zone: {fp(lv.zoneBot)} — {fp(lv.zoneTop)}{atr > 0 && <span> · dist {Math.abs(lv.p - lastClose) / atr > 99 ? '—' : `${(Math.abs(lv.p - lastClose) / atr).toFixed(2)} ATR от цены`}</span>}
        </div>
      </div>
    </div>
  )
}

function GhostCard({ g, currency, atr, lastClose, fp }: { g: BrokenLvlOut; currency: string; atr: number; lastClose: number; fp: (v: number) => string }) {
  const distAtr = atr > 0 ? Math.abs(g.p - lastClose) / atr : null
  return (
    <div className="rounded-lg border border-zinc-800/70 bg-zinc-900/30 p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1 text-sm font-semibold tabular-nums text-zinc-400 ${
              g.supp ? 'decoration-teal-500/40' : 'decoration-red-500/40'
            } line-through decoration-1`}
          >
            {g.supp ? <ArrowUpRight className="w-4 h-4" /> : <ArrowDownRight className="w-4 h-4" />}
            {fp(g.p)}
          </span>
          <span className="text-[10px] text-zinc-500">{currency}</span>
          <Badge variant="outline" className="text-[9px] px-1 py-0 border-zinc-700 text-zinc-500">пробит</Badge>
        </div>
        <Badge variant="outline" className={`text-[9px] px-1.5 py-0 ${TIER_TONE[g.tier]}`}>{g.tier}</Badge>
      </div>
      <div className="grid grid-cols-3 gap-x-2 gap-y-1 mt-2 text-[10px] text-zinc-500">
        <div><span className="text-zinc-600">Пробой:</span> <span className="tabular-nums text-zinc-400">{fmtTime(g.brokenTime)}</span></div>
        <div><span className="text-zinc-600">Закрытие:</span> <span className="tabular-nums text-zinc-400">{fp(g.breakClose)}</span></div>
        <div><span className="text-zinc-600">Dist:</span> <span className="tabular-nums text-zinc-400">{distAtr != null && distAtr <= 99 ? `${distAtr.toFixed(2)} ATR` : '—'}</span></div>
        <div className="col-span-3"><span className="text-zinc-600">Zone:</span> <span className="tabular-nums text-zinc-500">{fp(g.zoneBot)} — {fp(g.zoneTop)}</span> · tests {g.tests} · bounces {g.bounces}</div>
      </div>
    </div>
  )
}

function HtfTone(trend: HtfContext['trend']): string {
  if (trend === 'up') return 'border-teal-500/30 text-teal-300'
  if (trend === 'down') return 'border-red-500/30 text-red-300'
  return 'border-zinc-600 text-zinc-300'
}

const ANAT_META: Record<AnatomyKind, { name: string; badge: string; tone: string }> = {
  D: { name: 'D-форма · сбалансированный профиль', badge: 'D', tone: 'border-zinc-500 text-zinc-200' },
  B: { name: 'B-форма · перегруз объёма у низа', badge: 'B', tone: 'border-red-500/40 text-red-300' },
  P: { name: 'P-форма · перегруз объёма у верха', badge: 'P', tone: 'border-teal-500/40 text-teal-300' },
  DZ: { name: 'Двойная зона · бимодальный профиль', badge: 'DZ', tone: 'border-amber-500/40 text-amber-300' },
}

function AnatomyCard({ anat, pocPrice, fp }: { anat: ProfileAnatomyOut; pocPrice: number; fp: (v: number) => string }) {
  const meta = ANAT_META[anat.kind]
  const strengthLabel = anat.strength === 'STRONG' ? 'сильный' : anat.strength === 'WEAK' ? 'слабый' : 'обычный'
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <Layers className="w-4 h-4 text-zinc-400" />
          <span className="text-[12px] font-semibold text-zinc-100">{meta.name}</span>
          <Badge variant="outline" className={`text-[9px] px-1.5 py-0 ${meta.tone}`}>{meta.badge}</Badge>
        </div>
        <span
          className={`inline-flex items-center gap-1 text-[11px] font-medium ${anat.up ? 'text-teal-400' : 'text-red-400'}`}
        >
          {anat.up ? <ArrowUpRight className="w-3.5 h-3.5" /> : <ArrowDownRight className="w-3.5 h-3.5" />}
          {anat.up ? 'бычий' : 'медвежий'} импульс · {strengthLabel}
        </span>
      </div>
      <div className="mt-2 grid grid-cols-3 gap-x-2 gap-y-1 text-[10px] text-zinc-400">
        <div><span className="text-zinc-500">POC от низа:</span> <span className="tabular-nums text-zinc-200">{anat.pocPosPct.toFixed(0)}%</span></div>
        <div><span className="text-zinc-500">Ширина VA:</span> <span className="tabular-nums text-zinc-200">{anat.vaWidthPct.toFixed(0)}%</span></div>
        <div>
          <span className="text-zinc-500">2-й пик:</span>{' '}
          <span className="tabular-nums text-zinc-200">
            {anat.secondPeakPct != null
              ? `${anat.secondPeakPct.toFixed(0)}%${anat.secondPeakRatio != null ? ` · ${anat.secondPeakRatio.toFixed(2)}×POC` : ''}`
              : '—'}
          </span>
        </div>
        <div className="col-span-3 tabular-nums text-zinc-300">
          VAL {fp(anat.vaLow)} · POC {fp(pocPrice)} · VAH {fp(anat.vaHigh)}
        </div>
        <div className="col-span-3 text-zinc-500">{anat.phase}</div>
      </div>
    </div>
  )
}

function HtfCard({ htf, fp }: { htf: HtfContext; fp: (v: number) => string }) {
  const trendLabel = htf.trend === 'up' ? '↑ рост' : htf.trend === 'down' ? '↓ падение' : '→ боковик'
  const trendCol = htf.trend === 'up' ? 'text-teal-400' : htf.trend === 'down' ? 'text-red-400' : 'text-zinc-400'
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <CalendarDays className="w-4 h-4 text-zinc-400" />
          <span className="text-[11px] uppercase tracking-wider text-zinc-400">Контекст дня · 1D</span>
        </div>
        <Badge variant="outline" className={`text-[9px] px-1.5 py-0 ${HtfTone(htf.trend)}`}>
          {htf.trend === 'up' ? 'тренд вверх' : htf.trend === 'down' ? 'тренд вниз' : 'без тренда'}
        </Badge>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-zinc-400">
        <div>
          <span className="text-zinc-500">Закрытие:</span>{' '}
          <span className={`tabular-nums ${htf.chgPct >= 0 ? 'text-teal-400' : 'text-red-400'}`}>
            {fp(htf.lastClose)} ({fmtPct(htf.chgPct)})
          </span>
        </div>
        <div><span className="text-zinc-500">ATR(14):</span> <span className="tabular-nums text-zinc-200">{fp(htf.atr)}</span></div>
        <div><span className="text-zinc-500">SMA20:</span> <span className="tabular-nums text-zinc-200">{fp(htf.sma20)}</span></div>
        <div><span className="text-zinc-500">SMA50:</span> <span className="tabular-nums text-zinc-200">{fp(htf.sma50)}</span></div>
        <div>
          <span className="text-zinc-500">Тренд:</span> <span className={`tabular-nums ${trendCol}`}>{trendLabel}</span>
        </div>
        <div>
          <span className="text-zinc-500">POC 1D:</span>{' '}
          <span className="tabular-nums text-zinc-200">{htf.pocPrice != null ? fp(htf.pocPrice) : '—'}</span>
        </div>
        {htf.anatomy && (
          <div>
            <span className="text-zinc-500">Анатомия 1D:</span>{' '}
            <span className="text-zinc-200">{htf.anatomy.kind === 'DZ' ? 'Двойная зона' : `${htf.anatomy.kind}-форма`}</span>
            {' · '}
            <span className={htf.anatomy.up ? 'text-teal-400' : 'text-red-400'}>
              {htf.anatomy.up ? 'бычий' : 'медвежий'}
            </span>
          </div>
        )}
        <div className="col-span-2">
          <span className="text-zinc-500">Ближайшие дневные:</span>{' '}
          <span className="text-teal-400">
            S {htf.nearestSup ? `${fp(htf.nearestSup.p)} · ${htf.nearestSup.sc.toFixed(0)} · ${htf.nearestSup.distAtr.toFixed(1)}atr` : '—'}
          </span>
          {' · '}
          <span className="text-red-400">
            R {htf.nearestRes ? `${fp(htf.nearestRes.p)} · ${htf.nearestRes.sc.toFixed(0)} · ${htf.nearestRes.distAtr.toFixed(1)}atr` : '—'}
          </span>
        </div>
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        Мульти-таймфрейм-подтверждение: внутридневные входы в направлении дневного тренда надёжнее.
      </div>
    </div>
  )
}

function TrendTone(t: 'up' | 'down' | 'flat'): string {
  return t === 'up' ? 'border-teal-500/30 text-teal-300' : t === 'down' ? 'border-red-500/30 text-red-300' : 'border-zinc-600 text-zinc-300'
}

const TREND_LABEL = { up: 'тренд ↑', down: 'тренд ↓', flat: 'боковик →' } as const

/** Партия E–G: структура рынка (свинги/BOS/CHoCH/premium-discount), VSA
 *  последнего бара, MTF-чипы и последние дивергенции. */
function StructureCard({ flow, fp }: { flow: FlowContext; fp: (v: number) => string }) {
  const s = flow.structure
  const pos = s.rangePosPct
  const zone = pos === null ? null : pos >= 50 ? 'премиум' : 'дисконт'
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <Compass className="w-4 h-4 text-zinc-400" />
          <span className="text-[11px] uppercase tracking-wider text-zinc-400">Структура и поток</span>
        </div>
        <div className="flex items-center gap-1">
          {flow.mtf.map((m) => (
            <Badge key={m.interval} variant="outline" className={`text-[9px] px-1.5 py-0 ${TrendTone(m.trend)}`} title={`Тренд ${m.interval} (SMA20/50): ${TREND_LABEL[m.trend]} — контекст старших/младших ТФ, сигналы остаются 1D`}>
              {m.interval} {TREND_LABEL[m.trend]}
            </Badge>
          ))}
        </div>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-zinc-400">
        <div>
          <span className="text-zinc-500">Тренд 1D:</span>{' '}
          <span className={`tabular-nums ${s.trend === 'up' ? 'text-teal-400' : s.trend === 'down' ? 'text-red-400' : 'text-zinc-300'}`}>{TREND_LABEL[s.trend]}</span>
        </div>
        <div>
          <span className="text-zinc-500">В диапазоне:</span>{' '}
          <span className={`tabular-nums ${zone === 'дисконт' ? 'text-teal-400' : zone === 'премиум' ? 'text-red-400' : 'text-zinc-300'}`}>
            {pos !== null ? `${pos.toFixed(0)}% · ${zone}` : '—'}
          </span>
        </div>
        <div className="col-span-2">
          <span className="text-zinc-500">Последнее событие:</span>{' '}
          {s.lastEvent ? (
            <span className={`${s.lastEvent.side > 0 ? 'text-teal-400' : 'text-red-400'}`}>
              {s.lastEvent.type} {s.lastEvent.side > 0 ? 'вверх' : 'вниз'} @ {fp(s.lastEvent.price)} · {fmtTime(s.lastEvent.time)}
            </span>
          ) : (
            <span className="text-zinc-500">—</span>
          )}
        </div>
        {flow.vsaLast && (
          <div className="col-span-2">
            <span className="text-zinc-500">VSA последнего бара:</span>{' '}
            <span className={flow.vsaLast.side > 0 ? 'text-teal-400' : 'text-red-400'} title={flow.vsaLast.detail}>{flow.vsaLast.label}</span>
          </div>
        )}
        {flow.divergences.length > 0 && (
          <div className="col-span-2 space-y-0.5">
            <div className="text-zinc-500">Дивергенции (цена vs дельта-прокси):</div>
            {flow.divergences.slice(0, 2).map((d, di) => (
              <div key={`${d.time}-${di}`} className={`${d.type === 'DIV_BULL' ? 'text-teal-400' : 'text-red-400'}`} title={d.detail}>
                · {d.type === 'DIV_BULL' ? 'бычья' : 'медвежья'} · {fmtTime(d.time)}
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        Premium/discount — позиция цены в действующем диапазоне свингов: ниже 50% — дисконт (покупать дешевле), выше — премиум.
      </div>
    </div>
  )
}

/** Партия E3+F1: пулы ликвидности EQH/EQL и незакрытые POC (магниты аукциона). */
function LiquidityCard({ flow, fp }: { flow: FlowContext; fp: (v: number) => string }) {
  const np = flow.nakedPoc
  const st = np.stats
  const activePools = flow.eqhEql.filter((p) => !p.swept)
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <Magnet className="w-4 h-4 text-amber-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Ликвидность и магниты</span>
      </div>
      {activePools.length > 0 && (
        <div className="mt-2 text-[10px] text-zinc-400">
          <div className="text-zinc-500">Пулы EQH/EQL (активные):</div>
          {activePools.slice(0, 4).map((p, pi) => (
            <div key={`${p.kind}-${p.p}-${pi}`} className="tabular-nums" title={`Пул ${p.kind}: ${p.times.length} свинга на почти одной цене — за уровнем покоится ликвидность, вероятен прокол`}>
              · {p.kind === 'EQH' ? 'равные хаи' : 'равные лои'} <span className={p.kind === 'EQH' ? 'text-red-400' : 'text-teal-400'}>{fp(p.p)}</span> ×{p.times.length}
            </div>
          ))}
        </div>
      )}
      {np.list.length > 0 && (
        <div className="mt-2 text-[10px] text-zinc-400">
          <div className="text-zinc-500">Незакрытые POC (магниты):</div>
          {np.list.slice(0, 5).map((p, pi) => (
            <div key={`${p.t}-${pi}`} className="tabular-nums" title={`POC бара ${fmtTime(p.t)} — цена ни разу не вернулась к нему (${p.ageBars} баров назад). Магнит аукциона: цена часто возвращается тестировать незакрытую справедливую цену`}>
              · <span className="text-amber-300">{fp(p.p)}</span> <span className="text-zinc-600">от {fmtTime(p.t)} · {p.ageBars} баров</span>
            </div>
          ))}
        </div>
      )}
      {st && (
        <div className="mt-1.5 text-[10px] text-zinc-600">
          Магнитность POC за {st.total} дней: возвращалось {Math.round((st.touchedRate ?? 0) * 100)}% · в среднем через {st.avgBarsToTouch != null ? st.avgBarsToTouch.toFixed(1) : '—'} баров
        </div>
      )}
      {activePools.length === 0 && np.list.length === 0 && <div className="mt-2 text-[10px] text-zinc-600">Активных пулов и незакрытых POC нет</div>}
    </div>
  )
}

/** Партия F2: недельные/месячные уровни + anchored VWAP с σ-бандами. */
function AnchorsCard({ flow, fp }: { flow: FlowContext; fp: (v: number) => string }) {
  const p = flow.periods
  const aw = flow.anchors.week
  const am = flow.anchors.mega
  const band = (v: { vwap: number; sd: number }, k: number): number => v.vwap + k * v.sd
  if (!p && !aw && !am) return null
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <CalendarDays className="w-4 h-4 text-zinc-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Якоря и периоды</span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-zinc-400">
        {p && (
          <>
            <div><span className="text-zinc-500">Открытие недели:</span> <span className="tabular-nums text-zinc-200">{p.weekOpen != null ? fp(p.weekOpen) : '—'}</span></div>
            <div><span className="text-zinc-500">Открытие месяца:</span> <span className="tabular-nums text-zinc-200">{p.monthOpen != null ? fp(p.monthOpen) : '—'}</span></div>
            <div><span className="text-zinc-500">Хай прошл. недели:</span> <span className="tabular-nums text-red-300">{p.prevWeekHigh != null ? fp(p.prevWeekHigh) : '—'}</span></div>
            <div><span className="text-zinc-500">Лоу прошл. недели:</span> <span className="tabular-nums text-teal-300">{p.prevWeekLow != null ? fp(p.prevWeekLow) : '—'}</span></div>
            <div><span className="text-zinc-500">Хай прошлого мес.:</span> <span className="tabular-nums text-red-300">{p.prevMonthHigh != null ? fp(p.prevMonthHigh) : '—'}</span></div>
            <div><span className="text-zinc-500">Лоу прошлого мес.:</span> <span className="tabular-nums text-teal-300">{p.prevMonthLow != null ? fp(p.prevMonthLow) : '—'}</span></div>
          </>
        )}
        {aw && (
          <div className="col-span-2 tabular-nums" title={`Anchored VWAP от старта недели: ${aw.n} баров. ±1σ — объёмно-взвешенное отклонение от якоря; касание бандов — оценка растянутости от справедливой цены недели`}>
            <span className="text-zinc-500">AVWAP недели:</span> <span className="text-zinc-200">{fp(aw.vwap)}</span>{' '}
            <span className="text-zinc-600">±1σ {fp(band(aw, 1))} / {fp(band(aw, -1))}</span>
          </div>
        )}
        {am && (
          <div className="col-span-2 tabular-nums" title={`Anchored VWAP от последнего Mega Spike (${fmtTime(am.anchorTime * 1000)}): справедливая цена от якоря сигнала — цена ниже неё = рынок всё ещё под контролем покупателей от сигнала`}>
            <span className="text-zinc-500">AVWAP от Mega:</span> <span className="text-zinc-200">{fp(am.vwap)}</span>{' '}
            <span className="text-zinc-600">±1σ {fp(band(am, 1))} / {fp(band(am, -1))}</span>
          </div>
        )}
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        Уровни от завершённых периодов и VWAP-якоря не перерисовываются. Якорь AVWAP выбирается правилом (старт недели / бар Mega Spike), а не «удобной» точкой задним числом.
      </div>
    </div>
  )
}

/** Партия I1+I2: режим волатильности (NR7/внутренний бар, ATR-перцентиль)
 *  и гэпы с пер-символьной статистикой закрытий. Защитные дефолты: кэш-блобы,
 *  записанные до партии I, несут flow без range/gaps — рисуем прочерки. */
function RangeGapCard({ flow }: { flow: FlowContext }) {
  const r = flow.range ?? { nr7: false, insideBar: false, atrPct: null, atrPctile: null }
  const g = flow.gaps ?? { last: null, stats: null }
  const st = g.stats
  const last = g.last
  const compressed = r.atrPctile !== null && r.atrPctile <= 25
  const expanded = r.atrPctile !== null && r.atrPctile >= 75
  const mode = compressed ? 'сжатие' : expanded ? 'расширение' : null
  const pctileTone = compressed ? 'text-teal-400' : expanded ? 'text-amber-400' : 'text-zinc-300'
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <Gauge className="w-4 h-4 text-zinc-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Сжатие и разрывы</span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-zinc-400">
        <div>
          <span className="text-zinc-500">NR7:</span>{' '}
          <span className={r.nr7 ? 'text-amber-300' : 'text-zinc-500'} title="Диапазон последнего подтверждённого бара — самый узкий из 7 (классическое сжатие волатильности)">
            {r.nr7 ? 'да — сжатие' : 'нет'}
          </span>
        </div>
        <div>
          <span className="text-zinc-500">Внутр. бар:</span>{' '}
          <span className={r.insideBar ? 'text-amber-300' : 'text-zinc-500'} title="Хай и лоу последнего бара целиком внутри предыдущего бара">
            {r.insideBar ? 'да' : 'нет'}
          </span>
        </div>
        <div className="col-span-2" title="ATR14 в % цены и его перцентиль среди последних 250 баров: низкие перцентили — режим сжатия (вероятно расширение), высокие — режим расширения (вероятно затухание)">
          <span className="text-zinc-500">ATR14:</span>{' '}
          <span className="tabular-nums text-zinc-200">{r.atrPct !== null ? `${r.atrPct.toFixed(2)}%` : '—'}</span>
          <span className="text-zinc-500"> · перцентиль:</span>{' '}
          <span className={`tabular-nums ${pctileTone}`}>
            {r.atrPctile !== null ? `${r.atrPctile.toFixed(0)}-й${mode ? ` · ${mode}` : ''}` : '—'}
          </span>
        </div>
        {last && (
          <div className="col-span-2 tabular-nums" title={`Последний гэп ${fmtTime(last.time)}: открытие на ${last.pct.toFixed(2)}% против закрытия предыдущего дня. Закрытие гэпа — касание цены закрытия предыдущего дня`}>
            <span className="text-zinc-500">Последний гэп:</span>{' '}
            <span className={last.dir === 'up' ? 'text-teal-400' : 'text-red-400'}>
              {last.dir === 'up' ? 'вверх' : 'вниз'} {last.pct > 0 ? '+' : ''}{last.pct.toFixed(2)}%
            </span>{' '}
            <span className="text-zinc-600">
              {last.barsAgo === 0 ? 'на последнем баре' : `${last.barsAgo} бар(ов) назад`} ·{' '}
              {last.filled ? (last.barsToFill === 0 ? 'закрыт в день открытия' : `закрыт${last.barsToFill != null ? ` за ${last.barsToFill} бар(ов)` : ''}`) : 'не закрыт'}
            </span>
          </div>
        )}
        {st && (
          <div className="col-span-2 tabular-nums" title={`Статистика гэпов за ${st.n} случаев в окне 250 баров (порог адаптивный: не меньше 0.5% и 0.25×ATR14)`}>
            <span className="text-zinc-500">Гэпов за 250 бар.:</span> <span className="text-zinc-200">{st.n}</span>
            <span className="text-zinc-500"> · закрывалось:</span>{' '}
            <span className={st.fillRate >= 0.5 ? 'text-teal-400' : 'text-zinc-300'}>{Math.round(st.fillRate * 100)}%</span>
            <span className="text-zinc-500"> · ср. размер:</span> <span className="text-zinc-200">{st.avgPct.toFixed(2)}%</span>
            {st.avgBarsToFill != null && (
              <>
                <span className="text-zinc-500"> · ср. срок:</span> <span className="text-zinc-200">{st.avgBarsToFill.toFixed(1)} бар.</span>
              </>
            )}
          </div>
        )}
      </div>
      {!last && !st && <div className="mt-2 text-[10px] text-zinc-600">Гэпов за окно статистики нет — история коротка или порог высок</div>}
      <div className="mt-1.5 text-[10px] text-zinc-600">
        NR7/внутренний бар и статистика гэпов считаются по подтверждённым барам; закрытие гэпа — касание цены закрытия предыдущего дня за 10 баров.
      </div>
    </div>
  )
}

/** Партия K1: якорь 52 недель (George & Hwang 2004) — близость цены к
 *  экстремумам года. Защитный дефолт: кэш-блобы до партии K не несут flow.w52. */
function W52Card({ flow, fp, cur }: { flow: FlowContext; fp: (v: number) => string; cur: string }) {
  const w = flow.w52
  if (!w || w.high === null || w.proxHighPct === null) return null
  const near = w.proxHighPct >= 90
  const tone = near ? 'text-teal-400' : w.proxHighPct < 80 ? 'text-zinc-400' : 'text-zinc-300'
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <Flag className="w-4 h-4 text-zinc-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">52-недельный якорь</span>
        {w.newHigh && <Badge variant="outline" className="text-[9px] px-1 py-0 border-amber-500/50 text-amber-300 bg-amber-500/10">новый максимум</Badge>}
        {w.newLow && <Badge variant="outline" className="text-[9px] px-1 py-0 border-red-500/40 text-red-300 bg-red-500/10">новый минимум</Badge>}
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-zinc-400">
        <div className="tabular-nums" title="Максимум хаёв за ~250 торговых баров (52 недели)">
          <span className="text-zinc-500">Максимум:</span> <span className="text-red-300">{fp(w.high)}</span>
        </div>
        <div className="tabular-nums" title="N = цена ÷ максимум × 100. George & Hwang (2004): N > 90% — «рядом с максимумом», импульс статистически продолжается (якорение: инвесторы медленно признают новые справедливые цены); эффект остаётся после контроля за обычным 12-мес momentum">
          <span className="text-zinc-500">Близость N:</span> <span className={tone}>{w.proxHighPct.toFixed(1)}%{near ? ' · рядом с максимумом' : ''}</span>
        </div>
        <div className="tabular-nums" title="Минимум лоёв за окно ~250 баров">
          <span className="text-zinc-500">Минимум:</span> <span className="text-teal-300">{w.low !== null ? fp(w.low) : '—'}</span>
        </div>
        <div className="tabular-nums" title="Насколько цена выше годового минимума, %">
          <span className="text-zinc-500">От минимума:</span> <span className="text-zinc-300">{w.proxLowPct !== null ? `+${(w.proxLowPct - 100).toFixed(1)}%` : '—'}</span>
        </div>
        <div className="col-span-2 tabular-nums text-zinc-500">
          {w.barsAgoHigh !== null && <>максимум {w.barsAgoHigh === 0 ? 'на последнем баре' : `${w.barsAgoHigh} бар(ов) назад`} · </>}
          окно {w.windowBars ?? '—'} бар.
        </div>
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        Окно ~250 подтверждённых баров ≈ 52 недели торгов; на короткой истории (меньше 120 баров) метка не рисуется.
      </div>
    </div>
  )
}

/** Партия K2: психологические (круглые) уровни с пер-символьной статистикой
 *  касаний. Защитный дефолт: кэш-блобы до партии K не несут flow.round. */
function RoundCard({ flow, fp, lastClose }: { flow: FlowContext; fp: (v: number) => string; lastClose: number }) {
  const r = flow.round
  if (!r || r.levels.length === 0 || !(r.stepMinor > 0)) return null
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <Hash className="w-4 h-4 text-zinc-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Круглые уровни</span>
        <span className="text-[10px] text-zinc-600" title="Сетка масштабируется от величины цены: крупный шаг 10^k (сотни для цены ~250 ₽, сотые для ~0.03 ₽), мелкий — его десятая часть">шаг {r.stepMinor} / {r.stepMajor}</span>
      </div>
      <div className="mt-2 space-y-0.5 text-[10px] text-zinc-400">
        {/* display sort — по ЖИВОЙ цене (meta.lastClose): сам расчёт и порядок в
            flow идут от последнего ПОДТВЕРЖДЁННОГО закрытия, но список рядом с
            ценой, которую видит пользователь, должен читаться мгновенно */}
        {[...r.levels]
          .sort((a, b) => Math.abs(a.p - lastClose) - Math.abs(b.p - lastClose))
          .slice(0, 7)
          .map((l, li) => (
          <div
            key={`${l.p}-${li}`}
            className="flex flex-wrap items-center gap-x-2 tabular-nums"
            title={`Круглый уровень ${l.p}: ${l.touches ?? '—'} бар(ов) окна 250 касались его (допуск 0.15×ATR14). ${l.major ? 'Крупная сетка (кратно ' + r.stepMajor + ')' : 'Мелкая сетка'}. ${l.p < lastClose ? 'Ниже цены — зона поддержки' : l.p > lastClose ? 'Выше цены — зона сопротивления' : 'Цена прямо на уровне'}`}
          >
            <span className={l.p > lastClose ? 'text-red-300' : l.p < lastClose ? 'text-teal-300' : 'text-zinc-200'}>{fp(l.p)}</span>
            <span className="text-zinc-600">{l.p > lastClose ? 'сопротивление' : l.p < lastClose ? 'поддержка' : 'цена на уровне'}</span>
            <span className="text-zinc-500">{l.touches !== null ? `· ${l.touches} кас.` : ''}{l.lastTouchAgo !== null ? ` · посл. ${l.lastTouchAgo} бар. назад` : ''}</span>
            {l.major && <Badge variant="outline" className="text-[9px] px-1 py-0 border-zinc-600 text-zinc-400">крупный</Badge>}
          </div>
        ))}
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        Уровни — в радиусе 3×ATR14 от цены; касания считаются по подтверждённым барам окна 250 (много касаний — цена стабильно уважает уровень).
      </div>
    </div>
  )
}

/** Партия M1: качество тренда по Кауфману (ER) — «прямолинейность» хода.
 *  Защитный дефолт: кэш-блобы до партии M не несут flow.er. */
function ErCard({ flow }: { flow: FlowContext }) {
  const e = flow.er
  if (!e || e.er === null) return null
  const band = e.er >= 0.45 ? 'тренд' : e.er >= 0.3 ? 'переход' : 'шум'
  const tone = e.er >= 0.45 ? 'text-teal-400' : e.er >= 0.3 ? 'text-zinc-300' : 'text-zinc-500'
  const bandClass = e.er >= 0.45 ? 'border-teal-600/50 text-teal-300' : e.er >= 0.3 ? 'border-zinc-600 text-zinc-300' : 'border-zinc-700 text-zinc-500'
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <Activity className="w-4 h-4 text-zinc-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Качество тренда</span>
        <Badge variant="outline" className={`text-[9px] px-1 py-0 ${bandClass}`}>{band}</Badge>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-zinc-400">
        <div className="tabular-nums" title="Kaufman Efficiency Ratio: чистый ход за окно ÷ сумма абсолютных дневных приращений. 1.0 — цена прошла окно почти без возвратов, 0 — пила без итогового хода">
          <span className="text-zinc-500">Эффективность:</span> <span className={tone}>ER(20) {e.er.toFixed(2)}</span>
        </div>
        <div className="tabular-nums" title="Знак чистого хода за окно: куда в итоге двигалась цена при своей эффективности">
          <span className="text-zinc-500">Направление:</span> {e.dir === 'up' ? <span className="text-teal-300">ход вверх ↑</span> : <span className="text-red-300">ход вниз ↓</span>}
        </div>
        <div className="col-span-2 tabular-nums text-zinc-500">окно {e.windowBars} подтверждённых дневных баров</div>
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        Отличается от ATR-перцентиля: ATR меряет УРОВЕНЬ волатильности, ER — шум пути. Тот же ATR может быть «прямым трендом» или пилой.
      </div>
    </div>
  )
}

/** Партия M3: паника продаж (Williams VixFix) — синтетический «VIX» на
 *  дневных барах. Защитный дефолт: блобы до партии M не несут flow.vix. */
function VixCard({ flow }: { flow: FlowContext }) {
  const v = flow.vix
  if (!v || v.wvf === null) return null
  const panic = v.pctRank !== null && v.pctRank >= 90
  const rankTone = panic ? 'text-amber-300' : v.pctRank !== null ? 'text-zinc-300' : 'text-zinc-500'
  const ps = v.postStats
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <Zap className="w-4 h-4 text-zinc-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Паника продаж</span>
        {panic && <Badge variant="outline" className="text-[9px] px-1 py-0 border-amber-500/50 text-amber-300 bg-amber-500/10">шип сейчас</Badge>}
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-zinc-400">
        <div className="tabular-nums" title="Williams VixFix: (максимум закрытий 22 баров − закрытие) ÷ максимум × 100 — глубина отскока вниз от недавних максимумов">
          <span className="text-zinc-500">VixFix:</span> <span className={panic ? 'text-amber-300' : 'text-zinc-300'}>{v.wvf.toFixed(1)}%</span>
        </div>
        <div className="tabular-nums" title="Перцентиль текущего VixFix среди его значений в окне 252 баров (только прошлое): ≥90 — паническое сбрасывание">
          <span className="text-zinc-500">Перцентиль:</span> <span className={rankTone}>{v.pctRank !== null ? `${Math.round(v.pctRank)}-й` : '—'}</span>
        </div>
        <div className="tabular-nums" title="Сколько шипов (перцентиль ≥ 90) было в том же окне 252 баров — паники идут кластерами у дна">
          <span className="text-zinc-500">Шипов в окне:</span> <span className="text-zinc-300">{v.spikes}</span>
        </div>
        <div className="tabular-nums">
          <span className="text-zinc-500">Окно:</span> <span className="text-zinc-400">{v.windowBars ?? '—'} бар.</span>
        </div>
        {ps && ps.n > 0 && (
          <div className="col-span-2 tabular-nums" title="Медианное изменение закрытия через 5/10 подтверждённых баров после прошлых шипов (только ЗАВЕРШЁННЫЕ горизонты). Историческая фактура, не обещание">
            <span className="text-zinc-500">После шипов (n={ps.n}):</span>{' '}
            <span className={ps.med5 != null && ps.med5 >= 0 ? 'text-teal-300' : 'text-red-300'}>через 5 бар. {ps.med5 != null ? `${ps.med5 >= 0 ? '+' : ''}${ps.med5.toFixed(1)}%` : '—'}</span>
            {' · '}
            <span className={ps.med10 != null && ps.med10 >= 0 ? 'text-teal-300' : 'text-red-300'}>через 10 {ps.med10 != null ? `${ps.med10 >= 0 ? '+' : ''}${ps.med10.toFixed(1)}%` : '—'}</span>
          </div>
        )}
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        Williams VixFix — синтетический «VIX» для акций: шип (≥90-го перцентиля) — паническое сбрасывание, потенциальная зона накопления. Статистика — историческая фактура, не обещание.
      </div>
    </div>
  )
}

/** Партия N2 (цикл саморазвития 2026-12-11): классические floor trader pivots
 *  от ЗАВЕРШЁННОЙ недели. Защитный дефолт: блобы до партии N не несут flow.pivots. */
function PivotsCard({ flow, fp, atr, lastClose }: { flow: FlowContext; fp: (v: number) => string; atr: number; lastClose: number }) {
  const p = flow.pivots
  if (!p) return null
  const rows = [
    { k: 'R2', v: p.r2, hint: 'Вторая цель сверху: PP + (H − L) закрытой недели' },
    { k: 'R1', v: p.r1, hint: 'Первая цель сверху: 2·PP − L закрытой недели' },
    { k: 'PP', v: p.pp, hint: 'Pivot Point = (H + L + C)/3 закрытой недели — центр притяжения недели; выше PP — тон покупателей, ниже — продавцов' },
    { k: 'S1', v: p.s1, hint: 'Первая цель снизу: 2·PP − H закрытой недели' },
    { k: 'S2', v: p.s2, hint: 'Вторая цель снизу: PP − (H − L) закрытой недели' },
  ]
  const above = lastClose > p.pp
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <Ruler className="w-4 h-4 text-zinc-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Недельные пивоты</span>
        <Badge variant="outline" className={`text-[9px] px-1 py-0 ${above ? 'border-teal-600/50 text-teal-300' : 'border-red-500/40 text-red-300'}`}>{above ? 'цена выше PP' : 'цена ниже PP'}</Badge>
      </div>
      <div className="mt-2 space-y-0.5 text-[10px] text-zinc-400">
        {rows.map((r) => {
          const d = atr > 0 ? (r.v - lastClose) / atr : null
          return (
            <div key={r.k} className="flex items-center justify-between tabular-nums" title={r.hint}>
              <span className="text-zinc-500 font-medium w-7">{r.k}</span>
              <span className={r.v > lastClose ? 'text-red-300' : r.v < lastClose ? 'text-teal-300' : 'text-zinc-200'}>{fp(r.v)}</span>
              <span className="text-zinc-600">{d !== null ? `${d >= 0 ? '+' : ''}${d.toFixed(1)} ATR` : ''}</span>
            </div>
          )
        })}
        <div className="pt-1 text-zinc-500">
          Неделя-источник: {fmtTime(p.weekStart)} · закрылась {p.barsAgo === 1 ? '1 бар' : `${p.barsAgo} бар(ов)`} назад
        </div>
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        Классика «floor trader»: PP = (H+L+C)/3 закрытой недели, R1/S1 = 2·PP∓H/L, R2/S2 = PP±(H−L). Считается только от ЗАВЕРШЁННОЙ недели — не перерисовывается до её конца.
      </div>
    </div>
  )
}

const CONFLUENCE_KIND_LABEL: Record<string, string> = { sr: 'S/R', poc: 'POC', round: 'круг', liq: 'ликв.', avwap: 'AVWAP', week: 'неделя', month: 'месяц', w52: '52н' }

/** Партия N1: конфлюенс уровней — кластеры, где в радиусе 0.5×ATR14 сходятся
 *  НЕСКОЛЬКО независимых источников уровней. Защитный дефолт: блобы до
 *  партии N не несут flow.confluence. */
function ConfluenceCard({ flow, fp, lastClose }: { flow: FlowContext; fp: (v: number) => string; lastClose: number }) {
  const c = flow.confluence
  if (!c || c.zones.length === 0) return null
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <Combine className="w-4 h-4 text-zinc-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Конфлюенс уровней</span>
        <span className="text-[10px] text-zinc-600" title="Допуск кластеризации: два источника считаются «на одном месте», если между ними меньше 0.5×ATR14">допуск {(c.tol / (lastClose || 1) * 100).toFixed(2)}%</span>
      </div>
      <div className="mt-2 space-y-1 text-[10px] text-zinc-400">
        {c.zones.slice(0, 5).map((z, zi) => (
          <div key={`${z.p}-${zi}`} className="flex flex-wrap items-center gap-x-2 tabular-nums" title={`Кластер ${z.score} независимых источников: ${z.kinds.map((k) => CONFLUENCE_KIND_LABEL[k]).join(', ')} в радиусе допуска ${z.p < lastClose ? 'ниже цены — зона поддержки' : z.p > lastClose ? 'выше цены — зона сопротивления' : 'цена в зоне'}`}>
            <span className={z.nearSide === 'above' ? 'text-red-300' : z.nearSide === 'below' ? 'text-teal-300' : 'text-zinc-200'}>{fp(z.p)}</span>
            <Badge variant="outline" className={`text-[9px] px-1 py-0 ${z.score >= 3 ? 'border-teal-600/50 text-teal-300 bg-teal-500/10' : 'border-zinc-600 text-zinc-400'}`}>×{z.score}</Badge>
            <span className="text-zinc-500">{z.kinds.map((k) => CONFLUENCE_KIND_LABEL[k]).join(' · ')}</span>
            <span className="text-zinc-600">{z.distAtr !== null ? `${z.distAtr.toFixed(1)} ATR ${z.nearSide === 'above' ? 'выше' : z.nearSide === 'below' ? 'ниже' : 'цена в зоне'}` : ''}</span>
          </div>
        ))}
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        Источники: движок S/R, naked POC, круглые уровни, пулы EQH/EQL, AVWAP-якоря, хай/лоу недели и месяца, экстремум года, фибо-ретрейсменты. Перекрытие независимых расчётов — не гарантия реакции; ×3+ — самые значимые зоны.
      </div>
    </div>
  )
}

/** Партия N3: дивидендные гэпы — статистика гэпов ВНИЗ у отсечек календаря.
 *  Защитный дефолт: блобы до партии N не несут flow.divGaps. */
function DivGapCard({ flow, fp }: { flow: FlowContext; fp: (v: number) => string }) {
  const d = flow.divGaps
  if (!d || d.cutoffs === 0) return null
  const srcLabel = d.source === 't-bank' ? 'Т-Банк' : d.source === 'iss' ? 'МОЕХ ISS' : d.source === 'seed' ? 'офлайн-снимок' : 'нет'
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <CalendarDays className="w-4 h-4 text-zinc-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Гэпы на дивидендах</span>
        <span className="text-[10px] text-zinc-600" title="Источник дат отсечек календаря">источник: {srcLabel}</span>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-zinc-400">
        <div className="tabular-nums" title="Сколько отсечек знает календарь (история + объявленные) — гэп-статистика считается по окну 250 баров">
          <span className="text-zinc-500">Отсечек в календаре:</span> <span className="text-zinc-200">{d.cutoffs}</span>
        </div>
        <div className="tabular-nums" title="Гэпов ВНИЗ на открытии в первые 10 календарных дней после отсечки за 250 баров (порог — адаптивный, как в общей статистике гэпов)">
          <span className="text-zinc-500">Гэпов у отсечек:</span> <span className={d.n > 0 ? 'text-amber-300' : 'text-zinc-300'}>{d.n}</span>
        </div>
        {d.n > 0 && (
          <div className="col-span-2 tabular-nums" title="Доля гэпов у отсечек, закрывшихся касанием закрытия предыдущего дня за 10 баров · медиана баров до закрытия · средний размер гэпа">
            <span className="text-zinc-500">Закрывалось:</span> <span className={d.fillRate !== null && d.fillRate >= 0.5 ? 'text-teal-400' : 'text-zinc-300'}>{d.fillRate !== null ? `${Math.round(d.fillRate * 100)}%` : '—'}</span>
            {d.medBarsToFill !== null && <><span className="text-zinc-500"> · медиана:</span> <span className="text-zinc-200">{d.medBarsToFill} бар.</span></>}
            {d.avgPct !== null && <><span className="text-zinc-500"> · ср. размер:</span> <span className="text-zinc-200">{d.avgPct.toFixed(2)}%</span></>}
          </div>
        )}
        {d.last && (
          <div className="col-span-2 tabular-nums" title={`Последний дивидендный гэп: открытие на ${d.last.pct.toFixed(2)}% против закрытия предыдущего дня`}>
            <span className="text-zinc-500">Последний:</span>{' '}
            <span className="text-red-400">вниз {d.last.pct.toFixed(2)}%</span>{' '}
            <span className="text-zinc-600">· {d.last.filled ? `закрыт${d.last.barsToFill === 0 ? ' в день открытия' : d.last.barsToFill != null ? ` за ${d.last.barsToFill} бар(ов)` : ''}` : 'не закрыт'}</span>
          </div>
        )}
        {d.nextCutoff && (
          <div className="col-span-2 tabular-nums" title="Ближайшая объявленная отсечка: последний день покупки с дивидендом; на следующий торговый день возможен гэп на размер выплаты">
            <span className="text-zinc-500">Ближайшая отсечка:</span>{' '}
            <span className="text-amber-300">{d.nextCutoff.date}</span>{' '}
            <span className="text-zinc-600">· через {d.nextCutoff.daysLeft} дн. · {fp(d.nextCutoff.value)} ₽{d.nextCutoff.yieldPct !== null ? ` (${d.nextCutoff.yieldPct.toFixed(1)}%)` : ''}</span>
          </div>
        )}
      </div>
      {d.n === 0 && <div className="mt-1.5 text-[10px] text-zinc-600">Гэпов у отсечек за окно 250 баров не было — порог высок или дивиденды малы.</div>}
      <div className="mt-1.5 text-[10px] text-zinc-600">
        Гэп на дивидендах — открытие ВНИЗ в первые 10 календарных дней после отсечки. Историческая фактура этой бумаги, не обещание; полные календарь и маркеры — во вкладке «Дивы».
      </div>
    </div>
  )
}

/** Партия O2 (tv-research 2026-12-11): авто-Фибо — уровни ретрейсмента
 *  последней подтверждённой свинг-ноги. Защитный дефолт: блобы до партии O
 *  не несут flow.fib. */
function FibCard({ flow, fp, lastClose }: { flow: FlowContext; fp: (v: number) => string; lastClose: number }) {
  const f = flow.fib
  if (!f) return null
  const up = f.dir === 'up'
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <Percent className="w-4 h-4 text-zinc-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Авто-Фибо</span>
        <Badge variant="outline" className={`text-[9px] px-1 py-0 ${up ? 'border-teal-600/50 text-teal-300' : 'border-red-500/40 text-red-300'}`}>{up ? 'нога вверх' : 'нога вниз'}</Badge>
      </div>
      <div className="mt-2 space-y-0.5 text-[10px] text-zinc-400">
        <div className="tabular-nums text-zinc-500">
          Нога: {fp(f.legLow)} → {fp(f.legHigh)} · пивот {f.barsAgo === 0 ? 'на последнем баре' : `${f.barsAgo} бар(ов) назад`}
        </div>
        {f.levels.map((l) => {
          const d = lastClose > 0 ? ((l.p - lastClose) / lastClose) * 100 : null
          return (
            <div
              key={l.ratio}
              className="flex items-center justify-between tabular-nums"
              title={`Фибо ${l.ratio} от ноги: цена уровня ${l.p}. Касаний за ${f.windowBars} бар(ов): ${l.touches ?? '—'} (допуск 0.15×ATR14)${l.lastTouchAgo !== null ? `, последнее ${l.lastTouchAgo} бар(ов) назад` : ''}. Зона 0.5–0.618 («золотая») — классическое место возобновления хода`}
            >
              <span className={`text-zinc-500 font-medium ${l.ratio >= 0.5 && l.ratio <= 0.618 ? 'text-amber-300/90' : ''}`}>{l.ratio.toFixed(3)}</span>
              <span className={l.p > lastClose ? 'text-red-300' : l.p < lastClose ? 'text-teal-300' : 'text-zinc-200'}>{fp(l.p)}</span>
              <span className="text-zinc-600">{d !== null ? `${d >= 0 ? '+' : ''}${d.toFixed(1)}%` : ''}{l.touches !== null ? ` · ${l.touches} кас.` : ''}</span>
            </div>
          )
        })}
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        Уровни — классический ретрейсмент последней ПОДТВЕРЖДЁННОЙ свинг-ноги (пивот-фрактал k=2, не перерисовывается); 0.382/0.5/0.618 участвуют как источник «фиб» в конфлюенсе уровней. Касания — историческая фактура.
      </div>
    </div>
  )
}

/** Партия P1 (цикл саморазвития 2026-12-12): самопроверка целостности серии —
 *  дубли времени, нарушения порядка, битые OHLC, нулевой объём, длинные
 *  разрывы календаря. Защитный дефолт: блобы до партии P не несут
 *  flow.integrity (отрисуется после миграции кэша). */
function IntegrityCard({ flow }: { flow: FlowContext }) {
  const d = flow.integrity
  if (!d) return null
  const structural = d.dupTimes + d.orderViol + d.badBars
  const ok = structural === 0
  const ageLabel =
    d.lastAgeDays === 0 ? 'сегодня' : d.lastAgeDays === 1 ? '1 день назад' : `${d.lastAgeDays} дн. назад`
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <ShieldCheck className={`w-4 h-4 ${ok ? 'text-teal-400' : 'text-amber-400'}`} />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Целостность данных</span>
        <Badge variant="outline" className={`text-[9px] px-1 py-0 ${ok ? 'border-teal-600/50 text-teal-300' : 'border-amber-500/50 text-amber-300'}`}>
          {ok ? 'OK' : `проблемы: ${structural}`}
        </Badge>
        {d.zeroVol > 0 && (
          <Badge variant="outline" className="text-[9px] px-1 py-0 border-zinc-600 text-zinc-400" title="Баров с нулевым объёмом: сами по себе не брак (бумага могла не торговаться), но снижают доверие к объёмным метрикам этих дней">объём 0: {d.zeroVol}</Badge>
        )}
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-zinc-400">
        <div className="tabular-nums" title="Сколько подтверждённых баров проверено (вся доступная дневная серия движка)">
          <span className="text-zinc-500">Проверено баров:</span> <span className="text-zinc-200">{d.n}</span>
        </div>
        <div className="tabular-nums" title="Календарных дней с последнего подтверждённого бара (0 = сегодня). Стареющий последний бар — признак того, что обновление данных остановилось">
          <span className="text-zinc-500">Последний бар:</span> <span className="text-zinc-200">{fmtTime(d.lastTime)} · {ageLabel}</span>
        </div>
        <div className="tabular-nums" title="Баров с тем же временем открытия, что у предыдущего — дубли записи провайдером">
          <span className="text-zinc-500">Дублей времени:</span> <span className={d.dupTimes > 0 ? 'text-amber-300' : 'text-zinc-200'}>{d.dupTimes}</span>
        </div>
        <div className="tabular-nums" title="Баров с временем МЕНЬШЕ предыдущего — серия не отсортирована, порядок нарушен">
          <span className="text-zinc-500">Нарушений порядка:</span> <span className={d.orderViol > 0 ? 'text-amber-300' : 'text-zinc-200'}>{d.orderViol}</span>
        </div>
        <div className="tabular-nums" title="Битые бары: high < low, нулевые/отрицательные или нечисловые OHLC — признак повреждённой записи">
          <span className="text-zinc-500">Битых OHLC:</span> <span className={d.badBars > 0 ? 'text-amber-300' : 'text-zinc-200'}>{d.badBars}</span>
        </div>
        <div className="tabular-nums" title={`Длинные разрывы календаря: между соседними дневными барами ≥ ${d.gapMinDays} будних дней. Новогодние каникулы тоже дают такой разрыв — это факт календаря, а не ошибка. Резкий рост разрывов = обрыв провайдера`}>
          <span className="text-zinc-500">Разрывов ≥ {d.gapMinDays} будн. дн.:</span> <span className={d.gaps.length > 0 ? 'text-zinc-300' : 'text-zinc-200'}>{d.gaps.length}</span>
        </div>
        {d.gaps.length > 0 && (
          <div className="col-span-2 tabular-nums" title="Крупнейшие разрывы серии (новейшие сначала): между датами не было ни одного торгового бара — обрыв провайдера или длинные праздники">
            <span className="text-zinc-500">Крупнейшие:</span>{' '}
            {d.gaps.slice(0, 3).map((g, gi) => (
              <span key={gi} className="text-zinc-400">
                {gi > 0 && ' · '}
                {fmtTime(g.from)} → {fmtTime(g.to)} ({g.weekDays} будн.)
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        Терминал торгует на этих барах: проверка показывает, есть ли в серии брак записей и где серия прерывалась. Счётчик будних дней не знает праздников — разрыв новогодних каникул обычен, сверяйтесь с календарём биржи.
      </div>
    </div>
  )
}

/** Партия X1 (tv-research 2026-12-15): пост-отчётный дрейф (PEAD) — реакция
 *  первого бара после даты отчёта и медианные дрейфы 5/10 баров после неё.
 *  Защитный дефолт: блобы до партии X не несут flow.pead; без календаря
 *  отчётов (Т-Банк недоступен) карточка честно не рисуется. */
function PeaCard({ flow }: { flow: FlowContext }) {
  const d = flow.pead
  if (!d || d.n === 0) return null
  const srcLabel = d.source === 't-bank' ? 'Т-Банк' : 'нет'
  const pct = (v: number | null) => (v === null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`)
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <CalendarDays className="w-4 h-4 text-zinc-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Дрейф после отчётов</span>
        <span className="text-[10px] text-zinc-600" title="Источник дат отчётов (Т-Банк GetAssetReports)">источник: {srcLabel}</span>
        <Badge variant="outline" className="text-[9px] px-1 py-0 border-zinc-600 text-zinc-400" title="Отчётов с баром реакции в окне 250 баров">
          отчётов: {d.n}
        </Badge>
      </div>
      <div className="mt-2 space-y-1 text-[10px] text-zinc-400">
        {d.last && (
          <div className="tabular-nums" title={`Последний отчёт ${d.last.date}: реакция = закрытие первого торгового бара после публикации против предыдущего закрытия. Дрейф ${d.last.drift5 !== null ? `за 5 баров ${pct(d.last.drift5)}` : 'за 5 баров ещё не завершён (честный прочерк)'}${d.last.drift10 !== null ? `, за 10 — ${pct(d.last.drift10)}` : ''}`}>
            <span className="text-zinc-500">Последний отчёт:</span>{' '}
            <span className="text-zinc-200">{d.last.date}</span>{' '}
            <span className={d.last.reaction > 0 ? 'text-teal-400' : 'text-red-300'}>
              реакция {pct(d.last.reaction)}
            </span>
            <span className="text-zinc-600"> · 5 бар.: {pct(d.last.drift5)} · 10 бар.: {pct(d.last.drift10)}</span>
          </div>
        )}
        <div className="grid grid-cols-2 gap-x-3 tabular-nums">
          <div title={`Медианный 5-барный ход закрытия после отчётов с ПОЛОЖИТЕЛЬНОЙ реакцией; ${d.n5Pos} завершённых горизонтов в корзине (медиана рисуется при ≥3)`}>
            <span className="text-zinc-500">После роста (5 бар.):</span>{' '}
            <span className={d.med5Pos !== null ? 'text-teal-400' : 'text-zinc-500'}>{pct(d.med5Pos)}</span>
            {d.med5Pos === null && <span className="text-zinc-600"> ({d.n5Pos})</span>}
          </div>
          <div title={`Медианный 5-барный ход закрытия после отчётов с ОТРИЦАТЕЛЬНОЙ реакцией; ${d.n5Neg} завершённых горизонтов`}>
            <span className="text-zinc-500">После падения (5 бар.):</span>{' '}
            <span className={d.med5Neg !== null ? 'text-red-300' : 'text-zinc-500'}>{pct(d.med5Neg)}</span>
            {d.med5Neg === null && <span className="text-zinc-600"> ({d.n5Neg})</span>}
          </div>
          <div title={`Медианный 10-барный ход после положительной реакции; ${d.n10Pos} завершённых горизонтов`}>
            <span className="text-zinc-500">После роста (10 бар.):</span>{' '}
            <span className={d.med10Pos !== null ? 'text-teal-400' : 'text-zinc-500'}>{pct(d.med10Pos)}</span>
            {d.med10Pos === null && <span className="text-zinc-600"> ({d.n10Pos})</span>}
          </div>
          <div title={`Медианный 10-барный ход после отрицательной реакции; ${d.n10Neg} завершённых горизонтов`}>
            <span className="text-zinc-500">После падения (10 бар.):</span>{' '}
            <span className={d.med10Neg !== null ? 'text-red-300' : 'text-zinc-500'}>{pct(d.med10Neg)}</span>
            {d.med10Neg === null && <span className="text-zinc-600"> ({d.n10Neg})</span>}
          </div>
        </div>
        {d.next && (
          <div className="tabular-nums" title="Ближайшая объявленная дата публикации отчёта (календарь Т-Банка): в этот день/на следующий ожидается реакция">
            <span className="text-zinc-500">Следующий отчёт:</span>{' '}
            <span className="text-amber-300">{d.next.date}</span>{' '}
            <span className="text-zinc-600">· через {d.next.daysLeft} дн.</span>
          </div>
        )}
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        PEAD (post-earnings announcement drift): после сильной реакции цена часто продолжает ход в ту же сторону несколько баров. Медианы считаются только по ЗАВЕРШЁННЫМ горизонтам этой бумаги — историческая фактура, не обещание.
      </div>
    </div>
  )
}

/** Партия X3 (tv-research 2026-12-15): разложение дневной доходности
 *  «ночь против дня» — где «живёт» ход бумаги: в межсессионных гэпах или
 *  внутри сессии. Защитный дефолт: блобы до партии X не несут flow.oni. */
function OniCard({ flow }: { flow: FlowContext }) {
  const d = flow.oni
  if (!d || d.n === 0) return null
  const pct = (v: number | null) => (v === null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`)
  const share = d.gapShare !== null ? Math.round(d.gapShare * 100) : null
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <Activity className="w-4 h-4 text-zinc-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Ночь против дня</span>
        <Badge variant="outline" className="text-[9px] px-1 py-0 border-zinc-600 text-zinc-400" title={`Баров в разложении: ${d.n} (окно ${d.windowBars} подтверждённых дневных баров)`}>
          {d.n} бар.
        </Badge>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-zinc-400">
        <div className="tabular-nums" title={`Медианный межсессионный гэп (закрытие → следующее открытие) за ${d.n} баров`}>
          <span className="text-zinc-500">Медиана гэпа:</span> <span className="text-zinc-200">{pct(d.medGap)}</span>
        </div>
        <div className="tabular-nums" title={`Медианный интрадей-ход (открытие → закрытие) за ${d.n} баров`}>
          <span className="text-zinc-500">Медиана дня:</span> <span className="text-zinc-200">{pct(d.medDay)}</span>
        </div>
        <div className="tabular-nums" title={`Доля ночных движений в сумме |гэп|+|интрадей| окна (0–100%): где «живёт» ход этой бумаги. Высокая доля — ход переносится через ночь, внутри сессии цена идёт тише`}>
          <span className="text-zinc-500">Ход в гэпах:</span>{' '}
          <span className={share !== null && share >= 50 ? 'text-amber-300' : 'text-zinc-200'}>{share !== null ? `${share}%` : '—'}</span>
        </div>
        <div className="tabular-nums" title="Сколько баров открывались гэпом вверх/вниз">
          <span className="text-zinc-500">Гэпов ↑/↓:</span> <span className="text-zinc-200">{d.gapUp}/{d.gapDown}</span>
        </div>
        <div className="col-span-2 tabular-nums" title="Последний бар: гэп на открытии и ход внутри сессии">
          <span className="text-zinc-500">Последний бар:</span>{' '}
          <span className="text-zinc-200">гэп {pct(d.lastGap)} · день {pct(d.lastDay)}</span>
        </div>
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        «Ночь» = межсессионный гэп между закрытием и следующим открытием: вечерняя сессия МосБиржи (19:00–23:50 МСК) входит в дневной бар, поэтому астрономической ночи здесь нет. Исследования (Lou/Polk/Skouras 2019) показывают устойчивые различия ночной и дневной доходностей — это контекст, не сигнал.
      </div>
    </div>
  )
}

/** Партия Y1 (tv-research 2026-12-16): парный спред с топ-коррелированным
 *  соседом — β, z-score спреда и half-life возврата к среднему (OU).
 *  Защитный дефолт: блобы до партии Y не несут flow.pairSpread; без пары
 *  с устойчивой связью (corr ниже порога) карточка честно не рисуется. */
function PairSpreadCard({ flow }: { flow: FlowContext }) {
  const d = flow.pairSpread
  if (!d) return null
  const num = (v: number, s = 2) => (Number.isFinite(v) ? v.toFixed(s) : '—')
  const pct = (v: number) => `${v > 0 ? '+' : ''}${v.toFixed(2)}%`
  const stretched = Math.abs(d.z) >= 2
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <Combine className="w-4 h-4 text-zinc-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Парный спред</span>
        <Badge
          variant="outline"
          className="text-[9px] px-1 py-0 border-zinc-600 text-zinc-400"
          title={`Партнёр — топ-коррелированный сосед вселенной по дневным доходностям общих торговых дней (та же математика, что у корреляций сканера). Отбор: corr ≥ ${num(d.corrGate)}; у пары corr ${num(d.corr)} на ${d.nBars} общих днях.`}
        >
          с {d.partnerTicker} · corr {num(d.corr)}
        </Badge>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-zinc-400">
        <div className="tabular-nums" title={`β спреда = cov(r_бумаги, r_партнёра) ÷ var(r_партнёра) — чувствительность бумаги к партнёру (та же формула, что у беты против IMOEX)`}>
          <span className="text-zinc-500">β к партнёру:</span> <span className="text-zinc-200">{num(d.beta)}</span>
        </div>
        <div className="tabular-nums" title={`Z-score текущего спреда против среднего окна ${d.windowBars} баров: |z| ≥ 2 — соотношение растянуто от своей нормы заметно сильнее обычного`}>
          <span className="text-zinc-500">Z спреда:</span>{' '}
          <span className={stretched ? 'text-amber-300' : 'text-zinc-200'}>{num(d.z)}</span>
        </div>
        <div className="tabular-nums" title={`Расхождение от среднего спреда, лог-приближение % цены бумаги: положительное — бумага «дороже» нормы относительно партнёра, отрицательное — «дешевле»`}>
          <span className="text-zinc-500">Расхождение:</span>{' '}
          <span className={stretched ? 'text-amber-300' : 'text-zinc-200'}>{pct(d.gapPct)}</span>
        </div>
        <div className="tabular-nums" title={d.halfLifeBars !== null ? `Half-life возврата спреда к среднему (Ornstein-Uhlenbeck, вся серия ${d.nBars} баров): θ < 0 — за ~${Math.round(d.halfLifeBars)} баров расхождение в среднем halves` : 'θ ≥ 0: возврата к среднему нет (случайный блуждатель или расходящийся спред) — честный прочерк'}>
          <span className="text-zinc-500">Half-life:</span>{' '}
          <span className={d.halfLifeBars !== null ? 'text-zinc-200' : 'text-zinc-500'}>
            {d.halfLifeBars !== null ? `${Math.round(d.halfLifeBars)} бар.` : '— (нет возврата)'}
          </span>
        </div>
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        Спред = ln(бумага) − β·ln(партнёр). Высокая корреляция НЕ гарантирует коинтеграцию (ADF-тест не строится) — это контекст расхождения пары, не арбитражный сигнал.
      </div>
    </div>
  )
}

/** Партия Y2 (tv-research 2026-12-16): Ulcer Index (Martin 1987) — downside
 *  риск через ГЛУБИНУ и ДЛИТЕЛЬНОСТЬ просадок окна 63 (~квартал) + Martin
 *  ratio. Защитный дефолт: блобы до партии Y не несут flow.ulcer. */
function UlcerCard({ flow }: { flow: FlowContext }) {
  const d = flow.ulcer
  if (!d || d.windowBars < 2) return null
  const pct = (v: number) => `${v > 0 ? '+' : ''}${v.toFixed(2)}%`
  const tone = d.ui > 5 ? 'text-amber-300' : d.ui <= 2 ? 'text-teal-300' : 'text-zinc-200'
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
      <div className="flex items-center gap-2">
        <ShieldCheck className="w-4 h-4 text-zinc-400" />
        <span className="text-[11px] uppercase tracking-wider text-zinc-400">Ulcer Index</span>
        <Badge variant="outline" className="text-[9px] px-1 py-0 border-zinc-600 text-zinc-400" title={`Глубина окна: ${d.windowBars} подтверждённых дневных баров (полное окно — 63 ≈ квартал)`}>
          {d.windowBars} бар.
        </Badge>
      </div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[10px] text-zinc-400">
        <div className="tabular-nums" title={`UI = √(средний квадрат дневных просадок от максимума закрытий окна), % — «ожидаемая просадка»: ≤2% спокойно, >5% — цена глубоко и подолгу живёт под максимумом`}>
          <span className="text-zinc-500">UI:</span> <span className={tone}>{d.ui.toFixed(2)}%</span>
        </div>
        <div className="tabular-nums" title={`Худший день окна: максимальная просадка закрытия от текущего максимума, %`}>
          <span className="text-zinc-500">Худший день:</span> <span className="text-red-300">{pct(d.maxDD)}</span>
        </div>
        <div className="tabular-nums" title={`Суммарный ход окна, % — числитель Martin ratio`}>
          <span className="text-zinc-500">Ход окна:</span>{' '}
          <span className={d.totalReturn >= 0 ? 'text-teal-300' : 'text-red-300'}>{pct(d.totalReturn)}</span>
        </div>
        <div className="tabular-nums" title={d.martin !== null ? `Martin ratio = ход окна ÷ UI — доходность на единицу просадочного риска (безрисковая ставка = 0); выше — ход давался без глубоких просадок` : 'UI ≈ 0: цена всё окно делала новые максимумы — деление нечестно, прочерк'}>
          <span className="text-zinc-500">Martin ratio:</span>{' '}
          <span className={d.martin !== null ? 'text-zinc-200' : 'text-zinc-500'}>{d.martin !== null ? d.martin.toFixed(2) : '—'}</span>
        </div>
      </div>
      <div className="mt-1.5 text-[10px] text-zinc-600">
        UI взвешивает КАЖДЫЙ день под максимумом окна (глубина × длительность), в отличие от ATR (размах одного бара) и VixFix (паника от 22-барного максимума). Контекст риска позиции, не сигнал входа.
      </div>
    </div>
  )
}

function LevelsSkeleton() {
  return (
    <div className="space-y-3 pt-1">
      <Skeleton className="h-14 w-full rounded-lg" />
      <Skeleton className="h-3.5 w-28" />
      {[0, 1, 2].map((i) => (
        <div key={i} className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 space-y-2">
          <div className="flex items-center justify-between">
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-4 w-12" />
          </div>
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-3/4" />
        </div>
      ))}
    </div>
  )
}

const LEVELS_HELP: { term: string; text: string }[] = [
  { term: 'Уровень (S/R)', text: 'Кластер разворотов, вытянутый из объёмного профиля: цены, где рынок реально покупал/продавал. Поддержка — снизу от цены, сопротивление — сверху.' },
  { term: 'Счёт 0–100', text: 'Сила уровня: 50% — подтверждение профилем (evidence), 20% — поглощение объёмом, 15% — объём пивота, 15% — отбив тенью. Чем выше, тем надёжнее реакция.' },
  { term: 'Тир', text: 'Elite (80+) — первоклассный уровень; Strong (65+) — торговый; Solid (50+) — рабочий; Weak — только как ориентир, в сделку не брать.' },
  { term: 'round', text: 'Круглое число — психологический уровень, где скапливаются заявки.' },
  { term: 'swept', text: 'Уровень был проколот закрытием («охлаждён»): либо сломан, либо готов снапбэк — ловите возврат за уровень.' },
  { term: 'strong', text: 'Статистика касаний: от bounce-минимума отбив — цена стабильно уважала уровень.' },
  { term: 'near', text: 'До уровня меньше 1 ATR от последней цены — самое актуальное решение прямо сейчас.' },
  { term: 'fade', text: 'Долго без касаний — уровень тихий, приглушён в списке.' },
  { term: 'Zone', text: 'Границы спроса/предложения (низ—верх): пробои, касания и VFL считаются по краям зоны, а не по одной линии.' },
  { term: 'Пробитые уровни', text: 'Снятые уровни: цена закрылась за краем зоны с буфером ATR — активной поддержки/сопротивления больше нет. Показываются пунктиром с «×» на баре пробоя: видно, куда делись прежние уровни.' },
  { term: 'POC', text: 'Самая торгуемая цена профиля — «магнит»: цена часто возвращается к ней (событие POC_RETURN).' },
  { term: 'Анатомия профиля', text: 'Форма профиля объёма: D — нормальный колокол (баланс); B — перегруз у низа, сильная краткосрочная волатильность; P — перегруз у верха, momentum; Двойная зона — два пика с долиной между ними, консолидация. Сила импульса берётся из формы, направление — из движения цены за окно профиля.' },
  { term: 'VAH/VAL', text: 'Границы Value Area — ценовой полосы, внутри которой прошёл ~70% объёма (пунктирные линии на графике). Выход за границу и возврат внутрь — типичный сценарий «принятия цены обратно в стоимость».' },
  { term: 'Контекст дня', text: 'Для внутридневных графиков: тренд, POC и уровни старшего таймфрейма (1D). Входы по направлению дневного тренда надёжнее.' },
  { term: 'Структура и поток', text: 'Свинги, BOS (пробой по тренду — продолжение) и CHoCH (первый пробой против — смена характера), позиция цены в диапазоне (премиум/дисконт), VSA-тип последнего бара и MTF-чипы 10m/1h/1D.' },
  { term: 'Ликвидность и магниты', text: 'EQH/EQL — свинги на почти одной цене, за которыми стоят стопы (вероятен прокол); незакрытые POC — цены, где прошлые дни торговали больше всего и куда цена ещё не вернулась (магниты аукциона) со статистикой возвратов.' },
  { term: 'Якоря и периоды', text: 'Недельные/месячные открытия и экстремумы от завершённых периодов + Anchored VWAP (объёмно-взвешенная средняя от значимого события) с ±1σ бандами. Якорь выбирается правилом, без взгляда в будущее.' },
  { term: '52-недельный якорь', text: 'Близость цены к экстремумам года: N = цена ÷ максимум × 100. George & Hwang (2004): у годового максимума держится «справедливая цена», и рядом с ним (N > 90%) импульс статистически продолжается — эффект остаётся после контроля за обычным momentum. Окно ~250 подтверждённых баров.' },
  { term: 'Круглые уровни', text: 'Психологические круглые цены («bank levels»): сетка масштабируется от величины бумаги (сотни/десятки/сотые…), уровни — в радиусе 3×ATR14. Счёт касаний — сколько баров окна 250 реально торговали на уровне (±0.15 ATR): много касаний — цена стабильно уважает уровень.' },
  { term: 'Качество тренда', text: 'Kaufman Efficiency Ratio: чистый ход за 20 дневных баров ÷ сумма абсолютных приращений (0..1). Отличается от ATR-перцентиля: ATR меряет уровень волатильности, ER — «прямолинейность» пути. >0.45 — явный тренд, <0.30 — шум доминирует.' },
  { term: 'Паника продаж', text: 'Williams VixFix — синтетический «VIX» для акций без индекса волатильности: глубина отскока закрытия вниз от 22-барного максимума. Перцентиль ≥ 90 в окне 252 — паническое сбрасывание, потенциальная зона накопления; медианные изменения после прошлых шипов — историческая фактура, не обещание.' },
  { term: 'Недельные пивоты', text: 'Классика «floor trader» от ЗАВЕРШЁННОЙ недели: PP = (H+L+C)/3 — центр притяжения, R1/R2 — цели сверху, S1/S2 — цели снизу. Цена выше PP — тон покупателей, ниже — продавцов. Не перерисовывается до конца недели.' },
  { term: 'Конфлюенс уровней', text: 'Кластер цен, где в радиусе 0.5×ATR14 сходятся НЕСКОЛЬКО независимых источников: движок S/R, naked POC, круглые уровни, пулы EQH/EQL, AVWAP, уровни недели/месяца, экстремум года, фибо-ретрейсменты. Счёт ×N = число РАЗНЫХ источников; ×3+ — самые значимые зоны. Перекрытие расчётов, не гарантия.' },
  { term: 'Гэпы на дивидендах', text: 'Гэп ВНИЗ на открытии в первые 10 календарных дней после дивидендной отсечки (последний день покупки): пер-символьная статистика закрытий — доля закрывшихся, медиана баров до закрытия, средний размер. Полный календарь — во вкладке «Дивы».' },
  { term: 'Авто-Фибо', text: 'Уровни ретрейсмента 0.382/0.5/0.618/0.786 последней ПОДТВЕРЖДЁННОЙ свинг-ноги (два противоположных пивота-фрактала — пивот виден только после двух баров после него, не перерисовывается). Зона 0.5–0.618 — «золотая», классическое место возобновления хода; счёт касаний — как у круглых уровней.' },
  { term: 'Дрейф после отчётов', text: 'PEAD (post-earnings announcement drift): реакция первого торгового бара после даты публикации отчёта и медианные ходы закрытия за 5/10 баров после неё — отдельно после реакций вверх и вниз. Медианы считаются только по ЗАВЕРШЁННЫМ горизонтам этой бумаги (≥3 наблюдений, иначе прочерк) — историческая фактура, не обещание; даты отчётов — календарь Т-Банка.' },
  { term: 'Ночь против дня', text: 'Разложение дневной доходности: межсессионный гэп (закрытие → следующее открытие) и интрадей-ход (открытие → закрытие). «Ход в гэпах» — доля ночных движений в сумме |движений| окна: высокая — ход переносится через ночь, внутри сессии цена идёт тише. Оговорка: вечерняя сессия МосБиржи входит в дневной бар, поэтому «ночь» — межсессионный гэп, а не астрономические ночные часы.' },
  { term: 'Парный спред', text: 'Партнёр — самая коррелированная бумага вселенной по дневным доходностям общих торговых дней (отбор без провайдерских вызовов — по SQLite-кэшу). Спред = ln(бумага) − β·ln(партнёр); z показывает, насколько текущее соотношение растянуто от своей нормы (|z| ≥ 2 — заметное расхождение). Half-life (Ornstein-Uhlenbeck) — средняя скорость возврата спреда; θ ≥ 0 (блуждание или расхождение) — возврата нет, честный прочерк. ВАЖНО: высокая корреляция не гарантирует коинтеграцию — контекст, не арбитражный сигнал.' },
  { term: 'Ulcer Index', text: 'Downside-риск через глубину и длительность просадок (Martin 1987): каждый день окна 63 взвешивается своей просадкой от максимума закрытий; UI = √(средний квадрат просадок) — «ожидаемая просадка» в %. Отличие от ATR: ATR — размах одного бара, UI — насколько глубоко и долго цена живёт под максимумом. Martin ratio = ход окна ÷ UI — доходность на единицу просадочного риска (UI ≈ 0 — прочерк).' },
  { term: 'Целостность данных', text: 'Самопроверка дневной серии, на которой считаются уровни: дубли времени, нарушения порядка, битые OHLC — однозначный брак записей; счётчик будних дней между барами показывает длинные разрывы календаря (обрыв провайдера или праздники — новогодние каникулы тоже дают большой разрыв). Всё зелёное — данным можно доверять.' },
]

function LevelHelp({ types }: { types: string[] }) {
  const [open, setOpen] = useState(false)
  const terms = types.length > 0
    ? LEVELS_HELP.filter((h) => types.includes(h.term))
    : LEVELS_HELP
  return (
    <>
      <button
        onClick={() => setOpen(!open)}
        className="w-full text-left text-[10px] text-zinc-500 hover:text-zinc-300 transition-colors border border-dashed border-zinc-800 rounded-md px-2 py-1.5"
        aria-expanded={open}
      >
        {open ? 'Скрыть справку по уровням' : 'Что означают уровни и бейджи?'}
      </button>
      {open && (
        <div className="rounded-md border border-zinc-800 bg-zinc-900/60 px-2.5 py-2 space-y-1">
          {terms.map((h) => (
            <div key={h.term} className="text-[10px] leading-snug">
              <span className="text-zinc-300 font-medium">{h.term}</span>
              <span className="text-zinc-500"> — {h.text}</span>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

interface Props {
  result: AnalysisResult | null
  loading: boolean
}

export function LevelsTab({ result, loading }: Props) {
  const [showAllHelp, setShowAllHelp] = useState(false)
  if (!result) {
    if (loading) {
      return (
        <ScrollArea className="h-full min-h-0">
          <LevelsSkeleton />
        </ScrollArea>
      )
    }
    return <div className="text-[12px] text-zinc-500 py-8 text-center">Нет данных</div>
  }
  const sup = result.levels.filter((l) => l.supp).sort((a, b) => b.p - a.p)
  const res = result.levels.filter((l) => !l.supp).sort((a, b) => b.p - a.p)
  const ghosts = (result.brokenLevels ?? []).slice(0, 8)
  const atr = result.stats.lastAtr
  const cur = result.meta.currency
  const lastClose = result.meta.lastClose
  // per-symbol price step formatter (consilium 2-b #3): HYDR/SGZH/IRAO use a
  // 0.0001 step — two distinct levels 0.003 apart rendered identically at the
  // default 2 decimals, and diverged from the chart/scanner formatting
  const fp = (v: number) => fmtPrice(v, result.meta.priceStep)
  // relevant help entries: badges/tiers actually present in this analysis
  const helpTerms = [
    'Уровень (S/R)',
    'Счёт 0–100',
    ...new Set(result.levels.flatMap((l) => [l.tier, ...(l.rnd ? ['round'] : []), ...(l.sweptB > 0 ? ['swept'] : []), ...(l.strong && !l.sweptB ? ['strong'] : []), ...(l.near ? ['near'] : []), ...(l.faded ? ['fade'] : [])].filter((t) => ['Elite', 'Strong', 'Solid', 'Weak', 'round', 'swept', 'strong', 'near', 'fade'].includes(t)))),
    'Zone',
    ...(ghosts.length > 0 ? ['Пробитые уровни'] : []),
    ...(result.profile ? ['POC'] : []),
    ...(result.profile?.anatomy ? ['Анатомия профиля', 'VAH/VAL'] : []),
    ...(result.htf ? ['Контекст дня'] : []),
    ...(result.flow ? ['Структура и поток', 'Ликвидность и магниты', 'Якоря и периоды', '52-недельный якорь', 'Круглые уровни', 'Качество тренда', 'Паника продаж', 'Недельные пивоты', 'Конфлюенс уровней', 'Гэпы на дивидендах', 'Авто-Фибо', 'Целостность данных', ...(result.flow.pead ? ['Дрейф после отчётов'] : []), ...(result.flow.oni && result.flow.oni.n > 0 ? ['Ночь против дня'] : []), ...(result.flow.pairSpread ? ['Парный спред'] : []), ...(result.flow.ulcer && result.flow.ulcer.windowBars >= 63 ? ['Ulcer Index'] : [])] : []),
  ]
  return (
    <ScrollArea className="h-full min-h-0">
      <div className="space-y-3 pb-3">
        {showAllHelp ? <LevelHelp types={[]} /> : <LevelHelp types={helpTerms} />}
        <button
          onClick={() => setShowAllHelp(!showAllHelp)}
          className="w-full text-left text-[9px] text-zinc-600 hover:text-zinc-400 transition-colors"
          aria-expanded={showAllHelp}
        >
          {showAllHelp ? 'Показать только актуальное' : 'Показать всю справку'}
        </button>
        {result.profile && (
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3">
            <div className="flex items-center gap-2">
              <Target className="w-4 h-4 text-zinc-400" />
              <span className="text-sm font-semibold tabular-nums text-zinc-100">{fp(result.profile.pocPrice)}</span>
              <Badge variant="outline" className="text-[9px] px-1.5 py-0 border-zinc-600 text-zinc-300">POC</Badge>
            </div>
            <div className="mt-1 text-[10px] text-zinc-400">
              Buyer share at POC: <span className="text-teal-400">{Number.isFinite(result.profile.pocBuyShare) ? `${Math.round(result.profile.pocBuyShare * 100)}%` : '—'}</span> · rows {result.profile.rows} · {result.meta.paramsHash}
            </div>
            {/* реальный attribution: честная метка источника buy/sell разбиения
                объёмного профиля. attrReal=true — все бары окна с биржевым
                volumeBuy/volumeSell (Т-Банк); частичное покрытие — смешанный
                режим с долей; поле отсутствует (старый кеш) — оценка profAttr. */}
            {result.profile.attrReal === true ? (
              <div className="mt-1 text-[10px]" title="Buy/sell разбиение объёмного профиля — биржевые volumeBuy/volumeSell (Т-Банк GetCandles), а не геометрическая оценка свечи">
                Attribution: <span className="text-teal-400">реальное (Т-Банк)</span>
                {result.profile.attrBars != null && result.profile.attrWindow != null && (
                  <span className="text-zinc-600"> · {result.profile.attrBars}/{result.profile.attrWindow} баров</span>
                )}
              </div>
            ) : result.profile.attrReal === false && result.profile.attrBars != null && result.profile.attrWindow != null && result.profile.attrBars > 0 ? (
              <div className="mt-1 text-[10px]" title="Часть баров окна даёт биржевое разбиение Т-Банка, остальные (Финам/история) — оценка Close Location">
                Attribution: <span className="text-amber-300">смешанное · {result.profile.attrBars}/{result.profile.attrWindow} реальных</span>
              </div>
            ) : (
              <div className="mt-1 text-[10px]" title="Разбиение buy/sell оценивается геометрией свечи (настройка Attribution в Setup) — биржевого volumeBuy/volumeSell у баров нет">
                Attribution: <span className="text-zinc-500">оценка</span>
              </div>
            )}
          </div>
        )}
        {result.profile?.anatomy && (
          <AnatomyCard anat={result.profile.anatomy} pocPrice={result.profile.pocPrice} fp={fp} />
        )}
        {result.htf && <HtfCard htf={result.htf} fp={fp} />}
        {result.flow && <StructureCard flow={result.flow} fp={fp} />}
        {result.flow && <RangeGapCard flow={result.flow} />}
        {result.flow && <W52Card flow={result.flow} fp={fp} cur={cur} />}
        {result.flow && <RoundCard flow={result.flow} fp={fp} lastClose={lastClose} />}
        {result.flow && <ErCard flow={result.flow} />}
        {result.flow && <VixCard flow={result.flow} />}
        {result.flow && <PivotsCard flow={result.flow} fp={fp} atr={atr} lastClose={lastClose} />}
        {result.flow && <ConfluenceCard flow={result.flow} fp={fp} lastClose={lastClose} />}
        {result.flow && <DivGapCard flow={result.flow} fp={fp} />}
        {result.flow && <FibCard flow={result.flow} fp={fp} lastClose={lastClose} />}
        {result.flow && <IntegrityCard flow={result.flow} />}
        {result.flow && <PeaCard flow={result.flow} />}
        {result.flow && <OniCard flow={result.flow} />}
        {result.flow && <PairSpreadCard flow={result.flow} />}
        {result.flow && <UlcerCard flow={result.flow} />}
        {result.flow && <LiquidityCard flow={result.flow} fp={fp} />}
        {result.flow && <AnchorsCard flow={result.flow} fp={fp} />}
        {(result.stats.magnetUp !== null || result.stats.magnetDn !== null) && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-2.5 flex items-center gap-2">
            <Magnet className="w-4 h-4 text-amber-400" />
            <div className="text-[11px] text-amber-200/90">
              {result.stats.magnetUp !== null && <div>Цель сверху: <span className="tabular-nums">{fp(result.stats.magnetUp)}</span> {cur}</div>}
              {result.stats.magnetDn !== null && <div>Цель снизу: <span className="tabular-nums">{fp(result.stats.magnetDn)}</span> {cur}</div>}
            </div>
          </div>
        )}
        <div>
          <div className="text-[10px] uppercase tracking-wider text-zinc-500 mb-1.5">Resistance ({res.length})</div>
          <div className="space-y-2">
            {res.map((lv) => <LevelCard key={lv.uid} lv={lv} currency={cur} atr={atr} lastClose={lastClose} fp={fp} />)}
            {res.length === 0 && <div className="text-[11px] text-zinc-600 py-2">нет активных уровней</div>}
          </div>
        </div>
        <div>
          <div className="text-[10px] uppercase tracking-wider text-zinc-500 mb-1.5">Support ({sup.length})</div>
          <div className="space-y-2">
            {sup.map((lv) => <LevelCard key={lv.uid} lv={lv} currency={cur} atr={atr} lastClose={lastClose} fp={fp} />)}
            {sup.length === 0 && <div className="text-[11px] text-zinc-600 py-2">нет активных уровней</div>}
          </div>
        </div>
        {ghosts.length > 0 && (
          <div>
            <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-zinc-500 mb-1.5">
              <History className="w-3.5 h-3.5" />
              Недавно пробитые ({ghosts.length})
            </div>
            <div className="space-y-2">
              {ghosts.map((g, gi) => (
                <GhostCard key={`${g.brokenBar}-${g.supp ? 's' : 'r'}-${g.p}-${gi}`} g={g} currency={cur} atr={atr} lastClose={lastClose} fp={fp} />
              ))}
            </div>
            <div className="text-[10px] text-zinc-600 mt-1.5">
              Уровень снимается, когда цена подтверждённо закрывается за краем его зоны (буфер ATR) — это штатная логика движка. На графике прежние уровни показаны пунктиром, «×» — бар пробоя.
            </div>
          </div>
        )}
        <div className="text-[10px] text-zinc-600 pt-1">
          Счёт 0–100 = 50% profile evidence + 20% absorption + 15% pivot volume + 15% wick rejection.
          Событий за прогон: sweeps {result.stats.sweepsTotal} · snapback wins {result.stats.snapbackWins} · vfl {result.stats.vflAbs} · purges {result.stats.purges} · revives {result.stats.revives}
        </div>
        <div className="text-[10px] text-zinc-600">
          Последний ATR(14): {fp(atr)} ({fmtPct((atr / result.meta.lastClose) * 100, false)} от цены) · vScScale {result.stats.vScScale.toFixed(2)}
        </div>
      </div>
    </ScrollArea>
  )
}
