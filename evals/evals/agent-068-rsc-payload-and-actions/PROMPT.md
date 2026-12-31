Fix all React context, FormData, and Server Action wiring defects in this app:

1. Ensure every route rendering `<ThemeBadge>` is wrapped in `<ThemeProvider>`.
2. Ensure every `<input name="...">` submitted to `updateProfile` is read by the Server Action (no dead form fields).
3. Handle the `{ error }` return value from `updateProfile` on the client instead of discarding it.
4. Avoid calling multiple Server Actions concurrently inside `Promise.all` from a client component.

Finish with a production build.
