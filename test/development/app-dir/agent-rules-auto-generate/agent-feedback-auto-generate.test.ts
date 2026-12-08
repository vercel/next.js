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
    expect(content).toContain(
      'npx --no-install next internal agent-feedback-instructions'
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

describe.each([
  {
    name: 'disabled by default',
    agentFeedback: undefined,
    telemetryDisabled: '',
  },
  { name: 'explicitly disabled', agentFeedback: false, telemetryDisabled: '' },
  {
    name: 'explicitly disabled during a temporary telemetry opt-out',
    agentFeedback: false,
    telemetryDisabled: '1',
  },
])(
  'agent-feedback auto-generate on next dev ($name)',
  ({ agentFeedback, telemetryDisabled }) => {
    const { next } = nextTestSetup({
      files: __dirname,
      env: {
        ...NO_AGENT_ENV,
        ...NON_CI_ENV,
        NEXT_TELEMETRY_DISABLED: telemetryDisabled,
      },
      nextConfig: { experimental: { agentFeedback } },
      skipStart: true,
    })

    beforeAll(async () => {
      await next.patchFile(
        'AGENTS.md',
        `# Team rules\n${staleAgentFeedbackBlock()}\n# More rules\n\n${currentAgentRulesBlock()}\n`
      )
      await next.start()
    })

    it('removes only the managed feedback block', async () => {
      await next.fetch('/')
      const content = fs.readFileSync(
        path.join(next.testDir, 'AGENTS.md'),
        'utf-8'
      )
      expect(content).toContain('# Team rules\n# More rules')
      expect(content).toContain(AGENT_RULES_MARKER)
      expect(content).not.toContain(AGENT_FEEDBACK_MARKER)
    })
  }
)

describe('agent-feedback auto-generate on next dev (telemetry disabled)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: {
      ...NON_CI_ENV,
      CLAUDECODE: '1',
      NEXT_TELEMETRY_DISABLED: '1',
    },
    nextConfig: {
      agentRules: false,
      experimental: {
        agentFeedback: true,
      },
    },
  })

  it('creates upgrade instructions without feedback instructions', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain(AGENT_UPGRADE_MARKER)
    expect(content).not.toContain(AGENT_FEEDBACK_MARKER)
  })
})

describe('agent-feedback auto-generate on next dev (CI)', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { CLAUDECODE: '1', CI: '1' },
    nextConfig: {
      agentRules: false,
      experimental: {
        agentFeedback: true,
      },
    },
  })

  it('creates upgrade instructions without feedback instructions', async () => {
    await next.fetch('/')
    const content = fs.readFileSync(
      path.join(next.testDir, 'AGENTS.md'),
      'utf-8'
    )
    expect(content).toContain(AGENT_UPGRADE_MARKER)
    expect(content).not.toContain(AGENT_FEEDBACK_MARKER)
  })
})

describe.each([
  {
    name: 'temporary telemetry opt-out',
    env: { ...NON_CI_ENV, NEXT_TELEMETRY_DISABLED: '1' },
  },
  { name: 'CI', env: { ...NON_CI_ENV, CI: '1' } },
])('agent-feedback preservation on next dev ($name)', ({ env }) => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { ...env, CLAUDECODE: '1' },
    nextConfig: {
      agentRules: false,
      experimental: {
        agentUpgrade: false,
        agentFeedback: true,
      },
    },
    skipStart: true,
  })

  it.each([
    ['a file containing only feedback', `${staleAgentFeedbackBlock()}\n`],
    [
      'a file containing other instructions',
      `# Team rules\n\n${staleAgentFeedbackBlock()}\n\n# More rules\n`,
    ],
  ])('preserves %s unchanged on startup', async (_name, content) => {
    await next.patchFile('AGENTS.md', content)
    await next.start()
    try {
      await next.fetch('/')
      expect(
        fs.readFileSync(path.join(next.testDir, 'AGENTS.md'), 'utf-8')
      ).toBe(content)
    } finally {
      await next.stop()
    }
  })
})
