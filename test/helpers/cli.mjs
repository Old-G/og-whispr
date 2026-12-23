// Runs the real CLI in a throwaway home folder.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ROOT = fileURLToPath(new URL('../../', import.meta.url))
export const mac = process.platform === 'darwin'
export const win = process.platform === 'win32'

export function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'og-test-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const roaming = join(home, 'AppData', 'Roaming')
  const local = join(home, 'AppData', 'Local')
  const bin = join(home, 'bin')
  const userData = win ? join(roaming, 'open-whispr') : join(home, 'Library/Application Support/open-whispr')
  const data = win ? join(local, 'og-whispr') : join(home, 'Library/Application Support/og-whispr')
  for (const d of [bin, userData, data]) mkdirSync(d, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local }
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path')
  env[pathKey] = bin + delimiter + env[pathKey]
  return {
    home, bin, userData, data,
    // preload: module source that runs before the CLI.
    run(args, { root = ROOT, preload, env: extra } = {}) {
      const node = []
      if (preload) {
        const f = join(home, 'preload.mjs')
        writeFileSync(f, preload)
        node.push('--import', pathToFileURL(f).href)
      }
      const r = spawnSync(process.execPath, [...node, join(root, 'bin/og-whispr.mjs'), ...args], { encoding: 'utf8', env: { ...env, ...extra }, timeout: 60_000 })
      return { ...r, out: r.stdout + r.stderr }
    }
  }
}
