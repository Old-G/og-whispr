// Where OpenWhispr lives on each OS, and how to start / stop it.
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { psQuote } from './shell.mjs'

export const REPO = 'OpenWhispr/openwhispr'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const START_SECONDS = 20

const macPids = (app) => {
  try {
    const exe = join(app, 'Contents/MacOS/OpenWhispr').replaceAll('.', '\\.')
    return execFileSync('pgrep', ['-f', `^${exe}( |$)`], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number)
  } catch { return [] }
}

// Age in seconds of the youngest process, from ps' [[dd-]hh:]mm:ss. No process: Infinity.
const youngest = (pids) => Math.min(...pids.map((pid) => {
  try {
    const [, d = 0, h = 0, m, s] = execFileSync('ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8' }).trim().match(/^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/)
    return ((+d * 24 + +h) * 60 + +m) * 60 + +s
  } catch { return Infinity }
}))

// Waits for the app to go after it was asked to; ends it by force when it does not.
// recheck: throws or exits when a recording has started meanwhile; called just before the force.
async function gone(plat, { recheck = async () => {}, waitMs = 10_000 } = {}, force) {
  const left = async (ms) => {
    for (const until = Date.now() + ms; Date.now() < until; await sleep(500)) if (!plat.isRunning()) return false
    return plat.isRunning()
  }
  if (!(await left(waitMs))) return
  await recheck()
  force()
  if (await left(10_000)) throw new Error('OpenWhispr did not quit')
}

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
      manifest: arm ? 'latest-arm64-mac.yml' : 'latest-x64-mac.yml',
      installed: () => existsSync(app),
      version: () => {
        try {
          return execFileSync('defaults', ['read', join(app, 'Contents/Info.plist'), 'CFBundleShortVersionString'], { encoding: 'utf8' }).trim()
        } catch { return null }
      },
      isRunning: () => {
        try { execFileSync('pgrep', ['-f', join(app, 'Contents/MacOS/OpenWhispr')]); return true } catch { return false }
      },
      launch: () => spawn('open', ['-a', app], { stdio: 'ignore', detached: true }).unref(),
      // Quitting while the first window loads makes the app report a failed start in a modal box,
      // and that box blocks every quit: let the app finish starting first.
      started: async () => {
        while (youngest(macPids(app)) < START_SECONDS) await sleep(1000)
      },
      quit: async function (opts) {
        try { execFileSync('osascript', ['-e', 'quit app "OpenWhispr"'], { stdio: 'ignore', timeout: 5000 }) } catch {}
        await gone(this, opts, () => { for (const pid of macPids(app)) try { process.kill(pid, 'SIGKILL') } catch {} })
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
          const out = execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Item -LiteralPath ${psQuote(exe)}).VersionInfo.ProductVersion`], { encoding: 'utf8' }).trim()
          return out.split(/[ +]/)[0] || null
        } catch { return null }
      },
      isRunning: () => {
        try {
          return execFileSync('tasklist', ['/FI', 'IMAGENAME eq OpenWhispr.exe', '/NH'], { encoding: 'utf8' }).includes('OpenWhispr.exe')
        } catch { return false }
      },
      launch: () => spawn(exe, [], { stdio: 'ignore', detached: true }).unref(),
      started: async () => {},
      quit: async function (opts) {
        try { execFileSync('taskkill', ['/IM', 'OpenWhispr.exe'], { stdio: 'ignore' }) } catch {}
        // The app hides to the tray on window close: force it.
        await gone(this, opts, () => { try { execFileSync('taskkill', ['/F', '/T', '/IM', 'OpenWhispr.exe'], { stdio: 'ignore' }) } catch {} })
      }
    }
  }
  throw new Error(`Unsupported OS: ${process.platform} (macOS and Windows only)`)
}
