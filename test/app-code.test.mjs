// Our patches on the code of a real OpenWhispr release. OG_TEST_ASAR: a clean app.asar
// (test/fetch-asar.mjs downloads one). The file is only read.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { plan } from '../lib/patches.mjs'

const require = createRequire(import.meta.url)
const asar = process.env.OG_TEST_ASAR
const skip = !asar && 'OG_TEST_ASAR is not set'
const patched = asar ? plan(asar) : []
const source = (rel) => patched.find((t) => t.rel === rel).data.toString('utf8').replaceAll('\r\n', '\n')

// A CommonJS file of the app with stubs for what it requires.
function load(rel, stubs) {
  const module = { exports: {} }
  new Function('module', 'exports', 'require', source(rel))(module, module.exports, (name) => {
    if (name in stubs) return stubs[name]
    if (name.startsWith('node:')) return require(name)
    throw new Error(`no stub for ${name}`)
  })
  return module.exports
}

test('every patch applies to the clean release', { skip }, () => {
  assert.ok(patched.length >= 10)
  assert.deepEqual(patched.filter((t) => !t.data).map((t) => t.rel), [])
})

function realtime() {
  const joiner = { joinTranscriptSegments: (s) => s.filter(Boolean).join(' ') }
  const { OpenAILiveMeetingTurns } = load('src/helpers/openaiLiveMeetingTurns.js', { '../utils/transcriptJoiner': joiner })
  const sockets = []
  class WebSocket {
    static OPEN = 1
    constructor() { this.readyState = 1; this.on_ = {}; this.sent = []; sockets.push(this) }
    on(name, f) { this.on_[name] = f }
    send(m) { this.sent.push(JSON.parse(m)) }
    close() {}
    terminate() {}
    ping() {}
  }
  const RealtimeClass = load('src/helpers/openaiRealtimeStreaming.js', {
    ws: WebSocket,
    './systemProxyWebSocket': { withSystemProxyAgent: (url, options) => options }, // since 1.12.8
    './debugLogger': { info() {}, warn() {}, error() {}, debug() {} },
    './streamingCloseError': { closedBeforeReady: (m) => new Error(m), connectTimeoutError: (m) => new Error(m), tagWebSocketError: (e) => e },
    './i18nMain': { i18nMain: { t: (k) => k } },
    '../utils/languageSupport.ts': { DEFAULT_OPENAI_REALTIME_MODEL: 'm', getHostedTranscriptionLanguageHint: () => null },
    '../utils/transcriptJoiner': joiner,
    './meetingCaptureClock': { createMeetingCaptureClock: () => new Proxy({}, { get: () => () => 0 }) },
    './meetingMicGate': { computeChunkStats: () => ({ rms: 1, peak: 1 }) },
    '../utils/audioUtils': { MEETING_MIC_ACTIVITY_RMS: 0.001, toInt16Samples: (b) => b },
    './openaiLiveMeetingTurns': { OpenAILiveMeetingTurns },
    '../models/appTranscriptionProviders.js': { isOpenAiLiveTranscribeModel: () => true }
  })
  return { Stream: RealtimeClass.OpenAIRealtimeStreaming ?? RealtimeClass, sockets }
}

const SECOND = 24000 * 2
async function meeting(t) {
  const { Stream, sockets } = realtime()
  const s = new Stream()
  void s.connect({ apiKey: 'k', manualMeetingTurns: true, model: 'live' }).catch(() => {})
  await new Promise((r) => setImmediate(r))
  t.after(() => { s.liveMeetingTurns?.close({ discard: true }); s.isDisconnecting = true; s.cleanup() })
  s.isConnected = true
  s.isConnecting = false
  s.bufferingAudio = false
  const emit = (type, rest) => sockets[0].on_.message(JSON.stringify({ type, ...rest }))
  let previous = null
  return {
    s,
    // One 10-second turn of ten chunks filled with `mark`.
    say(mark) { for (let i = 0; i < 10; i++) s.sendAudio(Buffer.alloc(SECOND, mark)) },
    acknowledge(id) { emit('input_audio_buffer.committed', { item_id: id, previous_item_id: previous }); previous = id },
    completed: (id, transcript) => emit('conversation.item.input_audio_transcription.completed', { item_id: id, transcript }),
    failed: (id) => emit('conversation.item.input_audio_transcription.failed', { item_id: id, error: {} }),
    replayed: () => [...new Set(s.takeUnsentAudio().map(({ buffer }) => buffer[0]))]
  }
}

test('audio of a failed turn is kept for the replay, a transcribed one is not', { skip }, async (t) => {
  const m = await meeting(t)
  m.say(1); m.say(2); m.say(3)
  for (const id of ['a', 'b', 'c']) m.acknowledge(id)
  m.completed('a', 'one')
  m.failed('b')
  m.completed('c', 'three')
  assert.deepEqual(m.replayed(), [2])
})

test('a turn with silence is settled, not replayed', { skip }, async (t) => {
  const m = await meeting(t)
  m.say(1)
  m.acknowledge('a')
  m.completed('a', '')
  assert.deepEqual(m.replayed(), [])
})

test('no more than 10 minutes wait for the replay', { skip }, async (t) => {
  const m = await meeting(t)
  for (let i = 0; i < 70; i++) { m.say(1 + (i % 200)); m.acknowledge(`i${i}`); m.failed(`i${i}`) }
  const bytes = m.s.takeUnsentAudio().reduce((n, { buffer }) => n + buffer.length, 0)
  assert.ok(bytes > 590 * SECOND && bytes <= 601 * SECOND, `${bytes / SECOND} s`)
})

test('kept audio expires when the app starts, without a new recording', { skip }, async (t) => {
  const userData = mkdtempSync(join(tmpdir(), 'og-test-'))
  t.after(() => rmSync(userData, { recursive: true, force: true }))
  const dir = join(userData, 'og-meeting-audio')
  mkdirSync(dir)
  const put = (name, days) => {
    writeFileSync(join(dir, name), 'x')
    const at = Date.now() / 1000 - days * 86400
    utimesSync(join(dir, name), at, at)
  }
  put('ow-diarize-raw-1-a.pcm', 15)
  put('ow-diarize-raw-2-b.pcm', 13)
  put('other.txt', 30)
  const src = source('src/helpers/ipcHandlers.js')
  const from = src.indexOf('// ogpatch:keep-meeting-audio')
  const code = src.slice(from, src.indexOf('async function removeTemporaryAudio', from))
  assert.ok(from > 0 && code.length > 100)
  new Function('app', 'fs', 'path', 'debugLogger', code)(
    { whenReady: () => Promise.resolve(), getPath: () => userData }, require('fs'), require('path'), { info() {}, warn() {} })
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(readdirSync(dir).sort(), ['other.txt', 'ow-diarize-raw-2-b.pcm'])
  assert.ok(existsSync(dir))
})

test('the recording id reaches the names of both audio files', { skip }, () => {
  const line = source('src/helpers/ipcHandlers.js').split('\n').find((l) => l.includes('const name = `ow-diarize-raw-'))
  const name = (source_, id) => new Function('source', `${line}\nreturn name`).call({ _ogRecordingId: id }, source_)
  assert.match(name('mic', 'abc1'), /^ow-diarize-raw-mic-\d+-[a-z0-9]+-rabc1\.pcm$/)
  assert.match(name('system', 'abc1'), /^ow-diarize-raw-\d+-[a-z0-9]+-rabc1\.pcm$/)
})
