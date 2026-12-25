// The setup channel end to end: our CLI side against the code we put into the app, with a fake window.
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'
import { ROOT, win } from './helpers/cli.mjs'

const require = createRequire(import.meta.url)
const channel = () => import('../lib/channel.mjs')
const settings = () => import('../lib/settings.mjs')

function fakeWindow({ taken = [], systemAudio = 'granted', accessibility = async () => true, actions = [] } = {}) {
  const store = new Map()
  const localStorage = new Proxy({
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => { store.set(k, String(v)) }
  }, { ownKeys: () => [...store.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) })
  const bind = async (key) => (taken.includes(key) ? { success: false, error: 'taken' } : { success: true })
  const electronAPI = {
    setAutoUpdatesEnabled: async () => {},
    updateHotkey: bind, updateTranslationHotkey: bind, registerMeetingHotkey: bind,
    getActions: async () => actions, updateAction: async (id, fields) => { Object.assign(actions.find((a) => a.id === id), fields); return { success: true } },
    createAction: async (name, description, prompt, icon, { kind, sections }) => {
      const action = { id: actions.length + 1, kind, name, description, prompt, icon, sections, client_id: `c${actions.length + 1}` }
      actions.push(action)
      return { success: true, action }
    },
    getOpenAIKey: async () => 'sk-' + 'x'.repeat(30), getModelRegistryUpdates: async () => false,
    checkMicrophoneAccess: async () => ({ granted: true }), checkAccessibilityTrusted: accessibility,
    checkSystemAudioAccess: async () => ({ status: systemAudio })
  }
  const context = vm.createContext({ window: { electronAPI }, localStorage, setTimeout: () => {}, location: { reload() {} } })
  return {
    store,
    win: { isDestroyed: () => false, webContents: { getURL: () => 'file:///app/index.html#x', executeJavaScript: async (c) => vm.runInContext(c, context) } }
  }
}

async function open(t, page = fakeWindow()) {
  const { SETUP_CHANNEL_FN } = await import('../lib/patches.mjs')
  const { closeChannel, openChannel } = await channel()
  const userData = mkdtempSync(join(tmpdir(), 'og-test-'))
  t.after(() => { closeChannel(); rmSync(userData, { recursive: true, force: true }) })
  const electron = { app: { getPath: () => userData }, BrowserWindow: { getAllWindows: () => [page.win] } }
  const start = new Function('require', 'fs', 'path', 'debugLogger', `${SETUP_CHANNEL_FN}}\nreturn __ogSetupChannel`)(
    (name) => (name === 'electron' ? electron : require(name)), require('fs'), require('path'), { warn() {} })
  const seen = {}
  await openChannel({
    userData, settleMs: 0, timeoutMs: 10_000,
    launch: () => {
      const file = join(userData, 'og-setup.json')
      seen.request = JSON.parse(readFileSync(file, 'utf8'))
      seen.mode = statSync(file).mode & 0o777
      seen.beforeStart?.()
      start()
    }
  })
  return { ...seen, userData, start, page }
}

const refused = (path, token) => new Promise((resolve) => {
  const s = connect(path)
  let answer = ''
  s.on('connect', () => token !== undefined && s.write(JSON.stringify({ token }) + '\n'))
  s.on('data', (d) => { answer += d })
  s.on('error', () => resolve('refused' + answer))
  s.on('close', () => resolve('closed' + answer))
})

test('the app never opens a debugging port', () => {
  for (const d of ['bin', 'lib']) for (const f of readdirSync(join(ROOT, d))) {
    assert.doesNotMatch(readFileSync(join(ROOT, d, f), 'utf8'), /remote-debugging-port=/, f)
  }
})

