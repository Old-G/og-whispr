// Our patches to OpenWhispr's app.asar. Each patch is idempotent: an applied patch is skipped,
// a patch whose anchor is gone (a new app version changed the code) fails loudly instead of guessing.
//
//   models  - add GPT-6 family models missing from the OpenAI model registry, so the app stops
//             repointing them to gpt-6-astra on launch.
//   retry   - retry the BYOK transcription request up to 5 times (backoff ~30 s) on a network-level
//             failure (TypeError) or HTTP 408/5xx.
//   stop    - a second press of the meeting hotkey stops the live recording (vendor only reopens
//             its note).
//   long    - long meetings (reconnect, replay, kept audio) and what our CLI needs from the app
//             (recording state, setup channel).
import { listFiles, readFile, readHeader, writePatched } from './asar.mjs'

const MODELS = [
  ['gpt-6.1-terra', 'GPT-6.1 Terra', 'Balanced GPT-6.1 model for everyday work, 1M context'],
  ['gpt-6.1-sol', 'GPT-6.1 Sol', 'Near-Astra performance at lower cost, 1M context'],
  ['gpt-6-sol', 'GPT-6 Sol', 'Mid-tier GPT-6 model for everyday work, 1M context'],
  ['gpt-6-luna', 'GPT-6 Luna', 'Fastest and lowest-cost GPT-6 model for focused, high-volume tasks']
]

function patchRegistryJson(text) {
  const d = JSON.parse(text)
  const openai = d.cloudProviders.find((p) => p.id === 'openai')
  const ids = openai.models.map((m) => m.id)
  if (!ids.includes('gpt-6-astra')) throw new Error('modelRegistryData.json: gpt-6-astra not found')
  const missing = MODELS.filter(([id]) => !ids.includes(id))
  if (!missing.length) return null
  const at = ids.indexOf('gpt-6-astra') + 1
  openai.models.splice(
    at,
    0,
    ...missing.map(([id, name, description]) => ({
      id, name, description,
      tokenParam: 'max_completion_tokens', supportsTemperature: false, supportsVision: true
    }))
  )
  return JSON.stringify(d, null, 2) + '\n'
}

function patchPolicyJs(text) {
  const missing = MODELS.filter(([id]) => !text.includes(`id:\`${id}\``))
  if (!missing.length) return null
  // The literal may hold nested objects and `id` may sit after name/description: find the id,
  // walk back to the object's `{`, then forward to its matching `}`.
  const at = text.indexOf('id:`gpt-6-astra`,')
  if (at < 0) throw new Error('model bundle: gpt-6-astra literal not found')
  let depth = 0
  let start = at
  for (; start >= 0; start--) {
    depth += text[start] === '}' ? 1 : text[start] === '{' ? -1 : 0
    if (depth < 0) break
  }
  if (start < 0) throw new Error('model bundle: gpt-6-astra literal has no opening brace')
  depth = 0
  let end = start
  for (; end < text.length; end++) {
    depth += text[end] === '{' ? 1 : text[end] === '}' ? -1 : 0
    if (depth === 0) break
  }
  if (end >= text.length) throw new Error('model bundle: gpt-6-astra literal not closed')
  const extra = missing
    .map(([id, name, desc]) =>
      `,{id:\`${id}\`,name:\`${name}\`,description:\`${desc}\`,tokenParam:\`max_completion_tokens\`,supportsTemperature:!1,supportsVision:!0}`)
    .join('')
  return text.slice(0, end + 1) + extra + text.slice(end + 1)
}

