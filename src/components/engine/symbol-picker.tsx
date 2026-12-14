'use client'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import type { SymbolInfo } from '@/lib/types'
import { ChevronsUpDown, Star } from 'lucide-react'
import { useState } from 'react'

interface Props {
  symbols: SymbolInfo[]
  value: string
  watchlist: string[]
  /** whole-board quotes (ticker-keyed) — powers live % chips and the
   *  movers-first ordering of the watchlist group; optional/absent-safe */
  quotes?: Record<string, { last: number | null; chgPct: number | null }>
  onChange: (symbolId: string) => void
}

export function SymbolPicker({ symbols, value, watchlist, quotes, onChange }: Props) {
  const [open, setOpen] = useState(false)
  const selected = symbols.find((s) => s.symbolId === value)
  const chgOf = (s: SymbolInfo): number | null => quotes?.[s.ticker]?.chgPct ?? null
  // watchlist-first grouping, movers-first ordering: the starred group is
  // sorted by today's % change (biggest movers on top, nulls at the end in
  // alphabetical order) — the trader sees what is moving RIGHT NOW without
  // opening the scanner
  const watchSymbols = symbols
    .filter((s) => watchlist.includes(s.symbolId))
    .sort((a, b) => {
      const ca = chgOf(a)
      const cb = chgOf(b)
      if (ca == null && cb == null) return a.ticker.localeCompare(b.ticker)
      if (ca == null) return 1
      if (cb == null) return -1
      return cb - ca
    })
  const restSymbols = symbols
    .filter((s) => !watchlist.includes(s.symbolId))
    .sort((a, b) => a.ticker.localeCompare(b.ticker))

  const renderItem = (s: SymbolInfo) => {
    const inWatch = watchlist.includes(s.symbolId)
    const chg = chgOf(s)
    return (
      <CommandItem
        key={s.symbolId}
        // symbolId suffix keeps cmdk values UNIQUE: a ticker that sits in the
        // Watchlist group AND in the general list produced two identical
        // values, and keyboard selection/filtering picked the first match
        // (audit 2-c)
        value={`${s.ticker} ${s.name} #${s.symbolId}`}
        onSelect={() => {
          onChange(s.symbolId)
          setOpen(false)
        }}
        className="text-sm gap-2 aria-selected:bg-zinc-800"
      >
        <Star className={`w-3.5 h-3.5 shrink-0 ${inWatch ? 'fill-amber-400 text-amber-400' : 'text-zinc-600'}`} />
        <span className="font-medium text-zinc-100 w-[86px] shrink-0">{s.ticker}</span>
        <span className="text-xs text-zinc-500 truncate flex-1">{s.name}</span>
        {/* live % chip for EVERY row (not only the watchlist group): the
         *  quotes prop is the whole TQBR board snapshot, ticker-keyed —
         *  seeing the move while searching saves a scanner roundtrip */}
        {chg != null && (
          <span
            className={`text-[10px] tabular-nums shrink-0 ${chg >= 0 ? 'text-teal-400' : 'text-red-400'}`}
            title="Изменение за сегодня (живой борд TQBR)"
          >
            {chg >= 0 ? '+' : ''}
            {chg.toFixed(2)}%
          </span>
        )}
        <Badge variant="outline" className="text-[9px] px-1 py-0 border-zinc-700 text-zinc-400 shrink-0">
          {s.source === 'synthetic' ? 'sim' : 'real'}
        </Badge>
        {value === s.symbolId && <span className="w-2 h-2 rounded-full bg-teal-400 shrink-0" />}
      </CommandItem>
    )
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          role="combobox"
          aria-expanded={open}
          // mobile: the picker may shrink (ticker truncates) so the header row
          // fits 390px; desktop keeps the comfortable fixed width
          className="h-9 justify-between gap-2 bg-zinc-900 border-zinc-700 hover:bg-zinc-800 min-w-[84px] max-w-[220px] sm:min-w-[190px] sm:max-w-[260px]"
        >
          <span className="truncate text-sm font-medium">
            {selected ? (
              <>
                <span className="text-teal-400">{selected.ticker}</span>
                <span className="text-zinc-500 ml-1.5 hidden sm:inline text-xs">{selected.name}</span>
              </>
            ) : (
              'Символ...'
            )}
          </span>
          <ChevronsUpDown className="w-4 h-4 opacity-50 shrink-0" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[340px] p-0 bg-zinc-900 border-zinc-700" align="start">
        <Command className="bg-transparent">
          <CommandInput placeholder="Поиск тикера или названия..." className="text-sm" />
          <CommandList className="max-h-[340px]">
            <CommandEmpty className="text-xs text-zinc-500 py-4 text-center">Ничего не найдено</CommandEmpty>
            {watchSymbols.length > 0 && (
              <CommandGroup heading="★ Watchlist" className="text-[10px] text-amber-400/80">
                {watchSymbols.map(renderItem)}
              </CommandGroup>
            )}
            <CommandGroup heading="MOEX · Т+ акции (TQBR)" className="text-[10px] text-zinc-500">
              {restSymbols.map(renderItem)}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
