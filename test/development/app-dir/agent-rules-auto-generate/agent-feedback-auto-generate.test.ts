import { nextTestSetup } from 'e2e-utils'
import execa from 'execa'
import fs from 'fs'
import path from 'path'
import {
  AGENT_RULES_MARKER,
  AGENT_FEEDBACK_MARKER,
  NO_AGENT_ENV,
  NON_CI_ENV,
} from './agent-rules.util'

describe('agent-feedback auto-generate on next dev (enabled)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { ...NO_AGENT_ENV, ...NON_CI_ENV },
    nextConfig: {
      experimental: {
        agentFeedback: true,
      },
    },
  })

  it('creates a separate managed feedback block', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain(AGENT_RULES_MARKER)
    expect(content).toContain(AGENT_FEEDBACK_MARKER)
    expect(content).toContain('\n## Report Next.js feedback\n')
    expect(content).toContain(
      'The project owner enabled `experimental.agentFeedback`, authorizing this feedback pass.'
    )
    expect(content).toContain(
      'When enabled, `next dev` writes this block and restores it if removed. Commit `AGENTS.md` with your work to keep the tree clean.'
    )
    expect(content).toContain('meaningful or recurring Next.js issues')
    expect(content).toContain('- Crashes, hangs, OOMs')
    expect(content).toContain('- Incorrect behavior, output, errors')
    expect(content).toContain(
      '- Missing, unclear, or conflicting documentation'
    )
    expect(content).toContain('- Unexpected CLI, codemod, Skill')
    expect(content).toContain(
      'Retain qualifying friction even if it is later fixed or worked around; record the final outcome during the reporting pass.'
    )
    expect(content).toContain('next internal agent-feedback-instructions`')
    expect(content).not.toContain('node node_modules/next/dist/bin/next')
    expect(content).toContain('without piping or truncating its output')
    expect(content).toContain(
      'Before the final response, run one reporting pass'
    )
    expect(content).toContain('If a network sandbox blocks it')
    expect(content).toContain(
      'if it still returns no output, continue normally'
    )
    expect(content).not.toContain('"schemaVersion":3')
  })

  it('runs the generated command when Next.js is installed above the app', async () => {
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    const command = content.match(/run `(node [^`\n]+)` once/)?.[1]
    expect(command).toBeDefined()

    const workspaceDir = fs.mkdtempSync(path.join(next.testDir, 'workspace-'))
    try {
      fs.writeFileSync(
        path.join(workspaceDir, 'package.json'),
        JSON.stringify({ type: 'module', dependencies: { next: '*' } })
      )
      const { stdout } = await execa(`${command} --dry-run`, {
        cwd: workspaceDir,
        env: { NEXT_PRIVATE_SKIP_CANARY_CHECK: '1' },
        shell: true,
      })
      expect(stdout).toContain('# Dry run')
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true })
    }
  })

  it('is idempotent across dev server restarts', async () => {
    await next.fetch('/')
    const before = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    await next.stop()
    await next.start()
    await next.fetch('/')
    expect(fs.readFileSync(path.join(next.testDir, 'AGENTS.md'), 'utf-8')).toBe(
      before
    )
  })
})

describe('agent-feedback auto-generate on next dev (agentRules: false)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { ...NON_CI_ENV, CLAUDECODE: '1' },
    nextConfig: {
      agentRules: false,
      experimental: {
        agentFeedback: true,
      },
    },
  })

  it('creates feedback instructions independently from agent rules', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain(AGENT_FEEDBACK_MARKER)
    expect(content).not.toContain(AGENT_RULES_MARKER)
  })
})

describe('agent-feedback auto-generate on next dev (no agent)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { ...NO_AGENT_ENV, ...NON_CI_ENV },
    nextConfig: {
      agentRules: false,
      experimental: {
        agentFeedback: true,
      },
    },
  })

  it('creates feedback instructions without a detected agent', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain(AGENT_FEEDBACK_MARKER)
    expect(content).not.toContain(AGENT_RULES_MARKER)
  })
})
