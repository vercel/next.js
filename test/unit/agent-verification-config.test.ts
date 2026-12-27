import loadConfig from 'next/dist/server/config'
import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_BUILD,
} from 'next/constants'

// `loadConfig` caches its result by folder, so each case has its own.
let folder = 0

describe('agentVerification config', () => {
  const requestInsights = async (
    experimental: Record<string, boolean>,
    phase: Parameters<typeof loadConfig>[0] = PHASE_DEVELOPMENT_SERVER
  ) =>
    (
      await loadConfig(phase, `/agent-verification-${folder++}`, {
        customConfig: { experimental },
        silent: true,
      })
    ).experimental.requestInsights

  it('turns on requestInsights in development', async () => {
    expect(await requestInsights({ agentVerification: true })).toBe(true)
    expect(await requestInsights({})).toBe(false)
    expect(
      await requestInsights({ agentVerification: true }, PHASE_PRODUCTION_BUILD)
    ).toBe(false)
  })

  it('keeps requestInsights off when the project says so', async () => {
    expect(
      await requestInsights({ agentVerification: true, requestInsights: false })
    ).toBe(false)
  })
})
