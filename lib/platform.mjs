// Where OpenWhispr lives on each OS, and how to start / stop it.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const REPO = 'OpenWhispr/openwhispr'
export const MAC_TEAM_ID = 'T832773L2J'
export const CDP_PORT = 9223
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function platform() {
  if (process.platform === 'darwin') {
    const app = '/Applications/OpenWhispr.app'
    const arm = process.arch === 'arm64'
    return {
      os: 'darwin',
      app,
      asar: join(app, 'Contents/Resources/app.asar'),
      userData: join(homedir(), 'Library/Application Support/open-whispr'),
      asset: (v) => (arm ? `OpenWhispr-${v}-arm64-mac.zip` : `OpenWhispr-${v}-mac.zip`),
      manifest: arm ? 'latest-arm64-mac.yml' : 'latest-mac.yml',
      installed: () => existsSync(app),
      version: () => {
        try {
          return execFileSync('defaults', ['read', join(app, 'Contents/Info.plist'), 'CFBundleShortVersionString'], { encoding: 'utf8' }).trim()
        } catch { return null }
      },
      isRunning: () => {
        try { execFileSync('pgrep', ['-f', join(app, 'Contents/MacOS/OpenWhispr')]); return true } catch { return false }
      },
      launch: (args = []) => spawn('open', ['-a', app, ...(args.length ? ['--args', ...args] : [])], { stdio: 'ignore', detached: true }).unref(),
      quit: async function () {
        try { execFileSync('osascript', ['-e', 'quit app "OpenWhispr"'], { stdio: 'ignore' }) } catch {}
        for (let i = 0; i < 60; i++) { if (!this.isRunning()) return; await sleep(500) }
        throw new Error('OpenWhispr did not quit')
      }
    }
  }
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData/Local')
    const roaming = process.env.APPDATA || join(homedir(), 'AppData/Roaming')
    const dir = join(local, 'Programs', 'OpenWhispr')
    const exe = join(dir, 'OpenWhispr.exe')
    return {
      os: 'win32',
      app: dir,
      exe,
      asar: join(dir, 'resources', 'app.asar'),
      userData: join(roaming, 'open-whispr'),
      asset: (v) => `OpenWhispr-Setup-${v}.exe`,
      manifest: 'latest.yml',
      installed: () => existsSync(exe),
      version: () => {
        try {
          const out = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Item '${exe}').VersionInfo.ProductVersion`], { encoding: 'utf8' }).trim()
          return out.split(/[ +]/)[0] || null
        } catch { return null }
      },
      isRunning: () => {
        try {
          return execFileSync('tasklist', ['/FI', 'IMAGENAME eq OpenWhispr.exe', '/NH'], { encoding: 'utf8' }).includes('OpenWhispr.exe')
        } catch { return false }
      },
      launch: (args = []) => spawn(exe, args, { stdio: 'ignore', detached: true }).unref(),
      quit: async function () {
        try { execFileSync('taskkill', ['/IM', 'OpenWhispr.exe'], { stdio: 'ignore' }) } catch {}
        for (let i = 0; i < 20; i++) { if (!this.isRunning()) return; await sleep(500) }
        // The app hides to the tray on window close: force it.
        try { execFileSync('taskkill', ['/F', '/T', '/IM', 'OpenWhispr.exe'], { stdio: 'ignore' }) } catch {}
        for (let i = 0; i < 20; i++) { if (!this.isRunning()) return; await sleep(500) }
        throw new Error('OpenWhispr did not quit')
      }
    }
  }
  throw new Error(`Unsupported OS: ${process.platform} (macOS and Windows only)`)
}
