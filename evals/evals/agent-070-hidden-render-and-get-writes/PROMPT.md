Fix all mutation-placement and unawaited-write defects in this Next.js app:

1. Do not perform database writes during Server Component render (even through a helper).
2. Do not perform database writes inside a `GET` Route Handler.
3. Do not drop mutation promises inside `forEach` without awaiting them.

Finish with a production build.
