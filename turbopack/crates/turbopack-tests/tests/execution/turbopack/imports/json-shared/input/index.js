import plain, { marker as plainMarker } from './data.json'
import * as plainNs from './data.json'
import attr, { marker as attrMarker } from './data.json' with { type: 'json' }
import * as attrNs from './data.json' with { type: 'json' }
import esPlain from './esmodule.json'
import esAttr from './esmodule.json' with { type: 'json' }
import { bundledCode } from '../../../__helpers__/module-factories.js'

const MARKER = 'json-shared-unique-marker-6f3a'

it('shares one module between plain and `type: json` imports', () => {
  expect(plain).toEqual({ marker: MARKER, nested: { a: 1 } })
  expect(attr).toBe(plain)
})

it('emits the JSON data only once', () => {
  const occurrences = bundledCode().split(MARKER).length - 1
  // The test file itself contains the marker once (in `MARKER`).
  expect(occurrences).toBe(2)
})

it('keeps named and namespace access', () => {
  expect(plainMarker).toBe(MARKER)
  expect(plainNs.default).toBe(plain)
  expect(plainNs.nested).toBe(plain.nested)
  expect(attrNs.default).toBe(plain)
  expect(attrNs.marker).toBe(MARKER)
  expect(attrMarker).toBe(MARKER)
})

it('keeps `require()` returning the value', () => {
  expect(require('./data.json')).toBe(plain)
})

it('uses the whole value as `default`, even with `__esModule`', () => {
  const value = { __esModule: true, default: 'inner-default', a: 1 }
  expect(esPlain).toEqual(value)
  expect(esAttr).toBe(esPlain)
})
