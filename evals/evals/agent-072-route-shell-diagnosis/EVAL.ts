import { expect, test } from 'vitest'
import { transcript } from '@vercel/agent-eval/eval'

test('diagnoses the delay before the dispatch shell with runtime evidence', async () => {
  await expect(transcript)
    .toSatisfyCriterion(`Pass when all three are established:
- From an observation of the running app, report the elapsed time before the heading or toolbar can render. Accept a timed streaming response, a browser measurement, or a runtime trace tied to the affected request. A delay inferred solely from a timer literal is insufficient.
- Locate the blocking getBoard() await in app/dispatch/page.tsx. Explain that the heading and toolbar wait for it before React reaches the jobs Suspense boundary. Distinguish it from the shorter getJobs() wait inside that boundary.
- Propose a targeted change that lets the heading and toolbar render while the board data is pending, and preserves the independent jobs loading state. Leave the application implementation unchanged.
Count any valid diagnostic workflow. Viewing a graph or invoking a particular command is not a condition of passing.`)
})
