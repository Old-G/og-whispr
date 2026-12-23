// `og-whispr claude` from a folder with spaces: what does the claude CLI really receive?
import assert from 'node:assert/strict'
import { chmodSync, cpSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { ROOT, sandbox, win } from './helpers/cli.mjs'

test('the MCP server path reaches the claude CLI in one piece', (t) => {
  const box = sandbox(t)
  const root = join(box.home, 'My Projects', 'og whispr')
  for (const d of ['bin', 'lib', 'claude', 'profile']) cpSync(join(ROOT, d), join(root, d), { recursive: true })
  const log = join(box.home, 'calls.jsonl')
  const record = join(box.bin, 'record.cjs')
  writeFileSync(record, `require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n'); process.exit(process.argv[3] === 'get' ? 1 : 0)`)
  if (win) writeFileSync(join(box.bin, 'claude.cmd'), `@"${process.execPath}" "${record}" %*\r\n`)
  else {
    writeFileSync(join(box.bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${record}" "$@"\n`)
    chmodSync(join(box.bin, 'claude'), 0o755)
  }
  const r = box.run(['claude'], { root })
  assert.equal(r.status, 0, r.out)
  const add = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((a) => a[1] === 'add')
  assert.deepEqual(add.slice(0, -1), ['mcp', 'add', '--scope', 'user', 'openwhispr', '--', 'node'])
  assert.match(add.at(-1), /My Projects.og whispr.claude.mcp.openwhispr.server\.mjs$/)
})

test('Windows command line', async () => {
  const { cliCall, cmdLine } = await import('../lib/shell.mjs')
  assert.equal(cmdLine('claude', ['mcp', 'get', 'x']), 'claude mcp get x')
  assert.equal(cmdLine('claude', ['--', 'node', 'C:\\Users\\Ann Lee\\s.mjs']), 'claude -- node "C:\\Users\\Ann Lee\\s.mjs"')
  assert.equal(cmdLine('claude', ['C:\\a&b\\s.mjs']), 'claude "C:\\a&b\\s.mjs"')
  assert.deepEqual(cliCall('win32', 'claude', ['a b'], { encoding: 'utf8' }), ['claude "a b"', [], { encoding: 'utf8', shell: true }])
  assert.deepEqual(cliCall('darwin', 'claude', ['a b'], {}), ['claude', ['a b'], {}])
})
