'use client'

import { useId, useState } from 'react'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import { ProfileAttr } from '@/lib/types'

interface NumRowProps {
  label: string
  value: number
  min: number
  max: number
  step?: number
  hint?: string
  onChange: (v: number) => void
  disabled?: boolean
}

export function NumRow({ label, value, min, max, step = 1, hint, onChange, disabled }: NumRowProps) {
  // raw keystroke buffer: clamping on EVERY change corrupted typed values
  // (typing 150 into a min-100 field produced 1→100 → 1005 → 1500, audit F)
  // — commit the clamped value on blur/Enter instead
  const [raw, setRaw] = useState<string | null>(null)
  // accessible name (consilium 2-c #4): Label was not associated with the
  // input — every one of ~60 numeric fields was anonymous to screen readers
  const fieldId = useId()
  return (
    <div className={`py-1.5 ${disabled ? 'opacity-40' : ''}`}>
      <div className="flex items-center justify-between gap-2 pb-1">
        <Label htmlFor={fieldId} className="text-[11px] font-normal text-zinc-300 leading-tight" title={hint}>
          {label}
        </Label>
        <Input
          id={fieldId}
          type="number"
          className="h-7 w-[72px] bg-zinc-900 border-zinc-700 text-right text-[11px] tabular-nums"
          value={raw ?? (Number.isFinite(value) ? String(value) : String(min))}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          onChange={(e) => {
            const next = e.target.value
            setRaw(next)
            // commit AS SOON AS the typed value is a valid number in range:
            // waiting for blur meant a user who typed a number and hit Save
            // immediately saved the OLD value (dirty never flipped, and a
            // disabled Save never fired the blur) — audit 2-c
            const v = Number(next)
            if (Number.isFinite(v) && v >= min && v <= max) onChange(v)
          }}
          onBlur={() => {
            if (raw !== null) {
              // empty field: restore the current value — Number('') = 0 would
              // clamp to min and silently commit a bogus value
              if (raw.trim() === '') {
                setRaw(null)
                return
              }
              const v = Number(raw)
              if (Number.isFinite(v)) onChange(Math.max(min, Math.min(max, v)))
              setRaw(null)
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
          }}
        />
      </div>
      <Slider
        value={[value]}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        // аудит 2-d: все ~60 слайдеров Setup были анонимны для скринридера —
        // Label ассоциирован только с number-Input
        aria-label={label}
        onValueChange={(vals) => onChange(vals[0])}
      />
    </div>
  )
}

interface BoolRowProps {
  label: string
  value: boolean
  hint?: string
  onChange: (v: boolean) => void
  disabled?: boolean
}

export function BoolRow({ label, value, hint, onChange, disabled }: BoolRowProps) {
  // Radix Switch renders a BUTTON — htmlFor cannot associate with it; use
  // aria-labelledby so the switch gets its accessible name from the label
  const labelId = useId()
  return (
    <div className={`flex items-center justify-between py-2 ${disabled ? 'opacity-40' : ''}`}>
      <Label id={labelId} className="text-[11px] font-normal text-zinc-300 leading-tight pr-3" title={hint}>
        {label}
      </Label>
      <Switch
        aria-labelledby={labelId}
        checked={value}
        disabled={disabled}
        onCheckedChange={onChange}
      />
    </div>
  )
}

interface AttrRowProps {
  label: string
  value: ProfileAttr
  hint?: string
  onChange: (v: ProfileAttr) => void
}

const ATTRS: ProfileAttr[] = ['Close Location', 'Candle Direction', 'Hybrid']

export function AttrRow({ label, value, hint, onChange }: AttrRowProps) {
  // Radix SelectTrigger renders a BUTTON — associate via aria-labelledby
  const labelId = useId()
  return (
    <div className="flex items-center justify-between py-2">
      <Label id={labelId} className="text-[11px] font-normal text-zinc-300 leading-tight pr-3" title={hint}>
        {label}
      </Label>
      <Select value={value} onValueChange={(v) => onChange(v as ProfileAttr)}>
        <SelectTrigger aria-labelledby={labelId} className="h-7 w-[150px] bg-zinc-900 border-zinc-700 text-[11px]">
          <SelectValue />
        </SelectTrigger>
        <SelectContent className="bg-zinc-900 border-zinc-700">
          {ATTRS.map((a) => (
            <SelectItem key={a} value={a} className="text-[11px]">
              {a}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}

export function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <div className="mt-3 mb-1 first:mt-0 text-[10px] font-semibold uppercase tracking-wider text-zinc-500 border-b border-zinc-800 pb-1">
      {children}
    </div>
  )
}
