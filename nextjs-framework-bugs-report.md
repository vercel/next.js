# Next.js Framework, CLI & Codemod Bugs Report

**Verified against:** `vercel/next.js` `canary` commit `58d2191e` (2026-12-24)

**Scope:** Non-Webpack Next.js framework bugs, core `next upgrade` CLI bugs, and `@next/codemod` bugs uncovered while testing Pages Router → App Router + Cache Components migrations across 64 public open-source Next.js repositories, plus updated `canary` status for the 7 non-Webpack framework bugs identified earlier.

---

## Executive Summary

| #   | Area                | Issue                                                                                                                                                                                      | Verified Source Location (`canary` `58d2191e`)                                                                      | Real-World Repro(s)                                         |
| --- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| 1   | Build / Middleware  | `validateMiddlewareProxyExports` rejects `export { default } from "..."`                                                                                                                   | `packages/next/src/build/analysis/get-page-static-info.ts:403-421`                                                  | `LAION-AI/Open-Assistant`                                   |
| 2   | Typegen / Pages API | `.next/types/validator.ts` `ApiRouteConfig` rejects `supportsResponseStreaming: true`                                                                                                      | `packages/next/src/server/lib/router-utils/typegen.ts:636-648, 886-898`                                             | `papermark/papermark` (13 API routes)                       |
| 3   | TypeScript / Build  | `useTypeScriptCli: true` default dropped `*.test.*`/`*.spec.*` ignore filter; `validator.ts` validates colocated API test files                                                            | `config-shared.ts:2688`, `runTypeCheck.ts:151-164`, `runTypeCheckCli.ts:36-55`                                      | `linkwarden/linkwarden` (14 files), `calcom/cal.com`        |
| 4   | TypeScript Setup    | Adding `app/` mutates `tsconfig.json` to force `strictNullChecks: true` when `strict: false` is set                                                                                        | `packages/next/src/lib/typescript/writeConfigurationDefaults.ts:379-391`                                            | `giscus/giscus` (~50 errors)                                |
| 5   | App Router / 404    | Multi-root-layout / `app/[lang]/layout.tsx` default `/_not-found` injects bare `<html>` lacking `lang`/`dir` and double-wraps `app/not-found.tsx`                                          | `crates/next-core/src/app_structure.rs:2424-2544`, `builtin/layout.tsx:1-13`                                        | `giscus/giscus`, `ajnart/homarr`                            |
| 6   | Turbopack Cache     | Stale `.next` incremental cache after moving/recreating root `app/layout.tsx` causes `Invalid value used as weak map key` + hydration `#418`                                               | Client `<Link>` / hydration after incremental Turbopack build                                                       | `LAION-AI/Open-Assistant`                                   |
| 7   | Core CLI            | `getNpxCommand()` emits invalid `yarn --quiet dlx` on Yarn 1 (`1.22.22`)                                                                                                                   | `packages/next/src/lib/helpers/get-npx-command.ts:4-17`                                                             | `giscus/giscus`                                             |
| 8   | Core CLI            | `next upgrade <dir>` loads `next.config.*` without `NODE_ENV` or `process.chdir(dir)`                                                                                                      | `packages/next/src/cli/next-upgrade.ts:149-156, 195-205`                                                            | `giscus`, `homarr`, `cal.com`, `typebot.io`                 |
| 9   | `@next/codemod`     | Upgrade & ESLint codemod bugs: Preact alias crash, Yarn 4 workspace `resolutions`, ESLint flat-config false-negative warning, `.js` TS syntax injection, `proxy.ts` `react-server` imports | `packages/next-codemod/bin/upgrade.ts:582-597, 859-865`, `transforms/next-lint-to-eslint-cli.ts:601-665, 1125-1173` | `giscus`, `linkwarden`, `papermark`, `NotionNext`, `homarr` |

---

## Part 1: New Core Framework Bugs

### 1. `validateMiddlewareProxyExports` disallows standard ESM `export { default } from "..."`

