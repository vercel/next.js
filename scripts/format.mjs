import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import JSON5 from 'json5'
import minimatch from 'minimatch'

const require = createRequire(import.meta.url)
const [mode, ...args] = process.argv.slice(2)
if (mode !== '--check' && mode !== '--write') {
  throw new Error('Expected --check or --write')
}

function relativePath(file) {
  return relative(process.cwd(), file).split(sep).join('/') || '.'
}

// oxfmt reads !patterns as gitignore rules. Normalize once for both formatters,
// keeping ./file and absolute paths anchored while !file matches any basename.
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

const staged = args[0] === '--staged'
if (staged) args.shift()
const exclusions = args
  .filter((arg) => arg.startsWith('!'))
  .map(normalizeExclusion)
const paths = args.filter((arg) => !arg.startsWith('!')).map(relativePath)
if (!staged && !paths.length) paths.push('.')

// Match only the known fallback and fixture paths; let oxfmt walk the tree.
// Like oxfmt, treat existing paths such as [slug] as literal and match
// slashless globs against the basename at any depth.
function glob(pattern) {
  const matcher = new minimatch.Minimatch(pattern.replace(/^\/|\/$/g, ''), {
    dot: true,
    matchBase: !pattern.startsWith('/'),
    nocomment: true,
    noext: true,
    nonegate: true,
  })
  return (file) => matcher.match(file)
}

const includes = paths.map((path) => {
  if (!staged && /[[*?{]/.test(path) && !existsSync(path)) return glob(path)
  return (file) => path === '.' || file === path || file.startsWith(path + '/')
})
const excludes = exclusions.map((arg) => glob(arg.slice(1)))

function requested(file) {
  if (!includes.some((matches) => matches(file))) return false
  // A !pattern can exclude a file or any of its parent directories.
  for (let path = file; excludes.length && path !== '.'; path = dirname(path)) {
    if (excludes.some((matches) => matches(path))) return false
  }
  return true
}

// Keep a single list so the CLI, editor and pre-commit hook agree. The
// patterns are rooted gitignore paths; Prettier needs literal filenames.
const { ignorePatterns } = JSON5.parse(readFileSync('.oxfmtrc.jsonc', 'utf8'))
const prettierFiles = ignorePatterns
  .map((pattern) => pattern.slice(1).replaceAll('\\', ''))
  .filter(requested)
for (const file of prettierFiles) {
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(
      `Remove stale Prettier fallback from .oxfmtrc.jsonc: ${file}`
    )
  }
}
const oxfmtFiles = paths.filter((file) => !prettierFiles.includes(file))

if (!staged) {
  // Unlike Prettier, oxfmt reads nested .gitignore files. Pass the checked-in
  // tsconfigs ignored by test/.gitignore explicitly so they stay covered.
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
  for (const file of fixtures.split('\0')) {
    if (file && requested(file) && !paths.includes(file)) oxfmtFiles.push(file)
  }
}

function run(name, files) {
  if (!files.length) return
  // Run Node directly: the fallback list exceeds the Windows .cmd length limit.
  const manifest = require.resolve(`${name}/package.json`)
  const { bin } = require(manifest)
  const cli = join(dirname(manifest), typeof bin === 'string' ? bin : bin[name])
  const flags = [mode]
  if (staged) {
    flags.push('--with-node-modules', '--ignore-path', '.prettierignore')
  }
  if (name === 'prettier') {
    console.log('Files using the Prettier fallback:', files.length)
    flags.push('--log-level', 'warn')
  } else {
    // A scoped glob can match only files handled by Prettier.
    if (
      staged ||
      (args.length && (prettierFiles.length || paths.every(existsSync)))
    ) {
      flags.push('--no-error-on-unmatched-pattern')
    }
    files = [...files, ...exclusions]
  }
  const child = spawn(process.execPath, [cli, ...flags, '--', ...files], {
    stdio: 'inherit',
  })
  child.on('exit', (code) => {
    if (code !== 0) process.exitCode = code || 1
  })
}

run('oxfmt', oxfmtFiles)
run('prettier', prettierFiles)
