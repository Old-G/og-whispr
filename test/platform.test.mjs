import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { platform } from '../lib/platform.mjs'
import { mac, sandbox } from './helpers/cli.mjs'

// `pgrep`, `ps` and `osascript` are stubs; the "app" is a real process that ignores requests to quit.
function stuckApp(t) {
  const { bin } = sandbox(t)
  const stub = (name, body) => { writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`); chmodSync(join(bin, name), 0o755) }
  const app = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const ended = new Promise((r) => app.once('exit', (_, signal) => r(signal)))
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path; app.kill('SIGKILL') })
  process.env.PATH = bin + delimiter + path
  stub('osascript', `echo x >> "${join(bin, 'asked')}"`)
  stub('pgrep', `kill -0 ${app.pid} 2>/dev/null && echo ${app.pid}`)
  return { bin, stub, app, ended }
}

test('an app that does not quit when asked is ended by force', { skip: !mac && 'macOS only' }, async (t) => {
  const { bin, ended } = stuckApp(t)
  await platform().quit({ waitMs: 600 })
  assert.equal(await ended, 'SIGKILL')
  assert.equal(readFileSync(join(bin, 'asked'), 'utf8'), 'x\n')
})

test('a recording that started meanwhile stops the force', { skip: !mac && 'macOS only' }, async (t) => {
  const { app } = stuckApp(t)
  await assert.rejects(platform().quit({ waitMs: 600, recheck: async () => { throw new Error('a meeting is being recorded') } }), /being recorded/)
  assert.equal(app.exitCode ?? app.signalCode, null)
})

test('an app that is still starting is left to finish', { skip: !mac && 'macOS only' }, async (t) => {
  const { bin, stub } = stuckApp(t)
  const n = join(bin, 'n')
  stub('ps', `echo x >> "${n}"; case $(wc -l < "${n}") in *1) echo 00:02;; *2) echo 00:19;; *) echo 01-00:00:05;; esac`)
  await platform().started()
  assert.equal(readFileSync(n, 'utf8').trim().split('\n').length, 3)
})
