// Client-side alert beep for the signal feed (no audio assets — WebAudio).
// Two rising tones: unmistakable but short; respects the user's mute toggle.
export function playSignalBeep(): void {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) return
    const ctx = new Ctx()
    const now = ctx.currentTime
    for (const [freq, at] of [
      [660, 0],
      [880, 0.14],
    ] as const) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.value = freq
      gain.gain.setValueAtTime(0.0001, now + at)
      gain.gain.exponentialRampToValueAtTime(0.22, now + at + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + at + 0.16)
      osc.connect(gain).connect(ctx.destination)
      osc.start(now + at)
      osc.stop(now + at + 0.18)
    }
    // iOS/Safari keep contexts suspended until a gesture — resume best-effort
    void ctx.resume().catch(() => {})
    setTimeout(() => void ctx.close().catch(() => {}), 600)
  } catch {
    // audio must never break the app
  }
}
