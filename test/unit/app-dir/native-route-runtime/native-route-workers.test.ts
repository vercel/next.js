import childProcess from 'child_process'
import { EventEmitter } from 'events'
import { promises as fs } from 'fs'
import http from 'http'
import type { AddressInfo } from 'net'
import { basename } from 'path'
import { PassThrough } from 'stream'
import {
  NativeRouteManager,
  type NativeRouteWorkerEvent,
} from 'next/dist/server/lib/native-route.external'

// What NativeRouteManager tells Switchyard about its route.go workers. Each
// worker is a stub child process that reports the port of a local HTTP
// server, so requests really reach "the worker".
describe('native route worker events', () => {
  let workerServer: http.Server
  let workerPort: number
  let frontServer: http.Server
  let frontPort: number
  let manager: NativeRouteManager
  let events: NativeRouteWorkerEvent[]
  let children: Array<EventEmitter & { exitCode: number | null }>
  let tokens: string[]
  /** Delays a worker's readiness until the returned function is called. */
  let holdReadiness: (() => void) | undefined

  beforeEach(async () => {
    children = []
    tokens = []
    holdReadiness = undefined
    workerServer = http.createServer((_, res) => res.end('go'))
    await new Promise<void>((resolve) =>
      workerServer.listen(0, '127.0.0.1', resolve)
    )
    workerPort = (workerServer.address() as AddressInfo).port
    jest.spyOn(childProcess, 'spawn').mockImplementation((_, __, options) => {
      const token = options!.env!.__NEXT_GO_TOKEN!
      tokens.push(token)
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stdin: new PassThrough(),
        exitCode: null as number | null,
        kill: jest.fn(),
      })
      children.push(child)
      const ready = () =>
        child.stdout.write(`\x1eNEXT_GO_READY:${token}:${workerPort}\n`)
      if (holdReadiness === undefined) setImmediate(ready)
      else holdReadiness = ready
      return child as unknown as childProcess.ChildProcess
    })
    // Only b needs a different executable. The wrong entry names a's route.
    jest.spyOn(fs, 'readFile').mockImplementation(async (file) => {
      const name = basename(String(file), '.native.json')
      if (name === 'missing') throw new Error('missing descriptor')
      return JSON.stringify({
        executable: name === 'b' ? 'b' : 'a',
        route: name === 'wrong' ? '/a' : '/' + name,
        goos: process.platform === 'win32' ? 'windows' : process.platform,
        goarch:
          process.arch === 'x64'
            ? 'amd64'
            : process.arch === 'ia32'
              ? '386'
              : process.arch,
      })
    })
    events = []
    manager = new NativeRouteManager(__dirname, false, (event) =>
      events.push(event)
    )
    frontServer = http.createServer((req, res) => {
      const page = req.url!.slice(1)
      manager
        .invoke(`/${page}`, `${page}.native.json`, req, res, req.url!)
        .catch((error: Error) => {
          res.statusCode = 500
          res.end(error.message)
        })
    })
    await new Promise<void>((resolve) =>
      frontServer.listen(0, '127.0.0.1', resolve)
    )
    frontPort = (frontServer.address() as AddressInfo).port
  })

  afterEach(async () => {
    for (const child of children) exit(child)
    await manager.close()
    await new Promise((resolve) => frontServer.close(resolve))
    await new Promise((resolve) => workerServer.close(resolve))
    jest.restoreAllMocks()
  })

  function exit(child: EventEmitter & { exitCode: number | null }) {
    if (child.exitCode !== null) return
    child.exitCode = 0
    child.emit('exit', 0)
  }

  async function get(page: string) {
    const res = await fetch(`http://127.0.0.1:${frontPort}/${page}`)
    return { status: res.status, body: await res.text() }
  }

  const address = () => `127.0.0.1:${workerPort}`

  const announced = (page: string, token: string) => ({
    event: 'worker',
    page,
    // The route ID from the page's descriptor (readFile above), which
    // Switchyard sends the worker as x-matched-path.
    route: page,
    address: address(),
    tokenHeader: 'x-next-internal-go-token',
    token,
  })

  it('only reports the workers started by its own manager', async () => {
    const first = manager
    const other: NativeRouteWorkerEvent[] = []
    manager = new NativeRouteManager(__dirname, false, (event) =>
      other.push(event)
    )
    expect(children).toHaveLength(0)
    expect(await get('b')).toEqual({ status: 200, body: 'go' })
    exit(children[0])
    await manager.close()
    manager = first
    expect(await get('a')).toEqual({ status: 200, body: 'go' })
    expect(other).toEqual([
      announced('/b', tokens[0]),
      { event: 'gone', address: address(), token: tokens[0] },
    ])
    expect(events).toEqual([announced('/a', tokens[1])])
  })

  it('announces only validated siblings and replaces them together on restart', async () => {
    const read = jest.mocked(fs.readFile)
    manager = new NativeRouteManager(
      __dirname,
      false,
      (event) => events.push(event),
      ['a', 'b', 'c', 'wrong', 'missing'].map((name) => ({
        page: '/' + name,
        pathname: '/' + name,
        entry: name + '.native.json',
      }))
    )
    expect(read).not.toHaveBeenCalled()
    expect(children).toHaveLength(0)
    const requests = await Promise.all([get('a'), get('a')])
    expect(requests.map(({ status }) => status)).toEqual([200, 200])
    expect(events).toEqual([
      announced('/a', tokens[0]),
      announced('/c', tokens[0]),
    ])
    expect(read).toHaveBeenCalledTimes(5)
    await get('c')
    expect(read).toHaveBeenCalledTimes(5)
    expect(children).toHaveLength(1)

    exit(children[0])
    await get('c')
    expect(events.slice(2)).toEqual([
      { event: 'gone', address: address(), token: tokens[0] },
      announced('/a', tokens[1]),
      announced('/c', tokens[1]),
    ])
    // The missing descriptor can be read again on a real request.
    expect((await get('missing')).status).toBe(500)
    expect(read).toHaveBeenCalledTimes(7)
  })

  it('announces each page once per worker', async () => {
    await get('a')
    await get('a')
    await get('b')
    expect(events.map((event) => event.event)).toEqual(['worker', 'worker'])
    expect(
      events.map((event) => event.event === 'worker' && event.page)
    ).toEqual(['/a', '/b'])
    expect(tokens).toHaveLength(2)
  })

  it('reports a worker gone once, with its token, when it exits', async () => {
    await get('a')
    exit(children[0])
    // exit() returns early once exitCode is set; emit again to check gone is
    // still reported once.
    children[0].emit('exit', 0)
    expect(events).toEqual([
      announced('/a', tokens[0]),
      { event: 'gone', address: address(), token: tokens[0] },
    ])
  })

  it('reports a retired worker gone once, though it also exits', async () => {
    await get('a')
    // The page left the build: its worker is retired, then exits.
    manager.reconcile(new Set())
    await new Promise((resolve) => setImmediate(resolve))
    exit(children[0])
    expect(events).toEqual([
      announced('/a', tokens[0]),
      { event: 'gone', address: address(), token: tokens[0] },
    ])
  })

  it('reports nothing for a worker retired while it starts', async () => {
    holdReadiness = () => {}
    const request = get('a')
    while (children.length === 0) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    const closing = manager.close()
    holdReadiness()
    expect((await request).status).toBe(500)
    exit(children[0])
    await closing
    expect(events).toEqual([])
  })
})
