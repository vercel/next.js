const { execFileSync } = require('node:child_process')
const fs = require('node:fs')

// Under Turbo, `build` depends on `build:code` and `build:docs`, which write
// directly to disjoint paths under `dist/`. Direct package builds (without
// Turbo prerequisites) run `taskr release` to build both.
if (
  !process.env.TURBO_HASH ||
  !fs.existsSync('dist/bin/next') ||
  !fs.existsSync('dist/docs/llms.txt')
) {
  execFileSync(process.execPath, [require.resolve('taskr/cli'), 'release'], {
    stdio: 'inherit',
  })
}
