import { execFileSync, spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'

const REPO = 'acme/web'
const BASE_SHA = '1'.repeat(40)
const HEAD_SHA = '2'.repeat(40)
const WORKFLOW_SHA = '3'.repeat(40)

type GhCall = { args: string[]; input?: any }

// The workflow template published by the scheduled upgrade action.
const template = fs.readFileSync(
  path.join(__dirname, 'next-upgrade-template.yml'),
  'utf8'
)

// Setup runs commands only from PATH directories outside the checkout and
// node_modules, so the fake gh lives in its own temporary directory. PATH holds
// only that directory, with links to the real git and node, so no agent CLI is
// found and setup takes the same path as under a coding agent.
function createBin(log: string) {
  const bin = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'next-upgrade-ci-bin-'))
  )
  const git = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  fs.symlinkSync(git, path.join(bin, 'git'))
  fs.symlinkSync(process.execPath, path.join(bin, 'node'))
  fs.writeFileSync(
    path.join(bin, 'gh'),
    `#!/usr/bin/env node
const fs = require('fs')
const args = process.argv.slice(2)
const input = args.includes('--input')
  ? JSON.parse(fs.readFileSync(0, 'utf8'))
  : undefined
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, input }) + '\\n')
const repo = ${JSON.stringify(REPO)}
const endpoint = args[3]
const method = args.includes('--method') ? args[args.indexOf('--method') + 1] : 'GET'
function reply(body) {
  process.stdout.write(JSON.stringify(body))
  process.exit(0)
}
function notFound() {
  process.stderr.write('gh: Not Found (HTTP 404)\\n')
  process.exit(1)
}
if (endpoint === 'user') {
  process.stdout.write('HTTP/2.0 200 OK\\nX-Oauth-Scopes: repo, workflow\\n\\n{}')
  process.exit(0)
}
if (endpoint === 'repos/' + repo) {
  reply({ full_name: repo, default_branch: 'main', permissions: { push: true } })
}
if (endpoint === 'repos/' + repo + '/branches/main') {
  reply({ name: 'main', commit: { sha: ${JSON.stringify(BASE_SHA)} } })
}
if (
  endpoint.startsWith('repos/' + repo + '/contents/') ||
  endpoint.startsWith('repos/' + repo + '/git/ref/heads/') ||
  endpoint.startsWith('repos/' + repo + '/actions/secrets/')
) {
  notFound()
}
if (endpoint.startsWith('repos/' + repo + '/pulls?state=open')) {
  reply([])
}
if (endpoint === 'repos/vercel/next-upgrade-action/git/ref/heads/main') {
  reply({ object: { type: 'commit', sha: ${JSON.stringify(WORKFLOW_SHA)} } })
}
if (endpoint.startsWith('repos/vercel/next-upgrade-action/contents/templates/next-upgrade.yml')) {
  reply({
    type: 'file',
    encoding: 'base64',
    content: ${JSON.stringify(Buffer.from(template).toString('base64'))},
  })
}
if (method === 'POST' && endpoint === 'repos/' + repo + '/git/refs') {
  reply({ object: { sha: input.sha } })
}
if (method === 'POST' && endpoint === 'graphql') {
  reply({ data: { createCommitOnBranch: { commit: { oid: ${JSON.stringify(HEAD_SHA)} } } } })
}
if (method === 'POST' && endpoint === 'repos/' + repo + '/pulls') {
  reply({
    state: 'open',
    html_url: 'https://github.com/' + repo + '/pull/1',
    head: { ref: input.head, sha: ${JSON.stringify(HEAD_SHA)} },
    base: { ref: input.base },
  })
}
process.stderr.write('gh: unexpected request ' + JSON.stringify(args) + '\\n')
process.exit(1)
`,
    { mode: 0o755 }
  )
  return bin
}

// A Git checkout with a GitHub origin, holding only the files setup reads.
function createRepo(files: Record<string, string>) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'next-upgrade-ci-repo-'))
  )
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), content)
  }

  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: root, stdio: 'ignore' }
    )
  git('init', '--initial-branch=main')
  git('remote', 'add', 'origin', `https://github.com/${REPO}.git`)
  git('add', '-A')
  git('commit', '-m', 'Initial commit')
  return root
}

const app = (dir: string) => ({
  [`${dir}package.json`]: JSON.stringify({
    name: 'web',
    dependencies: { next: '16.0.0' },
  }),
  [`${dir}app/page.tsx`]: 'export default function Page() { return null }\n',
})

