import { fork } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import path from 'path'
import { resolveFrom } from '../lib/resolve-from'

export type LintFinding = {
  /** Relative to the project. */
  file: string
  line?: number
  rule?: string
  message: string
}

type Findings = {
  errors: LintFinding[]
  warnings: LintFinding[]
  /** React and Next.js rules that a comment turned off, where they applied. */
  turnedOff: LintFinding[]
}

export type Lint =
  | ({ status: 'checked' } & Findings)
  /** `other`: the project has a lint script, and it is not ESLint. */
  | { status: 'none' | 'other' }
  | { status: 'failed'; message: string }

export type LintWorkerMessage = Findings | { failed: string }

const LINT_TIMEOUT_MS = 60_000
const SHOWN = 5

/**
 * Runs the project's own ESLint with its own configuration: no rules are
 * added. In a process of its own, as linting blocks and can be stopped there.
 */
export async function checkLint(
  projectDir: string,
  distDir: string
): Promise<Lint> {
  if (!resolveFrom(projectDir, 'eslint', true)) {
    return { status: hasLintScript(projectDir) ? 'other' : 'none' }
  }
  const message = await new Promise<LintWorkerMessage>((resolve) => {
    const worker = fork(
      require.resolve('./next-check-lint-worker'),
      [projectDir, distDir],
      // What a plugin prints is not part of the result.
      { cwd: projectDir, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }
    )
    const stop = () => worker.kill()
    const timer = setTimeout(() => {
      stop()
      resolve({ failed: `not done after ${LINT_TIMEOUT_MS / 1000} seconds` })
    }, LINT_TIMEOUT_MS)
    process.once('exit', stop)
    worker.once('message', (result: LintWorkerMessage) => resolve(result))
    worker.once('error', (error) => resolve({ failed: error.message }))
    worker.once('exit', () => {
      clearTimeout(timer)
      process.off('exit', stop)
      resolve({ failed: 'ESLint stopped without a result' })
    })
  })
  if (!('failed' in message)) return { status: 'checked', ...message }
  return /could not find config|no eslint configuration/i.test(message.failed)
    ? { status: 'none' }
    : { status: 'failed', message: message.failed }
}

function hasLintScript(projectDir: string): boolean {
  const file = path.join(projectDir, 'package.json')
  try {
    return (
      existsSync(file) &&
      JSON.parse(readFileSync(file, 'utf8')).scripts?.lint !== undefined
    )
  } catch {
    return false
  }
}

export function describeLint(lint: Lint): { summary: string; lines: string[] } {
  if (lint.status !== 'checked') {
    return {
      summary:
        lint.status === 'failed'
          ? `ESLint did not run: ${lint.message.trim().split('\n')[0]}`
          : lint.status === 'other'
            ? "Not checked: the project does not use ESLint. Run the project's lint script."
            : 'Not checked: no linter is set up in this project.',
      lines: [],
    }
  }
  const { errors, warnings, turnedOff } = lint
  const some = (n: number, noun: string) =>
    n > 0 && `${n} ${noun}${n === 1 ? '' : 's'}`
  return {
    summary: [
      some(errors.length, 'error'),
      some(warnings.length, 'warning'),
      turnedOff.length > 0 &&
        `a React or Next.js rule turned off in ${some(turnedOff.length, 'place')}`,
    ]
      .filter(Boolean)
      .join(', ')
      .replace(/^$/, 'No errors or warnings')
      .replace(/^a /, 'A ')
      .concat(' in the project.'),
    lines: [
      ...list(errors, 'Error'),
      ...list(warnings, 'Warning'),
      ...list(turnedOff, 'Turned off in a comment'),
    ],
  }
}

function list(findings: LintFinding[], kind: string): string[] {
  const lines = findings
    .slice(0, SHOWN)
    .map(
      ({ file, line, rule, message }) =>
        `${kind}: ${file}${line ? `:${line}` : ''} ${message}${rule ? ` (${rule})` : ''}`
    )
  return findings.length > SHOWN
    ? [...lines, `and ${findings.length - SHOWN} more`]
    : lines
}
