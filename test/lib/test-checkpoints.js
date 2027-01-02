//@ts-check

const { spawn } = require('child_process')
const { createHash } = require('crypto')
const fs = require('fs')
const path = require('path')
const treeKill = require('tree-kill')

// --- Resuming failed test shards on Vercel CI ---
// A failed or timed-out Turbo task leaves nothing in the cache, so a rerun
// would repeat every test file. While tests run, `run-tests.js` therefore saves
// the files that passed as numbered checkpoints. Each one is the output of a
// small nested Turbo task (`//#ci:test-checkpoint`), which succeeds and is
// cached on its own even if the surrounding task fails or is killed later.
//
// Every checkpoint holds all passes known at that time, so losing one is fine
// as long as a later one is stored. Any problem here only means that tests run
// again: it must never skip a test without a valid record, or fail the run.

const RECORD_VERSION = 1

/** Must match the `outputs` of `//#ci:test-checkpoint` in `turbo.json`. */
const RECORD_FILE = '.vercel-ci-cache/test-checkpoint/record.json'
const PENDING_FILE = '.vercel-ci-cache/test-checkpoint-pending.json'

/** How often new passes are saved. A kill loses about this much progress. */
const SAVE_INTERVAL_MS = 30_000
/** A nested Turbo call usually takes about a second. */
const TURBO_TIMEOUT_MS = 15_000
/** How long a killed Turbo call may take to exit. */
const TURBO_KILL_TIMEOUT_MS = 2_000
/** Upper bound for the delay before the first test. */
const RESTORE_TIMEOUT_MS = 60_000
/** Upper bound for the delay after the last test. */
const FINAL_SAVE_TIMEOUT_MS = 20_000
/** Uploads can get lost, so look past two missing checkpoints in a row. */
const MAX_CONSECUTIVE_MISSES = 3
const MAX_LOOKUPS = 200

/**
 * @typedef {{ status: 'hit' | 'miss' | 'error', passed: string[] }} TurboResult
 * `passed` holds the passes of a valid record that was restored from the cache.
 */

/** @typedef {(index: number, mode: 'lookup' | 'save', timeout: number) => Promise<TurboResult>} RunCheckpointTask */

/**
 * Identifies the runs that may share passes: same task hash, same test profile.
 * @param {string} turboHash
 * @param {[string, string | undefined][]} profileEntries
 */
function getCheckpointKey(turboHash, profileEntries) {
  return createHash('sha256')
    .update(JSON.stringify([RECORD_VERSION, turboHash, profileEntries]))
    .digest('hex')
}

/**
 * @param {string} key
 * @param {Iterable<string>} passed
 */
function serializeRecord(key, passed) {
  return JSON.stringify({ version: RECORD_VERSION, key, passed: [...passed] })
}

/**
 * Returns the passes in a record, or none if it isn't valid for this key.
 * @param {string} key
 * @param {string} content
 * @returns {string[]}
 */
function parseRecord(key, content) {
  try {
    const record = JSON.parse(content)
    if (
      record.version === RECORD_VERSION &&
      record.key === key &&
      Array.isArray(record.passed) &&
      record.passed.every(
        (/** @type {unknown} */ entry) =>
          typeof entry === 'string' && entry !== '' && !entry.includes('\0')
      )
    ) {
      return record.passed
    }
  } catch {}
  return []
}

/**
 * Runs the nested Turbo task for one checkpoint. In `lookup` mode the task
 * itself fails, so a miss is never cached. Both modes have the same hash.
 *
 * @param {{ repoDir: string, key: string }} options
 * @returns {RunCheckpointTask}
 */
function createTurboRunner({ repoDir, key }) {
  const recordFile = path.join(repoDir, RECORD_FILE)
  // All calls share the record file, so they must not overlap.
  let isStuck = false

  return async (index, mode, timeout) => {
    if (isStuck) return { status: 'error', passed: [] }
    await fs.promises.rm(recordFile, { force: true })

    const { code, output } = await new Promise((resolve) => {
      const child = spawn(
        path.join(repoDir, 'node_modules', '.bin', 'turbo'),
        [
          'run',
          'ci:test-checkpoint',
          // No local cache: only a remote record survives this machine.
          `--cache=remote:${mode === 'save' ? 'rw' : 'r'}`,
          '--output-logs=full',
          '--ui=stream',
        ],
        {
          cwd: repoDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...process.env,
            TEST_CHECKPOINT_KEY: key,
            TEST_CHECKPOINT_INDEX: String(index),
            TEST_CHECKPOINT_SOURCE:
              mode === 'save' ? path.join(repoDir, PENDING_FILE) : '',
          },
        }
      )
      let text = ''
      let isTimedOut = false
      /** @type {NodeJS.Timeout} */
      let timer
      child.stdout.on('data', (chunk) => (text += chunk))
      child.stderr.on('data', (chunk) => (text += chunk))

      /** @param {number | null} exitCode */
      const finish = (exitCode) => {
        clearTimeout(timer)
        resolve({ code: isTimedOut ? null : exitCode, output: text })
      }
      timer = setTimeout(() => {
        isTimedOut = true
        if (child.pid !== undefined) treeKill(child.pid, 'SIGKILL', () => {})
        // `close` fires once every process holding the output pipes is gone.
        timer = setTimeout(() => {
          isStuck = true
          finish(null)
        }, TURBO_KILL_TIMEOUT_MS)
      }, timeout)
      child.on('error', () => finish(null))
      child.on('close', finish)
    })

    const cacheStatus = output.match(
      /ci:test-checkpoint: cache (hit|miss)\b/
    )?.[1]
    if (code === null || !/remote caching enabled/i.test(output)) {
      return { status: 'error', passed: [] }
    }
    if (cacheStatus === 'hit' && code === 0) {
      const content = await fs.promises
        .readFile(recordFile, 'utf8')
        .catch(() => '')
      return { status: 'hit', passed: parseRecord(key, content) }
    }
    // The task is expected to fail in lookup mode and to succeed in save mode.
    const isExpectedExit = mode === 'save' ? code === 0 : code !== 0
    return {
      status: cacheStatus === 'miss' && isExpectedExit ? 'miss' : 'error',
      passed: [],
    }
  }
}

