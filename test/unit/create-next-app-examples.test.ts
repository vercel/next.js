import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  downloadAndExtractRepo,
  isUrlOk,
} from '../../packages/create-next-app/helpers/examples'

describe('create-next-app example download helpers', () => {
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
    jest.restoreAllMocks()
  })

  it('retries transient HEAD failures in isUrlOk and succeeds when GitHub recovers', async () => {
    const fetchMock = jest
      .fn()
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce({ status: 503 })
      .mockResolvedValueOnce({ status: 200 })
    global.fetch = fetchMock as typeof fetch

    await expect(
      isUrlOk(
        'https://raw.githubusercontent.com/vercel/next.js/canary/examples/basic-css/package.json'
      )
    ).resolves.toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('returns false immediately on 404 in isUrlOk without retrying', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ status: 404 })
    global.fetch = fetchMock as typeof fetch

    await expect(
      isUrlOk(
        'https://raw.githubusercontent.com/vercel/next.js/canary/examples/non-existent/package.json'
      )
    ).resolves.toBe(false)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects non-ok tarball responses in downloadAndExtractRepo', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      body: new ReadableStream(),
    })
    global.fetch = fetchMock as typeof fetch

    const root = mkdtempSync(join(tmpdir(), 'cna-examples-test-'))
    try {
      await expect(
        downloadAndExtractRepo(root, {
          username: 'vercel',
          name: 'next.js',
          branch: 'canary',
          filePath: 'examples/basic-css',
        })
      ).rejects.toThrow(/status 503/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
