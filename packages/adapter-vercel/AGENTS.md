# AGENTS.md

## Decide where the change belongs before editing

Start with the [Next.js Deployment Adapter API](https://nextjs.org/docs/app/api-reference/adapters). Check what the API promises and what the relevant Next.js version actually provides. A problem surfacing on Vercel does not, by itself, make it an adapter bug.

- **Fix it here** when Next.js provides what the adapter needs and the change is in how this adapter consumes it or translates it into Vercel-specific deployment behavior.
- **Fix it upstream** when Next.js emits incorrect output, the API lacks information or a hook that deployment adapters need, or the fix would require reimplementing framework behavior here.

If a fix belongs upstream, lead your response with **Upstream change needed**. Name the affected hook, output, or behavior, explain what Next.js should provide or correct, and include a minimal reproduction or suggested regression test when possible. Do not implement an adapter workaround: don't read private manifests, infer missing metadata, or duplicate Next.js logic to compensate.

If both repositories need changes, call out the upstream change as a prerequisite and describe the adapter follow-up separately. Leave work that depends on the upstream change unimplemented until the API supports it.
