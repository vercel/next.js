import { expectTypeOf } from 'expect-type'
import type { AppType } from 'next/app'
import type { ComponentProps } from 'react'

describe('AppType', () => {
  it('keeps custom initial props separate from pageProps', () => {
    type Props = ComponentProps<AppType<{ foo: string }>>

    expectTypeOf<Props['foo']>().toEqualTypeOf<string>()
    expectTypeOf<Props['pageProps']>().not.toBeAny()
    expectTypeOf<Props['pageProps']>().not.toHaveProperty('foo')
  })

  it('preserves explicitly typed pageProps', () => {
    type Props = ComponentProps<AppType<{ pageProps: { id: number } }>>

    expectTypeOf<Props['pageProps']>().toEqualTypeOf<{ id: number }>()
  })
})
