// Speaker labels and times, through the real MCP server and a stub of the app's local API.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { ROOT } from './helpers/cli.mjs'

async function transcriptOf(t, segments) {
  const home = mkdtempSync(join(tmpdir(), 'og-test-'))
  const api = createServer((req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ data: { id: 1, title: 'x', transcript: typeof segments === 'string' ? segments : JSON.stringify(segments) } }))
  })
  await new Promise((r) => api.listen(0, '127.0.0.1', r))
  mkdirSync(join(home, '.openwhispr'))
  writeFileSync(join(home, '.openwhispr/cli-bridge.json'), JSON.stringify({ port: api.address().port, token: 't' }))
  const server = spawn(process.execPath, [join(ROOT, 'claude/mcp/openwhispr/server.mjs')], { env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ['pipe', 'pipe', 'inherit'] })
  t.after(async () => {
    const gone = new Promise((r) => server.once('exit', r))
    server.kill()
    await gone
    api.closeAllConnections()
    api.close()
    rmSync(home, { recursive: true, force: true })
  })
  const answer = new Promise((resolve) => createInterface({ input: server.stdout }).once('line', (l) => resolve(JSON.parse(l))))
  server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_note', arguments: { id: 1 } } }) + '\n')
  return JSON.parse((await answer).result.content[0].text).transcript.split('\n')
}

test('a stored speaker wins over the microphone channel', async (t) => {
  assert.deepEqual(await transcriptOf(t, [
    { source: 'mic', speaker: 'speaker_1', speakerName: 'Ann', timestamp: 1, text: 'a' },
    { source: 'mic', speaker: 'speaker_0', timestamp: 2, text: 'b' },
    { source: 'mic', speaker: 'speaker_2', speakerName: 'Speaker 3', speakerIsPlaceholder: true, timestamp: 3, text: 'c' },
    { source: 'mic', speaker: 'you', timestamp: 4, text: 'd' },
    { source: 'mic', timestamp: 5, text: 'e' },
    { source: 'system', timestamp: 6, text: 'f' }
  ]), ['0:00:01 Ann: a', '0:00:02 speaker 1: b', '0:00:03 speaker 3: c', '0:00:04 me: d', '0:00:05 microphone: e', '0:00:06 other: f'])
})

const T0 = 1_760_000_000_000
test('epoch milliseconds become time from the start of the recording', async (t) => {
  assert.deepEqual(await transcriptOf(t, [
    { speaker: 'you', timestamp: T0 + 5000, recordingStartTimestamp: T0, text: 'a' },
    { speaker: 'you', timestamp: T0 + 3_725_000, recordingStartTimestamp: T0, text: 'b' }
  ]), ['0:00:05 me: a', '1:02:05 me: b'])
})

test('epoch milliseconds without a recorded start count from the first line', async (t) => {
  assert.deepEqual(await transcriptOf(t, [
    { speaker: 'you', timestamp: T0, text: 'a' },
    { speaker: 'you', timestamp: T0 + 61_000, text: 'b' }
  ]), ['0:00:00 me: a', '0:01:01 me: b'])
})

test('epoch lines among relative ones keep their place', async (t) => {
  assert.deepEqual(await transcriptOf(t, [
    { speaker: 'you', timestamp: 10, text: 'a' },
    { speaker: 'you', timestamp: T0 + 12_000, text: 'b' },
    { speaker: 'you', timestamp: 20, text: 'c' },
    { speaker: 'you', timestamp: T0 + 20_000, text: 'd' }
  ]), ['0:00:10 me: a', '0:00:12 me: b', '0:00:20 me: c', '0:00:20 me: d'])
})

test('relative seconds, missing times and plain text are unchanged', async (t) => {
  assert.deepEqual(await transcriptOf(t, [
    { speaker: 'you', timestamp: 0, text: 'a' },
    { speaker: 'you', text: 'b' },
    { speaker: 'you', timestamp: 3600, text: 'c' }
  ]), ['0:00:00 me: a', 'me: b', '1:00:00 me: c'])
  assert.deepEqual(await transcriptOf(t, 'just text'), ['just text'])
})