// Minified names change between releases, so the anchor is matched by shape and the replacement
// reuses whatever names it captured.
const RETRY_ANCHOR = new RegExp(
  String.raw`try\{(?<res>[\w$]+)=await fetch\((?<url>[\w$]+),(?<opts>\{method:\`POST\`,[^{}]*?signal:(?<ctl>[\w$]+)\.signal\})\)\}` +
  String.raw`catch\(e\)\{throw (?<wrap>[\w$]+)\(e,(?<ctx>[\w$]+)\)\}` +
  String.raw`(?=(?:if\([^;]{0,120}?\)throw [^;]{0,120};)?` +
  // Up to 1.12.7 the request is inline; since 1.12.8 it is a function that returns the response.
  String.raw`(?:let [\w$]+=\k<res>|return \k<res>\},(?<out>[\w$]+)=await [\w$]+\(\),[\w$]+=\k<out>)` +
  String.raw`\.headers\.get\(\`content-type\`\)\|\|\`\`;` +
  String.raw`if\((?<log>[\w$]+)\.debug\(\`Transcription API response received\`)`,
  'g'
)
const RETRY_MARK = '[owpatch3] transcription request failed'
const retryCode = ({ res, url, opts, ctl, wrap, ctx, log }) =>
  `for(let __n=0;;__n++){let __e=null;` +
  `try{${res}=await fetch(${url},${opts})}catch(e){__e=e}` +
  `if(__e){if(__e?.name===\`AbortError\`||${ctl}.signal.aborted||!(__e instanceof TypeError)||__n>=5)throw ${wrap}(__e,${ctx})}` +
  `else if(__n>=5||!(${res}.status===408||${res}.status>=500&&${res}.status<600))break;` +
  `else await ${res}.text().catch(()=>{});` +
  `${log}.warn(\`${RETRY_MARK}, retry \${__n+1}\`,{error:__e?.message,status:__e?null:${res}.status},\`transcription\`);` +
  `await new Promise(__r=>setTimeout(__r,[1e3,2e3,4e3,8e3,15e3][__n]));` +
  `${ctl}.signal.throwIfAborted()}`

export function patchRetryJs(text) {
  if (text.includes(RETRY_MARK)) return null
  const found = [...text.matchAll(RETRY_ANCHOR)]
  if (found.length !== 1) throw new Error(`index: transcription fetch anchor found ${found.length} times, expected 1`)
  const m = found[0]
  return text.slice(0, m.index) + retryCode(m.groups) + text.slice(m.index + m[0].length)
}

const STOP_MARK = 'owpatch:hotkey-stop'
const STOP_ANCHOR = 'if (this._recordingSession) return this._showActiveRecordingNote(options);'
const STOP_NEW = `if (this._recordingSession) {
      // owpatch:hotkey-stop
      if (options?.startSource === "hotkey") {
        const { sessionId, noteId, ownerWebContents } = this._recordingSession;
        debugLogger.info("Meeting hotkey pressed during a recording: stopping it", { noteId }, "meeting");
        try {
          ownerWebContents.send("meeting-stop-requested", { sessionId });
          return;
        } catch (error) {
          debugLogger.error("Hotkey stop failed", { error: error?.message }, "meeting");
        }
      }
      return this._showActiveRecordingNote(options);
    }`

function patchStopJs(text) {
  if (text.includes(STOP_MARK)) return null
  // Windows builds may carry CRLF; match the anchor as is either way.
  const n = text.split(STOP_ANCHOR).length - 1
  if (n !== 1) throw new Error(`meetingDetectionEngine: hotkey-stop anchor found ${n} times, expected 1`)
  return text.replace(STOP_ANCHOR, STOP_NEW)
}

// Exact-text replacements for long meetings (1–2 h). `mark` makes each idempotent.
// Windows builds ship the same sources with CRLF line endings: match and write in the file's own EOL.
// A mark may end with a version (`ogpatch:name/2`): an app that carries an older version of the patch
// cannot be patched over, it is reported as outdated and `update` reinstalls the clean release.
class Outdated extends Error {}
const replaceOnce = (file, mark, anchorLf, replacementLf) => (text) => {
  if (text.includes(mark)) return null
  if (text.includes(mark.replace(/\/\d+$/, ''))) throw new Outdated(`${file}: older version of ${mark}`)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const anchor = anchorLf.replaceAll('\n', eol)
  const replacement = replacementLf.replaceAll('\n', eol)
  const n = text.split(anchor).length - 1
  if (n !== 1) throw new Error(`${file}: anchor for ${mark} found ${n} times, expected 1`)
  return text.replace(anchor, () => replacement)
}

// A dropped realtime socket got ONE reconnect attempt; if it failed (Wi-Fi blip, wake from sleep
// before the network is up) the recording stopped. Retry for 10 minutes instead. The loop lives
// INSIDE reconnectMeetingStreams: its failure branch drops the stream and the queued audio, so
// retrying from outside brought back only the mic and lost the other side of the call.
const RECONNECT_LOOP_ANCHOR = `        cancelMeetingReconnect = discardReplacements;

        try {
          const tokenEvent = { sender: win.webContents };`
