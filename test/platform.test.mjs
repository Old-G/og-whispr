import assert from 'node:assert/strict'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { platform } from '../lib/platform.mjs'
import { mac, sandbox } from './helpers/cli.mjs'

// `pgrep` and `osascript` are stubs: the "app" ignores the first request to quit and obeys the second.
test('an app that loses the first request to quit is asked again', { skip: !mac && 'macOS only' }, async (t) => {
  const { bin } = sandbox(t)
  const asked = join(bin, 'asked')
  const stub = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755) }
  stub('osascript', `echo x >> "${asked}"`)
  stub('pgrep', `[ "$(cat "${asked}" 2>/dev/null | wc -l)" -lt 2 ]`)
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path })
  process.env.PATH = bin + delimiter + path
  await platform().quit()
  assert.ok(existsSync(asked))
  assert.equal(readFileSync(asked, 'utf8').trim().split('\n').length, 2)
})
