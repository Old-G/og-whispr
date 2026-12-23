// Kept meeting audio: which files belong to one recording, and when they expire.
// Names: ow-diarize-raw-[mic-]<start ms>-<random>[-r<recording id>].pcm
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

export const KEEP_DAYS = 14
const NAME = /^ow-diarize-raw-(mic-)?(\d+)-[a-z0-9]+(?:-r([a-z0-9]+))?\.pcm$/i
// Files kept before recording ids: one recording opens its two sources almost at once.
const OLD_PAIR_MS = 5000

// → [{ start, sources: [{ who, name, start }] }], newest first.
export function groupRecordings(names) {
  const files = names
    .map((name) => ({ name, m: name.match(NAME) }))
    .filter(({ m }) => m)
    .map(({ name, m }) => ({ name, who: m[1] ? 'mic' : 'system', start: Number(m[2]), id: m[3] || null }))
    .sort((a, b) => a.start - b.start)
  const groups = []
  for (const { id, ...f } of files) {
    const g = groups.find((x) => (id
      ? x.id === id
      : !x.id && f.start - x.start < OLD_PAIR_MS && !x.sources.some((s) => s.who === f.who)))
    if (g) g.sources.push(f)
    else groups.push({ id, start: f.start, sources: [f] })
  }
  return groups.map(({ start, sources }) => ({ start, sources })).sort((a, b) => b.start - a.start)
}

// Deletes recordings past the retention period; returns the names that are left.
export function keptAudio(dir, now = Date.now()) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => {
    if (!NAME.test(name)) return false
    const path = join(dir, name)
    if (now - statSync(path).mtimeMs < KEEP_DAYS * 864e5) return true
    try { unlinkSync(path) } catch {}
    return false
  })
}

// The channel, not a person: in one room the microphone hears everyone.
export const CHANNEL = { mic: 'Микрофон', system: 'Звук компьютера' }
