import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { mac, win } from './helpers/cli.mjs'

const lib = () => import('../lib/signature.mjs')

test('Windows: only a valid signature of exactly this publisher', async () => {
  const { winSignatureOk } = await lib()
  assert.equal(winSignatureOk('Valid|Gizmo Labs Inc.'), true)
  for (const out of [
    'Valid|Gizmo Tools LLC', 'Valid|Not Gizmo Labs Inc.', 'Valid|Gizmo Labs Inc. Fake', 'Valid|gizmo', 'Valid|', 'Valid', '',
    'NotSigned|', 'HashMismatch|Gizmo Labs Inc.', 'NotTrusted|Gizmo Labs Inc.', 'UnknownError|Gizmo Labs Inc.'
  ]) assert.equal(winSignatureOk(out), false, out)
})

test('Windows: a program signed by someone else is refused', { skip: !win && 'Windows only' }, async () => {
  const { checkWinSignature } = await lib()
  assert.throws(() => checkWinSignature(process.execPath), /not signed by the OpenWhispr vendor: Valid\|/)
})

test('macOS: a bundle with the right name but no vendor certificate is refused', { skip: !mac && 'macOS only' }, async (t) => {
  const { checkMacSignature } = await lib()
  const dir = mkdtempSync(join(tmpdir(), 'og-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const app = join(dir, 'OpenWhispr.app')
  mkdirSync(join(app, 'Contents/MacOS'), { recursive: true })
  copyFileSync('/usr/bin/true', join(app, 'Contents/MacOS/OpenWhispr'))
  writeFileSync(join(app, 'Contents/Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.gizmolabs.openwhispr</string><key>CFBundleExecutable</key><string>OpenWhispr</string></dict></plist>')
  execFileSync('codesign', ['--force', '--sign', '-', app], { stdio: 'pipe' })
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'pipe' }) // intact, only not the vendor's
  assert.throws(() => checkMacSignature(app), /not signed by the OpenWhispr vendor/)
})
