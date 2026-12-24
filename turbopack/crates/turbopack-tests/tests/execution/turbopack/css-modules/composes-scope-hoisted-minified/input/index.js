import { usedClassName } from './a.module.css'
import { moduleIds } from '../../../__helpers__/module-factories.js'
import { readCssChunks } from '../../../__helpers__/css.js'

// The generated name of the local class `name`, read from the emitted CSS.
function generatedClassName(name) {
  const css = readCssChunks(import.meta.url).join('\n')
  const match = new RegExp(`\\.([\\w-]+_${name})\\s*\\{`).exec(css)
  expect(match).not.toBeNull()
  return match[1]
}

function factoryCode(file) {
  const ids = moduleIds(file)
  expect(ids).toHaveLength(1)
  return __turbopack_modules__.get(ids[0]).toString()
}

it('flattens composes across modules', () => {
  expect(usedClassName.split(' ')).toEqual([
    generatedClassName('usedClassName'),
    generatedClassName('base'),
    generatedClassName('other'),
  ])
})

it('merges the CSS module into its importer, with the class names as a literal', () => {
  // Only the module holding the stylesheet keeps a factory of its own.
  expect(
    moduleIds('a.module.css').filter((id) => id.includes('css module facade'))
  ).toEqual([])
  expect(factoryCode('index.js')).toContain(JSON.stringify(usedClassName))
})

function allFactoryCode() {
  return Array.from(__turbopack_modules__.values(), (factory) =>
    factory.toString()
  )
}

it('removes the unused class from the emitted code', () => {
  const unused = generatedClassName('unusedClassName')
  for (const code of allFactoryCode()) {
    expect(code).not.toContain(unused)
  }
})

it('removes the default object from the emitted code', () => {
  // `base` is only used inside the composed value of `usedClassName`. On its own, as a value of
  // the default object, it would be a string literal of its own.
  const base = generatedClassName('base')
  for (const code of allFactoryCode()) {
    expect(code).not.toContain(`"${base}"`)
    expect(code).not.toContain(`'${base}'`)
  }
})
