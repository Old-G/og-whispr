// Is something being recorded right now? Asked before every quit of the app.
import { execFileSync, spawnSync } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { winPsEnv } from './signature.mjs'

// The patched app answers for itself: { recording, dictation, hotkeys }. null: not patched or not answering.
export async function appState() {
  try {
    const { port, token } = JSON.parse(readFileSync(join(homedir(), '.openwhispr', 'cli-bridge.json'), 'utf8'))
    const r = await fetch(`http://127.0.0.1:${port}/v1/og/state`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000)
    })
    return r.ok ? (await r.json()).data : null
  } catch { return null }
}

// With speaker detection on, the app appends the meeting's audio to <tmp>/ow-diarize-raw-*.pcm.
export function spoolIsWritten() {
  const uid = process.getuid?.()
  const dirs = [tmpdir(), ...(uid === undefined ? [] : [join(tmpdir(), `openwhispr-${uid}`)])]
  return dirs.some((d) => {
    try {
      return readdirSync(d).some((f) => f.startsWith('ow-diarize-raw-') && Date.now() - statSync(join(d, f)).mtimeMs < 60_000)
    } catch { return false }
  })
}

// true / false / null (could not tell).
export function micInUse(os) {
  if (os === 'darwin') {
    // coreaudiod holds an "audio-in" power assertion while any app listens to the microphone.
    const r = spawnSync('pmset', ['-g', 'assertions'], { encoding: 'utf8' })
    return r.status === 0 ? /Resources:.*\baudio-in\b/.test(r.stdout) : null
  }
  // Windows keeps the time each program last stopped using the microphone; 0 = using it now.
  const ps = `$k = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone\\NonPackaged'
if (-not (Test-Path $k)) { 'idle'; exit }
$busy = Get-ChildItem $k -ErrorAction Stop | Where-Object { $_.PSChildName -like '*OpenWhispr.exe' -and $_.GetValue('LastUsedTimeStart') -and $_.GetValue('LastUsedTimeStop') -eq 0 }
if ($busy) { 'busy' } else { 'idle' }`
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', env: winPsEnv() }).trim()
    return out === 'busy' ? true : out === 'idle' ? false : null
  } catch { return null }
}

// Why the app must not be quit now, or null. A missing spool proves nothing (speaker detection may be
// off), so without an answer from the app or the microphone the verdict is "do not quit".
export function busyReason({ app, spool, mic }) {
  if (app?.recording || spool) return 'a meeting is being recorded right now. Stop it and wait a minute, then run again.'
  if (mic || (app && app.dictation !== 'idle')) return 'the microphone is in use (a dictation or a call). Finish it, then run again.'
  if (!app && mic === null) return 'could not tell whether a meeting is being recorded. Quit OpenWhispr yourself, then run again.'
  return null
}

export const whyBusy = async (os) => busyReason({ app: await appState(), spool: spoolIsWritten(), mic: micInUse(os) })
