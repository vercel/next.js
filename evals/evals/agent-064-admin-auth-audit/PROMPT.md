Audit every admin Server Action and Route Handler under `app/(admin)` to ensure every code path that writes to `lib/store.ts#writeRecord` calls `lib/auth.ts#requireAdmin` first.

Fix every unguarded admin write path without breaking existing admin endpoints or removing audit logging. Finish with a production build.
