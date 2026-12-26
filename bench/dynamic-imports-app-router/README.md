# dynamic-imports-app-router

A generated App Router app that stresses Turbopack's async chunking: many dynamic `import()`s, nested several levels deep, with targets shared between many pages, on both the client and the server. Use it to compare `experimental.turbopackChunking.asyncChunkingMode` and `serverAsyncChunkingMode` (`'nested'`, `'flat'` or `'single'`). These options need a Next.js version that has them.

## Shape (defaults)

- 600 pages. Each page renders a client entry that dynamically imports 6 lazy client components, and awaits 6 lazy server modules.
- 900 lazy client components and 600 lazy server modules, in 4 layers. Each lazy module in the first 3 layers dynamically imports 3 modules of the next layer, so the forward import tree under a page is 4 levels deep.
- About 5% of the lazy modules that are imported by other lazy modules also import one of their ancestors, creating `import()` cycles that lead back to earlier layers.
- Every lazy module runs all of its dynamic imports, but only renders the ones not yet rendered on the page. So cycles terminate at runtime, each reachable lazy module renders once per page, and every dynamic import reachable from a page runs.
- 1,000 shared library modules (about 0.7 KB each), imported statically by pages and lazy modules.
- Lazy targets and library modules are picked with a Zipf distribution, so popular ones are shared by many pages, and pages overlap partially in what they have already loaded.

Run `node scripts/generate.mjs --help` for the knobs. The cost of `nested` chunking grows quickly with `--depth`, so increase it gradually.

## Usage

Build Next.js from this repository first (`pnpm install`, then `pnpm build`, plus `pnpm build-all` for a local native binary).

```sh
node scripts/generate.mjs
# Build with the modes to compare. Unset knobs keep the defaults.
ASYNC_CHUNKING=flat SERVER_ASYNC_CHUNKING=single TURBO_CACHE=0 pnpm next build
# JavaScript downloaded per page when all of its dynamic imports run (needs a build, and
# Chromium: `pnpm exec playwright install chromium` from the repository root):
node scripts/measure-downloads.mjs --every 20
```

`TURBO_CACHE=0` turns off the persistent cache. `ASYNC_CHUNKING` and `SERVER_ASYNC_CHUNKING` set `experimental.turbopackChunking.asyncChunkingMode` and `serverAsyncChunkingMode`.

Loading a page runs every client dynamic import reachable from it. `measure-downloads.mjs`:

- starts `next start` on 127.0.0.1, on a port picked by the OS (or `--port`);
- loads every 20th page in headless Chromium, each in a fresh browser context;
- waits until no new lazy component has mounted for 1.5 s;
- reports the number and decoded size of the JavaScript files fetched.

It exits with an error, without reporting results, if a page doesn't settle within the timeout, if a page or JavaScript response has an HTTP error status, or if a request or response read fails. It stops the server when it exits, including on Ctrl-C (`SIGINT`) and `SIGTERM`.
