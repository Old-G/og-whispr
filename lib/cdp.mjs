// Minimal Chrome DevTools Protocol client: run an async function inside the OpenWhispr main window.
// The app is launched with --remote-debugging-port=<CDP_PORT> on 127.0.0.1 only for setup.
import { CDP_PORT } from './platform.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function pages() {
  const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json`)
  return r.json()
}

export async function waitForApp(timeoutMs = 180_000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    try {
      const main = (await pages()).find(isMain)
      if (main) { await sleep(4000); return }
    } catch {}
    await sleep(1000)
  }
  throw new Error('OpenWhispr did not come up with the debug port (macOS: blocked by Gatekeeper? Windows: SmartScreen?)')
}

export async function isUp() {
  try { return !!(await pages()).find(isMain) } catch { return false }
}

const isMain = (p) => p.type === 'page' && /index\.html(#.*)?$/.test(p.url)

// fn: a function source `async (arg) => {...}` evaluated in the main window with `arg` (JSON).
export async function evaluate(fn, arg = null) {
  const main = (await pages()).find(isMain)
  if (!main) throw new Error('OpenWhispr main window not found')
  const ws = new WebSocket(main.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  const expression = `(${fn})(${JSON.stringify(arg)}).then((v) => JSON.stringify(v ?? null))`
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true, timeout: 120000 } }))
  const msg = await new Promise((resolve) => {
    ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id === 1) resolve(d) }
  })
  ws.close()
  const r = msg.result
  if (r?.exceptionDetails) throw new Error(`in app: ${JSON.stringify(r.exceptionDetails).slice(0, 800)}`)
  return JSON.parse(r.result.value)
}
