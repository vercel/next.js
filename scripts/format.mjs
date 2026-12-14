import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import execa from 'execa'
import minimatch from 'minimatch'

const [mode, ...paths] = process.argv.slice(2)
if (mode !== '--check' && mode !== '--write') {
  throw new Error('Expected --check or --write')
}

// oxfmt respects nested .gitignore files. Explicitly include tracked fixture
// tsconfigs ignored by test/.gitignore when a directory or glob selects them.
// Pass !patterns through: oxfmt applies them even to explicit file arguments.
const targets = paths.some((path) => !path.startsWith('!'))
  ? paths
  : ['.', ...paths]
const includes = targets
  .filter((path) => !path.startsWith('!'))
  .map((path) => {
    const root = relative(process.cwd(), path).split(sep).join('/')
    // Existing paths such as [slug] are literal, even with glob characters.
    if (/[[*?{]/.test(root) && !existsSync(path)) {
      const matcher = new minimatch.Minimatch(root, {
        dot: true,
        matchBase: !isAbsolute(path),
        nocomment: true,
        noext: true,
        nonegate: true,
      })
      return (file) => matcher.match(file)
    }
    return (file) => !root || file.startsWith(root + '/')
  })
const fixtures = execFileSync(
  'git',
  [
    'ls-files',
    '-z',
    '-ci',
    '--exclude-standard',
    '--',
    'test/**/tsconfig.json',
  ],
  { encoding: 'utf8' }
)
  .split('\0')
  .filter((file) => file && includes.some((matches) => matches(file)))

const flags = [mode]
if (paths.length && paths.every(existsSync)) {
  flags.push('--no-error-on-unmatched-pattern')
}
const result = await execa('oxfmt', [...flags, '--', ...targets, ...fixtures], {
  preferLocal: true,
  stdio: 'inherit',
  reject: false,
})
if (result.exitCode == null) throw result
process.exitCode = result.exitCode
