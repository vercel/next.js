import { aLongFunctionNameNobodyWantsInTheBundle } from './lone'
import { moduleCode } from '../../../__helpers__/module-factories.js'

function callLone() {
  return aLongFunctionNameNobodyWantsInTheBundle()
}

it('keeps the value of a mangled single export correct', () => {
  expect(callLone()).toBe('lone')
})

it('emits the only export of a module under the fixed single-export key', () => {
  // Built dynamically so this test file itself doesn't contain the name.
  const name = ['aLongFunctionName', 'NobodyWantsInTheBundle'].join('')

  const lone = moduleCode('lone.js')
  expect(lone).toContain('s(["f",')
  expect(lone).not.toContain(name)

  // The import is constant, so it is read off the namespace under the `f` key once, into a local
  // that the call uses.
  const caller = callLone.toString()
  expect(caller).not.toContain(name)
  const [, local] = caller.match(/return (\w+)\(\)/)
  expect(moduleCode('index.js')).toMatch(new RegExp(`\\b${local}=\\w+\\.f\\b`))
})