// This test runs the local CLI against fake GitHub tooling, which deployments
// cannot provide.
// @force-gate !deploy
describe('next-upgrade-ci', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  const temporary: string[] = []
  afterAll(() => {
    for (const dir of temporary) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  function setup(cwd: string, args: string[]) {
    const log = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'next-upgrade-ci-log-')),
      'gh.jsonl'
    )
    const bin = createBin(log)
    temporary.push(path.dirname(log), bin)
    const result = spawnSync(
      process.execPath,
      [
        require.resolve('next/dist/bin/next', { paths: [next.testDir] }),
        'upgrade',
        ...args,
      ],
      {
        cwd,
        encoding: 'utf8',
        timeout: 60_000,
        // Without a terminal, setup takes its defaults and skips the secret
        // prompts, as it does under a coding agent.
        stdio: 'pipe',
        env: {
          NODE_ENV: 'production',
          PATH: bin,
          HOME: path.dirname(log),
          TMPDIR: os.tmpdir(),
          NEXT_TELEMETRY_DISABLED: '1',
          __NEXT_UPGRADE_CI_WORKFLOW_SHA_FOR_TESTING: WORKFLOW_SHA,
        },
      }
    )
    const calls: GhCall[] = fs.existsSync(log)
      ? fs
          .readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : []
    return { ...result, output: result.stdout + result.stderr, calls }
  }

  function committed(calls: GhCall[]) {
    const commit = calls.find(({ args }) => args[3] === 'graphql')
    const input = commit?.input.variables.input
    const [file] = input.fileChanges.additions
    return {
      branch: input.branch.branchName,
      path: file.path,
      workflow: Buffer.from(file.contents, 'base64').toString('utf8'),
      createdRef: calls.find(({ args }) => args[3].endsWith('/git/refs'))?.input
        .ref,
      pullHead: calls.find(
        ({ args }) => args[3] === `repos/${REPO}/pulls` && args.includes('POST')
      )?.input.head,
    }
  }

  // The workflow that setup writes for an app that installs on its own.
  function expectedWorkflow(appPath: string) {
    const values: Record<string, string> = {
      __NEXT_UPGRADE_WORKFLOW_SHA__: WORKFLOW_SHA,
      __NEXT_UPGRADE_NEXT_VERSION__: `'${require('next/package.json').version}'`,
      __NEXT_UPGRADE_APP_PATH__: `'${appPath}'`,
      __NEXT_UPGRADE_POLICY__: 'security',
      __NEXT_UPGRADE_AGENT__: 'codex',
      __NEXT_UPGRADE_AUTH__: 'api-key',
      __NEXT_UPGRADE_MODEL__: "''",
      __NEXT_UPGRADE_EFFORT__: "''",
      __NEXT_UPGRADE_TELEMETRY_DISABLED__: 'true',
    }
    return (
      template
        .trimEnd()
        .replace(/__NEXT_UPGRADE_[A-Z_]+__/g, (name) => values[name]) + '\n'
    )
  }

  const workspace = {
    'package.json': JSON.stringify({ name: 'monorepo', private: true }),
    'pnpm-workspace.yaml': 'packages:\n  - apps/*\n',
    'pnpm-lock.yaml': "lockfileVersion: '9.0'\n",
    ...app('apps/web/'),
  }

  it('sets up an app in a workspace from the workspace root', () => {
    const root = createRepo(workspace)
    temporary.push(root)

    const result = setup(root, ['apps/web', '--ci', 'security'])
    expect(result.output).toContain('Setup pull request opened')
    expect(result.status).toBe(0)

    const commit = committed(result.calls)
    expect(commit.path).toBe('.github/workflows/next-upgrade-apps-web.yml')
    expect(commit.branch).toBe('next-upgrade/setup-apps-web')
    expect(commit.createdRef).toBe('refs/heads/next-upgrade/setup-apps-web')
    expect(commit.pullHead).toBe('next-upgrade/setup-apps-web')
    expect(commit.workflow).toContain("      app-path: 'apps/web'\n")
    expect(commit.workflow).toContain(
      "      telemetry-disabled: true\n      install-path: '.'\n"
    )
    expect(
      result.calls.some(({ args }) =>
        args[3].endsWith(
          '/contents/.github/workflows/next-upgrade-apps-web.yml?ref=' +
            BASE_SHA
        )
      )
    ).toBe(true)
    expect(
      result.calls.some(({ args }) =>
        args[3].includes(encodeURIComponent('acme:next-upgrade/setup-apps-web'))
      )
    ).toBe(true)
  })

  it('sets up a single app from its directory', () => {
    const root = createRepo({
      ...app(''),
      'package-lock.json': '{}\n',
    })
    temporary.push(root)

    const result = setup(root, ['--ci', 'security'])
    expect(result.output).toContain('Setup pull request opened')
    expect(result.status).toBe(0)

    const commit = committed(result.calls)
    expect(commit.path).toBe('.github/workflows/next-upgrade.yml')
    expect(commit.branch).toBe('next-upgrade/setup')
    expect(commit.createdRef).toBe('refs/heads/next-upgrade/setup')
    expect(commit.pullHead).toBe('next-upgrade/setup')
    expect(commit.workflow).toBe(expectedWorkflow('.'))
  })

  it('sets up an app with its own lockfile from the repository root', () => {
    const root = createRepo({
      ...app('my-app/'),
      'my-app/package-lock.json': '{}\n',
    })
    temporary.push(root)

    const result = setup(root, ['my-app', '--ci', 'security'])
    expect(result.output).toContain('Setup pull request opened')
    expect(result.status).toBe(0)

    const commit = committed(result.calls)
    expect(commit.path).toBe('.github/workflows/next-upgrade.yml')
    expect(commit.branch).toBe('next-upgrade/setup')
    expect(commit.workflow).toBe(expectedWorkflow('my-app'))
  })

  it('blocks setup from a directory without a lockfile', () => {
    const root = createRepo(workspace)
    temporary.push(root)

    const result = setup(path.join(root, 'apps'), ['web', '--ci', 'security'])
    expect(result.output).toContain(
      'Run setup from the directory with the lockfile and pass the app path, as in next upgrade apps/web --ci.'
    )
    expect(result.status).toBe(1)
    expect(
      result.calls.filter(({ args }) => args.includes('--method'))
    ).toEqual([])
  })
})
