// The downloaded app must be signed by the OpenWhispr vendor. Checked before we patch or run it.
import { execFileSync, spawnSync } from 'node:child_process'
import { psQuote } from './shell.mjs'

const MAC_TEAM_ID = 'T832773L2J'
const MAC_BUNDLE_ID = 'com.gizmolabs.openwhispr'
export const WIN_PUBLISHER = 'Gizmo Labs Inc.'

// Apple's own chain + Developer ID Application certificate + this team + this bundle.
export const MAC_REQUIREMENT =
  `identifier "${MAC_BUNDLE_ID}" and anchor apple generic` +
  ' and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13]' +
  ` and certificate leaf[subject.OU] = "${MAC_TEAM_ID}"`

export function checkMacSignature(app) {
  const r = spawnSync('codesign', ['--verify', '--deep', '--strict', `-R=${MAC_REQUIREMENT}`, app], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`the downloaded app is not signed by the OpenWhispr vendor: ${(r.stderr || r.error?.message || '').trim()}`)
}

// out: "<status>|<publisher name from the certificate>"
export function winSignatureOk(out) {
  const at = out.indexOf('|')
  return at > 0 && out.slice(0, at) === 'Valid' && out.slice(at + 1).trim() === WIN_PUBLISHER
}

export function checkWinSignature(exe) {
  const ps = `$s = Get-AuthenticodeSignature -LiteralPath ${psQuote(exe)}; ` +
    `$n = if ($s.SignerCertificate) { $s.SignerCertificate.GetNameInfo('SimpleName', $false) } else { '' }; "$($s.Status)|$n"`
  const out = execFileSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', env: winPsEnv() }).trim()
  if (!winSignatureOk(out)) throw new Error(`the installer is not signed by the OpenWhispr vendor: ${out}`)
}

// Windows PowerShell started from PowerShell 7 inherits its module path and then cannot load its own modules.
export const winPsEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'))
