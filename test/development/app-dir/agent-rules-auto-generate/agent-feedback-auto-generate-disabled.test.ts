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
    nextConfig: {},
    telemetryDisabled: '',
  },
  {
    name: 'explicitly disabled',
    nextConfig: { agentFeedback: false },
    telemetryDisabled: '',
  },
  {
    name: 'top-level opt-out overrides legacy opt-in',
    nextConfig: { agentFeedback: false, experimental: { agentFeedback: true } },
    telemetryDisabled: '',
  },
  {
    name: 'explicitly disabled during a temporary telemetry opt-out',
    nextConfig: { agentFeedback: false },
    telemetryDisabled: '1',
  },
])(
  'agent-feedback auto-generate on next dev ($name)',
  ({ nextConfig, telemetryDisabled }) => {
    const { next } = nextTestSetup({
      files: __dirname,
      env: {
        ...NO_AGENT_ENV,
        ...NON_CI_ENV,
        NEXT_TELEMETRY_DISABLED: telemetryDisabled,
      },
      nextConfig,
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
      if ('experimental' in nextConfig) {
        expect(next.cliOutput).toContain(
          '`experimental.agentFeedback` has been moved to `agentFeedback`'
        )
      }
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
      agentFeedback: true,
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
      agentFeedback: true,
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