test('the channel: private request file, answers, errors, nothing left after closing', async (t) => {
  const { closeChannel, evaluate } = await channel()
  const { request, mode, userData } = await open(t)
  if (!win) assert.equal(mode, 0o600)
  assert.equal(existsSync(join(userData, 'og-setup.json')), false)
  assert.deepEqual(await evaluate('async (a) => ({ got: a })', { x: "it's \u2028 ok" }), { got: { x: "it's \u2028 ok" } })
  await assert.rejects(evaluate('async () => { throw new Error("boom") }'), /in app: boom/)
  assert.equal(await refused(request.path, 'wrong'), 'closed')
  assert.equal(await refused(request.path, request.token), 'closed') // one app only
  assert.equal(await evaluate('async () => 1'), 1)
  closeChannel()
  await assert.rejects(evaluate('async () => 1'), /not open/)
  assert.equal(await refused(request.path, request.token), 'refused')
})

test('a wrong token is refused before the app connects', async (t) => {
  const { closeChannel, openChannel } = await channel()
  const userData = mkdtempSync(join(tmpdir(), 'og-test-'))
  t.after(() => { closeChannel(); rmSync(userData, { recursive: true, force: true }) })
  let probe
  await assert.rejects(openChannel({
    userData, timeoutMs: 1500,
    launch: () => { probe = refused(JSON.parse(readFileSync(join(userData, 'og-setup.json'), 'utf8')).path, 'f'.repeat(64)) }
  }), /did not open the setup channel/)
  assert.equal(await probe, 'closed')
  assert.equal(existsSync(join(userData, 'og-setup.json')), false)
})

test('the app ignores a stale request and starts normally without one', async (t) => {
  const { start, userData } = await open(t)
  start() // no file: nothing happens
  const file = join(userData, 'og-setup.json')
  writeFileSync(file, JSON.stringify({ path: join(userData, 'nobody'), token: 'x', until: Date.now() - 1 }))
  start()
  assert.equal(existsSync(file), false)
})

test('a hotkey the app could not register is not recorded as set', async (t) => {
  const { applyProfile, hotkeyProblems, loadProfile } = await settings()
  const p = loadProfile(ROOT)
  p.hotkeys = { dictation: 'Alt+V', message: 'Alt+F', meeting: 'Alt+M' }
  const page = fakeWindow({ taken: ['Alt+F'] })
  await open(t, page)
  const { hotkeys } = await applyProfile(p)
  assert.equal(page.store.get('dictationKey'), 'Alt+V')
  assert.equal(page.store.get('meetingKey'), 'Alt+M')
  assert.equal(page.store.has('translationKey'), false)
  assert.deepEqual(hotkeyProblems(p, hotkeys), ['message hotkey Alt+F was not registered: taken'])
})

test('a permission this OS does not have is not an error, a real failure is', async (t) => {
  const { loadProfile, readState } = await settings()
  const p = loadProfile(ROOT)
  const failing = (message) => fakeWindow({ accessibility: async () => { throw new Error(message) } })
  await open(t, failing("Error invoking remote method 'check-accessibility-trusted': Error: No handler registered for 'check-accessibility-trusted'"))
  const state = await readState(p)
  assert.equal(state.accessibility, null)
  assert.equal(state.mic, true)
  await open(t, failing('boom'))
  await assert.rejects(readState(p), /boom/)
})

const HOTKEYS = { dictation: 'Alt+V', message: 'Alt+F', meeting: 'Alt+M' }
const profile = { ls: {}, prompts: {}, hotkeys: HOTKEYS }
const good = {
  ls: { defaultSummaryTemplateId: 'c1', dictationKey: 'Alt+V', translationKey: 'Alt+F', meetingKey: 'Alt+M' },
  hotkeys: HOTKEYS, retired: [], bundledModels: true, openaiKey: true, mic: true, accessibility: true, systemAudio: { status: 'granted' }
}

test('verify trusts what the app has bound, not what is stored', async () => {
  const { compare } = await settings()
  assert.deepEqual(compare(profile, good), { bad: [], own: [] })
  assert.deepEqual(compare(profile, { ...good, hotkeys: { ...HOTKEYS, message: null } }).bad, ['message hotkey is not set (want Alt+F)'])
  assert.deepEqual(compare(profile, { ...good, hotkeys: { ...HOTKEYS, message: 'Alt+G' } }), { bad: [], own: ['message hotkey Alt+G (profile: Alt+F)'] })
  assert.match(compare(profile, { ...good, hotkeys: null }).bad.join(), /did not say which hotkeys/)
})

