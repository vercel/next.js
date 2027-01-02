import type { SpawnSyncReturns } from 'child_process'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'fs'
import { tmpdir } from 'os'
import { realpath } from 'fs/promises'
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'path'

import spawn from 'next/dist/compiled/cross-spawn'
import picomatch from 'next/dist/compiled/picomatch'

import * as Log from '../../build/output/log'
import { bold, cyan, dim } from '../picocolors'
import { getAgentName } from '../../telemetry/agent-name'
import { Telemetry } from '../../telemetry/storage'
import { chooseOption } from './choose-option'
import { getHarnessDisplayName } from './harness'
import { getHarnessModels, type UpgradeModel } from './model-discovery'
import {
  registerSecrets,
  remainingSteps,
  setupSecrets,
  type AgentAuth,
} from './setup-secrets'

const WORKFLOW = '.github/workflows/next-upgrade.yml'
const TEMPLATE = 'templates/next-upgrade.yml'
const SOURCE = 'vercel/next-upgrade-action'
const WORKFLOW_EFFORTS = {
  codex: ['minimal', 'low', 'medium', 'high', 'xhigh'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
}
const SETUP_BRANCH = 'next-upgrade/setup'
const REFRESH_SCOPE = 'gh auth refresh -h github.com -s workflow'
const SECRET = 'NEXT_UPGRADE_AGENT_CREDENTIAL'
const PUBLISH_SECRET = 'NEXT_UPGRADE_PUBLISH_TOKEN'
const TITLE = 'Set up scheduled Next.js upgrades'

const AUTH_OPTIONS: Record<
  AgentAuth,
  {
    label: string
    agent: 'codex' | 'claude'
    credential: 'api-key' | 'ai-gateway' | 'subscription'
  }
> = {
  'codex-openai-api-key': {
    label: 'Codex with an OpenAI API key',
    agent: 'codex',
    credential: 'api-key',
  },
  'claude-anthropic-api-key': {
    label: 'Claude Code with an Anthropic API key',
    agent: 'claude',
    credential: 'api-key',
  },
  'codex-ai-gateway-api-key': {
    label: 'Codex with a Vercel AI Gateway API key',
    agent: 'codex',
    credential: 'ai-gateway',
  },
  'claude-ai-gateway-api-key': {
    label: 'Claude Code with a Vercel AI Gateway API key',
    agent: 'claude',
    credential: 'ai-gateway',
  },
  'claude-subscription': {
    label: 'Claude Code with a Claude subscription',
    agent: 'claude',
    credential: 'subscription',
  },
}

type Policy = 'security' | 'latest'
type SetupResult = {
  status:
    | 'pull_request_opened'
    | 'already_installed'
    | 'pull_request_open'
    | 'cancelled'
    | 'blocked'
    | 'failed'
}

type Repository = {
  full_name: string
  default_branch: string
  permissions?: { push?: boolean }
  archived?: boolean
  disabled?: boolean
}

type Pull = {
  state?: string
  html_url?: string
  head?: { ref?: string; sha?: string }
  base?: { ref?: string }
}

type FileContent = { type: string; content: string; encoding: string }

class SetupError extends Error {
  constructor(
    message: string,
    readonly status: 'blocked' | 'failed' = 'failed'
  ) {
    super(message)
  }
}

function isSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
}

// A bare command name could run a copy planted in the checkout: Windows looks
// in the working directory before PATH, and package runners put the project's
// node_modules/.bin on PATH, along with that of every directory above it, which
// the checkout controls for an app below the Git root. Run commands only from
// absolute PATH directories outside the working directory and node_modules.
// A PATH entry or candidate that is missing or unreadable is skipped.
const unusable = new Set(['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'])

function findCommand({
  name,
  cwd,
  env,
}: {
  name: string
  cwd: string
  env: NodeJS.ProcessEnv
}) {
  const extensions =
    process.platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
      : ['']
  // An empty trusted PATH splits into '', which would name the bare command
  // in the working directory.
  for (const directory of trustedPath({ root: cwd, env })
    .split(delimiter)
    .filter(Boolean)) {
    for (const extension of extensions) {
      const file = join(directory, name + extension)
      try {
        if (!statSync(file).isFile()) {
          continue
        }

        if (process.platform !== 'win32') {
          accessSync(file, constants.X_OK)
        }

        return file
      } catch (error) {
        if (!unusable.has((error as NodeJS.ErrnoException).code ?? '')) {
          throw error
        }
      }
    }
  }

  return null
}

// Setup also hands this PATH to children that search PATH themselves, like an
// agent CLI whose shebang runs `env node`.
function trustedPath({ root, env }: { root: string; env: NodeJS.ProcessEnv }) {
  const outside = (path: string) => {
    const fromRoot = relative(root, path)
    return (
      !path.split(sep).includes('node_modules') &&
      (fromRoot === '..' ||
        fromRoot.startsWith(`..${sep}`) ||
        isAbsolute(fromRoot))
    )
  }

  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH')
  const path = pathKey === undefined ? undefined : env[pathKey]
  return (path ?? '')
    .split(delimiter)
    .flatMap((entry) => {
      // Reject project directories before touching the filesystem, so a
      // checkout-controlled link is never followed (on Windows, to an SMB share).
      if (!isAbsolute(entry) || !outside(entry)) {
        return []
      }

      let directory: string
      try {
        directory = realpathSync(entry)
      } catch (error) {
        if (unusable.has((error as NodeJS.ErrnoException).code ?? '')) {
          return []
        }

        throw error
      }

      return outside(directory) ? [directory] : []
    })
    .join(delimiter)
}

function commandNotFound(command: string): SpawnSyncReturns<string> {
  const error: NodeJS.ErrnoException = new Error(`${command} not found`)
  error.code = 'ENOENT'
  return {
    pid: 0,
    output: [],
    stdout: '',
    stderr: '',
    status: null,
    signal: null,
    error,
  }
}

function run({
  command,
  args,
  cwd,
  env,
  input,
  checkout,
}: {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  input?: string
  checkout?: string
}): SpawnSyncReturns<string> {
  const file = findCommand({ name: command, cwd: checkout ?? cwd, env })
  if (!file) {
    return commandNotFound(command)
  }

  return spawn.sync(file, args, {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
  })
}

// On Windows, any open that passes through a project link can reach a network
// share and send the user's credentials, and a path checked first can be
// swapped for a link before it is opened. There, setup reads project files
// from the Git objects of HEAD, which never follow worktree links.
function gitObject({
  root,
  path,
  args,
}: {
  root: string
  path: string
  args: string[]
}) {
  const name = relative(root, path).split(sep).join('/')
  const git = findCommand({ name: 'git', cwd: root, env: process.env })
  if (!git) {
    return commandNotFound('git')
  }

  return spawn.sync(git, [...args, `HEAD:${name}`], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    windowsHide: true,
  })
}

