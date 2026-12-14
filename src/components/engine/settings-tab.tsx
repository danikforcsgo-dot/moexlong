'use client'

import { Button } from '@/components/ui/button'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  AttrRow,
  BoolRow,
  NumRow,
  SectionTitle,
} from '@/components/engine/param-row'
import { EngineParams, UiPrefs } from '@/lib/types'
import { RotateCcw, Save } from 'lucide-react'
import { useState } from 'react'
import { ProvidersStatus } from '@/components/engine/providers-status'
import { FinamUsageCard } from '@/components/engine/finam-usage'
import { FundamentalsCard } from '@/components/engine/fundamentals-card'

interface Props {
  params: EngineParams
  ui: UiPrefs
  onParams: (p: EngineParams) => void
  onUi: (u: UiPrefs) => void
  onSave: (opts?: { silent?: boolean }) => Promise<void>
  onReset: () => void
  saving: boolean
  dirty: boolean
  /** текущий тикер для фундаментал-блока (не влияет на настройки) */
  ticker?: string
  /** алиас из параллельной проводки; FundamentalsCard принимает оба имени */
  symbolId?: string
}

export function SettingsTab({ params, ui, onParams, onUi, onSave, onReset, saving, dirty, ticker, symbolId }: Props) {
  const set = <K extends keyof EngineParams>(k: K, v: EngineParams[K]) => onParams({ ...params, [k]: v })
  const setU = <K extends keyof UiPrefs>(k: K, v: UiPrefs[K]) => onUi({ ...ui, [k]: v })
  const [open, setOpen] = useState(true)

  return (
    <div className="flex flex-col h-full min-h-0">
      <ScrollArea className="flex-1 min-h-0 pr-2">
        <div className="pb-2">
          <ProvidersStatus />
          <FinamUsageCard />
          {(ticker || symbolId) && (
            <div className="mt-3">
              <FundamentalsCard ticker={ticker} symbolId={symbolId} />
            </div>
          )}

          <SectionTitle>Chart Display</SectionTitle>
          <BoolRow label="Volume Profile" value={ui.showProfile} onChange={(v) => setU('showProfile', v)} />
          <BoolRow label="POC" value={ui.showPoc} onChange={(v) => setU('showPoc', v)} disabled={!ui.showProfile} />
          <BoolRow label="S/R Levels" value={ui.showLevels} onChange={(v) => setU('showLevels', v)} />
          <BoolRow label="Level Zones" value={ui.showZones} onChange={(v) => setU('showZones', v)} disabled={!ui.showLevels} />
          <BoolRow label="Pivot Dots" value={ui.showDots} onChange={(v) => setU('showDots', v)} />
          <BoolRow label="Event Markers" value={ui.showMarkers} onChange={(v) => setU('showMarkers', v)} />
          <BoolRow label="Volume Panel" value={ui.showVolume} onChange={(v) => setU('showVolume', v)} />

          <SectionTitle>Large Rolling Profile</SectionTitle>
          <NumRow label="Lookback (bars)" value={params.profLb} min={100} max={1500} step={10} onChange={(v) => set('profLb', v)} hint="Rolling profile lookback in bars" />
          <NumRow label="Rows" value={params.pRs} min={24} max={100} onChange={(v) => set('pRs', v)} hint="Price rows of the rolling profile" />
          <NumRow label="Width (bars)" value={params.profW} min={15} max={110} onChange={(v) => set('profW', v)} hint="Max horizontal width of the profile in chart bars" />
          <NumRow label="Offset (bars)" value={params.profOff} min={2} max={50} onChange={(v) => set('profOff', v)} hint="Gap between the current bar and profile left edge" />
          <NumRow label="Range Trim %" value={params.profTrim} min={0} max={10} step={0.5} onChange={(v) => set('profTrim', v)} hint="Trims profile price domain by percentile cut of extreme bars" />
          <AttrRow label="Attribution" value={params.profAttr} onChange={(v) => set('profAttr', v)} hint="How a bar's volume is split into buy/sell" />

          <SectionTitle>Profile-Guided Pivot Engine</SectionTitle>
          <NumRow label="Swing Length" value={params.swL} min={2} max={25} onChange={(v) => set('swL', v)} hint="Pivot confirmation bars on each side" />
          <NumRow label="Avg Vol Len" value={params.avgVolLen} min={10} max={500} onChange={(v) => set('avgVolLen', v)} hint="SMA length for the volume baseline" />
          <NumRow label="Search ATR" value={params.srchAtr} min={0.2} max={3} step={0.05} onChange={(v) => set('srchAtr', v)} hint="Max ATR distance around a raw pivot to search a stronger node" />
          <NumRow label="Min Node" value={params.nodeMin} min={0} max={1} step={0.01} onChange={(v) => set('nodeMin', v)} hint="Min candidate-node volume relative to profile POC" />
          <NumRow label="Min Evidence" value={params.evidMin} min={0} max={1} step={0.01} onChange={(v) => set('evidMin', v)} hint="Min combined profile evidence for a level" />
          <NumRow label="Profile Pull" value={params.pullMax} min={0} max={1} step={0.05} onChange={(v) => set('pullMax', v)} hint="Max fraction of pull from raw pivot toward the node" />
          <NumRow label="Min Score" value={params.scoreMin} min={0} max={100} onChange={(v) => set('scoreMin', v)} hint="Minimum final 0-100 score" />
          <NumRow label="Max Levels" value={params.maxLvl} min={2} max={40} onChange={(v) => set('maxLvl', v)} hint="Max active levels; weakest removed first" />
          <NumRow label="Merge ATR" value={params.mergeAtr} min={0} max={1} step={0.02} onChange={(v) => set('mergeAtr', v)} hint="Same-side levels within this ATR distance are duplicates" />
          <NumRow label="Break ATR" value={params.breakAtr} min={0} max={0.5} step={0.01} onChange={(v) => set('breakAtr', v)} hint="ATR buffer beyond level for confirmed-close invalidation" />

          <SectionTitle>Pine Parity (v6.3.3)</SectionTitle>
          <BoolRow label="S/D Zones (zone edges)" value={params.zonesOn} onChange={(v) => set('zonesOn', v)} hint="Pine zonesOn: breaks/touches/VFL/duplicates use zone boundaries instead of the level price" />
          <BoolRow label="Soft Merge Weak Pivots" value={params.softMerge} onChange={(v) => set('softMerge', v)} hint="Pine softMerge (off by default): weak re-confirmation adds flow volume to the level" />
          <BoolRow label="Zone Overlap Duplicates" value={params.biOverlap} onChange={(v) => set('biOverlap', v)} disabled={!params.zonesOn} hint="Pine biOverlap: zones overlapping by 50%+ count as duplicates" />
          <BoolRow label="Cross-Side Guard" value={params.crossGuard} onChange={(v) => set('crossGuard', v)} hint="Pine crossGuard: no new level inside an opposite-side zone" />
          <BoolRow label="Adaptive Volume Scoring" value={params.adapVSc} onChange={(v) => set('adapVSc', v)} hint="Pine adapVSc (off by default): adaptive pivot volume scale (vSc)" />

          <SectionTitle>Touch Statistics</SectionTitle>
          <BoolRow label="Count Tests & Bounces" value={params.tSO} onChange={(v) => set('tSO', v)} />
          <NumRow label="Bounces for Strong Line" value={params.touchBounceMin} min={2} max={10} onChange={(v) => set('touchBounceMin', v)} disabled={!params.tSO} />
          <BoolRow label="Separate Touches" value={params.touchSepOn} onChange={(v) => set('touchSepOn', v)} />
          <NumRow label="Gap Bars" value={params.touchSepBars} min={1} max={20} onChange={(v) => set('touchSepBars', v)} disabled={!params.touchSepOn} />
          <NumRow label="Retest Spacing" value={params.retestSp} min={0} max={200} onChange={(v) => set('retestSp', v)} hint="0 = off" />
          <NumRow label="Touch Zone (ATR)" value={params.touchTolAtr} min={0.05} max={0.5} step={0.05} onChange={(v) => set('touchTolAtr', v)} />
          <BoolRow label="Round-number Tag" value={params.rndOn} onChange={(v) => set('rndOn', v)} />
          <NumRow label="Fade After (bars)" value={params.fadeB} min={0} max={1000} onChange={(v) => set('fadeB', v)} hint="0 = off" />
          <BoolRow label="Auto-Clean Untouched" value={params.staleOn} onChange={(v) => set('staleOn', v)} />
          <NumRow label="Stale Age" value={params.staleBars} min={50} max={3000} onChange={(v) => set('staleBars', v)} disabled={!params.staleOn} />
          <NumRow label="Hide Dots After" value={params.dotHideAfter} min={0} max={5000} onChange={(v) => set('dotHideAfter', v)} hint="0 = keep forever" />

          <SectionTitle>Sweep Snapback</SectionTitle>
          <BoolRow label="Sweep Snapback Stats" value={params.swpOn} onChange={(v) => set('swpOn', v)} />
          <NumRow label="Sweep Break (ATR)" value={params.swpAtr} min={0.02} max={1} step={0.02} onChange={(v) => set('swpAtr', v)} disabled={!params.swpOn} />
          <NumRow label="Snapback Window (bars)" value={params.swpWin} min={2} max={100} onChange={(v) => set('swpWin', v)} disabled={!params.swpOn} />
          <BoolRow label="Sweep From Zone" value={params.swpFromZone} onChange={(v) => set('swpFromZone', v)} disabled={!params.swpOn} hint="Pine swpFromZone: sweep break measured from the zone edge instead of the level price" />
          <BoolRow label="Sweep Cooldown Hygiene" value={params.swpCoolHyg} onChange={(v) => set('swpCoolHyg', v)} disabled={!params.swpOn} hint="Pine swpCoolHyg: swept (cooled) levels get a -25 trim priority penalty" />

          <SectionTitle>Magnet Targets</SectionTitle>
          <BoolRow label="Magnet Targets" value={params.magOn} onChange={(v) => set('magOn', v)} />
          <NumRow label="Magnet Window (ATR)" value={params.magWinAtr} min={1} max={30} step={0.5} onChange={(v) => set('magWinAtr', v)} disabled={!params.magOn} />
          <NumRow label="Magnet Horizon (bars)" value={params.magHor} min={5} max={500} onChange={(v) => set('magHor', v)} disabled={!params.magOn} />

          <SectionTitle>Volume Climax & Mega Spike</SectionTitle>
          <BoolRow label="Climax Master" value={params.clxOn} onChange={(v) => set('clxOn', v)} />
          <NumRow label="Avg Volume Length" value={params.clxLen} min={5} max={200} onChange={(v) => set('clxLen', v)} disabled={!params.clxOn} />
          <NumRow label="Climax Threshold (x)" value={params.clxMult} min={1.2} max={5} step={0.1} onChange={(v) => set('clxMult', v)} disabled={!params.clxOn} />
          <BoolRow label="Baseline Excludes Event Bar" value={params.clxBaseExcl} onChange={(v) => set('clxBaseExcl', v)} disabled={!params.clxOn} hint="Pine clxBaseExcl (default off): the baseline window ends at the PREVIOUS bar, so a printed 1.8x is an honest multiple of prior history, not a decaying one" />
          <BoolRow label="Baseline Median (robust)" value={params.clxBaseMed} onChange={(v) => set('clxBaseMed', v)} disabled={!params.clxOn || !params.clxBaseExcl} hint="Pine clxBaseMed (default off): median of the previous bars' volume instead of SMA — one 4x news day stops inflating the baseline; requires Baseline Excludes Event Bar" />
          <BoolRow label="Sync Baseline With Avg Vol Len" value={params.clxSyncAvg} onChange={(v) => set('clxSyncAvg', v)} disabled={!params.clxOn} hint="Pine clxSyncAvg (default off): the climax baseline uses the pivot engine's Avg Vol Len instead of its own SMA length" />
          <BoolRow label="Self-Threshold Volume Floor (q85)" value={params.volSelfOn} onChange={(v) => set('volSelfOn', v)} disabled={!params.clxOn} hint="Pine volSelfOn (default off): effective threshold = max(Threshold, q85 of this symbol's own volume/avg over the last 120 confirmed closes, min 20)" />
          <BoolRow label="Self-Floor Weekday Adjustment" value={params.volWkOn} onChange={(v) => set('volWkOn', v)} disabled={!params.clxOn || !params.volSelfOn} hint="Pine volWkOn (default off): the q85 floor scales by the same-weekday median ratio (clamped 0.9–1.3, needs 16+ same-weekday samples)" />
          <BoolRow label="Only Near Active Levels" value={params.clxNearOnly} onChange={(v) => set('clxNearOnly', v)} disabled={!params.clxOn} />
          <NumRow label="Near Zone (ATR)" value={params.clxNearAtr} min={0.1} max={2} step={0.1} onChange={(v) => set('clxNearAtr', v)} disabled={!params.clxOn || !params.clxNearOnly} />
          <BoolRow label="Mega Spike" value={params.msxOn} onChange={(v) => set('msxOn', v)} />
          <NumRow label="Mega Threshold (x)" value={params.msxMult} min={1.5} max={8} step={0.25} onChange={(v) => set('msxMult', v)} disabled={!params.msxOn || !params.clxOn} />
          <BoolRow label="Mega Quality Filter" value={params.msxQualOn} onChange={(v) => set('msxQualOn', v)} disabled={!params.msxOn || !params.clxOn} />
          <NumRow label="Mega Close Pos" value={params.msxQualPos} min={0.1} max={0.5} step={0.05} onChange={(v) => set('msxQualPos', v)} disabled={!params.msxQualOn || !params.msxOn || !params.clxOn} />
          <NumRow label="Mega Min Range (ATR)" value={params.msxQualRng} min={0} max={3} step={0.1} onChange={(v) => set('msxQualRng', v)} disabled={!params.msxQualOn || !params.msxOn || !params.clxOn} />
          <NumRow label="Mega Spacing (bars)" value={params.msxQualSpace} min={0} max={50} onChange={(v) => set('msxQualSpace', v)} disabled={!params.msxQualOn || !params.msxOn || !params.clxOn} />
          <BoolRow label="Mega Spacing per Direction" value={params.msxDirSp} onChange={(v) => set('msxDirSp', v)} disabled={!params.msxOn || !params.clxOn || !params.msxQualOn} hint="Pine msxDirSp (default off): buyer and seller Megas keep separate spacing stamps — a buyer Mega no longer consumes the seller's slot" />

          <SectionTitle>Volume-at-Level Footprint</SectionTitle>
          <BoolRow label="VFL Absorption" value={params.vflOn} onChange={(v) => set('vflOn', v)} />
          <BoolRow label="VFL Strict" value={params.vflStrict} onChange={(v) => set('vflStrict', v)} disabled={!params.vflOn} hint="Pine vflStrict: only closes inside the zone count, shadow-only taps ignored" />

          <SectionTitle>Extensions (not in Pine v6.3.3)</SectionTitle>
          <p className="text-[11px] leading-relaxed text-zinc-500 mt-1 mb-2">
            Web-портовые дополнения — в оригинальном Pine v6.3.3 таких детекторов нет
            (проверено по fk*/sqz*/poc* входам). По умолчанию выключены, чтобы прогон
            совпадал с TradingView; включайте осознанно.
          </p>
          <BoolRow label="False Breakout" value={params.fkOn} onChange={(v) => set('fkOn', v)} hint="Extension: wick pierces the level by Min Wick ATR but the close stays on the original side — a trap, not a confirmed break" />
          <NumRow label="Min Wick (ATR)" value={params.fkAtr} min={0.05} max={1} step={0.05} onChange={(v) => set('fkAtr', v)} disabled={!params.fkOn} hint="How deep the wick must pierce the level beyond its price" />
          <NumRow label="Spacing (bars)" value={params.fkSpace} min={0} max={50} onChange={(v) => set('fkSpace', v)} disabled={!params.fkOn} hint="Min bars between fake-break signals on the same level, 0 = off" />

          <BoolRow label="Volatility Squeeze" value={params.sqzOn} onChange={(v) => set('sqzOn', v)} hint="Extension: fast ATR compresses vs slow ATR, then an expansion bar resolves the squeeze" />
          <NumRow label="Slow ATR Len" value={params.sqzLen} min={20} max={400} onChange={(v) => set('sqzLen', v)} disabled={!params.sqzOn} hint="Baseline ATR length compared against ATR(14)" />
          <NumRow label="Squeeze Ratio" value={params.sqzRatio} min={0.2} max={0.9} step={0.05} onChange={(v) => set('sqzRatio', v)} disabled={!params.sqzOn} hint="Arm squeeze when ATR14/ATRslow falls below this" />
          <NumRow label="Pop Range (x ATR)" value={params.sqzPopX} min={1.1} max={4} step={0.1} onChange={(v) => set('sqzPopX', v)} disabled={!params.sqzOn} hint="Bar range in fast ATR multiples that resolves the squeeze" />

          <BoolRow label="POC Return" value={params.pocOn} onChange={(v) => set('pocOn', v)} hint="Extension: price extends away from POC, then returns within tolerance — magnet fulfilled" />
          <NumRow label="Away (ATR)" value={params.pocAwayAtr} min={0.5} max={6} step={0.5} onChange={(v) => set('pocAwayAtr', v)} disabled={!params.pocOn} hint="Min distance from POC to count as extended away" />
          <NumRow label="Return Tol (ATR)" value={params.pocTolAtr} min={0.05} max={1} step={0.05} onChange={(v) => set('pocTolAtr', v)} disabled={!params.pocOn} hint="Proximity to POC that counts as a return" />
          <NumRow label="Lookback (bars)" value={params.pocLook} min={20} max={500} onChange={(v) => set('pocLook', v)} disabled={!params.pocOn} hint="Trailing bars scanned for POC returns" />

          <SectionTitle>Profile Anatomy (D/B/P/DZ)</SectionTitle>
          <p className="text-[11px] leading-relaxed text-zinc-500 mt-1 mb-2">
            Порт референса «VP Anatomies»: классификация формы профиля объёма (D / B / P / Двойная
            зона) + Value Area (VAH/VAL). Только отображение — уровни, события и POC не меняются.
          </p>
          <BoolRow label="Anatomy Classifier" value={params.anatOn} onChange={(v) => set('anatOn', v)} hint="Классификатор формы отображаемого профиля: сглаживание, 2-й пик, долина, позиция POC" />
          <NumRow label="Value Area %" value={params.anatVaPct} min={50} max={95} onChange={(v) => set('anatVaPct', v)} disabled={!params.anatOn} hint="Доля объёма внутри Value Area (VAH/VAL)" />
          <NumRow label="Smoothing Passes" value={params.anatSmoothN} min={0} max={5} onChange={(v) => set('anatSmoothN', v)} disabled={!params.anatOn} hint="Проходы сглаживания [1,2,1]/4 перед классификацией" />
          <NumRow label="2nd Peak Ratio" value={params.anatSecondRatio} min={0.2} max={1} step={0.05} onChange={(v) => set('anatSecondRatio', v)} disabled={!params.anatOn} hint="Минимальная высота 2-го пика относительно POC" />
          <NumRow label="Valley Ratio" value={params.anatValleyRatio} min={0.1} max={1} step={0.05} onChange={(v) => set('anatValleyRatio', v)} disabled={!params.anatOn} hint="Дно долины между пиками должно быть ниже этой доли 2-го пика, иначе — не Двойная зона" />
          <NumRow label="P Threshold" value={params.anatPosHi} min={0.5} max={0.95} step={0.01} onChange={(v) => set('anatPosHi', v)} disabled={!params.anatOn} hint="POC выше этой доли диапазона от низа → P-форма" />
          <NumRow label="B Threshold" value={params.anatPosLo} min={0.05} max={0.5} step={0.01} onChange={(v) => set('anatPosLo', v)} disabled={!params.anatOn} hint="POC ниже этой доли диапазона от низа → B-форма" />

          <Button variant="ghost" size="sm" className="mt-2 w-full text-[11px] text-zinc-400" onClick={() => setOpen(!open)}>
            {open ? 'Свернуть справку' : 'Справка: движок уровней'}
          </Button>
          {open && (
            <p className="text-[11px] leading-relaxed text-zinc-400 mt-1 mb-2">
              Сырой пивот становится уровнем только при наличии профильного узла (Search ATR),
              достаточной силы (Min Node) и суммарных свидетельств (Min Evidence). Цена уровня
              подтягивается к узлу (Profile Pull), финальный счёт = 50% evidence + 20% absorption +
              15% объём пивота + 15% wick rejection. Дубликаты сливаются (Merge ATR, зоны,
              Zone Overlap), пробой подтверждённым закрытием за край зоны (S/D Zones) или
              уровнем + Break ATR удаляет уровень, Sweep помечает его cooled до возрождения
              более сильным подтверждением. Переключатели Pine Parity повторяют входы
              оригинального индикатора v6.3.3 для точного совпадения с TradingView;
              блок Extensions — веб-дополнения, которых в Pine нет, по умолчанию выключены.
            </p>
          )}
        </div>
      </ScrollArea>
      <div className="flex items-center gap-2 pt-2 border-t border-zinc-800 mt-2">
        <Button onClick={() => onSave()} disabled={saving || !dirty} size="sm" className="flex-1 bg-teal-600 hover:bg-teal-500 text-white">
          <Save className="w-3.5 h-3.5 mr-1" /> Сохранить
        </Button>
        <Button onClick={onReset} variant="outline" size="sm" className="border-zinc-700 text-zinc-300 hover:bg-zinc-800">
          <RotateCcw className="w-3.5 h-3.5 mr-1" /> Сброс
        </Button>
        {dirty && <span className="text-[10px] text-amber-400">не сохранено</span>}
      </div>
    </div>
  )
}