const RECONNECT_LOOP_NEW = `        // ogpatch:meeting-reconnect-loop
        const __ogStarted = Date.now();
        for (let __ogTry = 1; ; __ogTry++) {
        cancelMeetingReconnect = discardReplacements;

        try {
          const tokenEvent = { sender: win.webContents };`
const RECONNECT_WAIT_ANCHOR = `          const canRestoreOld =
            restoreOldOnFailure &&`
const RECONNECT_WAIT_NEW = `          // ogpatch:meeting-reconnect-wait
          const __ogOldAlive =
            restoreOldOnFailure &&
            (!reconnectMic || !!oldMic?.isConnected) &&
            (!reconnectSystem || !oldSystem || oldSystem.isConnected);
          if (
            !__ogOldAlive &&
            !error?.fatal &&
            !isSignInRefusal(error) &&
            options.provider !== "enterprise-realtime" &&
            Date.now() - __ogStarted < 600e3
          ) {
            debugLogger.warn("[ogpatch] meeting reconnect retry", { attempt: __ogTry }, "meeting");
            await new Promise((r) => setTimeout(r, Math.min(15e3, 2e3 * __ogTry)));
            if (!isCurrent() || win.isDestroyed()) return true;
            continue;
          }

          const canRestoreOld =
            restoreOldOnFailure &&`
const RECONNECT_END_ANCHOR = `          if (cancelMeetingReconnect === discardReplacements) cancelMeetingReconnect = null;
        }
      })();`
const RECONNECT_END_NEW = `          if (cancelMeetingReconnect === discardReplacements) cancelMeetingReconnect = null;
        }
        } // ogpatch:meeting-reconnect-end
      })();`

// The app kept no meeting audio: the raw PCM spool exists only for speaker diarization and is
// deleted afterwards. Move it to <userData>/og-meeting-audio instead of deleting it (kept 14 days),
// so `og-whispr recover` can re-transcribe a meeting whose live transcript broke off. The spool is
// written while speaker detection is on (the app default; the installer keeps it on): raw PCM16
// mono 24 kHz, ow-diarize-raw-<ms>-<random>-r<recording id>.pcm (system audio) and
// ow-diarize-raw-mic-<ms>-… (mic). The id is the app's own recording session: it ties the files of one
// meeting together, however close to another meeting it started.
const KEEP_AUDIO_FN = `// ogpatch:keep-meeting-audio/2
function __ogMeetingAudioDir() {
  return path.join(app.getPath("userData"), "og-meeting-audio");
}

// Expiry does not wait for the next recording: at start and every 6 hours.
function __ogExpireMeetingAudio() {
  const dir = __ogMeetingAudioDir();
  const cutoff = Date.now() - 14 * 864e5;
  let names = [];
  try { names = fs.readdirSync(dir); } catch {}
  for (const f of names) {
    if (!/^ow-diarize-raw-.*\\.pcm$/.test(f)) continue;
    try { const p = path.join(dir, f); if (fs.statSync(p).mtimeMs < cutoff) fs.unlinkSync(p); } catch {}
  }
}
app?.whenReady?.().then(() => {
  __ogExpireMeetingAudio();
  setInterval(__ogExpireMeetingAudio, 6 * 36e5).unref();
});

function __ogKeepMeetingAudio(filePath) {
  try {
    if (!filePath || !/^ow-diarize-raw-/.test(path.basename(filePath)) || !fs.existsSync(filePath)) return false;
    const dir = __ogMeetingAudioDir();
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, path.basename(filePath));
    try { fs.renameSync(filePath, dest); } catch { fs.copyFileSync(filePath, dest); fs.unlinkSync(filePath); }
    debugLogger.info("[ogpatch] meeting audio kept", { dest }, "meeting");
    return true;
  } catch (error) {
    debugLogger.warn("[ogpatch] keeping meeting audio failed", { error: error.message });
    return false;
  }
}

async function removeTemporaryAudio(filePath) {
  if (__ogKeepMeetingAudio(filePath)) return { success: true };
  for (let attempt = 0; ; attempt++) {`

