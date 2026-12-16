#!/usr/bin/env python3
"""Независимая проверка статусов планов сделок в /api/signals.

Пересчитывает каждый план по свечам /api/candles (та же формула ATR14 и
правило тройного барьера, что в lib/flow-structure.ts) и сравнивает
статус/exitBars/уровни с тем, что вернул API. Ожидаемый итог: все строки OK.
"""
import json
import urllib.request

BASE = 'http://localhost:3000'


def get(path: str):
    with urllib.request.urlopen(BASE + path, timeout=30) as r:
        return json.load(r)


def atr14(bars, i):
    if i < 14:
        return None
    atr = 0.0
    for j in range(i - 13, i + 1):
        b = bars[j]
        pc = bars[j - 1]['close']
        atr += max(b['high'] - b['low'], abs(b['high'] - pc), abs(b['low'] - pc))
    return atr / 14


def plan_outcome(bars, i, tp, sl):
    """Паритет planOutcome (lib/flow-structure.ts): первый подтверждённый бар
    после сигнала, коснувшийся барьера; двойной барьер — консервативно по close."""
    for j in range(i + 1, len(bars)):
        b = bars[j]
        hit_up = b['high'] >= tp
        hit_dn = b['low'] <= sl
        if hit_up and hit_dn:
            bull = b['close'] >= (b['high'] + b['low']) / 2
            return ('tp' if bull else 'sl'), j - i
        if hit_up:
            return 'tp', j - i
        if hit_dn:
            return 'sl', j - i
    return 'open', None


def main():
    data = get('/api/signals?limit=200')
    now_ms = data['serverNow']
    ok = fail = skipped = 0
    for r in data['signals']:
        p = r['plan']
        if p is None:
            skipped += 1
            continue
        cs = get(f"/api/candles?symbolId={r['symbolId']}&interval=1D&limit=120")
        bars = cs['bars']
        # паритет splitConfirmedBars: последняя свеча формируется, если день не истёк
        iv_ms = 86_400_000
        if bars and bars[-1]['time'] + iv_ms > now_ms:
            bars = bars[:-1]
        idx = next((k for k, b in enumerate(bars) if b['time'] // 1000 == r['barTime']), None)
        if idx is None or idx < 14:
            print(f"SKIP {r['ticker']} {r['type']}: сигнальный бар не найден среди подтверждённых")
            skipped += 1
            continue
        atr = atr14(bars, idx)
        entry = bars[idx]['close']
        tp = entry + 1.5 * atr
        sl = entry - 1.0 * atr
        status, exit_bars = plan_outcome(bars, idx, tp, sl)
        good = (
            status == p['status']
            and exit_bars == p['exitBars']
            and abs(tp - p['tp']) < 1e-6
            and abs(sl - p['sl']) < 1e-6
        )
        mark = 'OK  ' if good else 'FAIL'
        if good:
            ok += 1
        else:
            fail += 1
        print(f"{mark} {r['ticker']:6s} {r['type']:16s} API: {p['status']}/{p['exitBars']}  пересчёт: {status}/{exit_bars}  (SL={sl:.2f}, TP={tp:.2f})")
    print(f"\nИтог: OK={ok}, FAIL={fail}, пропущено (без плана)={skipped}")
    raise SystemExit(1 if fail else 0)


if __name__ == '__main__':
    main()
