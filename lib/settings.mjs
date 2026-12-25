// Apply our profile to a running OpenWhispr (over the setup channel): settings, prompts,
// hotkeys, the meeting template; read them back for `verify`.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { evaluate } from './channel.mjs'
import { appState } from './recording.mjs'

// Local, never committed: { "userName": "Anna", "glossary": "path or inline text", "hotkeys": {...},
// "language": "ru", "keepPrompts": true } — keepPrompts leaves the prompts and the meeting template
// already in the app alone (for someone who has tuned their own). "meetingTemplate": the name of their
// template; with keepPrompts it becomes the default when none is chosen, otherwise the app uses its
// built-in one, which calls people "You" and "Speaker 1". Setup writes only to the template it created itself.
export function loadProfile(root, { keepPrompts = false } = {}) {
  const profile = JSON.parse(readFileSync(join(root, 'profile/settings.json'), 'utf8'))
  const localPath = join(root, 'local/profile.json')
  const local = existsSync(localPath) ? JSON.parse(readFileSync(localPath, 'utf8')) : {}
  let glossary = ''
  for (const g of [].concat(local.glossary || [])) {
    const p = resolve(root, String(g).replace(/^~(?=[/\\])/, homedir()))
    glossary += (existsSync(p) ? readFileSync(p, 'utf8') : String(g)).trim() + '\n'
  }
  const fill = (text) =>
    text.replaceAll('{{userName}}', local.userName || 'пользователь').replaceAll('{{glossary}}', glossary.trim() || '—')
  const prompts = Object.fromEntries(
    Object.entries(profile.prompts).map(([k, f]) => [k, fill(readFileSync(join(root, 'profile', f), 'utf8')).trim()])
  )
  const tpl = JSON.parse(readFileSync(join(root, 'profile', profile.template), 'utf8'))
  const template = {
    ...tpl,
    prompt: fill(tpl.prompt || ''),
    description: fill(tpl.description || ''),
    sections: (tpl.sections || []).map((s) => ({ ...s, instruction: fill(s.instruction || '') }))
  }
  const ls = { ...profile.localStorage }
  if (local.language) ls.preferredLanguage = local.language
  const hotkeys = { ...profile.hotkeys[process.platform], ...(local.hotkeys || {}) }
  return { ls, prompts, template, ownTemplate: local.meetingTemplate || tpl.name, hotkeys, keepPrompts: keepPrompts || local.keepPrompts === true }
}

const APPLY = async ({ ls, prompts, template, ownTemplate, hotkeys, keepPrompts }) => {
  const a = window.electronAPI
  const changed = []
  for (const [k, v] of Object.entries(ls)) {
    const old = localStorage.getItem(k)
    if (old !== v) changed.push(`${k}: ${old} → ${v}`)
    localStorage.setItem(k, v)
  }
  if (!keepPrompts) for (const [k, v] of Object.entries(prompts)) {
    if (localStorage.getItem(k) !== v) changed.push(`${k}: replaced`)
    localStorage.setItem(k, v)
  }
  await a.setAutoUpdatesEnabled?.(false)
  const hk = {}
  const set = async (slot, fn, lsKey) => {
    if (!hotkeys[slot]) return
    try { hk[slot] = await a[fn](hotkeys[slot]) } catch (e) { hk[slot] = { success: false, error: e.message } }
    // On failure the app keeps the old binding: mirror only what is really bound.
    if (hk[slot]?.success) localStorage.setItem(lsKey, hotkeys[slot])
  }
  await set('dictation', 'updateHotkey', 'dictationKey')
  await set('message', 'updateTranslationHotkey', 'translationKey')
  await set('meeting', 'registerMeetingHotkey', 'meetingKey')
  localStorage.setItem('ogWhisprSetup', '1')
  const list = await a.getActions()
  const rows = Array.isArray(list) ? list : list?.actions || []
  const named = (name) => rows.filter((x) => x.kind === 'template' && x.name === name)
  if (keepPrompts) {
    // Their template stays as it is, and so does a default they chose themselves.
    const own = named(ownTemplate)[0]
    if (own?.client_id && !localStorage.getItem('defaultSummaryTemplateId')) {
      localStorage.setItem('defaultSummaryTemplateId', own.client_id)
      changed.push(`defaultSummaryTemplateId: ${ownTemplate}`)
    }
    return { changed, hotkeys: hk, template: null }
  }
  const fields = { kind: 'template', sections: template.sections }
  // A name proves nothing: the user may have a template called the same. Ours is the one whose id we stored;
  // one with exactly our text (an older setup stored no id) is used as it is, but does not become ours.
  // (The app trims what it stores.)
  const text = (x) => JSON.stringify(
    [x.prompt, x.description, ...(x.sections || []).flatMap((s) => [s.heading, s.instruction])].map((v) => (v || '').trim()))
  const sameName = named(template.name)
  const ownId = localStorage.getItem('ogWhisprTemplateId')
  let t = sameName.find((x) => ownId && x.client_id === ownId)
  if (t) {
    const r = await a.updateAction(t.id, { description: template.description, prompt: template.prompt, icon: template.icon, sections: template.sections })
    if (r && r.success === false) throw new Error('template update: ' + r.error)
  } else if (!(t = sameName.find((x) => text(x) === text(template)))) {
    const r = await a.createAction(template.name, template.description, template.prompt, template.icon || 'sparkles', fields)
    if (!r?.success) throw new Error('template create: ' + (r?.error || 'unknown'))
    t = r.action
    localStorage.setItem('ogWhisprTemplateId', t.client_id)
    if (sameName.length) changed.push(`meeting template: added ours, your "${template.name}" is left as it was`)
  }
  localStorage.setItem('defaultSummaryTemplateId', t.client_id)
  return { changed, hotkeys: hk, template: { id: t.id, client_id: t.client_id } }
}

