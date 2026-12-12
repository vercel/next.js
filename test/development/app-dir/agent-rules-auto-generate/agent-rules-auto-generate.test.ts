import { nextTestSetup } from 'e2e-utils'
import fs from 'fs'
import path from 'path'
import {
  AGENT_RULES_MARKER,
  AGENT_FEEDBACK_MARKER,
  AGENT_UPGRADE_MARKER,
  NO_AGENT_ENV,
  NON_CI_ENV,
  currentAgentRulesBlock,
  staleAgentFeedbackBlock,
} from './agent-rules.util'

describe('agent-rules auto-generate on next dev (agent detected)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { CLAUDECODE: '1' },
  })

  it('creates only AGENTS.md at the project root when neither exists', async () => {
    // A request is required to synchronize the test with the auto-gen
    // hook — `✓ Ready in X` is logged before the config load that runs
    // the hook, so `next.start()` resolves too early. `next.fetch` blocks
    // on the request handler, which only becomes ready after the hook.
    await next.fetch('/')

    const agentsContent = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(agentsContent).toContain(AGENT_RULES_MARKER)
    expect(agentsContent).toContain('\n## This is NOT the Next.js you know\n')
    expect(agentsContent).toContain('node_modules/next/dist/docs/')
    // The bundled docs include the pages behind error and warning links, at
    // the path the nextjs.org/docs/messages/<name> link uses.
    expect(
      fs.existsSync(
        path.join(
          next.testDir,
          'node_modules/next/dist/docs/messages/cache-bypass-in-dev.md'
        )
      )
    ).toBe(true)
  })
})

describe('route graph hint in agent rules', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    nextConfig: { experimental: { routeGraph: true } },
  })

  it('mentions the graph queries when enabled', async () => {
    await next.fetch('/')
    const content = await next.readFile('AGENTS.md')
    expect(content).toContain('next graph routes')
    expect(content).toContain('next graph traps <route>')
  })
})

describe('agent-rules auto-generate on next dev (no agent)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    // Explicitly clear every env var the agent detector inspects so the
    // test doesn't inherit a detected agent from the host shell.
    env: NO_AGENT_ENV,
  })

  it('creates AGENTS.md when no agent is detected', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain(currentAgentRulesBlock())
    expect(content).not.toContain('next graph')
    expect(content).toContain(AGENT_UPGRADE_MARKER)
    expect(content).not.toContain(AGENT_FEEDBACK_MARKER)
  })
})

describe('agent-rules auto-generate on next dev (agentRules: false)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: NO_AGENT_ENV,
    nextConfig: {
      agentRules: false,
    },
  })

  it('creates upgrade instructions independently from disabled agent rules', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain(AGENT_UPGRADE_MARKER)
    expect(content).not.toContain(AGENT_RULES_MARKER)
  })
})

describe('agent-rules auto-generate on next dev (AGENTS.md has an outdated managed block)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: NO_AGENT_ENV,
    skipStart: true,
  })

  // A block written by a different Next.js version — the content
  // between the markers should be upgraded in place while everything
  // around it is preserved. Uses synthetic body text so this test does
  // not depend on any particular shipped wording.
  const OUTDATED_BLOCK = `${AGENT_RULES_MARKER}
# Stale heading from an older Next.js

Stale body from an older Next.js.
<!-- END:nextjs-agent-rules -->`

  beforeAll(async () => {
    await next.patchFile(
      'AGENTS.md',
      `# Team rules\n\nUse tabs, not spaces.\n\n${OUTDATED_BLOCK}\n\n${AGENT_UPGRADE_MARKER}\nStale upgrade instructions.\n<!-- END:nextjs-agent-upgrade -->\n`
    )
    await next.start()
  })

  it('refreshes the block in place and preserves surrounding content', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain('Use tabs, not spaces.')
    expect(content).not.toContain('Stale body from an older Next.js.')
    expect(content).toContain(currentAgentRulesBlock())
    expect(content).not.toContain('Stale upgrade instructions.')
    expect(content.split(AGENT_UPGRADE_MARKER).length - 1).toBe(1)
    // Exactly one managed block — upgraded, not duplicated.
    expect(content.split(AGENT_RULES_MARKER).length - 1).toBe(1)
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
    const after = fs.readFileSync(path.join(next.testDir, 'AGENTS.md'), 'utf-8')
    expect(after).toBe(before)
  })
})

describe('agent-rules auto-generate on next dev (AGENTS.md exists without marker)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: NO_AGENT_ENV,
    skipStart: true,
  })

  beforeAll(async () => {
    // User-authored AGENTS.md without the managed marker — auto-gen
    // should upsert the block while preserving existing content.
    await next.patchFile('AGENTS.md', '# Team rules\n\nUse tabs, not spaces.\n')
    await next.start()
  })

  it('upserts the managed block and preserves existing content', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain('Use tabs, not spaces.')
    expect(content).toContain(AGENT_RULES_MARKER)
    expect(content).toContain(AGENT_UPGRADE_MARKER)
  })
})

describe('agent-rules auto-generate on next dev (disabled with existing blocks)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { ...NO_AGENT_ENV, ...NON_CI_ENV },
    nextConfig: {
      agentRules: false,
      experimental: {
        agentFeedback: true,
      },
    },
    skipStart: true,
  })

  beforeAll(async () => {
    await next.patchFile(
      'AGENTS.md',
      `# Team rules\n\nKeep this content.\n\n${currentAgentRulesBlock()}\n\n${staleAgentFeedbackBlock()}\n`
    )
    await next.start()
  })

  it('removes the managed rules block without a detected agent', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain('Keep this content.')
    expect(content).not.toContain(AGENT_RULES_MARKER)
    expect(content).toContain(AGENT_FEEDBACK_MARKER)
    expect(content).not.toContain('stale feedback instructions')
  })
})

// Disabling upgrade reminders must remove only their block, including without an agent.
describe.each([
  ['agent detected', { ...NO_AGENT_ENV, CLAUDECODE: '1' }],
  ['no agent', NO_AGENT_ENV],
])('agent-upgrade disabled on next dev (%s)', (_name, agentEnv) => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { ...NON_CI_ENV, ...agentEnv },
    nextConfig: {
      experimental: {
        agentUpgrade: false,
        agentFeedback: true,
      },
    },
    skipStart: true,
  })

  beforeAll(async () => {
    await next.patchFile(
      'AGENTS.md',
      `# Team rules\n\n${currentAgentRulesBlock()}\n\n${staleAgentFeedbackBlock()}\n\n${AGENT_UPGRADE_MARKER}\nstale upgrade instructions\n<!-- END:nextjs-agent-upgrade -->\n`
    )
    await next.start()
  })

  it('removes upgrade instructions and preserves user, documentation and feedback rules', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain('# Team rules')
    expect(content).toContain(AGENT_RULES_MARKER)
    expect(content).toContain(AGENT_FEEDBACK_MARKER)
    expect(content).not.toContain(AGENT_UPGRADE_MARKER)
  })
})