test('denied system audio is a problem; not asked yet or no such permission is not', async () => {
  const { compare } = await settings()
  assert.match(compare(profile, { ...good, systemAudio: { status: 'denied' } }).bad.join(), /system audio not allowed/)
  for (const systemAudio of [{ status: 'not-determined' }, { status: 'unsupported' }, null, undefined]) {
    assert.deepEqual(compare(profile, { ...good, systemAudio }).bad, [])
  }
})

// The profile as a user has it: ours plus their local/profile.json.
function withLocal(t, local) {
  const root = mkdtempSync(join(tmpdir(), 'og-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  cpSync(join(ROOT, 'profile'), join(root, 'profile'), { recursive: true })
  mkdirSync(join(root, 'local'))
  writeFileSync(join(root, 'local/profile.json'), JSON.stringify(local))
  return root
}

test('kept prompts: their own template becomes the default only when none is chosen', async (t) => {
  const { applyProfile, loadProfile } = await settings()
  const p = loadProfile(withLocal(t, { meetingTemplate: 'Mine', keepPrompts: true }))
  const mine = { id: 7, kind: 'template', name: 'Mine', client_id: 'mine', prompt: 'my prompt' }
  for (const [chosen, list, want] of [[null, [mine], 'mine'], ['builtin', [mine], 'builtin'], [null, [], undefined]]) {
    const actions = structuredClone(list)
    const page = fakeWindow({ actions })
    if (chosen) page.store.set('defaultSummaryTemplateId', chosen)
    await open(t, page)
    await applyProfile(p)
    assert.equal(page.store.get('defaultSummaryTemplateId'), want)
    assert.deepEqual(actions, list)
  }
})

test('ordinary setup writes only to the template it created, whatever the others are called', async (t) => {
  const { applyProfile, loadProfile } = await settings()
  const ours = loadProfile(withLocal(t, {})).template
  // The user's template has the name from meetingTemplate, or the very name of ours.
  for (const [name, local] of [['Mine', { meetingTemplate: 'Mine' }], [ours.name, { meetingTemplate: 'Mine' }], [ours.name, {}]]) {
    const p = loadProfile(withLocal(t, local))
    const mine = { id: 1, kind: 'template', name, client_id: 'mine', prompt: 'my prompt', description: 'my', sections: [] }
    const actions = [{ ...mine }]
    const page = fakeWindow({ actions })
    await open(t, page)
    await applyProfile(p) // creates ours
    actions[1].prompt = 'an older text of ours'
    await applyProfile(p) // updates ours
    assert.deepEqual(actions[0], mine)
    assert.deepEqual(actions.map((a) => a.name), [name, ours.name])
    assert.equal(actions[1].prompt, ours.prompt)
    assert.equal(page.store.get('defaultSummaryTemplateId'), 'c2')
  }
})

test('a template with exactly our text is used, not duplicated, and stays the user\'s', async (t) => {
  const { applyProfile, loadProfile } = await settings()
  const p = loadProfile(ROOT)
  const actions = [{ ...p.template, id: 1, kind: 'template', client_id: 'old' }]
  p.template = { ...p.template, prompt: p.template.prompt + '\n' } // the app stores it trimmed
  const page = fakeWindow({ actions })
  await open(t, page)
  await applyProfile(p)
  assert.equal(actions.length, 1)
  assert.equal(page.store.get('defaultSummaryTemplateId'), 'old')
  actions[0].prompt = 'edited since'
  await applyProfile(p)
  assert.equal(actions[0].prompt, 'edited since')
  assert.equal(actions.length, 2)
  assert.equal(page.store.get('defaultSummaryTemplateId'), 'c2')
})
