import { execFile, fork } from 'child_process'
import { statSync } from 'fs'
import path from 'path'
import { promisify } from 'util'
import { resolveFrom } from '../lib/resolve-from'

export type LintFinding = {
  /** Relative to the project. */
  file: string
  line?: number
  rule?: string
  message: string
}

type Findings = {
  /** How many files ESLint read. */
  files: number
  errors: LintFinding[]
  warnings: LintFinding[]
  /** React and Next.js rules that a comment turned off, where they applied. */
  turnedOff: LintFinding[]
}

export type Lint =
  | ({
      status: 'checked'
      /** `changed`: only the files that git has as changed or untracked. */
      scope: 'changed' | 'project'
    } & Findings)
  /** No ESLint was found. The project can still have another linter. */
  | { status: 'none' }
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
  distDir: string,
  /** Lint only what changed in git, when the project is in a repository. */
  onlyChanged: boolean
): Promise<Lint> {
  if (!resolveFrom(projectDir, 'eslint', true)) return { status: 'none' }
  const changed = onlyChanged ? await changedFiles(projectDir) : null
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
    worker.send({ files: changed })
    worker.once('error', (error) => resolve({ failed: error.message }))
    worker.once('exit', () => {
      clearTimeout(timer)
      process.off('exit', stop)
      resolve({ failed: 'ESLint stopped without a result' })
    })
  })
  if (!('failed' in message))
    return {
      status: 'checked',
      scope: changed ? 'changed' : 'project',
      ...message,
    }
  return /could not find config|no eslint configuration/i.test(message.failed)
    ? { status: 'none' }
    : { status: 'failed', message: message.failed }
}

// What ESLint configs usually cover. Others would only be reported as ignored.
const LINTABLE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx?|json)$/

/**
 * The files of the project that are changed and not committed, or untracked,
 * relative to the project. `null` outside of a git repository.
 */
async function changedFiles(projectDir: string): Promise<string[] | null> {
  const git = async (...args: string[]) =>
    (
      await promisify(execFile)('git', args, {
        cwd: projectDir,
        maxBuffer: 64 * 1024 * 1024,
        // Reading only: an editor's git command may hold the lock.
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      })
    ).stdout
  let prefix: string
  let status: string
  try {
    ;[prefix, status] = await Promise.all([
      git('rev-parse', '--show-prefix'),
      git(
        'status',
        '--porcelain=v1',
        '-z',
        '--no-renames',
        '--untracked-files=all',
        '--',
        '.'
      ),
    ])
  } catch {
    return null
  }
  prefix = prefix.trim()
  return status.split('\0').flatMap((entry) => {
    // `XY path`, with the path from the root of the repository.
    const file = entry.slice(3 + prefix.length)
    if (!file || !LINTABLE.test(file)) return []
    if (/(^|\/)node_modules\//.test(file)) return []
    try {
      // A deleted file is listed too.
      return statSync(path.join(projectDir, file)).isFile() ? [file] : []
    } catch {
      return []
    }
  })
}

export function describeLint(lint: Lint): { summary: string; lines: string[] } {
  if (lint.status !== 'checked') {
    return {
      summary:
        lint.status === 'failed'
          ? `ESLint did not run: ${lint.message.trim().split('\n')[0]}`
          : "Not checked: no ESLint setup was found. Run the project's own linter, if it has one.",
      lines: [],
    }
  }
  const { errors, warnings, turnedOff, files, scope } = lint
  if (scope === 'changed' && files === 0) {
    return {
      summary:
        'No changed files in git to lint. next experimental-check lint checks the whole project.',
      lines: [],
    }
  }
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
      .concat(
        scope === 'changed'
          ? ` in ${some(files, 'file')} changed in git.`
          : ' in the whole project.'
      ),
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
