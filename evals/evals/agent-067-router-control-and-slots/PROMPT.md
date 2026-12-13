Fix all App Router control-flow and routing defects in this app:
1. Do not swallow `redirect()` or `notFound()` inside a `try/catch` block.
2. Render the `@analytics` parallel route slot in `app/dashboard/layout.tsx` (or remove it if unused).
3. Update internal `fetch()` calls to target the existing `/api/v2/reports` Route Handler instead of the removed `/api/v1/reports` route.

Finish with a production build.
