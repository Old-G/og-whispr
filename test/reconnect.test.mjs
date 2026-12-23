// Runs the patched reconnect function from a real app.asar with stub sockets: no app, network or sound.
// OG_TEST_ASAR: a clean app.asar (see test/fetch-asar.mjs).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { plan } from '../lib/patches.mjs'
import { listFiles, readFile, readHeader } from '../lib/asar.mjs'
const asar = process.env.OG_TEST_ASAR
const skip = !asar && 'OG_TEST_ASAR is not set'
const rel = 'src/helpers/ipcHandlers.js'
function reconnectCode() {
  const { header, dataStart } = readHeader(asar)
  const src = (plan(asar).find((t) => t.rel === rel).data || readFile(asar, dataStart, new Map(listFiles(header)).get(rel))).toString('utf8').replaceAll('\r\n', '\n')
  const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); if (a < 0 || b < 0) throw new Error('not found: ' + from); return src.slice(a, b) }
  return cut('const resetMeetingReconnectAudio = ', 'const buildGatewaySpeakerDiarizationOptions') + cut('const reconnectMeetingStreams = ', '// Runs inside a start the policy already allowed')
}
const code = skip ? '' : reconnectCode()

function world(failTimes) {
  let left = failTimes
  class Stream {
    constructor() { this.isConnected = false; this.got = [] }
    async connect() { if (left-- > 0) throw new Error('ENETUNREACH'); this.isConnected = true }
    async disconnect() { this.isConnected = false }
  }
  const win = { isDestroyed: () => false, webContents: { send() {} } }
  const make = new Function('env', `with (env) { return function () {
    let meetingReconnectPromise = null, meetingReconnectCount = 0, meetingReconnectedAt = 0, cancelMeetingReconnect = null, meetingTranscriptIncomplete = false
    let meetingReconnectAudioBuffers = { mic: [], system: [] }, meetingReconnectAudioBytes = { mic: 0, system: 0 }, meetingReconnectReplaySources = new Set()
    const MAX_MEETING_RECONNECTS = 40, MEETING_RECONNECT_STABLE_MS = 10000, MEETING_RECONNECT_BUFFER_MAX_BYTES = 28800000
    ${code}
    return { reconnect: reconnectMeetingStreams, queue: queueMeetingReconnectAudio, cancel: () => { const c = cancelMeetingReconnect; cancelMeetingReconnect = null; c?.() } } } }`)
  const self = { _meetingMicStreaming: new Stream(), _meetingSystemStreaming: new Stream() }
  const env = {
    meetingLocalMode: false, meetingConnectionWin: win, meetingConnectionOptions: { provider: 'openai-realtime', mode: 'byok' }, meetingConnectionKey: 'k',
    debugLogger: { info() {}, warn() {}, error() {}, debug() {} }, MEETING_STREAM_SAMPLE_RATE: 24000,
    resolveEnterpriseMeetingOptions: async (e, o) => o, getMeetingConnectionKey: () => 'k', getMeetingStreamingClient: () => Stream, attachMeetingStreamingHandlers() {},
    enterpriseMeetingConnectOptions: async () => ({}), fetchRealtimeToken: async (e, o, n) => (n ? ['s', 's'] : 's'), withMeetingSourceConnectOpts: (o) => o, assertMeetingAllowed() {},
    sendMeetingStreamingAudio: (s, b) => { if (!s.isConnected) return false; s.got.push(b.toString()); return true },
    drainMeetingStream() {}, isAudioPolicyRefusal: () => false, isSignInRefusal: () => false,
    setTimeout: (f, ms) => setTimeout(f, ms / 100)
  }
  return { self, api: make(env).call(self) }
}

test('both sockets drop, attempts fail, audio keeps coming: nothing is lost', { skip }, async () => {
  const { self, api } = world(6)
  const sys = api.reconnect.call(self, { failedSource: 'system' }), mic = api.reconnect.call(self, { failedSource: 'mic' })
  // Like the app: into the live socket, into the queue while there is none.
  const capture = (source, stream, text) => (stream?.isConnected ? stream.got.push(text) : api.queue(source, Buffer.from(text)))
  const sent = []
  for (let i = 0; i < 40; i++) {
    capture('system', self._meetingSystemStreaming, 's' + i)
    capture('mic', self._meetingMicStreaming, 'm' + i)
    sent.push(i)
    await new Promise((r) => setTimeout(r, 5))
  }
  assert.deepEqual(await Promise.all([sys, mic]), [true, true])
  assert.ok(self._meetingSystemStreaming.isConnected && self._meetingMicStreaming.isConnected)
  assert.deepEqual(self._meetingSystemStreaming.got, sent.map((i) => 's' + i))
  assert.deepEqual(self._meetingMicStreaming.got, sent.map((i) => 'm' + i))
})

test('stop during an outage ends the retries', { skip }, async () => {
  const { self, api } = world(1e9)
  const p = api.reconnect.call(self, { failedSource: 'system' })
  await new Promise((r) => setTimeout(r, 60))
  api.cancel()
  assert.notEqual(await Promise.race([p, new Promise((r) => setTimeout(() => r('hang'), 1000))]), 'hang')
})