const READ = async (keys) => {
  const a = window.electronAPI
  // The window offers the same calls on every OS, but the app answers some of them on one OS only.
  const permission = async (name) => {
    try { return await a[name]?.() } catch (e) {
      if (/No handler registered/.test(e.message)) return null
      throw e
    }
  }
  const ls = Object.fromEntries(keys.map((k) => [k, localStorage.getItem(k)]))
  const key = await a.getOpenAIKey?.()
  return {
    ls,
    retired: Object.keys(localStorage).filter((k) => k.endsWith('.retired')),
    bundledModels: (await a.getModelRegistryUpdates?.()) === false,
    openaiKey: typeof key === 'string' ? key.length > 20 : !!key,
    mic: (await permission('checkMicrophoneAccess'))?.granted ?? null,
    accessibility: (await permission('checkAccessibilityTrusted')) ?? null,
    systemAudio: await a.checkSystemAudioAccess?.().catch(() => null)
  }
}

// The app refreshes its model catalog from the vendor and repoints models it does not list there.
// Stay on the bundled catalog (the one we patch). Returns true when the app must be restarted.
export async function pinModelCatalog() {
  return evaluate((async () => {
    const a = window.electronAPI
    if ((await a.getModelRegistryUpdates()) === false) return false
    const r = await a.setModelRegistryUpdates(false)
    if (!r?.success) throw new Error('model catalog: ' + r?.error)
    return true
  }).toString())
}

export async function applyProfile(p) {
  const out = await evaluate(APPLY.toString(), p)
  // Stores read localStorage at start: reload the window so the new values take effect.
  await evaluate((async () => { setTimeout(() => location.reload(), 50); return true }).toString())
  return out
}

export async function readState(p) {
  const state = await evaluate(READ.toString(), [...Object.keys(p.ls), ...Object.keys(p.prompts), 'defaultSummaryTemplateId', 'ogWhisprSetup'])
  return { ...state, hotkeys: (await appState())?.hotkeys ?? null }
}

// Results of applyProfile → problems to show.
export const hotkeyProblems = (p, results) =>
  Object.entries(results)
    .filter(([, r]) => !r?.success)
    .map(([slot, r]) => `${slot} hotkey ${p.hotkeys[slot]} was not registered: ${r?.error || r?.message || 'taken by another app?'}`)

// bad: something is broken; own: the user changed it (fine, only reported).
export function compare(p, state) {
  const bad = []
  const own = []
  // Models, providers and the update switch must match; the rest is a matter of taste.
  const must = /Model$|Provider$|Mode$|^autoUpdatesEnabled$/
  for (const [k, v] of Object.entries(p.ls)) {
    if (state.ls[k] !== v) (must.test(k) ? bad : own).push(`${k}: ${state.ls[k]} (profile: ${v})`)
  }
  if (!p.keepPrompts) for (const [k, v] of Object.entries(p.prompts)) {
    if (!state.ls[k]) bad.push(`${k} is empty`)
    else if (state.ls[k] !== v) own.push(`${k} differs from the profile`)
  }
  if (state.retired.length) bad.push(`prompts retired by the app: ${state.retired.join(', ')}`)
  if (!state.bundledModels) bad.push('model catalog updates are on (the app may replace our models)')
  if (!state.ls.defaultSummaryTemplateId) (p.keepPrompts ? own : bad).push('no default meeting template')
  if (!state.hotkeys) bad.push('the app did not say which hotkeys are set')
  else for (const [name, have, want] of [
    // What the app has really bound, not what localStorage says.
    ['dictation', state.hotkeys.dictation, p.hotkeys.dictation],
    ['message', state.hotkeys.message, p.hotkeys.message],
    ['meeting', state.hotkeys.meeting, p.hotkeys.meeting]
  ]) {
    if (want && !have) bad.push(`${name} hotkey is not set (want ${want})`)
    else if (want && have !== want) own.push(`${name} hotkey ${have} (profile: ${want})`)
  }
  if (!state.openaiKey) bad.push('OpenAI key not set')
  if (state.mic === false) bad.push('microphone not allowed')
  if (state.accessibility === false) bad.push('accessibility (paste) not allowed')
  if (state.systemAudio?.status === 'denied') bad.push('system audio not allowed (recordings miss the other side of calls)')
  return { bad, own }
}

export async function saveOpenAIKey(key) {
  return evaluate((async (k) => window.electronAPI.saveOpenAIKey(k)).toString(), key)
}
