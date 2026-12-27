import { createRequire } from 'module'
import path from 'path'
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
  distDir: string
): Promise<LintWorkerMessage> {
  const { loadESLint } = createRequire(path.join(projectDir, 'package.json'))(
    'eslint'
  ) as { loadESLint(options: { cwd: string }): Promise<ESLintClass> }
  const ESLint = await loadESLint({ cwd: projectDir })
  const eslint = new ESLint({
    cwd: projectDir,
    // The build output, `.next` for `.next/dev`: not every config ignores it.
    ignorePatterns: [
      path.relative(projectDir, distDir).split(path.sep)[0] + '/**',
    ],
    ...(ESLint.configType === 'eslintrc' && {
      extensions: ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'],
    }),
  })
  const errors: LintFinding[] = []
  const warnings: LintFinding[] = []
  const turnedOff: LintFinding[] = []
  for (const file of await eslint.lintFiles(['.'])) {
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
  return { errors, warnings, turnedOff }
}

const [projectDir, distDir] = process.argv.slice(2)
lint(projectDir, distDir)
  .catch((error: Error): LintWorkerMessage => ({ failed: error.message }))
  .then((message) => process.send!(message, () => process.exit()))
