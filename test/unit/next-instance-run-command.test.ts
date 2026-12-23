import { EventEmitter } from 'events'
import type { ChildProcess } from 'child_process'

const mockSpawn = jest.fn()

jest.mock('cross-spawn', () => ({
  __esModule: true,
  default: (...args: unknown[]) => mockSpawn(...args),
}))

jest.mock('../lib/e2e-utils', () => ({
  FileRef: class {},
  PatchedFileRef: class {},
  isNextDeploy: false,
}))

jest.mock('../lib/next-webdriver', () => ({
  __esModule: true,
  default: jest.fn(),
}))

import { NextInstance } from '../lib/next-modes/base'

class FakeChildProcess extends EventEmitter {
  stdout = new EventEmitter()
  stderr = new EventEmitter()
  pid = 12345
}

describe('NextInstance.runCommand', () => {
  afterEach(() => {
    mockSpawn.mockReset()
  })

  function createTestInstance() {
    const instance = new NextInstance({ files: {} })
    instance.testDir = process.cwd()
    return instance
  }

  it('waits for close so stdout and stderr emitted after exit are captured', async () => {
    const child = new FakeChildProcess()
    mockSpawn.mockReturnValue(child as unknown as ChildProcess)

    const instance = createTestInstance()
    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []
    let settled = false

    const resultPromise = instance
      .runCommand(['--version'], {
        onStdout: (msg) => stdoutChunks.push(msg),
        onStderr: (msg) => stderrChunks.push(msg),
      })
      .then((res) => {
        settled = true
        return res
      })

    child.stdout.emit('data', Buffer.from('before-exit\n'))
    child.emit('exit', 0, null)

    // Let pending microtasks and turn callbacks flush: `runCommand` must not
    // resolve on `exit` while stdio streams can still emit buffered chunks
    // before `close`.
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)

    child.stdout.emit('data', Buffer.from('after-exit-stdout\n'))
    child.stderr.emit('data', Buffer.from('after-exit-stderr\n'))
    child.emit('close', 0, null)

    const result = await resultPromise
    expect(result.code).toBe(0)
    expect(result.signal).toBeNull()
    expect(result.stdout).toBe('before-exit\nafter-exit-stdout\n')
    expect(result.stderr).toBe('after-exit-stderr\n')
    expect(result.cliOutput).toBe(
      'before-exit\nafter-exit-stdout\nafter-exit-stderr\n'
    )
    expect(stdoutChunks).toEqual(['before-exit\n', 'after-exit-stdout\n'])
    expect(stderrChunks).toEqual(['after-exit-stderr\n'])
  })

  it('attaches post-exit stderr output when rejecting with ignoreFail: false', async () => {
    const child = new FakeChildProcess()
    mockSpawn.mockReturnValue(child as unknown as ChildProcess)

    const instance = createTestInstance()
    let settled = false
    const resultPromise = instance
      .runCommand(['build'], { ignoreFail: false })
      .then(
        () => {
          settled = true
          return null
        },
        (err: Error & { result?: { stdout: string; stderr: string } }) => {
          settled = true
          return err
        }
      )

    child.stdout.emit('data', Buffer.from('Finished TypeScript\n'))
    child.emit('exit', 1, null)

    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)

    child.stderr.emit('data', Buffer.from('fatal trailing error\n'))
    child.emit('close', 1, null)

    const caught = await resultPromise
    expect(caught).toBeInstanceOf(Error)
    expect(caught?.message).toContain('exited with code 1')
    expect(caught?.result?.stdout).toBe('Finished TypeScript\n')
    expect(caught?.result?.stderr).toBe('fatal trailing error\n')
  })
})
