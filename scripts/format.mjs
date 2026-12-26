import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'
import execa from 'execa'
import minimatch from 'minimatch'

const [mode, ...paths] = process.argv.slice(2)
if (mode !== '--check' && mode !== '--write') {
  throw new Error('Expected --check or --write')
}

function relativePath(file) {
  return relative(process.cwd(), file).split(sep).join('/') || '.'
}

// oxfmt reads !patterns as gitignore rules. Keep ./file and absolute paths
// anchored while !file matches any basename.
function normalizeExclusion(arg) {
  const file = arg.slice(1)
  const path = relativePath(file)
  if (path === '.') return '!**'
  // Preserve gitignore-style !/src/... patterns already rooted at the repo.
  if (isAbsolute(file) && (path.startsWith('../') || isAbsolute(path)))
    return arg
  const rooted =
    isAbsolute(file) || file.startsWith('./') || file.startsWith('.' + sep)
  // A literal route like [id] must not become a character class.
  const pattern = existsSync(file) ? path.replaceAll('[', '[[]') : path
  return `!${rooted ? '/' : ''}${pattern}`
}

const exclusions = paths
  .filter((arg) => arg.startsWith('!'))
  .map(normalizeExclusion)
const targets = paths.filter((arg) => !arg.startsWith('!'))
if (!targets.length) targets.push('.')

// oxfmt respects nested .gitignore files. Explicitly include tracked fixture
// tsconfigs ignored by test/.gitignore when a directory or glob selects them.
// oxfmt applies !patterns even to explicit file arguments.
const includes = targets.map((path) => {
  const root = relativePath(path)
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
  return (file) => root === '.' || file.startsWith(root + '/')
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
if (paths.length && targets.every(existsSync)) {
  flags.push('--no-error-on-unmatched-pattern')
}
const result = await execa(
  'oxfmt',
  [...flags, '--', ...targets, ...fixtures, ...exclusions],
  {
    preferLocal: true,
    stdio: 'inherit',
    reject: false,
  }
)
if (result.exitCode == null) throw result
process.exitCode = result.exitCode
