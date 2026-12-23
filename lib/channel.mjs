// Private channel to the main window of a patched OpenWhispr, used only while a command runs.
// The app never listens on anything: this process opens a Unix socket in a 0700 folder (Windows:
// a named pipe with a random name), writes its address and a one-time token to
// <userData>/og-setup.json (readable by this user only) and starts the app. The app deletes the
// file, connects here and proves itself with the token. When this process ends, for any reason,
// the connection is gone and nothing stays open in the app.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const equal = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const lines = (socket, onLine) => {
  let buf = ''
  socket.setEncoding('utf8')
  socket.on('data', (d) => {
    buf += d
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      let msg
      try { msg = JSON.parse(line) } catch { socket.destroy(); return }
      onLine(msg)
    }
  })
}

let current = null

// launch: starts the app (it must not be running yet).
export async function openChannel({ userData, launch, timeoutMs = 180_000, settleMs = 4000 }) {
  closeChannel()
  const token = randomBytes(32).toString('hex')
  const win = process.platform === 'win32'
  const dir = win ? null : mkdtempSync(join(tmpdir(), 'og-whispr-')) // 0700
  const path = win ? `\\\\.\\pipe\\og-whispr-${randomBytes(16).toString('hex')}` : join(dir, 's')
  const request = join(userData, 'og-setup.json')
  const pending = new Map()
  const sockets = new Set()
  let app = null
  let connected
  const ready = new Promise((r) => { connected = r })
  const drop = () => {
    for (const { reject } of pending.values()) reject(new Error('OpenWhispr closed the setup channel'))
    pending.clear()
  }
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => { sockets.delete(socket); if (socket === app) { app = null; drop() } })
    lines(socket, (msg) => {
      if (socket !== app) {
        if (app || !equal(msg?.token, token)) { socket.destroy(); return }
        app = socket
        connected()
        return
      }
      const p = pending.get(msg.id)
      if (!p) return
      pending.delete(msg.id)
      if (msg.error !== undefined) p.reject(new Error(`in app: ${msg.error}`))
      else p.resolve(msg.value)
    })
  })
  const cleanup = () => {
    rmSync(request, { force: true })
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
  let id = 0
  const channel = {
    run: (code, ms = 120_000) => new Promise((resolve, reject) => {
      if (!app) { reject(new Error('OpenWhispr closed the setup channel')); return }
      const n = ++id
      const timer = setTimeout(() => { pending.delete(n); reject(new Error('OpenWhispr did not answer in time')) }, ms)
      const done = (f) => (v) => { clearTimeout(timer); f(v) }
      pending.set(n, { resolve: done(resolve), reject: done(reject) })
      app.write(JSON.stringify({ id: n, code }) + '\n')
    }),
    close() {
      process.off('exit', cleanup)
      for (const s of sockets) s.destroy()
      server.close()
      cleanup()
      if (current === channel) current = null
    }
  }
  current = channel
  process.on('exit', cleanup)
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(path, resolve) })
    const until = Date.now() + timeoutMs
    mkdirSync(userData, { recursive: true })
    rmSync(request, { force: true })
    writeFileSync(request, JSON.stringify({ path, token, until }), { mode: 0o600, flag: 'wx' })
    launch()
    let timer
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('OpenWhispr did not open the setup channel (macOS: blocked by Gatekeeper? Windows: SmartScreen? patches missing? run `update --yes`)')), timeoutMs)
    })
    await Promise.race([ready, late]).finally(() => clearTimeout(timer))
    // The window may still be loading: wait until its page answers.
    for (;;) {
      if (await channel.run('typeof window.electronAPI', 30_000).catch(() => null) === 'object') break
      if (Date.now() > until || !app) throw new Error('OpenWhispr main window did not load')
      await sleep(1000)
    }
    await sleep(settleMs)
  } catch (e) {
    channel.close()
    throw e
  }
}

export function closeChannel() {
  current?.close()
}

// fn: a function source `async (arg) => {...}` run in the main window with `arg` (JSON).
export async function evaluate(fn, arg = null) {
  if (!current) throw new Error('the setup channel is not open')
  const out = await current.run(`(${fn})(${JSON.stringify(arg)}).then((v) => JSON.stringify(v ?? null))`)
  return JSON.parse(out)
}
