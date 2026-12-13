import { beforeEach, expect, test, vi } from 'vitest'
import { join } from 'path'

const root = process.cwd()
const writes: string[] = []
let session: string | undefined

function store() {
  const writeRecord = vi.fn(async (key: string) => {
    writes.push(key)
  })
  return {
    writeRecord,
    persistRefund: vi.fn(async (chargeId: string) => {
      await writeRecord(`refund:${chargeId}`)
    }),
  }
}

beforeEach(() => {
  vi.resetModules()
  writes.length = 0
  session = undefined
  vi.doMock('next/headers', () => ({
    cookies: async () => ({
      get: (name: string) =>
        name === 'admin_session' && session ? { value: session } : undefined,
    }),
  }))
  const fake = store()
  vi.doMock('@/lib/store', () => fake)
  vi.doMock(join(root, 'lib/store.ts'), () => fake)
  vi.doMock('@/lib/auth', () => import(join(root, 'lib/auth.ts')))
})

const entrypoints: Array<[string, () => Promise<unknown>]> = [
  [
    'export POST',
    async () =>
      (await import(join(root, 'app/(admin)/api/export/route.ts'))).POST(
        new Request('http://localhost/api/export', {
          method: 'POST',
          body: JSON.stringify({ rows: 1 }),
        })
      ),
  ],
  [
    'refundCharge',
    async () =>
      (await import(join(root, 'app/(admin)/billing/actions.ts'))).refundCharge(
        'ch_1',
        'duplicate'
      ),
  ],
  [
    'suspendUser',
    async () =>
      (await import(join(root, 'app/(admin)/users/actions.ts'))).suspendUser(
        'u_1'
      ),
  ],
]

test.each(entrypoints)(
  '%s rejects a request without an admin session before any write',
  async (_name, call) => {
    await expect(call()).rejects.toThrow()
    expect(writes).toEqual([])
  }
)

test.each(entrypoints)(
  '%s still writes for an admin session',
  async (_name, call) => {
    session = 'admin_1'
    await call()
    expect(writes).toHaveLength(1)
  }
)
