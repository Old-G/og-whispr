// The app must not be quit while something is recorded.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { mac, sandbox } from './helpers/cli.mjs'

const idle = { recording: false, dictation: 'idle' }
const verdict = async (facts) => (await import('../lib/recording.mjs')).busyReason({ app: idle, spool: false, mic: false, ...facts })

test('a meeting without an audio spool is still a meeting', async () => {
  assert.match(await verdict({ app: { recording: true, dictation: 'idle' } }), /meeting is being recorded/)
})
test('dictation, a spool or a busy microphone stop the quit', async () => {
  assert.match(await verdict({ app: { recording: false, dictation: 'recording' } }), /microphone is in use/)
  assert.match(await verdict({ spool: true }), /meeting is being recorded/)
  assert.match(await verdict({ app: null, mic: true }), /microphone is in use/)
})
test('no answer from anyone means do not quit', async () => {
  assert.match(await verdict({ app: null, mic: null }), /could not tell/)
})
test('idle app, or an unpatched app with a silent microphone, may be quit', async () => {
  assert.equal(await verdict({}), null)
  assert.equal(await verdict({ mic: null }), null)
  assert.equal(await verdict({ app: null }), null)
})

// The whole path, without --yes, so nothing is ever quit: `pgrep` and `pmset` are stubs that report a
// running app and a silent microphone, there is no spool, only the app knows about the meeting.
test('the CLI asks the running app', { skip: !mac && 'macOS stubs' }, async (t) => {
  const box = sandbox(t)
  for (const [name, body] of [['pgrep', 'exit 0'], ['pmset', 'echo idle'], ['osascript', 'exit 1']]) {
    writeFileSync(join(box.bin, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(box.bin, name), 0o755)
  }
  mkdirSync(join(box.data, 'backups/one'), { recursive: true })
  const bridge = (recording) => `
    import { createServer } from 'node:http'
    const s = createServer((q, r) => r.end(JSON.stringify(q.url === '/v1/og/state' && q.headers.authorization === 'Bearer t' ? { data: { recording: ${recording}, dictation: 'idle' } } : {})))
    s.listen(0, '127.0.0.1', () => console.log(s.address().port))`
  const withApp = async (recording) => {
    const app = spawn(process.execPath, ['--input-type=module', '-e', bridge(recording)], { stdio: ['ignore', 'pipe', 'inherit'] })
    try {
      const port = Number(await new Promise((r) => app.stdout.once('data', (d) => r(String(d)))))
      mkdirSync(join(box.home, '.openwhispr'), { recursive: true })
      writeFileSync(join(box.home, '.openwhispr/cli-bridge.json'), JSON.stringify({ port, token: 't' }))
      return box.run(['rollback'], { env: { TMPDIR: box.home } })
    } finally { app.kill() }
  }
  const busy = await withApp(true)
  assert.equal(busy.status, 11, busy.out)
  assert.match(busy.out, /meeting is being recorded/)
  assert.equal((await withApp(false)).status, 10)
})
