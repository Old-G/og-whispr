// Downloads an official OpenWhispr release, checks its vendor signature and prints the path of its app.asar.
// node test/fetch-asar.mjs <version> <folder>
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { platform } from '../lib/platform.mjs'
import { download } from '../lib/release.mjs'
import { checkMacSignature, checkWinSignature } from '../lib/signature.mjs'

const [, , version, folder] = process.argv
const plat = platform()
const dir = resolve(folder)
const file = await download(version, plat, dir, console.error)
if (plat.os === 'darwin') {
  execFileSync('ditto', ['-x', '-k', file, dir])
  checkMacSignature(join(dir, 'OpenWhispr.app'))
  console.log(join(dir, 'OpenWhispr.app/Contents/Resources/app.asar'))
} else {
  checkWinSignature(file)
  // The installer is an NSIS archive with the app packed inside.
  execFileSync('7z', ['x', '-y', `-o${join(dir, 'x')}`, file], { stdio: 'ignore' })
  execFileSync('7z', ['x', '-y', `-o${join(dir, 'app')}`, join(dir, 'x', '$PLUGINSDIR', 'app-64.7z')], { stdio: 'ignore' })
  console.log(join(dir, 'app', 'resources', 'app.asar'))
}