/**
 * Keeps the local passed-tests file and the remote checkpoints in sync.
 */
class TestCheckpoints {
  /** The next number to save to. */
  nextIndex = 1
  /** How many passes the last attempted checkpoint contained. */
  savedCount = 0
  /** @type {Promise<void> | null} */
  activeSave = null
  /** @type {NodeJS.Timeout | undefined} */
  timer
  saveCount = 0
  saveMs = 0

  /**
   * @param {{
   *   repoDir: string,
   *   key: string,
   *   passedFile: string,
   *   loadPassed: () => Set<string>,
   *   runTask?: RunCheckpointTask,
   * }} options
   */
  constructor({ repoDir, key, passedFile, loadPassed, runTask }) {
    this.key = key
    this.passedFile = passedFile
    this.pendingFile = path.join(repoDir, PENDING_FILE)
    this.loadPassed = loadPassed
    this.runTask = runTask ?? createTurboRunner({ repoDir, key })
  }

  /** @param {string[]} passed */
  appendPassed(passed) {
    const known = this.loadPassed()
    const added = passed.filter((entry) => !known.has(entry))
    fs.appendFileSync(
      this.passedFile,
      added.map((entry) => `${entry}\0`).join('')
    )
  }

  /**
   * Replaces the local passed-tests file with the passes of all checkpoints.
   * Returns false if the file can't be reset. Its content must not be used then,
   * because passes left behind by another run may have a different key.
   * @returns {Promise<boolean>}
   */
  async restore() {
    const start = Date.now()
    let lookups = 0
    let found = 0
    try {
      await fs.promises.mkdir(path.dirname(this.passedFile), {
        recursive: true,
      })
      await fs.promises.writeFile(this.passedFile, '')
    } catch (err) {
      console.log(`Test checkpoints: disabled (${err})`)
      return false
    }
    try {
      let misses = 0
      while (misses < MAX_CONSECUTIVE_MISSES && lookups < MAX_LOOKUPS) {
        const remaining = start + RESTORE_TIMEOUT_MS - Date.now()
        if (remaining <= 0) break
        const index = ++lookups
        const { status, passed } = await this.runTask(
          index,
          'lookup',
          Math.min(TURBO_TIMEOUT_MS, remaining)
        )
        if (status === 'hit') {
          misses = 0
          found++
          this.nextIndex = index + 1
          this.appendPassed(passed)
        } else {
          misses++
        }
      }
      this.savedCount = this.loadPassed().size
    } catch (err) {
      console.log(`Test checkpoints: restore failed (${err})`)
    }
    console.log(
      `Test checkpoints: found ${found} in ${lookups} lookup(s), ${Date.now() - start}ms`
    )
    return true
  }

  /** Starts saving new passes in the background. */
  start() {
    const interval =
      Number(process.env.NEXT_TEST_CHECKPOINT_INTERVAL_MS) || SAVE_INTERVAL_MS
    this.timer = setInterval(() => {
      this.activeSave ??= this.save(Date.now() + TURBO_TIMEOUT_MS).finally(
        () => {
          this.activeSave = null
        }
      )
    }, interval)
    this.timer.unref()
  }

  /** Saves what is left, within a time limit. */
  async stop() {
    clearInterval(this.timer)
    const deadline = Date.now() + FINAL_SAVE_TIMEOUT_MS
    await this.activeSave
    await this.save(deadline)
    console.log(
      `Test checkpoints: ${this.saveCount} save(s) attempted, ${this.saveMs}ms`
    )
  }

  /**
   * Saves all passes if there are new ones. Never rejects.
   * @param {number} deadline
   */
  async save(deadline) {
    const start = Date.now()
    try {
      while (Date.now() < deadline) {
        const passed = this.loadPassed()
        if (passed.size <= this.savedCount) return
        await fs.promises.writeFile(
          this.pendingFile,
          serializeRecord(this.key, passed)
        )

        const index = this.nextIndex
        const result = await this.runTask(
          index,
          'save',
          Math.min(TURBO_TIMEOUT_MS, deadline - Date.now())
        )
        if (result.status === 'error') {
          console.log(`Test checkpoints: save ${index} failed, will retry`)
          return
        }
        this.nextIndex++
        if (result.status === 'miss') {
          this.savedCount = passed.size
          this.saveCount++
          // Turbo doesn't reliably report failed uploads.
          console.log(
            `Test checkpoints: save ${index} attempted with ${passed.size} passed test(s)`
          )
          return
        }
        // The number was taken, so nothing was saved. This happens when a
        // lookup failed during `restore`. Keep those passes and try the next.
        this.appendPassed(result.passed)
      }
    } catch (err) {
      console.log(`Test checkpoints: save failed (${err})`)
    } finally {
      this.saveMs += Date.now() - start
    }
  }
}

module.exports = {
  getCheckpointKey,
  parseRecord,
  serializeRecord,
  TestCheckpoints,
}
