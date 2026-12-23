#!/usr/bin/env node
// OG Whispr — our setup on top of the official OpenWhispr app (macOS + Windows).
// Usage: node bin/og-whispr.mjs <command> [--yes] [--force] [--keep-prompts] [version]
//   install            download the latest official OpenWhispr, patch it, apply our settings
//   update [version]   newer version or missing patches → reinstall; your own changes in the app stay
//   check              installed vs latest; do our patches apply to the latest? (downloads, changes nothing)
//   setup              re-apply our settings, prompts, hotkeys and meeting template to the installed app
//   key                save the OpenAI API key from the clipboard into the app (never printed)
//   verify             patches + settings + permissions on the installed app
//   claude             connect Claude Code: MCP server for meetings + skills
//   recover [n]        re-transcribe the n-th latest kept meeting audio (default 1) into a markdown file
//   rollback           put back the app from the latest backup
// The app is restarted only with --yes, and never while a meeting is being recorded.
// --keep-prompts: do not touch the prompts and the meeting template already in the app.
import { execFileSync, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { listFiles, readFile, readHeader } from '../lib/asar.mjs'
import { closeChannel, evaluate, openChannel } from '../lib/channel.mjs'
import { apply as applyPatches, missing as missingPatches } from '../lib/patches.mjs'
import { platform } from '../lib/platform.mjs'
import { whyBusy } from '../lib/recording.mjs'
import { CHANNEL, groupRecordings, keptAudio } from '../lib/recovery.mjs'
import { download, latestVersion } from '../lib/release.mjs'
import { applyProfile, compare, hotkeyProblems, loadProfile, pinModelCatalog, readState, saveOpenAIKey } from '../lib/settings.mjs'
import { cliCall, cmdLine } from '../lib/shell.mjs'
import { checkMacSignature, checkWinSignature } from '../lib/signature.mjs'

if (Number(process.versions.node.split('.')[0]) < 22) { console.error('ERROR: Node.js 22 or newer is needed'); process.exit(1) }
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const flag = (f) => args.includes(f)
const positional = args.filter((a) => !a.startsWith('--'))
const cmd = positional[0]
const YES = flag('--yes')
const FORCE = flag('--force')
const profile = () => loadProfile(ROOT, { keepPrompts: flag('--keep-prompts') })
const plat = platform()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const say = (s) => console.log(`\n== ${s}`)
const die = (s, code = 1) => { console.error(`ERROR: ${s}`); process.exit(code) }

const home = plat.os === 'darwin'
  ? join(homedir(), 'Library/Application Support/og-whispr')
  : join(process.env.LOCALAPPDATA || join(homedir(), 'AppData/Local'), 'og-whispr')
const CACHE = join(home, 'cache')
const BACKUPS = join(home, 'backups')

// ---------- helpers

async function requireRestartConsent() {
  if (!plat.isRunning()) return
  const busy = await whyBusy(plat.os)
  if (busy) die(busy, 11)
  if (!YES) {
    die('OpenWhispr is running. Make sure no meeting is being recorded, then run again with --yes (the app will restart).', 10)
  }
}

// Settings and the key go through a channel that only a patched app has.
function requirePatched() {
  if (!plat.installed()) die('OpenWhispr is not installed: run `install --yes`')
  if (missingPatches(plat.asar).length) die('this OpenWhispr has no OG Whispr patches or has older ones: run `update --yes`')
}

// Every quit goes through here: a recording may have started since the command began.
async function quitApp() {
  if (!plat.isRunning()) return
  await plat.started()
  const recheck = async () => {
    const busy = await whyBusy(plat.os)
    if (busy) die(busy, 11)
  }
  await recheck()
  await plat.quit({ recheck })
}

// Restarts the app with the setup channel open, runs fn, closes the channel whatever happens.
async function withApp(fn) {
  const open = async () => {
    await quitApp()
    await openChannel(plat)
  }
  try {
    await open()
    return await fn(open)
  } finally {
    closeChannel()
  }
}

async function restartApp() {
  await quitApp()
  await sleep(1000)
  plat.launch()
}

function syntaxCheckPatched(asarPath, rels) {
  const { header, dataStart } = readHeader(asarPath)
  const files = new Map(listFiles(header))
  const dir = mkdtempSync(join(tmpdir(), 'og-whispr-check-'))
  try {
    for (const rel of rels.filter((r) => r.endsWith('.js'))) {
      const ext = rel.startsWith('src/dist/') ? '.mjs' : '.cjs'
      const f = join(dir, basename(rel) + ext)
      writeFileSync(f, readFile(asarPath, dataStart, files.get(rel)))
      execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function patchAsar(asarPath, { check = false } = {}) {
  const r = applyPatches(asarPath, { check })
  if (!check && r.changed.length) syntaxCheckPatched(asarPath, r.changed)
  return r
}

function keepLatestBackups(n = 2) {
  if (!existsSync(BACKUPS)) return
  const dirs = readdirSync(BACKUPS).map((d) => join(BACKUPS, d)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  for (const d of dirs.slice(n)) rmSync(d, { recursive: true, force: true })
}

function backupUserData(dest) {
  mkdirSync(dest, { recursive: true })
  for (const f of ['transcriptions.db', 'transcriptions.db-wal', 'transcriptions.db-shm', '.env', 'Preferences', 'Local State']) {
    const p = join(plat.userData, f)
    if (existsSync(p)) copyFileSync(p, join(dest, f))
  }
  for (const d of ['Local Storage', 'IndexedDB', 'secure-keys']) {
    const p = join(plat.userData, d)
    if (existsSync(p)) cpSync(p, join(dest, d), { recursive: true })
  }
}

// ---------- macOS

function macStage(zip, v) {
  const stage = join(CACHE, v, 'stage')
  rmSync(stage, { recursive: true, force: true })
  mkdirSync(stage, { recursive: true })
  execFileSync('ditto', ['-x', '-k', zip, stage])
  const app = join(stage, 'OpenWhispr.app')
  checkMacSignature(app)
  const got = execFileSync('defaults', ['read', join(app, 'Contents/Info.plist'), 'CFBundleShortVersionString'], { encoding: 'utf8' }).trim()
  if (got !== v) die(`version mismatch in zip: ${got} != ${v}`)
  return app
}

function macResign(app) {
  execFileSync('codesign', ['--force', '--sign', '-', '--preserve-metadata=entitlements,flags,runtime', app], { stdio: 'pipe' })
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'pipe' })
}

async function macPermissions() {
  const ax = await evaluate((async () => String(await window.electronAPI.checkAccessibilityTrusted())).toString())
  if (ax !== 'true') {
    say('Accessibility (paste into apps): turn OpenWhispr ON in the System Settings window that opens')
    spawnSync('tccutil', ['reset', 'Accessibility', 'com.gizmolabs.openwhispr'])
    await evaluate((async () => { await window.electronAPI.promptAccessibilityPermission(); return true }).toString())
    for (let i = 0; i < 90; i++) {
      if ((await evaluate((async () => String(await window.electronAPI.checkAccessibilityTrusted())).toString())) === 'true') { console.log('Accessibility OK'); break }
      await sleep(2000)
    }
  }
  const mic = await evaluate((async () => String((await window.electronAPI.checkMicrophoneAccess())?.granted)).toString())
  if (mic !== 'true') {
    say('Microphone: click Allow if macOS asks')
    // Nobody at the screen: go on, the report at the end names the missing permission.
    await evaluate((async () => {
      await Promise.race([window.electronAPI.requestMicrophoneAccess(), new Promise((r) => setTimeout(r, 90_000))])
      return true
    }).toString())
  }
}

async function installMac(v) {
  const zip = await download(v, plat, join(CACHE, v))
  const staged = macStage(zip, v)
  say('patching')
  patchAsar(join(staged, 'Contents/Resources/app.asar'))
  macResign(staged)
  await requireRestartConsent()
  const dest = join(BACKUPS, new Date().toISOString().replace(/[:.]/g, '-'))
  if (plat.installed()) await quitApp()
  mkdirSync(dest, { recursive: true })
  say(`backup → ${dest}`)
  backupUserData(join(dest, 'userData'))
  if (plat.installed()) renameSync(plat.app, join(dest, 'OpenWhispr.app'))
  execFileSync('ditto', [staged, plat.app])
  rmSync(join(CACHE, v, 'stage'), { recursive: true, force: true })
  keepLatestBackups()
}

// ---------- Windows

async function installWin(v) {
  const setup = await download(v, plat, join(CACHE, v))
  checkWinSignature(setup)
  await requireRestartConsent()
  const dest = join(BACKUPS, new Date().toISOString().replace(/[:.]/g, '-'))
  if (plat.installed()) {
    await quitApp()
    mkdirSync(dest, { recursive: true })
    say(`backup → ${dest}`)
    backupUserData(join(dest, 'userData'))
    copyFileSync(plat.asar, join(dest, 'app.asar'))
    writeFileSync(join(dest, 'version.txt'), plat.version() || '')
  }
  say('installing (silent, current user)')
  const r = spawnSync(setup, ['/S', '/currentuser'], { stdio: 'inherit' })
  if (r.status !== 0) die(`installer exited with ${r.status}`)
  for (let i = 0; i < 60 && !plat.installed(); i++) await sleep(1000)
  await quitApp()
  say('patching')
  const work = plat.asar + '.og-new'
  copyFileSync(plat.asar, work)
  patchAsar(work)
  renameSync(work, plat.asar)
  keepLatestBackups()
}

// ---------- commands

async function install({ onlyIfNewer }) {
  const want = positional[1] || (await latestVersion())
  const have = plat.installed() ? plat.version() : null
  console.log(`installed ${have || 'none'}, target ${want}`)
  if (onlyIfNewer && have === want && !FORCE) {
    const pending = missingPatches(plat.asar)
    if (!pending.length) { console.log('already up to date, patches in place'); return }
    say('patches missing or outdated — reinstalling this version with them')
  }
  if (plat.os === 'darwin') await installMac(want)
  else await installWin(want)
  await setup({ consentGiven: true, keepOwn: onlyIfNewer })
}

// keepOwn (update): an app we already set up keeps whatever the user changed in it since.
async function setup({ consentGiven = false, keepOwn = false } = {}) {
  requirePatched()
  if (!consentGiven) await requireRestartConsent()
  const p = profile()
  const res = await withApp(async (reopen) => {
    if (await pinModelCatalog()) await reopen()
    let problems = []
    if (keepOwn && (await readState(p)).ls.ogWhisprSetup) {
      say('settings kept as they are (run `setup --yes` to re-apply the profile)')
    } else {
      say(`applying settings and hotkeys${p.keepPrompts ? ' (prompts and meeting template untouched)' : ', prompts, meeting template'}`)
      const out = await applyProfile(p)
      if (out.changed.length) console.log('changed:\n  ' + out.changed.join('\n  '))
      problems = hotkeyProblems(p, out.hotkeys)
      await sleep(3000)
    }
    if (plat.os === 'darwin') await macPermissions()
    const { bad, own } = compare(p, await readState(p))
    return { bad: [...problems, ...bad], own }
  })
  await restartApp()
  report(res)
}

function report({ bad, own }) {
  if (own.length) console.log('changed by you (fine):\n  ' + own.join('\n  '))
  const missingKey = bad.includes('OpenAI key not set')
  const other = bad.filter((b) => b !== 'OpenAI key not set')
  if (other.length) console.log('PROBLEMS:\n  ' + other.join('\n  '))
  if (missingKey) console.log('NEXT: copy your OpenAI API key (sk-...) and run: node bin/og-whispr.mjs key --yes')
  if (!bad.length) console.log('OK: settings, prompts, hotkeys, template, key, permissions')
  if (other.length) process.exitCode = 2
}

const KEY_RE = /^sk-[A-Za-z0-9_-]{20,}$/
function readClipboard() {
  if (plat.os === 'darwin') return execFileSync('pbpaste', { encoding: 'utf8' })
  return execFileSync('powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { encoding: 'utf8' })
}
function clearClipboard() {
  if (plat.os === 'darwin') spawnSync('pbcopy', { input: '' })
  else spawnSync('powershell', ['-NoProfile', '-Command', 'Set-Clipboard -Value $null'])
}

async function key() {
  requirePatched()
  const k = (readClipboard() || '').trim()
  if (!KEY_RE.test(k)) die('the clipboard does not hold an OpenAI key (sk-...). Copy the key and run again.')
  const r = await fetch('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${k}` } })
  if (r.status === 401) die('OpenAI rejected this key (401). Create a new one at platform.openai.com → API keys.')
  if (!r.ok) die(`OpenAI answered ${r.status} — check billing/limits on platform.openai.com`)
  await requireRestartConsent()
  await withApp(() => saveOpenAIKey(k))
  clearClipboard()
  await restartApp()
  console.log(`OpenAI key saved in the app (…${k.slice(-4)}); clipboard cleared.`)
}

async function verify() {
  if (!plat.installed()) die('OpenWhispr is not installed: run `install --yes`')
  const pending = missingPatches(plat.asar).map((t) => `${t.name} ${t.rel}`)
  console.log(`OpenWhispr ${plat.version()}; patches: ${pending.length ? 'MISSING OR OUTDATED ' + pending.join(', ') : 'all applied'}`)
  if (pending.length) {
    report({ bad: ['patches missing or outdated: run `update --yes`, then `verify` again to check settings and permissions'], own: [] })
    return
  }
  await requireRestartConsent()
  const p = profile()
  const res = await withApp(async () => compare(p, await readState(p)))
  await restartApp()
  report(res)
}

async function check() {
  const v = positional[1] || (await latestVersion())
  console.log(`installed ${plat.version() || 'none'}, latest ${v}`)
  const file = await download(v, plat, join(CACHE, v))
  const dir = mkdtempSync(join(tmpdir(), 'og-whispr-asar-'))
  let asar
  if (plat.os === 'darwin') {
    execFileSync('ditto', ['-x', '-k', file, dir])
    checkMacSignature(join(dir, 'OpenWhispr.app'))
    asar = join(dir, 'OpenWhispr.app/Contents/Resources/app.asar')
  } else {
    die('`check` is macOS-only. On Windows `update` installs first, then patches; if the patches fail, run `rollback --yes`.')
  }
  try {
    patchAsar(asar)
    console.log(`OK: all patches apply to ${v}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function rollback() {
  if (!existsSync(BACKUPS)) die('no backups')
  const last = readdirSync(BACKUPS).map((d) => join(BACKUPS, d)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]
  if (!last) die('no backups')
  await requireRestartConsent()
  await quitApp()
  if (plat.os === 'darwin') {
    const app = join(last, 'OpenWhispr.app')
    if (!existsSync(app)) die(`no app bundle in ${last}`)
    rmSync(plat.app, { recursive: true, force: true })
    execFileSync('ditto', [app, plat.app])
  } else {
    const asar = join(last, 'app.asar')
    if (!existsSync(asar)) die(`no app.asar in ${last}`)
    const v = readFileSync(join(last, 'version.txt'), 'utf8').trim()
    // The asar must match the installed binaries: reinstall that version first, then restore it.
    if (v && plat.version() !== v) {
      const setup = await download(v, plat, join(CACHE, v))
      checkWinSignature(setup)
      const r = spawnSync(setup, ['/S', '/currentuser'], { stdio: 'inherit' })
      if (r.status !== 0) die(`installer exited with ${r.status}`)
      await quitApp()
    }
    copyFileSync(asar, plat.asar)
  }
  plat.launch()
  console.log(`restored from ${last}`)
}

function claude() {
  const skillsDir = join(homedir(), '.claude', 'skills')
  for (const name of readdirSync(join(ROOT, 'claude/skills'))) {
    const dst = join(skillsDir, name)
    const src = join(ROOT, 'claude/skills', name)
    if (existsSync(dst) && !existsSync(join(dst, '.og-whispr')) && !FORCE) {
      console.log(`skip skill ${name}: ${dst} exists and is not ours (use --force to replace)`)
      continue
    }
    rmSync(dst, { recursive: true, force: true })
    cpSync(src, dst, { recursive: true })
    writeFileSync(join(dst, '.og-whispr'), `${ROOT}\n(og-whispr lives in the folder above; \`og-whispr claude\` overwrites this skill)\n`)
    console.log(`skill ${name} → ${dst}`)
  }
  const server = join(ROOT, 'claude/mcp/openwhispr/server.mjs')
  const add = ['mcp', 'add', '--scope', 'user', 'openwhispr', '--', 'node', server]
  const cli = (args, options) => spawnSync(...cliCall(plat.os, 'claude', args, options))
  const list = cli(['mcp', 'get', 'openwhispr'], { encoding: 'utf8' })
  if (list.status === 0 && !FORCE) {
    console.log('MCP server "openwhispr" already registered in Claude Code (use --force to re-register)')
  } else {
    if (list.status === 0) cli(['mcp', 'remove', '--scope', 'user', 'openwhispr'], { stdio: 'ignore' })
    const r = cli(add, { stdio: 'inherit' })
    if (r.status !== 0) console.log(`could not run the claude CLI; register by hand:\n  ${cmdLine('claude', add)}`)
  }
  console.log('Restart Claude Code to load the skills and the MCP server.')
}

// ---------- recover: re-transcribe kept meeting audio (raw PCM16 mono 24 kHz) with whisper-1

const RATE = 24000
const CHUNK_SECONDS = 8 * 60 // 23 MB per chunk: under the 25 MB upload limit

function wav(pcm) {
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12)
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(RATE, 24)
  h.writeUInt32LE(RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([h, pcm])
}

async function transcribeFile(path, apiKey, language) {
  const data = readFileSync(path)
  const step = CHUNK_SECONDS * RATE * 2
  const out = []
  for (let off = 0, i = 0; off < data.length; off += step, i++) {
    const form = new FormData()
    form.append('file', new Blob([wav(data.subarray(off, off + step))], { type: 'audio/wav' }), `chunk${i}.wav`)
    form.append('model', 'whisper-1')
    form.append('response_format', 'verbose_json')
    if (language) form.append('language', language)
    let r
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: `Bearer ${apiKey}` }, body: form })
      } catch (e) {
        if (attempt === 3) throw e
        await sleep(5000 * (attempt + 1))
        continue
      }
      if (r.ok || (r.status < 500 && r.status !== 408 && r.status !== 429)) break
      await sleep(5000 * (attempt + 1))
    }
    if (!r.ok) throw new Error(`OpenAI ${r.status}: ${(await r.text()).slice(0, 300)}`)
    const j = await r.json()
    for (const s of j.segments || []) out.push({ t: off / (RATE * 2) + s.start, text: s.text.trim() })
    process.stdout.write(`  ${basename(path)}: chunk ${i + 1}/${Math.ceil(data.length / step)}\n`)
  }
  return out
}

async function recover() {
  const dir = join(plat.userData, 'og-meeting-audio')
  const meetings = groupRecordings(keptAudio(dir))
  if (!meetings.length) die('no kept meeting audio (it is kept for 14 days)')
  const n = Number(positional[1] || 1)
  if (!meetings[n - 1]) die(`only ${meetings.length} kept meeting(s): ${meetings.map((m) => new Date(m.start).toLocaleString()).join('; ')}`)
  const { start, sources } = meetings[n - 1]
  const copied = (readClipboard() || '').trim()
  const apiKey = process.env.OPENAI_API_KEY || (KEY_RE.test(copied) ? copied : '')
  if (!apiKey) die('copy your OpenAI API key (sk-...) to the clipboard and run again (the app keeps its own copy encrypted)')
  if (apiKey === copied) clearClipboard()
  const lang = profile().ls.preferredLanguage
  say(`meeting started ${new Date(start).toLocaleString()} — transcribing ${sources.map((s) => s.who).join(' + ')}`)
  const lines = []
  for (const s of sources) {
    for (const seg of await transcribeFile(join(dir, s.name), apiKey, lang)) lines.push({ at: (s.start - start) / 1000 + seg.t, label: CHANNEL[s.who], text: seg.text })
  }
  lines.sort((a, b) => a.at - b.at)
  const hhmmss = (s) => new Date(Math.max(0, s) * 1000).toISOString().slice(11, 19)
  const outDir = join(homedir(), 'Documents', 'OG Whispr', 'recovered')
  mkdirSync(outDir, { recursive: true })
  const out = join(outDir, `${new Date(start).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.md`)
  writeFileSync(out, `# Восстановленная расшифровка встречи ${new Date(start).toLocaleString()}\n\nВремя приблизительное (по началу файла). Метки — откуда звук, а не кто говорил: «Микрофон» в одной комнате слышит всех.\n\n` +
    lines.map((l) => `${hhmmss(l.at)} ${l.label}: ${l.text}`).join('\n') + '\n')
  console.log(`saved: ${out}`)
}

const COMMANDS = {
  install: () => install({ onlyIfNewer: false }),
  update: () => install({ onlyIfNewer: true }),
  check, setup: () => setup(), key, verify, claude, recover, rollback
}
if (!COMMANDS[cmd]) {
  console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 15).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'))
  process.exit(cmd ? 2 : 0)
}
Promise.resolve(COMMANDS[cmd]()).catch((e) => die(e.message))
