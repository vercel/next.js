import fs from 'fs'
import os from 'os'
import path from 'path'
import { pathToFileURL } from 'url'
import type {} from '../../turbopack/crates/turbopack-node/js/src/loader-runner'
import transform from '../../turbopack/crates/turbopack-node/js/src/transforms/webpack-loaders'
import { evaluateBundle } from '../../turbopack/crates/turbopack-node/js/src/transforms/webpack-loaders-runtime'
import type { TransformIpc } from '../../turbopack/crates/turbopack-node/js/src/transforms/transforms'

jest.mock(
  '@vercel/turbopack/loader-runner',
  () => require('../../packages/next/src/compiled/loader-runner/LoaderRunner'),
  { virtual: true }
)

function readStreamText(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = ''
    stream.setEncoding('utf8')
    stream.on('data', (chunk) => {
      data += chunk
    })
    stream.on('end', () => resolve(data))
    stream.on('error', reject)
  })
}

describe('webpack loader importModule path handling', () => {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'next-import-module-unit-')
  )
  const loaderPath = path.join(tmpDir, 'loader.js')
  const diskModulePath = path.join(tmpDir, 'real-module.js')
  const diskAssetPath = path.join(tmpDir, 'real-asset.txt')

  beforeAll(() => {
    Object.assign(globalThis, { __turbopack_external_require__: require })
    fs.writeFileSync(
      loaderPath,
      [
        'module.exports = async function () {',
        '  const { request } = this.getOptions()',
        '  await this.importModule(request)',
        '  return "export default true"',
        '}',
      ].join('\n')
    )
    fs.writeFileSync(diskModulePath, 'module.exports = "from-disk"\n')
    fs.writeFileSync(diskAssetPath, 'real-file-content')
  })

  afterAll(() => {
    Reflect.deleteProperty(globalThis, '__turbopack_external_require__')
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('resolves relative chunk requests using POSIX keys and passes POSIX __filename/__dirname', () => {
    const result = evaluateBundle({
      entryPath: 'chunks/importModule-lib_color.js',
      chunks: [
        {
          path: 'chunks/importModule-lib_color.js',
          code: `
            const runtime = require('./[turbopack]_runtime.js')
            const helper = require('./sub/entry.js')
            module.exports = {
              runtime,
              helper,
              filename: __filename,
              dirname: __dirname,
            }
          `,
        },
        {
          path: 'chunks/[turbopack]_runtime.js',
          code: 'module.exports = "runtime-ok"',
        },
        {
          path: 'chunks/sub/entry.js',
          code: `
            const other = require('../other/helper.js')
            module.exports = { other, filename: __filename, dirname: __dirname }
          `,
        },
        {
          path: 'chunks/other/helper.js',
          code: 'module.exports = "helper-ok"',
        },
      ],
    })

    expect(result).toEqual({
      runtime: 'runtime-ok',
      helper: {
        other: 'helper-ok',
        filename: '/chunks/sub/entry.js',
        dirname: '/chunks/sub',
      },
      filename: '/chunks/importModule-lib_color.js',
      dirname: '/chunks',
    })
  })

  it('reports POSIX chunk paths when a relative chunk is missing', () => {
    expect(() =>
      evaluateBundle({
        entryPath: 'chunks/entry.js',
        chunks: [
          {
            path: 'chunks/entry.js',
            code: "require('./missing.js')",
          },
        ],
      })
    ).toThrow(
      'importModule: chunk not found: /chunks/missing.js (required from /chunks/entry.js)'
    )
  })

  it('normalizes Windows drive-prefixed chunk and binary asset lookups without breaking disk fallbacks', async () => {
    if (process.platform !== 'win32') {
      return
    }
    const upperDriveChunk = 'D:\\chunks\\dynamic_chunk.js'
    const lowerDriveChunk = 'd:\\chunks\\dynamic_chunk.js'
    const upperDriveBinary = 'D:\\chunks\\add.wasm'
    const diskUrl = pathToFileURL(diskAssetPath)

    const result = evaluateBundle({
      entryPath: 'chunks/entry.js',
      chunks: [
        {
          path: 'chunks/entry.js',
          code: `
            const fs = require('fs')
            const dynamicUpper = require(${JSON.stringify(upperDriveChunk)})
            const dynamicLower = require(${JSON.stringify(lowerDriveChunk)})
            const fromDisk = require(${JSON.stringify(diskModulePath)})
            module.exports = {
              dynamicUpper,
              dynamicLower,
              fromDisk,
              binaryStream: fs.createReadStream(${JSON.stringify(upperDriveBinary)}),
              diskUrlStream: fs.createReadStream(${JSON.stringify(diskUrl.href)}.startsWith('file:') ? new URL(${JSON.stringify(diskUrl.href)}) : ''),
            }
          `,
        },
        {
          path: 'chunks/dynamic_chunk.js',
          code: 'module.exports = "dynamic-ok"',
        },
        {
          path: 'chunks/add.wasm',
          binary: Buffer.from('wasm-bytes').toString('base64'),
        },
      ],
    })

    expect(result.dynamicUpper).toBe('dynamic-ok')
    expect(result.dynamicLower).toBe('dynamic-ok')
    expect(result.fromDisk).toBe('from-disk')
    expect(await readStreamText(result.binaryStream)).toBe('wasm-bytes')
    expect(await readStreamText(result.diskUrlStream)).toBe('real-file-content')
  })

  it('normalizes absolute importModule requests to POSIX relative paths', async () => {
    const resourceName = path.join('app', 'style.data.css')
    const resourceDir = path.dirname(path.resolve(process.cwd(), resourceName))

    async function captureRequest(request: string): Promise<string> {
      const sendRequest = jest.fn(async (msg) => {
        if (msg.type === 'importModule') {
          return {
            entryPath: 'chunks/entry.js',
            chunks: [{ path: 'chunks/entry.js', code: 'module.exports = {}' }],
          }
        }
        throw new Error(`Unexpected IPC request: ${msg.type}`)
      })
      const ipc: TransformIpc = {
        sendInfo: jest.fn().mockResolvedValue(undefined),
        sendRequest,
        sendError: jest
          .fn()
          .mockRejectedValue(new Error('Unexpected IPC error')),
      }
      await transform(
        ipc,
        'body {}',
        resourceName,
        '',
        [{ loader: loaderPath, options: { request } }],
        'web',
        'production',
        false,
        null
      )
      const importCall = sendRequest.mock.calls.find(
        ([msg]) => msg.type === 'importModule'
      )
      expect(importCall).toBeDefined()
      return importCall![0].request
    }

    expect(
      await captureRequest(path.join(resourceDir, '..', 'lib', 'color.js'))
    ).toBe('../lib/color.js')
    expect(
      await captureRequest(path.join(resourceDir, 'nested', 'color.js'))
    ).toBe('./nested/color.js')
    expect(await captureRequest(path.join(resourceDir, 'color.js'))).toBe(
      './color.js'
    )
    expect(await captureRequest('../lib/color.js')).toBe('../lib/color.js')

    if (process.platform === 'win32') {
      const otherDrive = resourceDir[0].toUpperCase() === 'Z' ? 'Y' : 'Z'
      const crossDrive = `${otherDrive}:\\other\\color.js`
      expect(await captureRequest(crossDrive)).toBe(crossDrive)
    }
  })
})
