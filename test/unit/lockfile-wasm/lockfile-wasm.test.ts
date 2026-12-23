import { fork, type ChildProcess } from 'child_process'
import { once } from 'events'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { retry } from 'next-test-utils'

type Kind = 'native' | 'wasm'

const pairs: Array<[Kind, Kind]> = [
  ['native', 'native'],
  ['native', 'wasm'],
  ['wasm', 'native'],
  ['wasm', 'wasm'],
]

class LockProcess {
  output = ''

  private constructor(readonly child: ChildProcess) {
    child.stdout!.on('data', (chunk) => (this.output += chunk))
    child.stderr!.on('data', (chunk) => (this.output += chunk))
  }

  static async start(kind: Kind, lockfilePath: string, env = {}) {
    const child = fork(
      path.join(__dirname, 'lock-process.js'),
      [kind, lockfilePath],
      { silent: true, env: { ...process.env, ...env } }
    )
    const lockProcess = new LockProcess(child)
    // The first message says that the process is ready.
    await lockProcess.nextMessage()
    return lockProcess
  }

  private nextMessage(): Promise<string> {
    return new Promise((resolve, reject) => {
      const onExit = () =>
        reject(new Error(`lock process exited:\n${this.output}`))
      this.child.once('exit', onExit)
      this.child.once('message', (message) => {
        this.child.off('exit', onExit)
        resolve(String(message))
      })
    })
  }

  send(message: 'acquire' | 'unlock'): Promise<string> {
    const response = this.nextMessage()
    this.child.send(message)
    return response
  }

  async stop(how: 'exit' | 'kill') {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    const exited = once(this.child, 'exit')
    if (how === 'exit') {
      this.child.send('exit')
    } else {
      this.child.kill('SIGKILL')
    }
    await exited
  }
}

describe('lockfile with WASM bindings', () => {
  let dir: string
  let lockfilePath: string
  let processes: LockProcess[]

  async function start(kind: Kind, env?: Record<string, string>) {
    const lockProcess = await LockProcess.start(kind, lockfilePath, env)
    processes.push(lockProcess)
    return lockProcess
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'next-lockfile-'))
    lockfilePath = path.join(dir, 'lock')
    processes = []
  })

  afterEach(async () => {
    await Promise.all(processes.map((p) => p.stop('kill')))
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  it.each(pairs)('%s blocks %s until it is released', async (a, b) => {
    const holder = await start(a)
    const contender = await start(b)

    expect(await holder.send('acquire')).toBe('acquired')
    expect(await contender.send('acquire')).toBe('contended')
    // The failed attempt must leave the holder's metadata readable.
    expect(JSON.parse(fs.readFileSync(lockfilePath, 'utf8'))).toEqual({
      pid: holder.child.pid,
      kind: a,
    })
    expect(await contender.send('acquire')).toBe('contended')

    expect(await holder.send('unlock')).toBe('unlocked')
    expect(await contender.send('acquire')).toBe('acquired')
    expect(JSON.parse(fs.readFileSync(lockfilePath, 'utf8'))).toEqual({
      pid: contender.child.pid,
      kind: b,
    })
    expect(await holder.send('acquire')).toBe('contended')
  })

  describe.each(['exit', 'kill'] as const)('after %s', (how) => {
    it.each(pairs)('%s does not block %s', async (a, b) => {
      const holder = await start(a)
      const contender = await start(b)

      expect(await holder.send('acquire')).toBe('acquired')
      expect(await contender.send('acquire')).toBe('contended')
      await holder.stop(how)

      // Windows can release a dead process's handles with a short delay.
      await retry(async () => {
        expect(await contender.send('acquire')).toBe('acquired')
      })
    })
  })

  it('lets only one of several simultaneous processes acquire the lock', async () => {
    const contenders = await Promise.all(
      (['wasm', 'native', 'wasm', 'native'] as const).map((kind) => start(kind))
    )
    // Contenders can briefly block each other, so retry like `next dev` does, but
    // only while there is no winner. Two winners must fail the test.
    let results: string[] = []
    await retry(async () => {
      results = await Promise.all(
        contenders.map((contender) => contender.send('acquire'))
      )
      expect(results).toContain('acquired')
    })
    expect(results.sort()).toEqual([
      'acquired',
      'contended',
      'contended',
      'contended',
    ])
  })

  if (process.platform === 'linux') {
    it('warns and continues when the flock command is missing', async () => {
      const lockProcess = await start('wasm', { PATH: dir })
      expect(await lockProcess.send('acquire')).toBe('acquired')
      await retry(() => {
        expect(lockProcess.output).toContain('`flock` command was not found')
      })
    })

    it('warns and continues when the flock command is not executable', async () => {
      fs.writeFileSync(path.join(dir, 'flock'), '', { mode: 0o644 })
      const lockProcess = await start('wasm', { PATH: dir })
      expect(await lockProcess.send('acquire')).toBe('acquired')
      await retry(() => {
        expect(lockProcess.output).toContain(
          '`flock` command could not be executed (EACCES)'
        )
      })
    })
  }
})