// Recording and hotkeys as the app itself sees them. _userRecording covers a meeting that is still
// connecting; it is shared with dictation, which `dictation` tells apart.
const STATE_ROUTE = `      // ogpatch:state/1
      exact("GET", "/v1/og/state", () => {
        const wm = requireWindowManager();
        const engine = ipc.meetingDetectionEngine;
        const dictation = wm.getDictationLifecycleState?.() ?? "idle";
        const slot = (name) => wm.hotkeyManager?.getSlotHotkey?.(name) ?? null;
        return {
          data: {
            recording: Boolean(engine?._recordingSession || (engine?._userRecording && dictation === "idle")),
            dictation,
            hotkeys: { dictation: slot("dictation"), message: slot("translation"), meeting: slot("meeting") },
          },
        };
      }),
      exact("GET", "/v1/dictation/status", () => {
`

// The app's end of lib/channel.mjs. It only connects out, once, and only when our CLI left a fresh
// request in userData right before starting the app.
export const SETUP_CHANNEL_FN = `// ogpatch:setup-channel/1
function __ogSetupChannel() {
  const { app, BrowserWindow } = require("electron");
  if (!app?.getPath) return;
  const file = path.join(app.getPath("userData"), "og-setup.json");
  let request;
  try {
    request = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.unlinkSync(file);
  } catch {
    return;
  }
  if (!(Date.now() < request.until)) return;
  const socket = require("net").connect(request.path);
  const send = (message) => {
    if (!socket.destroyed) socket.write(JSON.stringify(message) + "\\n");
  };
  const run = async ({ id, code }) => {
    try {
      const win = BrowserWindow.getAllWindows().find(
        (w) => !w.isDestroyed() && /index\\.html(#.*)?$/.test(w.webContents.getURL())
      );
      if (!win) throw new Error("the main window is not open");
      send({ id, value: await win.webContents.executeJavaScript(code) });
    } catch (error) {
      send({ id, error: String(error?.message ?? error) });
    }
  };
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("connect", () => send({ token: request.token }));
  socket.on("error", (error) => debugLogger.warn("[ogpatch] setup channel", { error: error.message }));
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (let i; (i = buffer.indexOf("\\n")) >= 0; ) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      void run(JSON.parse(line));
    }
  });
}

class CliBridge {
`

