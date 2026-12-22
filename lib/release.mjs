// Download an official OpenWhispr release asset and verify it against the release's own
// electron-builder manifest (latest*.yml, sha512 base64).
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { REPO } from './platform.mjs'

const UA = { 'User-Agent': 'og-whispr-installer' }
const ATTEMPTS = 8

// GitHub connections drop on some networks (VPN, office Wi-Fi): retry network errors and 5xx.
async function retry(fn, log = console.log) {
  for (let i = 1; ; i++) {
    try {
      return await fn()
    } catch (e) {
      if (e.fatal || i >= ATTEMPTS) throw new Error(`${e.message}${e.cause?.code ? ` (${e.cause.code})` : ''}`)
      log(`network error (${e.cause?.code || e.message}), retry ${i}/${ATTEMPTS - 1}`)
      await new Promise((r) => setTimeout(r, Math.min(1000 * 2 ** (i - 1), 15_000)))
    }
  }
}

async function get(u, init = {}) {
  const r = await fetch(u, { redirect: 'follow', ...init, headers: { ...UA, ...init.headers } })
  if (r.status >= 400) throw Object.assign(new Error(`download failed ${r.status}: ${u}`), { fatal: r.status < 500 && r.status !== 429 })
  return r
}

// The github.com redirect, not api.github.com: the anonymous API allows 60 requests an hour per IP
// and answers 403 on a shared office network.
export async function latestVersion() {
  const r = await retry(() => get(`https://github.com/${REPO}/releases/latest`, { method: 'HEAD', redirect: 'manual' }))
  const v = (r.headers.get('location') || '').match(/\/releases\/tag\/v?(\d+\.\d+\.\d+[^/]*)$/)?.[1]
  if (!v) throw new Error(`could not find the latest OpenWhispr release (GitHub answered ${r.status})`)
  return v
}

const url = (v, name) => `https://github.com/${REPO}/releases/download/v${v}/${name}`

const fetchText = (u) => retry(async () => (await get(u)).text())

// Resumes a partial file: ~360 MB must survive a dropped connection.
async function fetchFile(u, part) {
  await retry(async () => {
    const have = existsSync(part) ? statSync(part).size : 0
    const r = await get(u, have ? { headers: { Range: `bytes=${have}-` } } : {})
    await pipeline(Readable.fromWeb(r.body), createWriteStream(part, { flags: r.status === 206 ? 'a' : 'w' }))
  })
}

// latest*.yml: `files:` list of `- url: <name>\n    sha512: <b64>\n    size: <n>`
function expectedSha512(yml, name) {
  const re = new RegExp(`-\\s+url:\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\n\\s+sha512:\\s*(\\S+)`)
  const m = yml.match(re)
  if (!m) throw new Error(`${name} not listed in the release manifest`)
  return m[1]
}

function sha512File(path) {
  return createHash('sha512').update(readFileSync(path)).digest('base64')
}

export async function download(v, plat, dir, log = console.log) {
  mkdirSync(dir, { recursive: true })
  const name = plat.asset(v)
  const yml = await fetchText(url(v, plat.manifest))
  const want = expectedSha512(yml, name)
  const dest = join(dir, name)
  if (!existsSync(dest) || sha512File(dest) !== want) {
    log(`downloading ${name}…`)
    const part = dest + '.part'
    // A complete .part left by an interrupted run: nothing to fetch (a Range request would get 416).
    if (!existsSync(part) || sha512File(part) !== want) await fetchFile(url(v, name), part)
    if (sha512File(part) !== want) {
      rmSync(part, { force: true })
      throw new Error(`sha512 mismatch for ${name}: the broken download is deleted, run the command again`)
    }
    renameSync(part, dest)
  }
  log(`sha512 OK: ${name}`)
  return dest
}