export function projectPathExists({
  root,
  path,
  platform,
}: {
  root: string
  path: string
  platform: NodeJS.Platform
}) {
  if (platform !== 'win32') {
    return existsSync(path)
  }

  return gitObject({ root, path, args: ['cat-file', '-e'] }).status === 0
}

function readProjectText({ root, path }: { root: string; path: string }) {
  if (process.platform !== 'win32') {
    return readFileSync(path, 'utf8')
  }

  const result = gitObject({ root, path, args: ['cat-file', 'blob'] })
  if (result.status !== 0) {
    throw new SetupError(
      `On Windows, setup reads committed project files. Commit ${relative(root, path).split(sep).join('/')} and run setup again.`,
      'blocked'
    )
  }

  return result.stdout
}

export async function setupUpgradeCI({
  directory: requestedDirectory,
  policy,
}: {
  directory: string
  policy: true | string
}): Promise<SetupResult> {
  const env = {
    ...process.env,
    GH_DEBUG: '',
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    // Forced colors would wrap the JSON gh prints in escape codes.
    CLICOLOR_FORCE: '0',
    GH_FORCE_TTY: '',
  }
  // A coding agent can run setup in a terminal but cannot answer its menus,
  // so it gets the defaults, like a run without a terminal.
  const agentName = await getAgentName()
  const interactive =
    Boolean(process.stdin.isTTY && process.stdout.isTTY) && !agentName

  try {
    if (policy !== true && policy !== 'security' && policy !== 'latest') {
      throw new SetupError(
        'Use security or latest with --ci. Put the app directory before the flag, as in next upgrade my-app --ci security.',
        'blocked'
      )
    }

    let directory: string
    try {
      directory = await realpath(requestedDirectory)
    } catch (error) {
      throw new SetupError(
        `Could not find the app directory. ${String(error)}`,
        'blocked'
      )
    }

    // Find the checkout without running Git, so the Git that setup runs never
    // comes from a directory inside it, even one above the app.
    let checkout = directory
    while (
      !existsSync(join(checkout, '.git')) &&
      dirname(checkout) !== checkout
    ) {
      checkout = dirname(checkout)
    }

    const git = (...args: string[]) =>
      run({ command: 'git', args, cwd: directory, env, checkout })
    const top = git('rev-parse', '--show-toplevel')
    const origin = git('remote', 'get-url', 'origin')
    const match =
      origin.status === 0
        ? origin.stdout
            .trim()
            .match(
              /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+?)(?:\.git)?$/
            )
        : null
    if (top.status !== 0 || match === null || /\/\.{1,2}$/.test(match[1])) {
      throw new SetupError(
        'Run setup in a Git checkout with a GitHub.com origin.',
        'blocked'
      )
    }

    const root = await realpath(top.stdout.trim())
    let repo = match[1]

    const manifestPath = join(directory, 'package.json')
    if (
      !projectPathExists({
        root,
        path: manifestPath,
        platform: process.platform,
      })
    ) {
      throw new SetupError(
        'Run setup from the directory of a Next.js app.',
        'blocked'
      )
    }

    let manifest: Record<string, unknown> | null = null
    try {
      manifest = JSON.parse(readProjectText({ root, path: manifestPath }))
    } catch (error) {
      throw new SetupError(
        `Could not read the app package.json. ${String(error)}`,
        'blocked'
      )
    }

    if (
      typeof manifest !== 'object' ||
      manifest === null ||
      Array.isArray(manifest)
    ) {
      throw new SetupError('Could not read the app package.json.', 'blocked')
    }

    const declarations = [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
    ].flatMap((field) => {
      const dependencies = manifest[field] as
        | Record<string, unknown>
        | undefined
      return typeof dependencies === 'object' &&
        dependencies !== null &&
        Object.hasOwn(dependencies, 'next')
        ? [dependencies.next]
        : []
    })
    if (
      declarations.length === 0 ||
      !['app', 'pages', 'src/app', 'src/pages'].some((name) =>
        projectPathExists({
          root,
          path: join(directory, name),
          platform: process.platform,
        })
      )
    ) {
      throw new SetupError(
        'No Next.js app was found in this directory.',
        'blocked'
      )
    }

    const findLockfiles = (at: string) =>
      ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'].filter((file) =>
        projectPathExists({
          root,
          path: join(at, file),
          platform: process.platform,
        })
      )
    // An app with its own lockfile installs on its own. Otherwise setup runs
    // from the directory with the lockfile, such as a workspace root, and is
    // passed the app path.
    let installRoot = directory
    let lockfiles = findLockfiles(directory)
    if (lockfiles.length === 0) {
      const cwd = await realpath(process.cwd())
      const toApp = relative(cwd, directory)
      const fromRoot = relative(root, cwd)
      const inside = (path: string) =>
        path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
      if (
        !inside(toApp) ||
        !inside(fromRoot) ||
        (lockfiles = findLockfiles(cwd)).length !== 1
      ) {
        throw new SetupError(
          'Run setup from the directory with the lockfile and pass the app path, as in next upgrade apps/web --ci.',
          'blocked'
        )
      }

      // The scheduled install runs at this directory, so it only installs the
      // app when the app is one of its workspace packages.
      let patterns: string[] = []
      const pnpmWorkspace = join(cwd, 'pnpm-workspace.yaml')
      if (
        lockfiles[0] === 'pnpm-lock.yaml' &&
        projectPathExists({
          root,
          path: pnpmWorkspace,
          platform: process.platform,
        })
      ) {
        // pnpm accepts a block list at any indentation, a flow list, and CRLF.
        const lines = readProjectText({ root, path: pnpmWorkspace })
          .replace(/^\uFEFF/, '')
          .split(/\r?\n/)
          .map((line) => line.replace(/\s+#.*$/, '').replace(/^\s*#.*$/, ''))
        const key = lines.findIndex((line) =>
          /^["']?packages["']?\s*:/.test(line)
        )
        const inline = key < 0 ? '' : lines[key].replace(/^[^:]*:/, '').trim()
        const entries: string[] = []
        if (inline.startsWith('[')) {
          let flow = inline
          for (
            let index = key + 1;
            !flow.includes(']') && index < lines.length;
            index++
          ) {
            flow += lines[index]
          }

          entries.push(...flow.replace(/^\[|\].*$/g, '').split(','))
        } else if (key >= 0 && inline === '') {
          for (const line of lines.slice(key + 1)) {
            if (line.trim() === '') {
              continue
            }

            const item = /^\s*-\s*(.*)$/.exec(line)
            if (!item) {
              break
            }

            entries.push(item[1])
          }
        }

        patterns = entries
          .map((entry) => entry.trim().replace(/^(['"])(.*)\1$/, '$2'))
          .filter(Boolean)
      } else if (lockfiles[0] !== 'pnpm-lock.yaml') {
        let parsed: unknown = null
        const rootManifest = join(cwd, 'package.json')
        if (
          projectPathExists({
            root,
            path: rootManifest,
            platform: process.platform,
          })
        ) {
          try {
            parsed = JSON.parse(readProjectText({ root, path: rootManifest }))
          } catch (error) {
            throw new SetupError(
              `Could not read ${relative(root, rootManifest).split(sep).join('/')}. ${String(error)}`,
              'blocked'
            )
          }
        }
        const workspaces = Object(Object(parsed).workspaces)
        const list = Array.isArray(workspaces)
          ? workspaces
          : workspaces.packages
        patterns = Array.isArray(list)
          ? list.filter((entry): entry is string => typeof entry === 'string')
          : []
      }

      const member = toApp.split(sep).join('/')
      const matches = (pattern: string) =>
        picomatch(pattern.replace(/^\.\//, '').replace(/\/+$/, ''))(member)
      if (
        !patterns.some(
          (pattern) => !pattern.startsWith('!') && matches(pattern)
        ) ||
        patterns.some(
          (pattern) => pattern.startsWith('!') && matches(pattern.slice(1))
        )
      ) {
        throw new SetupError(
          // The app path is not validated yet, so the message does not print it.
          "The workspace at the directory you ran setup from does not include the app. Add it to the workspace packages, or run setup where the app's lockfile is.",
          'blocked'
        )
      }

      installRoot = cwd
    }

    const unsupported =
      installRoot === directory
        ? 'Scheduled upgrades currently support a single app that uses npm, pnpm, or Yarn 1, with one committed lockfile next to its package.json. Workspaces, Yarn 2 and later, and Bun are not supported yet.'
        : 'Scheduled upgrades currently support an app in an npm, pnpm, or Yarn 1 workspace, set up from the workspace root with its one committed lockfile. Nested workspaces, catalog: and workspace: versions of next, Yarn 2 and later, and Bun are not supported yet.'
    if (
      declarations.some(
        (specifier) =>
          typeof specifier !== 'string' ||
          /^(?:catalog|workspace):/.test(specifier)
      ) ||
      Object.hasOwn(manifest, 'workspaces') ||
      lockfiles.length !== 1 ||
      (lockfiles[0] === 'yarn.lock' &&
        readProjectText({
          root,
          path: join(installRoot, 'yarn.lock'),
        }).includes('\n__metadata:'))
    ) {
      throw new SetupError(unsupported, 'blocked')
    }

    // Scheduled runs read the default branch, so the lockfile must be committed.
    const lockfilePath =
      installRoot === directory
        ? `./${lockfiles[0]}`
        : relative(root, join(installRoot, lockfiles[0])).split(sep).join('/')
    if (git('cat-file', '-e', `HEAD:${lockfilePath}`).status !== 0) {
      throw new SetupError(
        `Commit the ${lockfiles[0]}, push it to the default branch, and run setup again.`,
        'blocked'
      )
    }

    // A lockfile between the app and the install root, or a workspace file
    // anywhere above the app other than at the install root, would make the
    // package manager use another root.
    let belowInstallRoot = true
    for (let current = directory; ; current = join(current, '..')) {
      const atInstallRoot = current === installRoot && current !== directory
      // create-next-app writes a pnpm-workspace.yaml without packages for
      // build settings, so only one listing packages makes the app a
      // workspace. Above the app, any of them makes pnpm use another root.
      const pnpmWorkspace = join(current, 'pnpm-workspace.yaml')
      if (
        ['bun.lock', 'bun.lockb'].some((file) =>
          projectPathExists({
            root,
            path: join(current, file),
            platform: process.platform,
          })
        ) ||
        (current !== directory &&
          current !== installRoot &&
          belowInstallRoot &&
          findLockfiles(current).length > 0) ||
        (!atInstallRoot &&
          projectPathExists({
            root,
            path: pnpmWorkspace,
            platform: process.platform,
          }) &&
          (current !== directory ||
            /^packages\s*:/m.test(
              readProjectText({ root, path: pnpmWorkspace })
            )))
      ) {
        throw new SetupError(unsupported, 'blocked')
      }

      if (current === installRoot) {
        belowInstallRoot = false
      }

      // An app inside a workspace shares the root's lockfile and install.
      const ancestorManifest = join(current, 'package.json')
      if (
        current !== directory &&
        !atInstallRoot &&
        projectPathExists({
          root,
          path: ancestorManifest,
          platform: process.platform,
        })
      ) {
        let parsed: unknown
        try {
          parsed = JSON.parse(readProjectText({ root, path: ancestorManifest }))
        } catch (error) {
          throw new SetupError(
            `Could not read ${relative(root, ancestorManifest).split(sep).join('/')}. ${String(error)}`,
            'blocked'
          )
        }

        if (Object.hasOwn(Object(parsed), 'workspaces')) {
          throw new SetupError(unsupported, 'blocked')
        }
      }

      if (current === root || join(current, '..') === current) {
        break
      }
    }

    const appPath = relative(root, directory).split(sep).join('/') || '.'
    const installPath = relative(root, installRoot).split(sep).join('/') || '.'
    for (const path of [appPath, installPath]) {
      if (
        isAbsolute(path) ||
        path
          .split('/')
          .some((part) => part === '..' || part.toLowerCase() === '.git') ||
        path.trim() !== path ||
        path.includes('\\') ||
        path.includes(':') ||
        path.includes('${{') ||
        /[\u2028-\u202e\u2066-\u2069]/.test(path) ||
        Array.from(path).some(
          (char) => char < ' ' || (char >= '\x7f' && char <= '\x9f')
        )
      ) {
        throw new SetupError('The app has an unsafe path.', 'blocked')
      }
    }

    // Callers that pass missing or DELETE type the null they can get back.
    function api<T>({
      endpoint,
      description,
      method,
      body,
      missing,
    }: {
      endpoint: string
      description: string
      method?: 'POST' | 'DELETE'
      body?: object
      missing?: true
    }): T {
      const args = ['api', '--hostname', 'github.com', endpoint]
      if (method) {
        args.push('--method', method)
      }

      if (body !== undefined) {
        args.push('--input', '-')
      }

      const result = run({
        command: 'gh',
        args,
        cwd: root,
        env,
        input: body === undefined ? undefined : JSON.stringify(body),
      })
      if (result.status !== 0) {
        if (missing && /^gh: .*\(HTTP 404\)$/m.test(result.stderr ?? '')) {
          return null as T
        }

        if (
          result.error !== undefined &&
          (result.error as NodeJS.ErrnoException).code === 'ENOENT'
        ) {
          throw new SetupError(
            'Install and authenticate the GitHub CLI to set up scheduled upgrades.',
            'blocked'
          )
        }

        // gh exits with 4 when it is not signed in.
        if (result.status === 4) {
          throw new SetupError(
            'Run gh auth login, then run setup again.',
            'blocked'
          )
        }

        // gh's own error line, such as `gh: Not Found (HTTP 404)`, says why.
        const reason = (result.stderr ?? '').match(/^gh: .*$/m)
        throw new SetupError(
          reason ? `${description} ${reason[0]}` : description
        )
      }

      if (method === 'DELETE') {
        return null as T
      }

      let parsed: T | null
      try {
        parsed = JSON.parse(result.stdout)
      } catch (error) {
        throw new SetupError(`${description} ${String(error)}`)
      }

      if (parsed === null) {
        throw new SetupError(description)
      }

      return parsed
    }

    const repository = api<Repository>({
      endpoint: `repos/${repo}`,
      description: 'Could not look up the GitHub repository.',
    })
    // A renamed or transferred repository answers under its current name,
    // which pull request URLs and the open pull request lookup use.
    if (
      typeof repository.full_name === 'string' &&
      /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repository.full_name)
    ) {
      repo = repository.full_name
    }

    const base = repository.default_branch
    if (
      typeof base !== 'string' ||
      git('check-ref-format', `refs/heads/${base}`).status !== 0 ||
      base === SETUP_BRANCH
    ) {
      throw new SetupError('GitHub did not return a valid default branch.')
    }

    function pullUrl(pull: Pull) {
      const prefix = `https://github.com/${repo}/pull/`
      const url = pull.html_url
      if (
        !url ||
        !url.toLowerCase().startsWith(prefix.toLowerCase()) ||
        !/^[1-9][0-9]*$/.test(url.slice(prefix.length))
      ) {
        throw new SetupError(
          'GitHub did not return a valid setup pull request URL.'
        )
      }

      return url
    }

    // Setup pins the reusable workflow to the commit it reads the template from.
    function actionSha(): string {
      const testingSha = process.env.__NEXT_UPGRADE_CI_WORKFLOW_SHA_FOR_TESTING
      if (testingSha) {
        if (!isSha(testingSha)) {
          throw new SetupError(
            '__NEXT_UPGRADE_CI_WORKFLOW_SHA_FOR_TESTING must be a full commit SHA.',
            'blocked'
          )
        }

        return testingSha
      }

      const head = Object(
        api<{ object?: { type?: string; sha?: string } }>({
          endpoint: `repos/${SOURCE}/git/ref/heads/main`,
          description: `Could not look up the ${SOURCE} main branch.`,
        }).object
      )
      if (head.type !== 'commit' || !isSha(head.sha)) {
        throw new SetupError(
          `GitHub did not resolve the ${SOURCE} main branch to a commit.`
        )
      }

      return head.sha
    }

    // Opens the setup pull request from a branch at the default branch head
    // that adds or updates the workflow file.
    function publish({
      workflow,
      title,
      body,
    }: {
      workflow: string
      title: string
      body: string
    }): string {
      // A branch that appeared or moved since the question may hold other
      // changes, so setup otherwise only ever creates it.
      const current = api<{ object?: { sha?: string } } | null>({
        endpoint: `repos/${repo}/git/ref/heads/${SETUP_BRANCH}`,
        description: 'Could not look up the setup branch.',
        missing: true,
      })
      if (current) {
        if (
          staleBranch === null ||
          Object(current.object).sha !== staleBranch
        ) {
          throw new SetupError(
            `The ${SETUP_BRANCH} branch already exists. Delete it and run setup again.`,
            'blocked'
          )
        }

        api({
          endpoint: `repos/${repo}/git/refs/heads/${SETUP_BRANCH}`,
          description: 'Could not delete the setup branch.',
          method: 'DELETE',
        })
      }

      const created = api<{ object?: { sha?: string } }>({
        endpoint: `repos/${repo}/git/refs`,
        description: 'Could not create the setup branch.',
        method: 'POST',
        body: { ref: `refs/heads/${SETUP_BRANCH}`, sha: baseSha },
      })
      if (Object(created.object).sha !== baseSha) {
        throw new SetupError(
          'GitHub did not confirm the setup branch at the expected base commit.'
        )
      }

      // GitHub signs this commit and checks the branch head atomically.
      let headSha: string | undefined
      let pull: Pull | null = null
      try {
        const commit = api<{
          data?: { createCommitOnBranch?: { commit?: { oid?: string } } }
        }>({
          endpoint: 'graphql',
          description: `Could not commit the setup workflow. If the GitHub CLI lacks the workflow scope, run ${REFRESH_SCOPE}.`,
          method: 'POST',
          body: {
            query:
              'mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }',
            variables: {
              input: {
                branch: {
                  repositoryNameWithOwner: repo,
                  branchName: SETUP_BRANCH,
                },
                expectedHeadOid: baseSha,
                message: { headline: title },
                fileChanges: {
                  additions: [
                    {
                      path: WORKFLOW,
                      contents: Buffer.from(workflow).toString('base64'),
                    },
                  ],
                },
              },
            },
          },
        })
        headSha = Object(
          Object(Object(commit.data).createCommitOnBranch).commit
        ).oid
        if (!isSha(headSha)) {
          throw new SetupError(
            `GitHub did not confirm the workflow commit. If the GitHub CLI lacks the workflow scope, run ${REFRESH_SCOPE}.`
          )
        }

        // Reviewers who did not run setup learn from the pull request what the
        // workflow does and what it needs before it can run.
        pull = api<Pull>({
          endpoint: `repos/${repo}/pulls`,
          description: 'GitHub could not create the setup pull request.',
          method: 'POST',
          body: {
            title,
            head: SETUP_BRANCH,
            base,
            body,
          },
        })
      } catch (error) {
        // Remove the branch setup just created, so a failure leaves nothing to
        // delete before the next attempt.
        try {
          api({
            endpoint: `repos/${repo}/git/refs/heads/${SETUP_BRANCH}`,
            description: 'Could not delete the setup branch.',
            method: 'DELETE',
          })
        } catch (cleanupError) {
          Log.warn(
            `Could not delete the ${SETUP_BRANCH} branch. Delete it on GitHub before you run setup again. ${String(cleanupError)}`
          )
        }

        throw error
      }

      if (
        pull === null ||
        pull.state !== 'open' ||
        Object(pull.head).sha !== headSha ||
        Object(pull.base).ref !== base
      ) {
        throw new SetupError(
          'GitHub did not confirm the expected setup pull request.'
        )
      }

      return pullUrl(pull)
    }

    const branch = api<{ name: string; commit: { sha: string } }>({
      endpoint: `repos/${repo}/branches/${encodeURIComponent(base)}`,
      description: 'Could not look up the consumer default branch.',
    })
    if (branch.name !== base || !isSha(Object(branch.commit).sha)) {
      throw new SetupError(
        'GitHub did not confirm the requested branch and commit.'
      )
    }

    const baseSha = branch.commit.sha

    let added: string | null = null
    const existingWorkflow = api<FileContent | null>({
      endpoint: `repos/${repo}/contents/${WORKFLOW}?ref=${baseSha}`,
      description:
        'Could not check the default branch for an existing workflow.',
      missing: true,
    })
    if (existingWorkflow) {
      if (existingWorkflow.type !== 'file') {
        throw new SetupError('The setup workflow path is occupied.', 'blocked')
      }

      // One workflow lists every app, so another app is added to its list.
      const existing = Buffer.from(existingWorkflow.content, 'base64')
        .toString('utf8')
        .split(/\r?\n/)
      const unquote = (value: string) =>
        /^'.*'$/.test(value) ? value.slice(1, -1).replaceAll("''", "'") : value
      const single = existing.findIndex((line) => /^ {6}app-path: /.test(line))
      const block = existing.indexOf('      app-paths: |')
      let end = block + 1
      while (block >= 0 && /^ {8}\S/.test(existing[end] ?? '')) {
        end++
      }

      const listed =
        block >= 0
          ? existing.slice(block + 1, end).map((line) => line.trim())
          : single >= 0
            ? [unquote(existing[single].replace(/^ {6}app-path: /, ''))]
            : []
      if (listed.includes(appPath)) {
        const ref = base.split('/').map(encodeURIComponent).join('/')
        const url = `https://github.com/${repo}/blob/${ref}/${WORKFLOW}`
        Log.info(`Scheduled upgrades are already installed: ${url}`)
        return { status: 'already_installed' }
      }

      const installLine = existing.find((line) =>
        /^ {6}install-path: /.test(line)
      )
      const listedInstall =
        installLine === undefined
          ? ''
          : unquote(installLine.replace(/^ {6}install-path: /, ''))
      const uses = existing.findIndex((line) =>
        new RegExp(
          `^ {4}uses: ${`${SOURCE}/${WORKFLOW}`.replaceAll('.', '\\.')}@[0-9a-f]{40}$`
        ).test(line)
      )
      if (listed.length === 0 || (block >= 0 && single >= 0) || uses < 0) {
        throw new SetupError(
          `Could not find the app list in ${WORKFLOW}. Add ${appPath} to it by hand.`,
          'blocked'
        )
      }

      if (listedInstall !== (installRoot === directory ? '' : installPath)) {
        // The listed install-path comes from the repository unchecked, so the
        // message names only the validated app.
        throw new SetupError(
          `${WORKFLOW} installs its apps from a different directory than ${appPath}. Set up apps that share one install root in one workflow.`,
          'blocked'
        )
      }

      added = [
        // The list needs a reusable workflow that reads app-paths.
        ...existing.slice(0, uses),
        `    uses: ${SOURCE}/${WORKFLOW}@${actionSha()}`,
        ...existing.slice(uses + 1, block >= 0 ? block : single),
        '      app-paths: |',
        ...[...listed, appPath].map((path) => `        ${path}`),
        ...existing.slice(block >= 0 ? end : single + 1),
      ].join('\n')
    }

    // Setup always uses one branch, so an open pull request from it is the
    // earlier setup.
    const owner = repo.split('/')[0]
    const pulls = api<Pull[]>({
      endpoint: `repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${SETUP_BRANCH}`)}&base=${encodeURIComponent(base)}`,
      description: 'Could not check for an open setup pull request.',
    })
    if (!Array.isArray(pulls)) {
      throw new SetupError('GitHub did not return the open pull requests.')
    }

    const open = pulls.find(
      (pull) =>
        pull.state === 'open' &&
        Object(pull.base).ref === base &&
        Object(pull.head).ref === SETUP_BRANCH
    )
    if (open) {
      const url = pullUrl(open)
      Log.info(`A setup pull request is already open: ${url}`)
      return { status: 'pull_request_open' }
    }

    // Check what in the repository would stop publishing before any question.
    if (
      !Object(repository.permissions).push ||
      repository.archived ||
      repository.disabled
    ) {
      throw new SetupError(
        'The GitHub account needs write access to the consumer repository.',
        'blocked'
      )
    }

    // GitHub rejects workflow files from an OAuth token without the workflow
    // scope. Other tokens do not report scopes, so the commit decides.
    const user = run({
      command: 'gh',
      args: ['api', '--hostname', 'github.com', 'user', '--include'],
      cwd: root,
      env,
    })
    if (user.status !== 0) {
      throw new SetupError('Could not check the GitHub CLI account.')
    }

    const scopes = /^x-oauth-scopes:(.*)$/im.exec(user.stdout)
    if (
      scopes !== null &&
      !scopes[1].split(',').some((scope) => scope.trim() === 'workflow')
    ) {
      throw new SetupError(
        `The GitHub CLI needs the workflow scope to add the setup workflow. Run ${REFRESH_SCOPE} and run setup again.`,
        'blocked'
      )
    }

    // The branch may hold someone else's work, so setup deletes it only when
    // the user agrees, and only at the commit they saw.
    let staleBranch: string | null = null
    const leftover = api<{ object?: { sha?: string } } | null>({
      endpoint: `repos/${repo}/git/ref/heads/${SETUP_BRANCH}`,
      description: 'Could not look up the setup branch.',
      missing: true,
    })
    if (leftover) {
      const leftoverSha = Object(leftover.object).sha
      if (!interactive || !isSha(leftoverSha)) {
        throw new SetupError(
          `The ${SETUP_BRANCH} branch already exists. Delete it and run setup again.`,
          'blocked'
        )
      }

      const comparison = api<{
        ahead_by?: number
        files?: { filename?: string }[]
      }>({
        endpoint: `repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(leftoverSha)}`,
        description:
          'Could not compare the setup branch with the default branch.',
      })
      const ahead = comparison.ahead_by
      if (typeof ahead !== 'number' || !Array.isArray(comparison.files)) {
        throw new SetupError('GitHub did not return the setup branch changes.')
      }

      const otherFiles = comparison.files.some(
        (file) => file.filename !== WORKFLOW
      )
      const commits = ahead === 1 ? '1 commit' : `${ahead} commits`
      const restart = await chooseOption({
        question: otherFiles
          ? `The ${SETUP_BRANCH} branch already exists and has ${commits} that change other files. Delete it and start over?`
          : `The ${SETUP_BRANCH} branch already exists. Delete it and start over?`,
        values: {
          delete: 'Delete and start over',
          cancel: 'Cancel',
        },
        defaultValue: otherFiles ? 1 : 0,
        firstPrompt: true,
      })
      if (restart !== 'delete') {
        return { status: 'cancelled' }
      }

      staleBranch = leftoverSha
    }

    if (added !== null) {
      if (interactive) {
        const confirmation = await chooseOption({
          question: `Open a pull request that adds ${appPath} to ${WORKFLOW} in ${repo} (${base})?`,
          values: {
            publish: 'Open pull request',
            cancel: 'Cancel',
          },
          defaultValue: 0,
          firstPrompt: true,
        })
        if (confirmation !== 'publish') {
          return { status: 'cancelled' }
        }
      }

      const url = publish({
        workflow: added,
        title: `Add ${appPath} to scheduled Next.js upgrades`,
        body: `\`next upgrade --ci\` opened this pull request. It adds \`${appPath}\` to the apps that the scheduled Next.js upgrade workflow keeps up to date, and pins the workflow to a version that upgrades every listed app. The workflow keeps its policy, agent, and secrets.`,
      })
      Log.bootstrap(
        ['', `  ${bold('Setup pull request opened')}`, `  ${cyan(url)}`].join(
          '\n'
        )
      )
      return { status: 'pull_request_opened' }
    }

    let selectedPolicy: Policy | undefined =
      policy === true ? undefined : policy
    if (selectedPolicy === undefined && !interactive) {
      selectedPolicy = 'security'
    }

    if (selectedPolicy === undefined) {
      const id = await chooseOption({
        question: 'Choose the upgrade policy:',
        values: {
          security: 'Security updates (only for security advisories)',
          latest: 'Latest stable release (every new stable release)',
        },
        defaultValue: 0,
        firstPrompt: true,
      })
      if (id !== 'security' && id !== 'latest') {
        return { status: 'cancelled' }
      }

      selectedPolicy = id
    }

    // Never run an agent CLI from the checkout, because package runners put
    // the project's node_modules/.bin on PATH.
    // Without menus there is no model to choose, so no catalog is read.
    const installed = (
      interactive ? (['codex', 'claude'] as const) : []
    ).flatMap((name) => {
      const path = findCommand({ name, cwd: root, env: process.env })
      return path ? [{ name, path }] : []
    })
    // The workflow's agent starts from a fresh configuration, so read the
    // models a fresh install offers, not those from this user's agent setup.
    let discoveryHome: string | undefined
    // Read every catalog before the first menu, so no agent CLI runs while a
    // menu reads the terminal.
    if (installed.length > 0) {
      Log.info(dim('Reading the models of the installed agent CLIs...'))
    }

    const discovered = await Promise.all(
      installed.map(async (harness) => {
        discoveryHome ??= mkdtempSync(join(tmpdir(), 'next-upgrade-models-'))
        for (const name of ['codex', 'claude', 'config']) {
          mkdirSync(join(discoveryHome, name), { recursive: true })
        }

        // Run discovery in the private directory, not the checkout, so the
        // project's agent settings and hooks never load.
        return [
          harness.name,
          await getHarnessModels(
            harness.name,
            harness.path,
            discoveryHome,
            undefined,
            {
              NODE_ENV: process.env.NODE_ENV,
              PATH: trustedPath({ root, env: process.env }),
              SystemRoot: process.env.SystemRoot,
              TMPDIR: process.env.TMPDIR,
              HOME: discoveryHome,
              USERPROFILE: discoveryHome,
              CODEX_HOME: join(discoveryHome, 'codex'),
              CLAUDE_CONFIG_DIR: join(discoveryHome, 'claude'),
              XDG_CONFIG_HOME: join(discoveryHome, 'config'),
            }
          ),
        ] as const
      })
    )
    // Ctrl+C during discovery resolves null.
    if (discovered.some(([, models]) => models === null)) {
      if (discoveryHome) {
        rmSync(discoveryHome, { recursive: true, force: true })
      }

      return { status: 'cancelled' }
    }

    const catalogs = new Map<string, UpgradeModel[]>(
      discovered.map(([name, models]) => [name, models ?? []])
    )
    // Esc goes back one question and Ctrl+C cancels, like `next upgrade --agent`.
    let stage: 'agent' | 'model' | 'effort' = 'agent'
    // Without menus, the hosted agent matches the coding agent running setup,
    // or is the first choice, and the model and effort are the CLI defaults.
    // AI_AGENT can name the agent with a suffix, as in claude-code_2-1-0_agent,
    // and Claude Code running as Cowork is named cowork.
    let auth: AgentAuth | undefined = interactive
      ? undefined
      : agentName?.startsWith('claude') || agentName === 'cowork'
        ? 'claude-anthropic-api-key'
        : 'codex-openai-api-key'
    let chosenModel: UpgradeModel | undefined
    let effort = 'default'
    try {
      while (interactive) {
        if (stage === 'agent' || !auth) {
          const id = await chooseOption({
            question:
              'Choose the hosted agent for the scheduled GitHub workflow:',
            values: Object.fromEntries(
              Object.entries(AUTH_OPTIONS).map(([value, { label }]) => [
                value,
                label,
              ])
            ),
            defaultValue: Math.max(
              0,
              Object.keys(AUTH_OPTIONS).indexOf(auth ?? '')
            ),
            firstPrompt: true,
          })
          if (typeof id !== 'string' || !Object.hasOwn(AUTH_OPTIONS, id)) {
            return { status: 'cancelled' }
          }

          auth = id as AgentAuth
          stage = 'model'
          continue
        }

        const harnessName = AUTH_OPTIONS[auth].agent
        // A subscription is not billed by the token prices the model
        // descriptions show.
        const showsPrices = AUTH_OPTIONS[auth].credential !== 'subscription'
        const displayName = getHarnessDisplayName(harnessName)
        if (stage === 'model') {
          const models = catalogs.get(harnessName) ?? []
          if (models.length === 0) {
            chosenModel = undefined
            Log.info(
              installed.some(({ name }) => name === harnessName)
                ? `Could not read the ${displayName} models here, so the workflow uses the default model of its ${displayName} CLI.`
                : `The workflow uses the default model of its ${displayName} CLI. Install ${displayName} here to choose another model.`
            )
            break
          }

          const chosenId =
            chosenModel === undefined ? undefined : chosenModel.id
          const previous = models.some(({ id }) => id === chosenId)
            ? chosenId
            : undefined
          const modelId = await chooseOption({
            question: `Which ${displayName} model should run the upgrade?`,
            values: Object.fromEntries(
              models.map(({ id, label, description }) => [
                id,
                description && showsPrices
                  ? `${label} — ${description}`
                  : label,
              ])
            ),
            defaultValue: Math.max(
              0,
              models.findIndex(({ id, isDefault }) =>
                previous ? id === previous : isDefault
              )
            ),
            firstPrompt: false,
          })
          if (modelId === null) {
            return { status: 'cancelled' }
          }

          if (modelId === undefined) {
            stage = 'agent'
            continue
          }

          chosenModel = models.find(({ id }) => id === modelId)
          if (!chosenModel) {
            throw new SetupError('The model choice is invalid.')
          }

          stage = 'effort'
          continue
        }

        const efforts = [
          'default',
          ...(chosenModel ? chosenModel.efforts : []).filter((value) =>
            WORKFLOW_EFFORTS[harnessName].includes(value)
          ),
        ]
        if (efforts.length === 1) {
          break
        }

        const selectedEffort = await chooseOption({
          question: 'Which reasoning effort should the upgrade use?',
          values: Object.fromEntries(
            efforts.map((value) => [
              value,
              value === 'default' ? 'Model default' : value,
            ])
          ),
          defaultValue: 0,
          firstPrompt: false,
        })
        if (selectedEffort === null) {
          return { status: 'cancelled' }
        }

        if (selectedEffort === undefined) {
          stage = 'model'
          continue
        }

        if (!efforts.includes(selectedEffort)) {
          throw new SetupError('The reasoning effort choice is invalid.')
        }

        effort = selectedEffort
        break
      }
    } finally {
      if (discoveryHome) {
        rmSync(discoveryHome, { recursive: true, force: true })
      }
    }

    if (!auth) {
      return { status: 'cancelled' }
    }

    const { agent, credential } = AUTH_OPTIONS[auth]
    let model = ''
    // Codex lists its default as a concrete model, which the workflow's pinned
    // Codex may not default to, so only Claude's default alias stays implicit.
    if (chosenModel && !(chosenModel.isDefault && agent === 'claude')) {
      if (/^[\w.:/[\]-]+$/.test(chosenModel.id)) {
        model = chosenModel.id
      } else {
        Log.warn(
          `The workflow cannot pass the model ${JSON.stringify(chosenModel.id)}, so it uses the default model of its ${getHarnessDisplayName(agent)} CLI.`
        )
      }
    }

    // The workflow installs the Next.js version that runs setup from npm.
    // Testing an unreleased Next.js commit installs its preview package instead.
    const nextVersion = process.env.__NEXT_VERSION
    if (!nextVersion || !/^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(nextVersion)) {
      throw new SetupError('Could not determine the installed Next.js version.')
    }

    const previewSha =
      process.env.__NEXT_UPGRADE_CI_NEXT_PREVIEW_SHA_FOR_TESTING || undefined
    if (previewSha && !isSha(previewSha)) {
      throw new SetupError(
        '__NEXT_UPGRADE_CI_NEXT_PREVIEW_SHA_FOR_TESTING must be a full commit SHA.',
        'blocked'
      )
    }

    const sha = actionSha()

    const templateFile = api<FileContent>({
      endpoint: `repos/${SOURCE}/contents/${TEMPLATE}?ref=${sha}`,
      description: `Could not read the workflow template at the ${SOURCE} commit ${sha}.`,
    })
    if (
      templateFile.type !== 'file' ||
      templateFile.encoding !== 'base64' ||
      typeof templateFile.content !== 'string'
    ) {
      throw new SetupError('GitHub did not return the workflow template.')
    }

    // The action repository owns the caller workflow's shape, so setup only
    // fills in the template's placeholders.
    const template = Buffer.from(templateFile.content, 'base64')
      .toString('utf8')
      .replaceAll('\r\n', '\n')
    // Each value replaces its own placeholder line, so a line break other than
    // \n could hide a line from that check.
    if (/[\r\u0085\u2028\u2029]/.test(template)) {
      throw new SetupError(
        'The published workflow template has an unsupported line break.'
      )
    }

    // A single-quoted YAML scalar; the app path check already rejects line
    // breaks.
    const scalar = (value: string) => "'" + value.replaceAll("'", "''") + "'"
    // An empty model or effort keeps the agent CLI's default.
    const substitutions = [
      [
        `    uses: ${SOURCE}/${WORKFLOW}@__NEXT_UPGRADE_WORKFLOW_SHA__`,
        `    uses: ${SOURCE}/${WORKFLOW}@${sha}`,
      ],
      [
        '      next-version: __NEXT_UPGRADE_NEXT_VERSION__',
        `      next-version: ${scalar(nextVersion)}`,
      ],
      [
        '      app-path: __NEXT_UPGRADE_APP_PATH__',
        // A workspace app starts the list that later workspace apps join.
        installRoot === directory
          ? `      app-path: ${scalar(appPath)}`
          : `      app-paths: |\n        ${appPath}`,
      ],
      [
        '      policy: __NEXT_UPGRADE_POLICY__',
        `      policy: ${selectedPolicy}`,
      ],
      ['      agent: __NEXT_UPGRADE_AGENT__', `      agent: ${agent}`],
      ['      auth: __NEXT_UPGRADE_AUTH__', `      auth: ${credential}`],
      ['      model: __NEXT_UPGRADE_MODEL__', `      model: ${scalar(model)}`],
      [
        '      effort: __NEXT_UPGRADE_EFFORT__',
        `      effort: ${scalar(effort === 'default' ? '' : effort)}`,
      ],
      [
        '      telemetry-disabled: __NEXT_UPGRADE_TELEMETRY_DISABLED__',
        `      telemetry-disabled: ${!new Telemetry({ distDir: process.cwd(), skipNotify: true }).isEnabled}`,
      ],
    ]
    const lines = template.trimEnd().split('\n')
    for (const [placeholder, value] of substitutions) {
      const index = lines.indexOf(placeholder)
      if (index < 0 || lines.lastIndexOf(placeholder) !== index) {
        throw new SetupError(
          'The published workflow template has an invalid placeholder.'
        )
      }

      lines[index] = value
    }

    const telemetry = lines.indexOf(substitutions[substitutions.length - 1][1])
    if (previewSha) {
      // An unreleased Next.js commit is not on npm, so the run installs its preview package.
      lines.splice(telemetry + 1, 0, `      next-preview-sha: '${previewSha}'`)
    }

    if (installRoot !== directory) {
      // The template has no placeholder for it, so the template stays usable
      // by Next.js versions that predate workspace apps.
      lines.splice(
        telemetry + 1,
        0,
        `      install-path: ${scalar(installPath)}`
      )
    }

    const workflow = lines.join('\n') + '\n'
    if (/__NEXT_UPGRADE_[A-Z_]+__/.test(workflow)) {
      throw new SetupError(
        'The published workflow template has an invalid placeholder.'
      )
    }

    // The pull request shows the workflow, so setup does not print it.
    // Running setup without menus is the request to open it.
    if (interactive) {
      const confirmation = await chooseOption({
        question: `Open a setup pull request against ${repo} (${base})?`,
        values: {
          publish: 'Open pull request',
          cancel: 'Cancel',
        },
        defaultValue: 0,
        firstPrompt: true,
      })
      if (confirmation !== 'publish') {
        return { status: 'cancelled' }
      }
    }

    const secrets = setupSecrets({
      repo,
      auth,
      agentSecret: SECRET,
      publishSecret: PUBLISH_SECRET,
    })
    const url = publish({
      workflow,
      title: TITLE,
      body: [
        `\`next upgrade --ci\` opened this pull request. It adds a workflow that keeps this app's Next.js up to date: every day it checks for ${selectedPolicy === 'security' ? 'a Next.js release that fixes a security advisory' : 'a new stable Next.js release'}, runs ${getHarnessDisplayName(agent)} to upgrade the app, and opens a pull request with the result.`,
        '',
        `Before you merge, add these secrets in [Settings > Secrets and variables > Actions](https://github.com/${repo}/settings/secrets/actions/new):`,
        '',
        ...secrets.map(
          (secret) =>
            `- \`${secret.name}\`: ${secret.description.join(' ')} [Create one](${secret.createUrl}).`
        ),
        '',
        'After you merge, run it once from Actions > Next.js upgrade > Run workflow.',
      ].join('\n'),
    })
    Log.bootstrap(
      ['', `  ${bold('Setup pull request opened')}`, `  ${cyan(url)}`].join(
        '\n'
      )
    )
    if (!interactive) {
      // Without menus setup chose the defaults, so name the other choices the
      // pull request can switch to before its secrets are added.
      // Credentials are read only from hidden terminal input, so a coding agent
      // never sees them and the user adds them.
      Log.bootstrap(
        [
          '',
          `  Setup chose ${AUTH_OPTIONS[auth].label}, with the CLI default model and effort. Ask the user whether to keep it. The workflow can also use:`,
          ...Object.entries(AUTH_OPTIONS)
            .filter(([value]) => value !== auth)
            .map(
              ([, option]) =>
                `    - ${option.label} (agent: ${option.agent}, auth: ${option.credential})`
            ),
          `  To switch, change agent, auth, model, or effort in ${WORKFLOW} on the ${SETUP_BRANCH} branch. ${SECRET} then needs that choice's credential, so also update the secret described in the setup pull request description.`,
          '',
          '  Add these secrets yourself on GitHub or in your own terminal.',
          '  Never paste their values into a coding agent.',
          remainingSteps({
            results: secrets.map((secret) => ({ secret, registered: false })),
            repo,
            url,
          }),
        ].join('\n')
      )

      return { status: 'pull_request_opened' }
    }

    let results: Awaited<ReturnType<typeof registerSecrets>>
    try {
      results = await registerSecrets({
        secrets,
        repo,
        isRegistered(name) {
          try {
            return Boolean(
              api({
                endpoint: `repos/${repo}/actions/secrets/${name}`,
                description: 'Could not look up the secret.',
                missing: true,
              })
            )
          } catch (error) {
            // A failed lookup still offers registration, and says why.
            Log.warn(
              `Could not check whether ${name} is registered. ${String(error)}`
            )
            return null
          }
        },
        register({ name, value }) {
          // The value travels on standard input only, never in an argument.
          const result = run({
            command: 'gh',
            args: ['secret', 'set', name, '--repo', `github.com/${repo}`],
            cwd: root,
            env,
            input: value,
          })
          if (result.status === 0) {
            return null
          }

          if (result.error !== undefined) {
            return String(result.error)
          }

          // gh reads the value from standard input and never writes it to
          // stderr, so its error line is safe to show. Many gh secret set
          // errors carry no `gh:` prefix, so the first line is the fallback.
          const stderr = result.stderr ?? ''
          const reason = stderr.match(/^gh: .*$/m) ?? stderr.match(/^.*\S.*$/m)
          return reason !== null
            ? reason[0].trim()
            : `gh exited with status ${result.status}.`
        },
        openUrl(page) {
          const [command, ...args] =
            process.platform === 'darwin'
              ? ['open']
              : process.platform === 'win32'
                ? ['rundll32', 'url.dll,FileProtocolHandler']
                : ['xdg-open']
          // Do not wait for the browser, and ignore a machine without one: the
          // URL is printed as well.
          // The opener and the browser it starts search PATH.
          const pathKey = Object.keys(env).find(
            (key) => key.toUpperCase() === 'PATH'
          )
          const openerEnv = pathKey
            ? { ...env, [pathKey]: trustedPath({ root, env }) }
            : env
          const file = findCommand({ name: command, cwd: root, env: openerEnv })
          if (!file) {
            return
          }

          spawn(file, [...args, page], {
            cwd: tmpdir(),
            env: openerEnv,
            stdio: 'ignore',
            detached: true,
          })
            .on('error', (error) => {
              Log.warn(`Could not open a browser. ${error.message}`)
            })
            .unref()
        },
      })
    } catch (error) {
      // The setup pull request is open, so the closing list still shows what
      // is left.
      Log.warn(`Could not register the secrets. ${String(error)}`)
      results = secrets.map((secret) => ({ secret, registered: false }))
    }

    Log.bootstrap(remainingSteps({ results, repo, url }))
    return { status: 'pull_request_opened' }
  } catch (error) {
    if (error instanceof SetupError) {
      Log.error(error.message)
      return { status: error.status }
    }

    Log.error(
      `Could not complete scheduled Next.js upgrade setup. ${error instanceof Error ? error.message : String(error)}`
    )
    return { status: 'failed' }
  }
}
