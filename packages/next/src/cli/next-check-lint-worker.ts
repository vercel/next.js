import { createRequire } from 'module'
import path from 'path'
import { mkdirSync } from 'fs'
import type { LintFinding, LintWorkerMessage } from './next-check-lint'

// The parts of ESLint's Node.js API that are used, from version 8.57 on.
type Message = {
  ruleId: string | null
  severity: number
  message: string
  line?: number
}
type ESLintClass = {
  configType?: string
  new (options: object): {
    isPathIgnored(file: string): Promise<boolean>
    calculateConfigForFile(file: string): Promise<unknown>
    lintFiles(patterns: string[]): Promise<
      {
        filePath: string
        messages: Message[]
        suppressedMessages?: Message[]
      }[]
    >
  }
}

// Turning one of these off in a comment usually hides a bug at runtime. What
// other rules a project turns off is its own business.
const RUNTIME_RULES = /^(react-hooks|@next\/next)\//

async function lint(
  projectDir: string,
  distDir: string,
  /** The files to lint, relative to the project. `null`: all of them. */
  files: string[] | null
): Promise<LintWorkerMessage> {
  const { loadESLint } = createRequire(path.join(projectDir, 'package.json'))(
    'eslint'
  ) as { loadESLint(options: { cwd: string }): Promise<ESLintClass> }
  const ESLint = await loadESLint({ cwd: projectDir })
  const cache = path.join(distDir, 'cache', 'eslint')
  mkdirSync(cache, { recursive: true })
  const legacy = ESLint.configType === 'eslintrc'
  const eslint = new ESLint({
    cwd: projectDir,
    cache: true,
    cacheLocation: path.join(cache, '.cache'),
    // By content: a file can change twice within one timestamp.
    cacheStrategy: 'content',
    errorOnUnmatchedPattern: false,
    // The build output, `.next` for `.next/dev`: not every config ignores it.
    ignorePatterns: [
      path.relative(projectDir, distDir).split(path.sep)[0] + '/**',
    ],
    ...(legacy
      ? {
          extensions: ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'],
        }
      : { warnIgnored: false }),
  })
  const errors: LintFinding[] = []
  const warnings: LintFinding[] = []
  const turnedOff: LintFinding[] = []
  let patterns = ['.']
  if (files) {
    // Fails when there is no config, as linting the whole project would.
    await eslint.calculateConfigForFile(path.join(projectDir, 'index.js'))
    patterns = []
    for (const file of files) {
      const absolute = path.join(projectDir, file)
      if (!(await eslint.isPathIgnored(absolute))) patterns.push(absolute)
    }
  }
  const results = patterns.length > 0 ? await eslint.lintFiles(patterns) : []
  for (const file of results) {
    const finding = ({ ruleId, message, line }: Message): LintFinding => ({
      file: path.relative(projectDir, file.filePath),
      line,
      rule: ruleId ?? undefined,
      message: message.trim().split('\n')[0],
    })
    for (const message of file.messages) {
      ;(message.severity === 2 ? errors : warnings).push(finding(message))
    }
    for (const message of file.suppressedMessages ?? []) {
      if (RUNTIME_RULES.test(message.ruleId ?? '')) {
        turnedOff.push(finding(message))
      }
    }
  }
  return { files: results.length, errors, warnings, turnedOff }
}

const [projectDir, distDir] = process.argv.slice(2)
process.once('message', ({ files }: { files: string[] | null }) => {
  lint(projectDir, distDir, files)
    .catch((error: Error): LintWorkerMessage => ({ failed: error.message }))
    .then((message) => process.send!(message, () => process.exit()))
})