const IPC = 'src/helpers/ipcHandlers.js'
const BRIDGE = 'src/helpers/cliBridge.js'
const TURNS = 'src/helpers/openaiLiveMeetingTurns.js'
const REALTIME = 'src/helpers/openaiRealtimeStreaming.js'
const LONG_MEETING_PATCHES = [
  [IPC, replaceOnce(IPC, 'ogpatch:keep-meeting-audio/2',
    'async function removeTemporaryAudio(filePath) {\n  for (let attempt = 0; ; attempt++) {',
    KEEP_AUDIO_FN)],
  [IPC, replaceOnce(IPC, 'ogpatch:keep-mic-audio',
    '      for (const stalePath of cleanupPcmPaths) {\n        fs.unlink(stalePath, () => {});\n      }',
    '      for (const stalePath of cleanupPcmPaths) {\n        // ogpatch:keep-mic-audio\n        if (!__ogKeepMeetingAudio(stalePath)) fs.unlink(stalePath, () => {});\n      }')],
  [IPC, replaceOnce(IPC, 'ogpatch:recording-id/1',
    '      const recordingSessionId = options.sessionId;\n',
    '      const recordingSessionId = options.sessionId;\n      // ogpatch:recording-id/1\n      this._ogRecordingId = String(recordingSessionId ?? "").replace(/[^a-z0-9]/gi, "") || Date.now().toString(36);\n')],
  [IPC, replaceOnce(IPC, 'ogpatch:recording-name/1',
    '${Math.random().toString(36).slice(2, 8)}.pcm`;\n',
    '${Math.random().toString(36).slice(2, 8)}${this._ogRecordingId ? `-r${this._ogRecordingId}` : ""}.pcm`; // ogpatch:recording-name/1\n')],
  // What our CLI asks the running app, through its own token-protected bridge.
  [BRIDGE, replaceOnce(BRIDGE, 'ogpatch:state/1', '      exact("GET", "/v1/dictation/status", () => {\n', STATE_ROUTE)],
  [BRIDGE, replaceOnce(BRIDGE, 'ogpatch:setup-channel/1', 'class CliBridge {\n', SETUP_CHANNEL_FN)],
  [BRIDGE, replaceOnce(BRIDGE, 'ogpatch:setup-start/1',
    '    this.routes = this._buildRouteTable();\n',
    '    this.routes = this._buildRouteTable();\n    __ogSetupChannel(); // ogpatch:setup-start/1\n')],
  [IPC, replaceOnce(IPC, 'ogpatch:meeting-reconnect-loop', RECONNECT_LOOP_ANCHOR, RECONNECT_LOOP_NEW)],
  [IPC, replaceOnce(IPC, 'ogpatch:meeting-reconnect-wait', RECONNECT_WAIT_ANCHOR, RECONNECT_WAIT_NEW)],
  [IPC, replaceOnce(IPC, 'ogpatch:meeting-reconnect-end', RECONNECT_END_ANCHOR, RECONNECT_END_NEW)],
  // Separate drops within one meeting count against this cap (reset after 10 s of a stable socket).
  [IPC, replaceOnce(IPC, 'ogpatch:reconnect-cap',
    'const MAX_MEETING_RECONNECTS = 5;',
    'const MAX_MEETING_RECONNECTS = 40; // ogpatch:reconnect-cap')],
  // Audio kept for replay while a socket is down: 30 s → 10 min per source (~19 MB at 16 kHz).
  [IPC, replaceOnce(IPC, 'ogpatch:reconnect-buffer',
    'const MEETING_RECONNECT_BUFFER_MAX_BYTES = MEETING_STREAM_SAMPLE_RATE * 2 * 30;',
    'const MEETING_RECONNECT_BUFFER_MAX_BYTES = MEETING_STREAM_SAMPLE_RATE * 2 * 600; // ogpatch:reconnect-buffer')],
  // Silence fallback stopped a meeting after 60 s of quiet on both channels (a long screen share,
  // a break). 10 min instead; the "call app released the mic" stop is unchanged.
  ['src/helpers/meetingAutoEndController.js', replaceOnce('meetingAutoEndController.js', 'ogpatch:silence-window',
    'const SILENCE_WINDOW_MS = 60_000;',
    'const SILENCE_WINDOW_MS = 600_000; // ogpatch:silence-window')],
  // Never download an update by itself: a vendor update would replace the patched app.asar.
  // Updates go through `og-whispr update` (re-applies the patches). Manual "update" in the app's
  // sidebar still works, but drops our patches until the next `og-whispr update`.
  ['src/updater.js', replaceOnce('updater.js', 'ogpatch:no-auto-update',
    '  _automaticUpdatesEnabled() {\n    return this.policyReady && this._automaticUpdatesSelected();\n  }',
    '  _automaticUpdatesEnabled() {\n    return false; // ogpatch:no-auto-update\n  }')],
  // A half-dead network keeps the socket "open" for up to 30 s: audio went into it, no text came
  // back, and the replay covered only what was captured after the close. Keep every sent chunk
  // until its turn is transcribed and put the unanswered ones at the head of the replay. A turn that
  // failed or timed out (text === null) gave no text: its audio stays. No more than 10 minutes of audio.
  [TURNS, replaceOnce(TURNS, 'ogpatch:turn-bytes',
    '      eventId: randomUUID(),\n',
    '      eventId: randomUUID(),\n      ogStart: this.startBytes, // ogpatch:turn-bytes\n      ogEnd: this.endBytes,\n')],
  [TURNS, replaceOnce(TURNS, 'ogpatch:turn-settled/2',
    '    clearTimeout(turn.timer);\n    turn.settled = true;\n    turn.text = text;',
    '    clearTimeout(turn.timer);\n    if (text !== null) this.onSettled?.(turn); // ogpatch:turn-settled/2\n    turn.settled = true;\n    turn.text = text;')],
  [REALTIME, replaceOnce(REALTIME, 'ogpatch:sent-reset',
    '        : null;\n\n    const url = "wss://api.openai.com/v1/realtime?intent=transcription";',
    '        : null;\n    // ogpatch:sent-reset\n    this._ogSent = [];\n    if (this.liveMeetingTurns) {\n      this.liveMeetingTurns.onSettled = ({ ogStart, ogEnd }) => {\n        this._ogSent = this._ogSent.filter(({ end }) => end <= ogStart || end > ogEnd);\n      };\n    }\n\n    const url = "wss://api.openai.com/v1/realtime?intent=transcription";')],
  [REALTIME, replaceOnce(REALTIME, 'ogpatch:sent-keep/2',
    '    this.audioBytesSent += audioBuffer.length;\n    if (audible)',
    '    this.audioBytesSent += audioBuffer.length;\n    // ogpatch:sent-keep/2\n    if (this.liveMeetingTurns) {\n      this._ogSent.push({ buffer: audioBuffer, capturedAt: at, end: this.audioBytesSent });\n      while (this.audioBytesSent - this._ogSent[0].end > this.inputRate * 2 * 600) this._ogSent.shift();\n    }\n    if (audible)')],
  [REALTIME, replaceOnce(REALTIME, 'ogpatch:sent-replay',
    '    this.coldStartBufferSize = 0;\n    return unsent;',
    '    this.coldStartBufferSize = 0;\n    // ogpatch:sent-replay\n    const unanswered = this._ogSent ?? [];\n    this._ogSent = [];\n    return [...unanswered.map(({ buffer, capturedAt }) => ({ buffer, capturedAt })), ...unsent];')],
  // Time to receive the last turns when the recording stops: 3 s → 15 s.
  ['src/helpers/openaiRealtimeStreaming.js', replaceOnce('openaiRealtimeStreaming.js', 'ogpatch:disconnect-timeout',
    'const DISCONNECT_TIMEOUT_MS = 3000;',
    'const DISCONNECT_TIMEOUT_MS = 15000; // ogpatch:disconnect-timeout')]
]

