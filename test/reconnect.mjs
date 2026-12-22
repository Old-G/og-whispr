// Runs the patched reconnect function from a real app.asar with stub sockets: no app, network or sound.
// node test/reconnect.mjs <clean or patched app.asar>
import { plan } from '../lib/patches.mjs'
import { listFiles, readFile, readHeader } from '../lib/asar.mjs'
const asar = process.argv[2]
const rel = 'src/helpers/ipcHandlers.js'
const { header, dataStart } = readHeader(asar)
const src = (plan(asar).find((t) => t.rel === rel).data || readFile(asar, dataStart, new Map(listFiles(header)).get(rel))).toString('utf8').replaceAll('\r\n', '\n')
const cut = (from, to) => { const a = src.indexOf(from), b = src.indexOf(to, a); if (a < 0 || b < 0) throw new Error('not found: ' + from); return src.slice(a, b) }
const code = cut('const resetMeetingReconnectAudio = ', 'const buildGatewaySpeakerDiarizationOptions') + cut('const reconnectMeetingStreams = ', '// Runs inside a start the policy already allowed')
let failures = 0
const check = (name, ok) => { console.log((ok ? 'ok   ' : 'FAIL ') + name); if (!ok) failures++ }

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

{ // both sockets drop, 6 failed attempts, audio keeps coming meanwhile
  const { self, api } = world(6)
  const sys = api.reconnect.call(self, { failedSource: 'system' }), mic = api.reconnect.call(self, { failedSource: 'mic' })
  const sent = []
  for (let i = 0; i < 20; i++) { api.queue('system', Buffer.from('s' + i)); api.queue('mic', Buffer.from('m' + i)); sent.push(i); await new Promise((r) => setTimeout(r, 5)) }
  const ok = await Promise.all([sys, mic])
  check('both streams recover', ok.every(Boolean) && self._meetingSystemStreaming?.isConnected && self._meetingMicStreaming?.isConnected)
  check('system audio replayed in full and in order', self._meetingSystemStreaming?.got.join() === sent.map((i) => 's' + i).join())
  check('mic audio replayed in full and in order', self._meetingMicStreaming?.got.join() === sent.map((i) => 'm' + i).join())
}
{ // stop during an outage ends the retries
  const { self, api } = world(1e9)
  const p = api.reconnect.call(self, { failedSource: 'system' })
  await new Promise((r) => setTimeout(r, 60)); api.cancel()
  check('stop ends the retries', (await Promise.race([p, new Promise((r) => setTimeout(() => r('hang'), 1000))])) !== 'hang')
}
process.exit(failures ? 1 : 0)
