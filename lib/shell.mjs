// Quoting for the two shells we cannot avoid on Windows.

// PowerShell single-quoted literal.
export const psQuote = (s) => `'${String(s).replaceAll("'", "''")}'`

// `claude` on Windows may be claude.cmd, which only cmd.exe can start. With `shell: true` Node joins
// the arguments with spaces and quotes nothing, so build the whole command line here.
export const cmdLine = (command, args) =>
  [command, ...args].map((a) => (/^[\w./:\\=@-]+$/.test(a) ? a : `"${String(a).replaceAll('"', '""')}"`)).join(' ')

// [file, args, options] for spawnSync.
export const cliCall = (os, command, args, options = {}) =>
  os === 'win32' ? [cmdLine(command, args), [], { ...options, shell: true }] : [command, args, options]