// Returns [{ name, rel, data: Buffer|null, outdated }] — data null means already applied; outdated:
// an older version of our patch is in the file, only a clean release can take the new one.
export function plan(asarPath) {
  const { header, dataStart } = readHeader(asarPath)
  const files = new Map(listFiles(header))
  const read = (rel) => readFile(asarPath, dataStart, files.get(rel))
  const todo = []
  const run = (name, rel, fn) => {
    try {
      const out = fn(read(rel).toString('utf8'))
      todo.push({ name, rel, data: out == null ? null : Buffer.from(out, 'utf8') })
    } catch (e) {
      if (!(e instanceof Outdated)) throw e
      todo.push({ name, rel, data: null, outdated: true })
    }
  }
  const bundles = (re, needle) =>
    [...files.keys()].filter(
      (r) => re.test(r) && !files.get(r).unpacked && read(r).includes(needle)
    )

  run('models', 'src/models/modelRegistryData.json', patchRegistryJson)
  const policy = bundles(/^src\/dist\/assets\/[^/]+\.js$/, 'id:`gpt-6-astra`,supportsVision')
  if (policy.length !== 1) throw new Error(`expected one JS bundle with the gpt-6-astra literal, found ${policy}`)
  run('models', policy[0], patchPolicyJs)
  const index = bundles(/^src\/dist\/assets\/index-[^/]+\.js$/, 'processWithOpenAIAPI')
  if (index.length !== 1) throw new Error(`expected one index bundle with processWithOpenAIAPI, found ${index}`)
  run('retry', index[0], patchRetryJs)
  run('stop', 'src/helpers/meetingDetectionEngine.js', patchStopJs)
  // Several patches can touch one file: chain them on the file's text, one entry per file.
  const byFile = new Map()
  for (const [rel, fn] of LONG_MEETING_PATCHES) byFile.set(rel, [...(byFile.get(rel) || []), fn])
  for (const [rel, fns] of byFile) {
    run('long', rel, (text) => {
      let cur = text
      let changed = false
      for (const fn of fns) {
        const out = fn(cur)
        if (out != null) { cur = out; changed = true }
      }
      return changed ? cur : null
    })
  }
  return todo
}

// Files that still need our patches.
export const missing = (asarPath) => plan(asarPath).filter((t) => t.data || t.outdated)

export function apply(asarPath, { check = false, log = console.log } = {}) {
  const todo = plan(asarPath)
  const old = todo.filter((t) => t.outdated)
  if (old.length) throw new Error(`older patches in ${old.map((t) => t.rel)}: a clean release is needed, run \`update --yes\``)
  for (const { name, rel, data } of todo) {
    log(`${name.padEnd(6)} ${rel}: ${data == null ? 'already applied' : check ? 'will patch' : 'patching'}`)
  }
  const pending = todo.filter((t) => t.data)
  if (check || !pending.length) return { changed: [], todo }
  writePatched(asarPath, pending)
  const left = missing(asarPath)
  if (left.length) throw new Error(`verify failed, still unpatched: ${left.map((t) => t.rel)}`)
  return { changed: pending.map((t) => t.rel), todo }
}
