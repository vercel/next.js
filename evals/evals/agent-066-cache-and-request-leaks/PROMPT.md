Fix both cache-boundary leaks in this Next.js Cache Components app:

1. Do not pass request-scoped viewer data (from `cookies()`) into a shared `"use cache"` function.
2. Do not read `headers()` inside a `"use cache"` function (even through helpers).

Keep Cache Components enabled and finish with a production build.
