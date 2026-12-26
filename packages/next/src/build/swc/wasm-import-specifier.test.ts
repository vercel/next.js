import path from 'path'
import { fileURLToPath } from 'url'
import { getWasmImportSpecifier } from './wasm-import-specifier'

const pkg = '@next/swc-wasm-nodejs'

describe('getWasmImportSpecifier', () => {
  it('uses the bare package name so that an installed package is resolved', () => {
    expect(getWasmImportSpecifier(pkg)).toBe(pkg)
    expect(getWasmImportSpecifier(pkg, '')).toBe(pkg)
  })

  it.each(['wasm', 'with space', 'with#hash', 'with%20percent'])(
    'uses a file URL for a package in the directory "%s"',
    (name) => {
      const directory = path.resolve(name)

      expect(fileURLToPath(getWasmImportSpecifier(pkg, directory))).toBe(
        path.join(directory, pkg, 'wasm.js')
      )
    }
  )
})
