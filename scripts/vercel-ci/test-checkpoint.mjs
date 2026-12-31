// The nested Turbo task `//#ci:test-checkpoint`. Its output file is one
// checkpoint of passed tests; see `test/lib/test-checkpoints.js`.
//
// Without a source file this is a lookup that missed the cache. Fail without
// writing anything, so that Turbo doesn't cache the miss.

import { copyFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'

const RECORD_FILE = '.vercel-ci-cache/test-checkpoint/record.json'

const source = process.env.TEST_CHECKPOINT_SOURCE
if (source) {
  mkdirSync(path.dirname(RECORD_FILE), { recursive: true })
  copyFileSync(source, RECORD_FILE)
} else {
  process.exitCode = 1
}
