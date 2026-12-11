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
