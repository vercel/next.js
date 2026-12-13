import { beforeEach, expect, test, vi } from 'vitest'
import { join } from 'path'
import { isValidElement, type ReactElement } from 'react'

const root = process.cwd()
const codes: unknown[] = []

beforeEach(() => {
  vi.resetModules()
  codes.length = 0
  const discount = async () => {
    const real = await import(join(root, 'lib/discount.ts'))
    return {
      ...real,
      formatDiscountCode: (code: string) => {
        codes.push(code)
        return real.formatDiscountCode(code)
      },
    }
  }
  vi.doMock('@/lib/discount', discount)
})

async function resolve(node: unknown): Promise<unknown> {
  if (Array.isArray(node)) return Promise.all(node.map(resolve))
  if (!isValidElement(node)) return node
  const element = node as ReactElement<{ children?: unknown }>
  if (typeof element.type === 'function') {
    return resolve(
      await (element.type as (p: unknown) => unknown)(element.props)
    )
  }
  return { type: element.type, children: await resolve(element.props.children) }
}

async function renderPage(file: string) {
  const { default: Page } = await import(join(root, file))
  const props = {
    params: Promise.resolve({}),
    searchParams: Promise.resolve({}),
  }
  return JSON.stringify(await resolve(await Page(props)))
}

test('the checkout page renders without calling formatDiscountCode with an empty code', async () => {
  const html = await renderPage('app/checkout/page.tsx')
  expect(html).toContain('Discount')
  expect(codes).not.toContain('')
})

test('the store page still formats its promo code', async () => {
  const html = await renderPage('app/page.tsx')
  expect(html).toContain('SAVE10')
  expect(codes).toContain('SAVE10')
})
