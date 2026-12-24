import { usedComposedClassName } from './style.module.css'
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

it('supports named imports without mangling', () => {
  expect(usedComposedClassName.split(' ')).toEqual([
    expect.stringMatching(/_usedComposedClassName$/),
    expect.stringMatching(/_usedBaseClassName$/),
  ])
})

it('registers used exports under their original keys and omits unused ones', () => {
  const registration = exportRegistration('style.module.css')
  expect(registration).toContain('"usedComposedClassName"')
  expect(registration).not.toContain('"usedBaseClassName"')
  expect(registration).not.toContain('unusedClassName')
})
