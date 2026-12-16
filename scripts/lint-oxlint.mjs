import { relative, sep } from 'node:path'
import { parseArgs } from 'node:util'
import execa from 'execa'

const { values, positionals } = parseArgs({
  options: { fix: { type: 'boolean' }, staged: { type: 'boolean' } },
  allowPositionals: true,
})
const paths = positionals.map(
  (file) => relative(process.cwd(), file).split(sep).join('/') || '.'
)
if (!paths.length) paths.push('.')

// Reporting unused directives is a root-only option in Oxlint. Examples and
// generated declarations have always opted out. Never feed the intentionally
// invalid tsconfigs in test or eval fixtures to the type-aware backend, even
// when the type-aware rule itself is disabled for those files.
const generated = [
  'packages/next/src/build/swc/generated-native.d.ts',
  'packages/next/src/build/swc/generated-wasm.d.ts',
  'rspack/crates/binding/index.d.ts',
]
const nonTypeAware = ['test', 'evals/evals']
const separate = [...nonTypeAware, 'examples', ...generated]

function contains(dir, path) {
  return dir === '.' || dir === path || path.startsWith(dir + '/')
}

function select(roots) {
  return paths.flatMap((path) =>
    roots
      .filter((root) => contains(root, path) || contains(path, root))
      .map((root) => (contains(root, path) ? path : root))
  )
}

// Tracked declarations that are also matched by .gitignore. Oxlint only checks
// them when passed explicitly rather than through a directory walk.
function withGitignored(selected, declarations) {
  const result = [...selected]
  for (const file of declarations) {
    if (!result.includes(file) && result.some((root) => contains(root, file))) {
      result.push(file)
    }
  }
  return result
}

async function lint(files, flags) {
  if (!files.length) return
  const result = await execa(
    'oxlint',
    [
      // Never pick up an example app's nested config.
      '-c',
      '.oxlintrc.jsonc',
      '--no-error-on-unmatched-pattern',
      ...flags,
      ...(values.fix ? ['--fix'] : []),
      '--',
      ...files,
    ],
    { preferLocal: true, stdio: 'inherit', reject: false }
  )
  if (result.exitCode == null) throw result
  if (result.exitCode) process.exitCode = result.exitCode
}

const strict = '--report-unused-disable-directives-severity=error'
await lint(
  paths.filter((path) => !separate.some((root) => contains(root, path))),
  [
    strict,
    ...(values.staged ? [] : ['--type-aware']),
    ...['test/**', 'evals/evals/**', 'examples/**', ...generated].flatMap(
      (pattern) => ['--ignore-pattern', pattern]
    ),
  ]
)
await lint(
  withGitignored(select(nonTypeAware), [
    'test/production/typescript-basic/app/next-env.d.ts',
    'test/production/typescript-basic/typechecking/next-env.d.ts',
  ]),
  [strict]
)
await lint(
  withGitignored(select(['examples', ...generated]), [
    'examples/with-docker-export-output/next-env.d.ts',
  ]),
  []
)
