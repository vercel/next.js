import { _ as instanceOf } from '@swc/helpers/_/_instanceof'

it('shares a synchronous SWC helper between import and require', () => {
  const helper = require('@swc/helpers/_/_instanceof')
  expect(helper._).toBe(instanceOf)
  expect(helper._([], Array)).toBe(true)
})

it('preserves the CommonJS fallback and unrelated exports', () => {
  const cjs = require('@swc/helpers/cjs/_instanceof.cjs')
  expect(cjs._).not.toBe(instanceOf)
  expect(require('@swc/helpers/_/_legacy')._).toBe(cjs._)
  expect(require('@swc/helpers')._).toBe(cjs._)
})
