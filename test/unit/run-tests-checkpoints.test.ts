import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getCheckpointKey,
  parseRecord,
  serializeRecord,
  TestCheckpoints,
} from '../lib/test-checkpoints'

const KEY = getCheckpointKey('task-hash', [['NEXT_TEST_MODE', 'dev']])

describe('test checkpoints', () => {
  let dir: string
  /** The remote cache: record content by checkpoint number. */
  let remote: Map<number, string>
  let isRemoteDown: boolean

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'next-test-checkpoints-'))
    mkdirSync(join(dir, '.vercel-ci-cache'))
    remote = new Map()
    isRemoteDown = false
    jest.spyOn(console, 'log').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
    rmSync(dir, { recursive: true, force: true })
  })

  // Each attempt starts on a new machine, with its own passed-tests file.
  let attempts = 0
  function createAttempt() {
    const passedFile = join(dir, `passed-${attempts++}.txt`)
    const loadPassed = () =>
      new Set(readFileSync(passedFile, 'utf8').split('\0').slice(0, -1))
    const checkpoints = new TestCheckpoints({
      repoDir: dir,
      key: KEY,
      passedFile,
      loadPassed,
      runTask: async (index, mode) => {
        if (isRemoteDown) return { status: 'error', passed: [] }
        const content = remote.get(index)
        if (content !== undefined) {
          return { status: 'hit', passed: parseRecord(KEY, content) }
        }
        if (mode === 'save') {
          remote.set(index, readFileSync(checkpoints.pendingFile, 'utf8'))
        }
        return { status: 'miss', passed: [] }
      },
    })
    return {
      restore: async () => {
        await checkpoints.restore()
        return [...loadPassed()].sort()
      },
      pass: async (...files: string[]) => {
        checkpoints.appendPassed(files)
        await checkpoints.save(Date.now() + 10_000)
      },
    }
  }

  it('restores passes across attempts, past missing checkpoints', async () => {
    const first = createAttempt()
    expect(await first.restore()).toEqual([])
    await first.pass('a')
    await first.pass('b')
    await first.pass('c')

    remote.delete(1)
    remote.delete(2)
    const second = createAttempt()
    expect(await second.restore()).toEqual(['a', 'b', 'c'])
    await second.pass('d')

    expect(await createAttempt().restore()).toEqual(['a', 'b', 'c', 'd'])
  })

  it('keeps earlier passes when they could not be restored at first', async () => {
    const first = createAttempt()
    await first.restore()
    await first.pass('a')
    await first.pass('b')

    isRemoteDown = true
    const second = createAttempt()
    expect(await second.restore()).toEqual([])
    await second.pass('c')
    isRemoteDown = false
    // Numbers 1 and 2 are taken, so this has to end up in a new checkpoint.
    await second.pass('d')

    remote.delete(1)
    remote.delete(2)
    expect(await createAttempt().restore()).toEqual(['a', 'b', 'c', 'd'])
  })

  it('does not save again when nothing new has passed', async () => {
    const attempt = createAttempt()
    await attempt.restore()
    await attempt.pass('a')
    await attempt.pass('a')
    expect(remote.size).toBe(1)
  })

  it('reports when passes left behind by another run cannot be cleared', async () => {
    // A directory can't be truncated, whichever user runs the test.
    const passedFile = join(dir, 'passed')
    mkdirSync(passedFile)
    const runTask = jest.fn()
    const checkpoints = new TestCheckpoints({
      repoDir: dir,
      key: KEY,
      passedFile,
      loadPassed: () => new Set(['stale']),
      runTask,
    })
    expect(await checkpoints.restore()).toBe(false)
    expect(runTask).not.toHaveBeenCalled()
  })

  it('ignores records that are corrupt or belong to another run', () => {
    const otherHash = getCheckpointKey('other', [['NEXT_TEST_MODE', 'dev']])
    const otherProfile = getCheckpointKey('task-hash', [
      ['NEXT_TEST_MODE', 'start'],
    ])

    expect(parseRecord(KEY, serializeRecord(KEY, ['a']))).toEqual(['a'])
    for (const content of [
      serializeRecord(otherHash, ['a']),
      serializeRecord(otherProfile, ['a']),
      serializeRecord(KEY, ['a']).slice(0, -5),
      serializeRecord(KEY, ['a', '']),
      serializeRecord(KEY, ['a\0b']),
      JSON.stringify({ version: 1, key: KEY, passed: 'a' }),
      'null',
      '',
    ]) {
      expect(parseRecord(KEY, content)).toEqual([])
    }
  })
})
