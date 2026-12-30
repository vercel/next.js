import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'node:path'

function baseFiles() {
  return {
    app: new FileRef(join(__dirname, 'app')),
    'next.config.js': new FileRef(join(__dirname, 'next.config.js')),
  }
}

describe('proxy-reexports', () => {
  describe('default re-export (export { default } from ...)', () => {
    const { next } = nextTestSetup({
      files: {
        ...baseFiles(),
        'handler.ts': `
          import { NextResponse } from 'next/server'

          export default function handler() {
            const res = NextResponse.next()
            res.headers.set('x-proxy-handler', 'default-reexport')
            return res
          }
        `,
        'proxy.ts': `export { default } from './handler'\n`,
      },
    })

    it('bundles and executes the forwarded default proxy handler', async () => {
      const res = await next.fetch('/')
      expect(res.status).toBe(200)
      expect(res.headers.get('x-proxy-handler')).toBe('default-reexport')
      expect(await res.text()).toContain('hello world')
    })
  })

  describe('aliased default re-export (export { handler as default } from ...)', () => {
    const { next } = nextTestSetup({
      files: {
        ...baseFiles(),
        'handler.ts': `
          import { NextResponse } from 'next/server'

          export function handler() {
            const res = NextResponse.next()
            res.headers.set('x-proxy-handler', 'aliased-default-reexport')
            return res
          }
        `,
        'proxy.ts': `export { handler as default } from './handler'\n`,
      },
    })

    it('bundles and executes the aliased default proxy handler', async () => {
      const res = await next.fetch('/')
      expect(res.status).toBe(200)
      expect(res.headers.get('x-proxy-handler')).toBe(
        'aliased-default-reexport'
      )
      expect(await res.text()).toContain('hello world')
    })
  })

  describe('star re-export (export * from ...)', () => {
    const { next } = nextTestSetup({
      files: {
        ...baseFiles(),
        'handler.ts': `
          import { NextResponse } from 'next/server'

          export function proxy() {
            const res = NextResponse.next()
            res.headers.set('x-proxy-handler', 'star-reexport')
            return res
          }
        `,
        'proxy.ts': `export * from './handler'\n`,
      },
    })

    it('bundles and executes the star re-exported proxy handler', async () => {
      const res = await next.fetch('/')
      expect(res.status).toBe(200)
      expect(res.headers.get('x-proxy-handler')).toBe('star-reexport')
      expect(await res.text()).toContain('hello world')
    })
  })

  describe('secondary variable declarator (export const helper = 1, proxy = ...)', () => {
    const { next } = nextTestSetup({
      files: {
        ...baseFiles(),
        'proxy.ts': `
          import { NextResponse } from 'next/server'

          export const helper = 1,
            proxy = () => {
              const res = NextResponse.next()
              res.headers.set('x-proxy-handler', 'multi-declarator')
              return res
            }
        `,
      },
    })

    it('bundles and executes the secondary declarator proxy handler', async () => {
      const res = await next.fetch('/')
      expect(res.status).toBe(200)
      expect(res.headers.get('x-proxy-handler')).toBe('multi-declarator')
      expect(await res.text()).toContain('hello world')
    })
  })
})
