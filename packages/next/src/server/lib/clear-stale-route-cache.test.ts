import { promises as fs } from 'fs'
import os from 'os'
import path from 'path'
import * as Log from '../../build/output/log'
import { clearStaleRouteCache } from './clear-stale-route-cache'
import { getRouteCacheKey } from './route-cache-key'
import { RouteKind } from '../route-kind'

jest.mock('../../build/output/log', () => ({ warn: jest.fn() }))

describe('clearStaleRouteCache', () => {
  let distDir: string
  let entry: string

  beforeEach(async () => {
    distDir = await fs.mkdtemp(path.join(os.tmpdir(), 'next-route-cache-'))
    const key = getRouteCacheKey('/posts/first', {
      kind: RouteKind.APP_PAGE,
      sourceRoute: '/posts/[slug]/page',
    })
    entry = path.join(distDir, 'server', `${key}.html`)
    await build('build-1')
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    jest.mocked(Log.warn).mockClear()
    await fs.rm(distDir, { recursive: true, force: true })
  })

  const build = (id: string) => fs.writeFile(path.join(distDir, 'BUILD_ID'), id)

  async function writeEntry() {
    await fs.mkdir(path.dirname(entry), { recursive: true })
    await fs.writeFile(entry, 'cached')
  }

  const hasEntry = () =>
    fs.readFile(entry, 'utf8').then(
      () => true,
      () => false
    )

  it('keeps the entries of the same build across restarts', async () => {
    await clearStaleRouteCache(distDir, undefined)
    await writeEntry()
    await clearStaleRouteCache(distDir, undefined)
    expect(await hasEntry()).toBe(true)
  })

  it('removes the entries of another build once', async () => {
    await clearStaleRouteCache(distDir, undefined)
    await writeEntry()
    await build('build-2')
    await clearStaleRouteCache(distDir, undefined)
    expect(await hasEntry()).toBe(false)

    await writeEntry()
    await clearStaleRouteCache(distDir, undefined)
    expect(await hasEntry()).toBe(true)
  })

  it('removes the entries of another deployment with the same build ID', async () => {
    await clearStaleRouteCache(distDir, 'deployment-1')
    await writeEntry()
    await clearStaleRouteCache(distDir, 'deployment-2')
    expect(await hasEntry()).toBe(false)
  })

  it('removes entries written before their build was recorded', async () => {
    await writeEntry()
    await clearStaleRouteCache(distDir, undefined)
    expect(await hasEntry()).toBe(false)
  })

  it('keeps build output outside the route cache', async () => {
    const page = path.join(distDir, 'server', 'app', 'index.html')
    await fs.mkdir(path.dirname(page), { recursive: true })
    await fs.writeFile(page, 'prerendered')
    await clearStaleRouteCache(distDir, undefined)
    expect(await fs.readFile(page, 'utf8')).toBe('prerendered')
  })

  it('warns when stale entries cannot be removed', async () => {
    await writeEntry()
    jest.spyOn(fs, 'rm').mockRejectedValue(new Error('EPERM'))
    await clearStaleRouteCache(distDir, undefined)
    expect(Log.warn).toHaveBeenCalledTimes(1)
  })

  it('starts without an error when the directory cannot be written', async () => {
    jest.spyOn(fs, 'mkdir').mockRejectedValue(new Error('EROFS'))
    await expect(
      clearStaleRouteCache(distDir, undefined)
    ).resolves.toBeUndefined()
    expect(Log.warn).not.toHaveBeenCalled()
  })
})
