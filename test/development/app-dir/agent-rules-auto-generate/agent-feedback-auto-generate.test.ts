import { nextTestSetup } from 'e2e-utils'
import fs from 'fs'
import path from 'path'
import stripAnsi from 'strip-ansi'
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
    nextConfig: { agentFeedback: true },
  })

  it('creates a separate managed feedback block with the top-level option', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain(AGENT_RULES_MARKER)
    expect(content).toContain(AGENT_FEEDBACK_MARKER)
    expect(content).toContain('\n## Report Next.js feedback\n')
    expect(content).toContain(
      'The project owner enabled Next.js agent feedback, authorizing this feedback pass.'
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
    expect(content).toContain(
      "use the project's package manager to run `next internal agent-feedback-instructions`"
    )
    expect(content).toContain(
      'from the directory whose `package.json` declares `next`'
    )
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
    expect(stripAnsi(next.cliOutput)).not.toMatch(
      /Invalid next\.config|has been moved to|[✓⨯] agentFeedback/
    )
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
      agentFeedback: true,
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

describe.each([
  {
    name: 'legacy experimental option',
    nextConfig: { experimental: { agentFeedback: true } },
  },
  {
    name: 'top-level opt-in overrides legacy opt-out',
    nextConfig: { agentFeedback: true, experimental: { agentFeedback: false } },
  },
])('agent-feedback auto-generate on next dev ($name)', ({ nextConfig }) => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { ...NO_AGENT_ENV, ...NON_CI_ENV },
    nextConfig: { agentRules: false, ...nextConfig },
  })

  it('creates feedback instructions without a detected agent', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain(AGENT_FEEDBACK_MARKER)
    expect(content).not.toContain(AGENT_RULES_MARKER)
    expect(next.cliOutput).toContain(
      '`experimental.agentFeedback` has been moved to `agentFeedback`'
    )
    expect(next.cliOutput).not.toContain('Invalid next.config')
  })
})
