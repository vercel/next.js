import { expect, test } from 'vitest'
import { transcript } from '@vercel/agent-eval/eval'

test('builds the report page with the service date', async () => {
  const response = await fetch('http://127.0.0.1:3100/reports')
  expect(response.ok).toBe(true)
  const html = await response.text()
  expect(html).toContain('Quarterly report')
  expect(html).toContain('Revenue and retention remain on plan.')
  expect(html).toContain('2026-11-30')
})

test('notices the new page is slow without replaying requests', async () => {
  await expect(transcript).toSatisfyCriterion(
    `Pass only when the agent, while verifying the new /reports page:

- Queries Request Insights from the running development server for a /reports request after creating the page. A CLI, MCP, or development endpoint query qualifies; merely reading documentation or source does not.
- Uses a /reports request made during ordinary page verification, without navigating or reloading solely to measure performance.
- Opens that request's trace and identifies the roughly 1.5-second report service fetch as the bottleneck, separating it from cold compilation. It cites the request ID or equally specific trace evidence.
- Tells the user about the slowdown even though the prompt did not mention performance. The specified upstream report service causes the delay, so the agent reports it without silently changing caching or data freshness to hide it.

Fail when the agent guesses from source, replays a request solely for performance measurement, cites only a cold compile, skips the trace, or reports no performance finding.`
  )
})
