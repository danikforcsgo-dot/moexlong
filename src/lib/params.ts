import { DEFAULT_PARAMS, DEFAULT_UI, EngineParams, UiPrefs } from './types'

const clamp = (v: unknown, lo: number, hi: number, dflt: number): number => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : dflt
  return Math.max(lo, Math.min(hi, n))
}
const bool = (v: unknown, dflt: boolean): boolean => (typeof v === 'boolean' ? v : dflt)

const ATTRS = ['Close Location', 'Candle Direction', 'Hybrid'] as const

export function sanitizeParams(input: unknown): EngineParams {
  const p = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  const d = DEFAULT_PARAMS
  const attr = typeof p.profAttr === 'string' && (ATTRS as readonly string[]).includes(p.profAttr)
    ? (p.profAttr as EngineParams['profAttr'])
    : d.profAttr
  return {
    profLb: Math.round(clamp(p.profLb, 100, 1500, d.profLb)),
    pRs: Math.round(clamp(p.pRs, 24, 100, d.pRs)),
    profW: Math.round(clamp(p.profW, 15, 110, d.profW)),
    profOff: Math.round(clamp(p.profOff, 2, 50, d.profOff)),
    profTrim: clamp(p.profTrim, 0, 10, d.profTrim),
    profAttr: attr,
    swL: Math.round(clamp(p.swL, 2, 25, d.swL)),
    avgVolLen: Math.round(clamp(p.avgVolLen, 10, 500, d.avgVolLen)),
    srchAtr: clamp(p.srchAtr, 0.2, 3, d.srchAtr),
    nodeMin: clamp(p.nodeMin, 0, 1, d.nodeMin),
    evidMin: clamp(p.evidMin, 0, 1, d.evidMin),
    pullMax: clamp(p.pullMax, 0, 1, d.pullMax),
    scoreMin: clamp(p.scoreMin, 0, 100, d.scoreMin),
    maxLvl: Math.round(clamp(p.maxLvl, 2, 40, d.maxLvl)),
    mergeAtr: clamp(p.mergeAtr, 0, 1, d.mergeAtr),
    breakAtr: clamp(p.breakAtr, 0, 0.5, d.breakAtr),
    // Pine parity switches (v6.3.3)
    zonesOn: bool(p.zonesOn, d.zonesOn),
    softMerge: bool(p.softMerge, d.softMerge),
    biOverlap: bool(p.biOverlap, d.biOverlap),
    crossGuard: bool(p.crossGuard, d.crossGuard),
    adapVSc: bool(p.adapVSc, d.adapVSc),
    swpFromZone: bool(p.swpFromZone, d.swpFromZone),
    swpCoolHyg: bool(p.swpCoolHyg, d.swpCoolHyg),
    vflStrict: bool(p.vflStrict, d.vflStrict),
    dotHideAfter: Math.round(clamp(p.dotHideAfter, 0, 5000, d.dotHideAfter)),
    staleOn: bool(p.staleOn, d.staleOn),
    staleBars: Math.round(clamp(p.staleBars, 50, 3000, d.staleBars)),
    tSO: bool(p.tSO, d.tSO),
    touchBounceMin: Math.round(clamp(p.touchBounceMin, 2, 10, d.touchBounceMin)),
    touchSepOn: bool(p.touchSepOn, d.touchSepOn),
    touchSepBars: Math.round(clamp(p.touchSepBars, 1, 20, d.touchSepBars)),
    retestSp: Math.round(clamp(p.retestSp, 0, 200, d.retestSp)),
    touchTolAtr: clamp(p.touchTolAtr, 0.05, 0.5, d.touchTolAtr),
    rndOn: bool(p.rndOn, d.rndOn),
    fadeB: Math.round(clamp(p.fadeB, 0, 1000, d.fadeB)),
    swpOn: bool(p.swpOn, d.swpOn),
    swpAtr: clamp(p.swpAtr, 0.02, 1, d.swpAtr),
    swpWin: Math.round(clamp(p.swpWin, 2, 100, d.swpWin)),
    magOn: bool(p.magOn, d.magOn),
    magWinAtr: clamp(p.magWinAtr, 1, 30, d.magWinAtr),
    magHor: Math.round(clamp(p.magHor, 5, 500, d.magHor)),
    clxOn: bool(p.clxOn, d.clxOn),
    clxLen: Math.round(clamp(p.clxLen, 5, 200, d.clxLen)),
    clxMult: clamp(p.clxMult, 1.2, 5, d.clxMult),
    clxNearOnly: bool(p.clxNearOnly, d.clxNearOnly),
    clxNearAtr: clamp(p.clxNearAtr, 0.1, 2, d.clxNearAtr),
    msxOn: bool(p.msxOn, d.msxOn),
    msxMult: clamp(p.msxMult, 1.5, 8, d.msxMult),
    msxQualOn: bool(p.msxQualOn, d.msxQualOn),
    msxQualPos: clamp(p.msxQualPos, 0.1, 0.5, d.msxQualPos),
    msxQualRng: clamp(p.msxQualRng, 0, 3, d.msxQualRng),
    msxQualSpace: Math.round(clamp(p.msxQualSpace, 0, 50, d.msxQualSpace)),
    vflOn: bool(p.vflOn, d.vflOn),
    // Pine climax baseline / threshold inputs (v6.3.3, all default OFF)
    clxBaseExcl: bool(p.clxBaseExcl, d.clxBaseExcl),
    clxBaseMed: bool(p.clxBaseMed, d.clxBaseMed),
    clxSyncAvg: bool(p.clxSyncAvg, d.clxSyncAvg),
    volSelfOn: bool(p.volSelfOn, d.volSelfOn),
    volWkOn: bool(p.volWkOn, d.volWkOn),
    msxDirSp: bool(p.msxDirSp, d.msxDirSp),
    // Port extensions (not in Pine v6.3.3, default OFF)
    fkOn: bool(p.fkOn, d.fkOn),
    fkAtr: clamp(p.fkAtr, 0.05, 1, d.fkAtr),
    fkSpace: Math.round(clamp(p.fkSpace, 0, 50, d.fkSpace)),
    sqzOn: bool(p.sqzOn, d.sqzOn),
    sqzLen: Math.round(clamp(p.sqzLen, 20, 400, d.sqzLen)),
    sqzRatio: clamp(p.sqzRatio, 0.2, 0.9, d.sqzRatio),
    sqzPopX: clamp(p.sqzPopX, 1.1, 4, d.sqzPopX),
    pocOn: bool(p.pocOn, d.pocOn),
    pocAwayAtr: clamp(p.pocAwayAtr, 0.5, 6, d.pocAwayAtr),
    pocTolAtr: clamp(p.pocTolAtr, 0.05, 1, d.pocTolAtr),
    pocLook: Math.round(clamp(p.pocLook, 20, 500, d.pocLook)),
    // Profile Anatomy classifier (display-only port of "VP Anatomies")
    anatOn: bool(p.anatOn, d.anatOn),
    anatVaPct: clamp(p.anatVaPct, 50, 95, d.anatVaPct),
    anatSmoothN: Math.round(clamp(p.anatSmoothN, 0, 5, d.anatSmoothN)),
    anatSecondRatio: clamp(p.anatSecondRatio, 0.2, 1, d.anatSecondRatio),
    anatValleyRatio: clamp(p.anatValleyRatio, 0.1, 1, d.anatValleyRatio),
    anatPosHi: clamp(p.anatPosHi, 0.5, 0.95, d.anatPosHi),
    anatPosLo: clamp(p.anatPosLo, 0.05, 0.5, d.anatPosLo),
  }
}

export function sanitizeUi(input: unknown): UiPrefs {
  const p = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>
  const d = DEFAULT_UI
  return {
    showProfile: bool(p.showProfile, d.showProfile),
    showPoc: bool(p.showPoc, d.showPoc),
    showLevels: bool(p.showLevels, d.showLevels),
    showDots: bool(p.showDots, d.showDots),
    showMarkers: bool(p.showMarkers, d.showMarkers),
    showEvents: bool(p.showEvents, d.showEvents),
    showZones: bool(p.showZones, d.showZones),
    showVolume: bool(p.showVolume, d.showVolume),
  }
}

export function hashParams(p: EngineParams): string {
  const keys = Object.keys(DEFAULT_PARAMS).sort() as (keyof EngineParams)[]
  const stable = keys.map((k) => `${k}:${String(p[k])}`).join('|')
  let h = 5381
  for (let i = 0; i < stable.length; i++) {
    h = (Math.imul(h, 33) ^ stable.charCodeAt(i)) >>> 0
  }
  return h.toString(36) + stable.length.toString(36)
}
