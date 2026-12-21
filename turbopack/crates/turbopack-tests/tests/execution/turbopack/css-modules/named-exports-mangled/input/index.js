import {
  usedComposedClassName,
  'used-dashed-class-name' as usedDashedClassName,
} from './style.module.css'
import { moduleIds } from '../../../__helpers__/module-factories.js'

// The export registration (`__turbopack_context__.s([...])`) of the generated JavaScript facade.
function exportRegistration(file) {
  const facades = moduleIds(file).filter((id) =>
    id.includes('css module facade')
  )
  expect(facades).toHaveLength(1)
  const code = __turbopack_modules__.get(facades[0]).toString()
  const match = /__turbopack_context__\.s\(\[([^\]]*)\]\)/.exec(code)
  expect(match).not.toBeNull()
  return match[1]
}

it('supports named imports of mangled exports', () => {
  expect(usedComposedClassName.split(' ')).toEqual([
    expect.stringMatching(/_usedComposedClassName$/),
    expect.stringMatching(/_usedBaseClassName$/),
  ])
  expect(usedDashedClassName).toMatch(/_used-dashed-class-name$/)
})

it('registers only the used exports, under mangled keys', () => {
  const registration = exportRegistration('style.module.css')
  for (const name of [
    'usedBaseClassName',
    'usedComposedClassName',
    'used-dashed-class-name',
    'unusedClassName',
  ]) {
    expect(registration).not.toContain(`"${name}"`)
  }
  // Two used exports.
  expect(registration.match(/"[^"]*"/g)).toHaveLength(2)
})
