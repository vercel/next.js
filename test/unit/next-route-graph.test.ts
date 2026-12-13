import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import childProcess from 'node:child_process'
import {
  findTurbograph,
  nextGraph,
} from '../../packages/next/src/cli/next-graph'

describe('next graph', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'next-check-graph-'))
  })
  afterEach(async () => {
    jest.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  it('explains how to enable the command when the package is missing', () => {
    expect(() => nextGraph('/orders', dir, false)).toThrow(
      /install.*Turbograph/i
    )
  })

  it('resolves the native binary nested under the SDK without loading the SDK', async () => {
    const sdk = path.join(dir, 'node_modules/@vercel/turbograph')
    const binDir = path.join(
      sdk,
      'node_modules',
      '@vercel',
      `turbograph-${process.platform}-${process.arch}`,
      'bin'
    )
    await mkdir(binDir, { recursive: true })
    await writeFile(path.join(sdk, 'package.json'), '{}')
    const binary = path.join(binDir, 'turbograph')
    await writeFile(binary, '')
    expect(findTurbograph(dir)).toBe(await realpath(binary))
  })

  it.each(['orders', '//example.com/orders', '/orders?draft=1'])(
    'rejects invalid route pathname %s',
    (route) => {
      expect(() => nextGraph(route, dir, false)).toThrow(/route pathname/)
    }
  )

  it.each([false, true])(
    'forwards the route and exit status (JSON: %s)',
    async (json) => {
      const binary = path.join(
        dir,
        'node_modules/@vercel',
        `turbograph-${process.platform}-${process.arch}`,
        'bin/turbograph'
      )
      await mkdir(path.dirname(binary), { recursive: true })
      await writeFile(binary, '')
      const spawn = jest.spyOn(childProcess, 'spawnSync').mockReturnValue({
        pid: 1,
        output: [],
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        status: 2,
        signal: null,
      })
      expect(nextGraph('/orders/[id]', dir, json)).toBe(2)
      expect(spawn).toHaveBeenCalledWith(
        await realpath(binary),
        ['query', 'traps', '/orders/[id]', ...(json ? ['--json'] : [])],
        { cwd: await realpath(dir), stdio: 'inherit' }
      )
    }
  )
})
