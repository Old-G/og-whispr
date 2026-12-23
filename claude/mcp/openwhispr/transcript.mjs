// OpenWhispr transcript (JSON array of segments; plain text in old notes) → "h:mm:ss speaker: text".

const clock = (s) => {
  const t = Math.max(0, Math.round(s))
  return `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`
}

// The app keeps seconds from the start in a finished transcript and epoch milliseconds in a live one;
// lines its speaker pass could not place stay in epoch time among the relative ones.
const isEpoch = (t) => Number.isFinite(t) && t > 1e9

// → seconds from the start of the recording for each segment (null: the segment has no time).
export function elapsedSeconds(segments) {
  const epochs = segments.filter((s) => isEpoch(s.timestamp))
  if (!epochs.length) return segments.map((s) => (Number.isFinite(s.timestamp) ? s.timestamp : null))
  let start
  if (segments.some((s) => Number.isFinite(s.timestamp) && !isEpoch(s.timestamp))) {
    // Mixed: segments are in order, so each epoch line is no earlier than the relative line before it.
    let previous = 0
    start = Infinity
    for (const { timestamp: t } of segments) {
      if (isEpoch(t)) start = Math.min(start, t - previous * 1000)
      else if (Number.isFinite(t)) previous = Math.max(previous, t)
    }
  } else {
    start = Math.min(...epochs.flatMap((s) => [s.timestamp, s.recordingStartTimestamp]).filter(isEpoch))
  }
  return segments.map(({ timestamp: t }) => (isEpoch(t) ? (t - start) / 1000 : Number.isFinite(t) ? t : null))
}

// A stored speaker wins over the channel: in one room the microphone hears everyone.
export function speakerLabel(s) {
  if (s.speakerName && !s.speakerIsPlaceholder) return s.speakerName
  if (s.speaker === 'you') return 'me'
  const n = /^speaker_(\d+)$/.exec(s.speaker || '')
  if (n) return `speaker ${Number(n[1]) + 1}`
  if (s.speaker) return s.speaker
  return s.source === 'mic' ? 'microphone' : 'other'
}

export function plainTranscript(raw) {
  let segments
  try { segments = JSON.parse(raw) } catch { return raw }
  if (!Array.isArray(segments)) return raw
  const at = elapsedSeconds(segments)
  return segments.map((s, i) => `${at[i] === null ? '' : clock(at[i]) + ' '}${speakerLabel(s)}: ${s.text}`).join('\n')
}
