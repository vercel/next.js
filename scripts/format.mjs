import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, sep } from 'node:path'
import JSON5 from 'json5'

const require = createRequire(import.meta.url)
const [mode, ...args] = process.argv.slice(2)
if (mode !== '--check' && mode !== '--write') {
  throw new Error('Expected --check or --write')
}

const staged = args[0] === '--staged'
if (staged) args.shift()
// lint-staged passes absolute paths, including tracked node_modules fixtures.
const paths = args.map(
  (file) => relative(process.cwd(), file).split(sep).join('/') || '.'
)
if (!staged && !paths.length) paths.push('.')

function requested(file) {
  return paths.some(
    (path) => path === '.' || path === file || file.startsWith(path + '/')
  )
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
  } else if (staged || (args.length && args.every(existsSync))) {
    // A staged batch or a directory can contain only ignored or fallback files.
    flags.push('--no-error-on-unmatched-pattern')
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