- **Severity:** High (breaks NextAuth v4's documented one-line middleware `export { default } from "next-auth/middleware"` on `next build`)
- **Affected file:** `packages/next/src/build/analysis/get-page-static-info.ts:337-457` (specifically lines `391-421`)
- **Observed on:** `LAION-AI/Open-Assistant` (`website/src/middleware.ts`, Next.js `16.5.3`)

#### Root Cause

`validateMiddlewareProxyExports()` inspects the SWC AST of `middleware` / `proxy` files. For `ExportNamedDeclaration` nodes (`export { ... } from "..."`), it checks only `value === 'middleware'` and `value === 'proxy'`, completely omitting `value === 'default'` (and `ExportAllDeclaration` / multiple variable declarators in `export const a = ..., middleware = ...`).

```ts
// packages/next/src/build/analysis/get-page-static-info.ts:391-421 (canary 58d2191e)
if (
  node.type === 'ExportDeclaration' &&
  node.declaration?.type === 'VariableDeclaration'
) {
  const id = node.declaration?.declarations[0]?.id.value
  if (id === 'middleware') {
    hasMiddlewareExport = true
  }
  if (id === 'proxy') {
    hasProxyExport = true
  }
}

if (node.type === 'ExportNamedDeclaration') {
  for (const specifier of node.specifiers) {
    if (
      specifier.type === 'ExportSpecifier' &&
      specifier.orig?.type === 'Identifier'
    ) {
      // Use the exported name if it exists (for aliased exports like `export { foo as proxy }`),
      // otherwise fall back to the original name (for simple re-exports like `export { proxy }`)
      const exportedIdentifier = specifier.exported || specifier.orig
      const value = exportedIdentifier.value
      if (value === 'middleware') {
        hasMiddlewareExport = true
      }
      if (value === 'proxy') {
        hasProxyExport = true
      }
    }
  }
}
```

#### Reproduction

1. Create `src/middleware.ts` (or `src/proxy.ts`) containing:
   ```ts
   export { default } from 'next-auth/middleware'
   ```
   (or any `export { handler as default } from './handler'`).
2. Run `next build`.
3. Build throws:
   `The file "./src/middleware.ts" must export a function, either as a default export or as a named "middleware" export.`

#### Proposed Fix

In `validateMiddlewareProxyExports()`:

1. Inside the `ExportNamedDeclaration` loop, add:
   ```ts
   if (value === 'default') {
     hasDefaultExport = true
   }
   ```
2. Iterate all `node.declaration.declarations` instead of only `declarations[0]`.
3. Handle `ExportDefaultSpecifier` and `ExportAllDeclaration` (`export * from '...'`) without false static rejection.

---

### 2. Generated `.next/types/validator.ts` `ApiRouteConfig` disallows `export const config = { supportsResponseStreaming: true }`

- **Severity:** Medium-High (causes `TS2344` build-time typecheck failure on valid Pages API routes)
- **Affected file:** `packages/next/src/server/lib/router-utils/typegen.ts:636-648` and `886-898` (duplicated definition in both generator paths)
- **Observed on:** `papermark/papermark` (13 `pages/api/*` routes, e.g., `pages/api/links/index.ts`, `pages/api/report.ts`)

#### Root Cause

The generated `ApiRouteConfig` type in `.next/types/validator.ts` defines `config` with only three optional properties (`api`, `runtime`, `maxDuration`):

```ts
// packages/next/src/server/lib/router-utils/typegen.ts:636-648 (and identical block at 886-898)
if (pagesApiRouteValidations) {
  typeDefinitions += `type ApiRouteConfig = {
  default: (req: any, res: any) => ReturnType<NextApiHandler>
  config?: {
    api?: {
      bodyParser?: boolean | { sizeLimit?: number | string }
      responseLimit?: string | number | boolean
      externalResolver?: boolean
    }
    runtime?: 'edge' | 'experimental-edge' | 'nodejs' | string // necessary unless config is exported as const
    maxDuration?: number
  }
}
`
}
```

Because every property inside `config` is optional, TypeScript treats `config` as a **weak type** (`TS2559` / `TS2344`). Any Pages API route exporting:

```ts
export const config = {
  supportsResponseStreaming: true,
}
```

(used for streaming responses and `waitUntil` support, as well as `regions`, `env`, or `unstable_allowDynamic` declared on `PageConfig` in `packages/next/src/types.ts:132-165`) has zero properties in common with `ApiRouteConfig['config']` and fails `.next/types/validator.ts` with `TS2344`.

#### Reproduction

1. In any Next.js 16 app with `pages/api/example.ts`:
   ```ts
   import type { NextApiRequest, NextApiResponse } from 'next'
   export const config = { supportsResponseStreaming: true }
   export default function handler(req: NextApiRequest, res: NextApiResponse) {
     res.status(200).json({ ok: true })
   }
   ```
2. Run `next typegen && tsc --noEmit` (or `next build`).
3. TypeScript fails in `.next/types/validator.ts` (`TS2344`: type `{ supportsResponseStreaming: boolean }` has no properties in common with `ApiRouteConfig['config']`).

#### Proposed Fix

Add `supportsResponseStreaming?: boolean`, `regions?: string | string[]`, `unstable_allowDynamic?: string[]`, and `env?: string[]` (aligning with `PageConfig` and runtime config options) to both `ApiRouteConfig` templates in `packages/next/src/server/lib/router-utils/typegen.ts`, and deduplicate the template into a single shared helper.

---

### 3. `experimental.useTypeScriptCli: true` default silently dropped the `*.test.*` / `*.spec.*` ignore filter, and `.next/types/validator.ts` breaks colocated `pages/api/**/*.test.ts` files

- **Severity:** High (breaking regression from Next.js 15 → 16.5 for repos with colocated tests)
- **Affected files:**
  - `packages/next/src/server/config-shared.ts:2688` (`useTypeScriptCli: true` default)
  - `packages/next/src/lib/typescript/runTypeCheck.ts:151-164` (old programmatic path's `regexIgnoredFile`)
  - `packages/next/src/lib/typescript/runTypeCheckCli.ts:36-55` (new default CLI path)
  - `packages/next/src/lib/verify-typescript-setup.ts:255-294`
- **Observed on:** `linkwarden/linkwarden` (`apps/web`, 14 colocated `pages/api/**/*.test.ts` files + `apps/web/lint.test.ts`); also present in `calcom/cal.com` (`pages/api/book/recurring-event.test.ts`)

#### Root Cause

In Next.js 15 (and whenever `experimental.useTypeScriptCli: false`), `runTypeCheck.ts` explicitly filtered diagnostics from test and mock files:

```ts
// packages/next/src/lib/typescript/runTypeCheck.ts:151-164 (canary 58d2191e)
const ignoreRegex = [
  // matches **/__(tests|mocks)__/**
  /[\\/]__(?:tests|mocks)__[\\/]/,
  // matches **/*.(spec|test).*
  /(?<=[\\/.])(?:spec|test)\.[^\\/]+$/,
]
const regexIgnoredFile = new RegExp(ignoreRegex.map((r) => r.source).join('|'))

const allDiagnostics = typescript
  .getPreEmitDiagnostics(program as import('typescript').Program)
  .concat(result.diagnostics)
  .filter((d) => !(d.file && regexIgnoredFile.test(d.file.fileName)))
```

Next.js 16.5 flipped `experimental.useTypeScriptCli` to `true` by default (`config-shared.ts:2688`). `runTypeCheckCli.ts` invokes raw `tsc --project <tsconfigPath> --noEmit` without any test-file filter:

```ts
// packages/next/src/lib/typescript/runTypeCheckCli.ts:36-55 (canary 58d2191e)
const args = [
  '--project',
  tsConfigPath,
  '--noEmit',
  '--declarationMap',
  'false',
  '--emitDeclarationOnly',
  'false',
]
// ...
const result = await runTypeScriptCli({
  cwd: baseDir,
  tscPath,
  args,
  onFirstOutput,
})
```

Compounding this, when an app adds an `app/` directory (such as during Pages → App migration), Next.js adds `.next/types/**/*.ts` to `tsconfig.json`. `.next/types/validator.ts` then generates `ApiRouteConfig` validations for every discovered file under `pages/api/`, including colocated `pages/api/**/*.test.ts` files (which export no `default` handler and were previously excluded by custom build/test configs). Adding `**/*.test.ts` to `tsconfig.json`'s `exclude` does **not** fix this because `.next/types/validator.ts` explicitly imports those files.

#### Reproduction

1. Create a Next.js 16.5+ app with a colocated test file `pages/api/health.test.ts` (containing Jest/Vitest tests, no `export default`) and an `app/` directory.
2. Run `next build`.
3. Build fails in `.next/types/validator.ts` asserting `ApiRouteConfig` (`default` export required) on `pages/api/health.test.ts`, and any pre-existing type errors in `*.test.ts` files that Next.js 15 ignored now fail `next build`.

#### Proposed Fix

1. Exclude test/spec/mock files matching `runTypeCheck.ts`'s `ignoreRegex` from `.next/types/validator.ts` generation (unless explicitly matched by custom `pageExtensions`), and
2. Document or preserve test-file exclusion parity under `experimental.useTypeScriptCli: true` so Next.js 15 → 16.5 upgrades do not fail builds on existing test files.

---

### 4. Adding `app/` mutates `tsconfig.json` to force `strictNullChecks: true` even when `"strict": false` is explicitly set

- **Severity:** Medium (causes dozens of unexpected build-blocking TS errors in untouched pre-existing files during incremental Pages → App migration)
- **Affected file:** `packages/next/src/lib/typescript/writeConfigurationDefaults.ts:379-391`
- **Observed on:** `giscus/giscus` (~50 TypeScript errors across untouched `components/`, `lib/`, `pages/api/`, and `services/` files on first build after creating `app/`)

#### Root Cause

When both `pages/` and `app/` exist, `writeConfigurationDefaults.ts` unconditionally sets `strictNullChecks: true` in the user's `tsconfig.json` if `strict` is falsy and `strictNullChecks` is omitted — even when the user explicitly wrote `"strict": false`. The inline comment on lines 379–380 also contradicts the condition:

```ts
// packages/next/src/lib/typescript/writeConfigurationDefaults.ts:379-391 (canary 58d2191e)
// If `strict` is set to `false` and `strictNullChecks` is set to `false`,
// then set `strictNullChecks` to `true`.
if (
  hasPagesDir &&
  hasAppDir &&
  !userTsConfig?.compilerOptions?.strict &&
  !('strictNullChecks' in userTsConfig?.compilerOptions)
) {
  userTsConfig.compilerOptions.strictNullChecks = true
  suggestedActions.push(
    cyan('strictNullChecks') + ' was set to ' + bold(`true`)
  )
}
```

#### Reproduction

1. Start with a Pages Router TypeScript app whose `tsconfig.json` has `"strict": false` (and no `strictNullChecks` key) and non-null-checked code.
2. Add an `app/` directory for incremental migration and run `next build`.
3. Next.js rewrites `tsconfig.json` to inject `"strictNullChecks": true`, immediately failing the build across untouched legacy files.

#### Proposed Fix

Do not silently mutate `strictNullChecks: true` into an existing project's `tsconfig.json` when `"strict": false` is explicitly configured; restrict automatic insertion to `firstTimeSetup` or emit an advisory warning instead of mutating existing non-strict projects.

---

### 5. Multi-root-layout / `app/[lang]/layout.tsx` default `/_not-found` injects bare `builtin/layout.tsx` (`<html><body>`) without `lang`/`dir` and double-wraps `app/not-found.tsx`

- **Severity:** Medium (breaks HTML validity with nested `<html>`, loses document `lang`/`dir` attributes on 404 responses for App Router i18n layout patterns)
- **Affected files:**
  - `crates/next-core/src/app_structure.rs:2424-2544`
  - `packages/next/src/client/components/builtin/layout.tsx:1-13`
  - `packages/next/src/client/components/builtin/global-not-found.tsx:1-16`
- **Observed on:** `giscus/giscus` (`app/(default)/layout.tsx` + `app/[lang]/layout.tsx`) and `ajnart/homarr` (`src/app/[lang]/layout.tsx` + `src/app/not-found.tsx`)

#### Root Cause

In App Router i18n setups that follow Next.js's documented pattern (`app/[lang]/layout.tsx` owning `<html lang={lang} dir={dir}>`, or multiple root layouts like `app/(default)/layout.tsx` + `app/[lang]/layout.tsx`), there is no `app/layout.tsx` at the root of `app/`. When building `/_not-found`, `app_structure.rs` sees `modules.layout.is_none()` and injects `dist/client/components/builtin/layout.js`:

```rust
// crates/next-core/src/app_structure.rs:2424-2431 (canary 58d2191e)
        // fill in the default modules for the not-found entrypoint
        if modules.layout.is_none() {
            modules.layout = Some(
                get_next_package(app_dir.clone())
                    .await?
                    .join("dist/client/components/builtin/layout.js")?,
            );
        }
```

Both `builtin/layout.tsx` and `builtin/global-not-found.tsx` emit a bare `<html>` with no `lang` or `dir`:

```tsx
// packages/next/src/client/components/builtin/layout.tsx:1-13 (canary 58d2191e)
export default function DefaultLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html>
      <body>{children}</body>
    </html>
  )
}
```

This causes two issues:

1. Unmatched URLs hitting `/_not-found` emit bare `<html>` with no `lang` or `dir` (failing accessibility and i18n checks on both `giscus` and `homarr`).
2. If an app without `app/layout.tsx` provides `app/not-found.tsx` returning its own `<html>`/`<body>` shell (the only way to set `lang`/`dir` without enabling experimental `globalNotFound`), Next.js wraps `app/not-found.tsx` inside `builtin/layout.tsx`'s `<html><body>`, producing invalid nested `<html><body><html><body>...</body></html></body></html>` markup (`homarr`).

#### Reproduction

1. Create an App Router project with `app/[lang]/layout.tsx` (rendering `<html lang={lang}>`) and `app/[lang]/page.tsx`, with no root `app/layout.tsx`.
2. Add `app/not-found.tsx` (either fragment or full `<html>`).
3. Run `next build && next start` and `curl http://localhost:3000/does-not-exist`.
4. Observe either bare `<html>` with missing `lang`/`dir` or nested `<html><body><html>`.

#### Proposed Fix

Stabilize `app/global-not-found.tsx` (removing the experimental flag gate so multi-root-layout and `[lang]` apps have a documented, non-nested root 404 entry that controls `<html>` attributes), and emit a build warning when `app/not-found.tsx` is present without a root `app/layout.tsx`.

---

### 6. Stale `.next` incremental Turbopack cache after moving/recreating root `app/layout.tsx` causes `TypeError: Invalid value used as weak map key` and hydration error `#418`

- **Severity:** Medium (silently corrupts production client output when developers restructure root layouts without manually deleting `.next`)
- **Observed on:** `LAION-AI/Open-Assistant` (`website/`, Next.js `16.5.3`, Turbopack)
- **Related client WeakMap site:** `packages/next/src/client/components/links.ts:106-138` (`prefetchable` `WeakMap<Element, PrefetchableInstance>`)

#### Observed Behavior & Trigger Sequence

1. Build an App Router app with `src/app/layout.tsx` and `src/app/[lang]/layout.tsx` (`next build`, populating `.next`).
2. Remove `src/app/layout.tsx` (or restructure root layouts between `src/app/layout.tsx` and `src/app/[lang]/layout.tsx`), rebuild, then recreate `src/app/layout.tsx` and rebuild **without** deleting `.next`.
3. Start the production server (`next start`).
4. Clicking a `<Link>` throws a client runtime error:
   `TypeError: Invalid value used as weak map key`
   and loading `/missing-page` triggers React hydration error `#418`.
5. Running `rm -rf .next && npm run build` on the exact same source tree immediately resolves both errors with zero code changes.

#### Note on Diagnosis

Observed reproducibly on `Open-Assistant` during root layout restructuring across incremental production builds and resolved completely by clearing `.next`. The exact Turbopack persistent-cache invalidation key that went stale when `src/app/layout.tsx` was deleted and recreated still needs a minimal isolated Turbopack trace reproduction.

---

## Part 2: Core `next upgrade` CLI & `@next/codemod` Bugs (Live on `canary` `58d2191e`)

These bugs are already present on `origin/canary` (`58d2191e`), independent of PR #103599, and directly hit real repositories during `next upgrade --agent` runs.

### 7. `getNpxCommand()` emits invalid `yarn --quiet dlx` on Yarn 1 (`1.22.22`)

- **Severity:** High (completely breaks `next upgrade` self-delegation, generated codemod commands, and telemetry reporting on Yarn 1 repositories)
- **Affected file:** `packages/next/src/lib/helpers/get-npx-command.ts:4-17`
- **Observed on:** `giscus/giscus` (Yarn `1.22.22`)

#### Root Cause

```ts
// packages/next/src/lib/helpers/get-npx-command.ts:4-17 (canary 58d2191e)
export function getNpxCommand(baseDir: string) {
  const pkgManager = getPkgManager(baseDir)
  let command = 'npx --yes'
  if (pkgManager === 'pnpm') {
    command = 'pnpm --loglevel=error dlx'
  } else if (pkgManager === 'yarn') {
    try {
      execSync('yarn dlx --help', { stdio: 'ignore' })
      command = 'yarn --quiet dlx'
    } catch {}
  }

  return command
}
```

In Yarn 1 (`1.22.22`), `yarn <anything> --help` prints generic Yarn help and exits `0`. Consequently, `execSync('yarn dlx --help')` succeeds on Yarn 1, and `getNpxCommand()` returns `'yarn --quiet dlx'`. When invoked as `yarn --quiet dlx next@...` or `yarn --quiet dlx @next/codemod@...`, Yarn 1 treats the package argument as a script name and fails with:

```
error Command "next@16.6.0-canary.34" not found.
```

#### Reproduction

```bash
yarn --version                           # 1.22.22
yarn dlx --help; echo $?                 # prints generic yarn help, exits 0
yarn --quiet dlx next@canary --version   # exits 1: error Command "next@canary" not found.
```

#### Proposed Fix

Check Yarn's major version via `execSync('yarn --version', { cwd: baseDir, encoding: 'utf8' })` and only return `'yarn --quiet dlx'` when `semver.major(version) >= 2` (passing `{ cwd: baseDir }` so Corepack / `yarnPath` resolves the target repo's Yarn version rather than the caller's cwd); fall back to `'npx --yes'` for Yarn 1.

---

### 8. `next upgrade <dir>` loads `<dir>/next.config.*` without setting `NODE_ENV` or calling `process.chdir(baseDir)`

- **Severity:** High (causes `next upgrade` to fail before handoff on T3/Zod env-validated apps and `process.cwd()`-relative plugins)
- **Affected file:** `packages/next/src/cli/next-upgrade.ts:149-156, 195-205`
- **Observed on:**
  - `giscus/giscus` (`next upgrade <dir>` from another cwd crashed in `next-plugin-preact/index.js`: `Cannot find module '<caller-cwd>/package.json'`)
  - `ajnart/homarr` (`next.config.js` imports `./src/env` via `@t3-oss/env-nextjs`, crashing with `Invalid environment variables: { NEXT_PUBLIC_NODE_ENV: [ 'Required' ] }` because `NODE_ENV` is unset)
  - `calcom/cal.com` (`apps/web/next.config.ts` throws `Please set NEXTAUTH_SECRET` on import)
  - `baptisteArno/typebot.io` (`apps/viewer` and `apps/builder` throw `Invalid environment variables` for `DATABASE_URL`, `NEXTAUTH_URL`, `NEXT_PUBLIC_VIEWER_URL`)

#### Root Cause

```ts
// packages/next/src/cli/next-upgrade.ts:149-156 (canary 58d2191e)
async function loadAgentUpgradeConfig(directory: string) {
  // Read and normalize the app's config without validating legacy options
  // against the current Next.js schema.
  const rawConfig = await loadConfig(PHASE_PRODUCTION_BUILD, directory, {
    rawConfig: true,
  })
  return normalizeConfig(PHASE_PRODUCTION_BUILD, interopDefault(rawConfig))
}
```

Unlike `next build` (which sets `NODE_ENV=production` and runs relative to the project directory), `spawnNextUpgrade()` invokes `loadAgentUpgradeConfig(baseDir)` with `process.env.NODE_ENV` unset and without changing `process.cwd()` to `baseDir`. When `next.config.*` throws on missing runtime env vars, `next upgrade` aborts with a bare `Could not prepare the upgrade: Please set NEXTAUTH_SECRET` without indicating that `next.config` threw during inspection.

#### Proposed Fix

1. Temporarily set `process.chdir(baseDir)` (restoring in `finally`) and default `NODE_ENV` to `'production'` (matching `PHASE_PRODUCTION_BUILD`) when unset before calling `loadConfig`.
2. Wrap `loadAgentUpgradeConfig` errors with actionable context identifying that `next.config.*` failed during upgrade preparation and suggesting supplying required env vars.

---

### 9. `@next/codemod` Upgrade & ESLint Flat-Config Migration Bugs

All verified on `origin/canary` (`58d2191e`):

#### 9a. `getInstalledReactVersion()` fails on npm alias (`"react": "npm:@preact/compat"`)

- **Location:** `packages/next-codemod/bin/upgrade.ts:582-597`
- **Observed on:** `giscus/giscus`
- **Behavior:** `require.resolve('react/package.json', { paths: [cwd] })` fails or resolves `@preact/compat` (`17.1.1`), causing `@next/codemod upgrade` to abort with `Failed to detect the installed React version in "..."`.
- **Proposed Fix:** Inspect `package.json`'s `dependencies.react` for `npm:` aliases and emit a clear diagnostic explaining that Next.js 16 requires React `>=18.2.0` (and App Router requires React rather than `@preact/compat`).

#### 9b. Yarn 4 monorepos: writes ignored `"resolutions"` into child workspace `package.json`

- **Location:** `packages/next-codemod/bin/upgrade.ts:859-865`
- **Observed on:** `linkwarden/linkwarden` (`apps/web`)
- **Behavior:** Unlike the `pnpm` branch directly above it (lines 837–841), the `yarn` branch writes `packageJson.resolutions` into the child workspace's `apps/web/package.json`. Yarn 4 ignores `resolutions` outside the workspace root (`YN0057`), and upgrading `apps/web`'s `react` conflicts with root `resolutions` while leaving sibling workspace packages (`packages/router`) on the old `next` version.
- **Proposed Fix:** Detect Yarn workspace roots (walking up to the root `package.json` with `workspaces`) and write `resolutions` to the workspace root rather than the child workspace package.

#### 9c. `next-lint-to-eslint-cli` emits a false-negative failure right after generating `eslint.config.mjs`

- **Location:** `packages/next-codemod/transforms/next-lint-to-eslint-cli.ts:601-665, 1125-1173`
- **Observed on:** `papermark/papermark`
- **Behavior:** After running `npx @eslint/migrate-config .eslintrc.json` to create `eslint.config.mjs`, lines 1161–1172 run `replaceFlatCompatInConfig()` (converting `FlatCompat` to direct `eslint-config-next/core-web-vitals` imports), then unconditionally call `updateExistingFlatConfig()`. When the generated file does not match one of `updateExistingFlatConfig`'s three AST patterns (or already has `eslint-config-next` inserted), it returns `false` and prints:
  `Could not automatically update the existing flat config. Please manually ensure your ESLint config includes the Next.js configurations`
  even though `eslint.config.mjs` was validly generated, and leaves `.eslintrc.json` on disk.
- **Proposed Fix:** Return `true` (or skip the `updateExistingFlatConfig` failure warning) when `replaceFlatCompatInConfig` has already migrated `eslint-config-next` configs into the flat config.

#### 9d. `react-prop-types-typescript` injects TS `interface` syntax into `.js` files & `middleware-to-proxy` leaves client-React imports broken under `react-server`

- **Observed on:** `notionnext-org/NotionNext` (`components/FacebookMessenger.js`, `pages/[prefix]/index.js`, `pages/dashboard/[[...index]].js` corrupted with TypeScript `interface ...` and `extends Component<...>` syntax; `types-react-codemod@3.5.3` also fails `EBADENGINE` on Node 26) and `ajnart/homarr` (`middleware-to-proxy` renamed `src/middleware.ts` → `src/proxy.ts`, which threw `TypeError: createContext is not a function` under `react-server` because an imported helper also re-exported `createTRPCNext`).
- **Proposed Fix:** Filter `.js`/`.jsx` files out of TypeScript-only `types-react-codemod` transforms, and have `middleware-to-proxy` warn when the renamed file imports modules referencing client React APIs or `next/router`.

---

## Part 3: Updated Status of the 7 Earlier Non-Webpack Framework Bugs on `canary` (`58d2191e`)

All 7 non-Webpack bugs from the earlier audit were re-verified against `origin/canary` (`58d2191e`, 2026-12-24). **All 7 stay unfixed on `canary`** (several now have open draft PRs), and multiple bugs were independently reproduced on additional upstream apps during the 64-repo sweep:

| #   | Bug                                                                                                                           | Current `canary` (`58d2191e`) Location                                    | Status                                 | New 64-Repo Repros                                                     |
| --- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------- |
| A1  | Turbopack emits `/_not-found` for layout-wrapped `app/not-found.tsx`, causing hard reload & state loss on `<Link>` nav        | `crates/next-core/src/app_structure.rs:2478`                              | Still open (open PRs #103584, #102934) | —                                                                      |
| A2  | Non-Latin-1 static App Router segments (e.g., `/日本語`) crash `next build` inside `btoa()`                                   | `packages/next/src/shared/lib/segment-cache/segment-value-encoding.ts:70` | Still open                             | —                                                                      |
| A3  | `handlePopState` ignores null `PopStateEvent.state` (`TODO-APP`), showing wrong page on Back after `#hash`                    | `packages/next/src/client/components/app-router.tsx:89-93`                | Still open                             | —                                                                      |
| A4  | HTML-limited preview bots force dynamic render on completely static Cache Components pages                                    | `packages/next/src/build/templates/app-page-runtime.ts:679`               | Still open (open draft PR #103734)     | `giscus`, `NotionNext`, `Open-Assistant`                               |
| A5  | Dynamic `notFound()` under Cache Components serves an empty `<html id="__next_error__">` 404 shell without JS                 | `packages/next/src/server/app-render/app-render.tsx:2219, 10682`          | Still open (open draft PR #103735)     | `NotionNext` (64 diffs), `FastGPT` marketplace, `homarr`, `linkwarden` |
| A6  | `unstable_paramMatching` `not-found` throws `NoFallbackError` under `next start` and falls through to sibling root catch-alls | `packages/next/src/server/lib/router-server.ts:623`                       | Still open                             | `NotionNext` (`/[lang]/playbook/[slug]` → `/[lang]/[prefix]/[slug]`)   |
| A7  | `agentRules: false` still runs `syncAgentUpgradeForDev` on `next dev`                                                         | `packages/next/src/server/lib/start-server.ts:732-735`                    | Still open                             | —                                                                      |
