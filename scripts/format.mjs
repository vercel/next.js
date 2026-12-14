import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { relative, sep } from 'node:path'
import execa from 'execa'

const [mode, ...paths] = process.argv.slice(2)
if (mode !== '--check' && mode !== '--write') {
  throw new Error('Expected --check or --write')
}

// oxfmt respects nested .gitignore files. Explicitly include tracked fixture
// tsconfigs ignored by test/.gitignore when formatting a containing directory.
const targets = paths.length ? paths : ['.']
const roots = targets.map((path) =>
  relative(process.cwd(), path).split(sep).join('/')
)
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
  .filter(
    (file) => file && roots.some((root) => !root || file.startsWith(root + '/'))
  )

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
