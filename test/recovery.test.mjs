// `recover` on real files in a throwaway home; only the OpenAI answer is a stub.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { sandbox } from './helpers/cli.mjs'

// Answers with the first sample of the uploaded audio, so a line shows which file it came from.
const OPENAI = `globalThis.fetch = async (url, { body }) => {
  const wav = Buffer.from(await body.get('file').arrayBuffer())
  return new Response(JSON.stringify({ segments: [{ start: 0, text: 'audio-' + wav.readInt16LE(44) }] }))
}`
const START = Date.now() - 3600e3

function kept(t, files) {
  const box = sandbox(t)
  const dir = join(box.userData, 'og-meeting-audio')
  mkdirSync(dir, { recursive: true })
  for (const [name, sample, ageDays = 0] of files) {
    const pcm = Buffer.alloc(4800)
    pcm.writeInt16LE(sample)
    writeFileSync(join(dir, name), pcm)
    const at = Date.now() / 1000 - ageDays * 86400
    utimesSync(join(dir, name), at, at)
  }
  const recover = (n) => {
    const r = box.run(['recover', String(n)], { preload: OPENAI, env: { OPENAI_API_KEY: 'sk-test' } })
    if (r.status !== 0) return { ...r, text: '' }
    return { ...r, text: readFileSync(r.stdout.match(/saved: (.+)/)[1].trim(), 'utf8') }
  }
  return { dir, recover }
}

test('two meetings started within a minute are recovered apart', (t) => {
  const { recover } = kept(t, [
    [`ow-diarize-raw-${START}-aaa111-rfirst.pcm`, 11],
    [`ow-diarize-raw-mic-${START + 40}-aaa222-rfirst.pcm`, 12],
    [`ow-diarize-raw-${START + 3000}-bbb111-rsecond.pcm`, 21],
    [`ow-diarize-raw-mic-${START + 3040}-bbb222-rsecond.pcm`, 22]
  ])
  const last = recover(1).text
  assert.match(last, /audio-21/)
  assert.match(last, /audio-22/)
  assert.doesNotMatch(last, /audio-1/)
  const before = recover(2).text
  assert.match(before, /audio-11/)
  assert.match(before, /audio-12/)
  assert.doesNotMatch(before, /audio-2/)
})

test('one meeting stays whole when a source is reopened long after the start', (t) => {
  const { recover } = kept(t, [
    [`ow-diarize-raw-${START}-aaa111-rone.pcm`, 11],
    [`ow-diarize-raw-${START + 900_000}-aaa333-rone.pcm`, 13]
  ])
  const { text } = recover(1)
  assert.match(text, /00:00:00 .*audio-11/)
  assert.match(text, /00:15:00 .*audio-13/)
})

test('files kept before recording ids: a pair is one meeting, the next minute is another', (t) => {
  const { recover } = kept(t, [
    [`ow-diarize-raw-${START}-aaa111.pcm`, 11],
    [`ow-diarize-raw-mic-${START + 40}-aaa222.pcm`, 12],
    [`ow-diarize-raw-${START + 60_000}-bbb111.pcm`, 21]
  ])
  const last = recover(1).text
  assert.match(last, /audio-21/)
  assert.doesNotMatch(last, /audio-1/)
  const before = recover(2).text
  assert.match(before, /audio-11/)
  assert.match(before, /audio-12/)
})

test('a recovered line names the channel, not a person', (t) => {
  const { recover } = kept(t, [
    [`ow-diarize-raw-${START}-aaa111-rone.pcm`, 11],
    [`ow-diarize-raw-mic-${START + 40}-aaa222-rone.pcm`, 12]
  ])
  const { text } = recover(1)
  assert.match(text, /Микрофон: audio-12/)
  assert.match(text, /Звук компьютера: audio-11/)
  assert.doesNotMatch(text, /Я: |Собеседники: /)
})

test('audio past 14 days is deleted, not recovered; other files are left alone', (t) => {
  const { dir, recover } = kept(t, [
    [`ow-diarize-raw-${START}-aaa111-rnew.pcm`, 11, 13],
    [`ow-diarize-raw-${START - 15 * 864e5}-bbb111-rold.pcm`, 21, 15],
    ['notes.txt', 1, 30]
  ])
  assert.equal(recover(1).status, 0)
  assert.deepEqual(readdirSync(dir).sort(), ['notes.txt', `ow-diarize-raw-${START}-aaa111-rnew.pcm`])
  assert.notEqual(recover(2).status, 0)
  assert.ok(existsSync(join(dir, 'notes.txt')))
})
