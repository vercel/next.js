import useTest from '~/hooks/useTest'
import bareUseTest from 'hooks/useTest'
import bareConfig from 'config/value'
import overlappingUseTest from '@/foo/bar'
import config from '$config'
import fallbackUseTest from '@fallback/useTest'
import relativeUseTest from './hooks/useTest'
import customMappedValue from '@/special/value'
import catchallAlias from 'special/alias'
import * as reactJsxRuntime from 'react/jsx-runtime'
import customPackage from 'custom-package'

describe('tsconfig path aliases without a manual mock', () => {
  it('resolves a wildcard alias through Jest', () => {
    expect(useTest()).toBe('not_mocked')
  })

  it('preserves explicit baseUrl resolution', () => {
    expect(bareConfig).toBe('exact')
  })

  it('prefers paths over a colliding baseUrl file', () => {
    expect(bareUseTest()).toBe('alias')
  })

  it('prefers the longest wildcard prefix', () => {
    expect(overlappingUseTest()).toBe('correct')
  })

  it('escapes exact aliases containing regex metacharacters', () => {
    expect(config).toBe('exact')
  })

  it('tries fallback targets in order', () => {
    expect(fallbackUseTest()).toBe('not_mocked')
  })

  it('does not remap relative imports through a catch-all alias', () => {
    expect(relativeUseTest()).toBe('relative')
  })

  it('keeps custom moduleNameMapper precedence', () => {
    expect(customMappedValue).toBe('custom')
  })

  it('resolves a local alias through a bare catch-all', () => {
    expect(catchallAlias).toBe('catchall')
  })

  it('falls back to package resolution when an alias target misses', () => {
    expect(typeof reactJsxRuntime.jsx).toBe('function')
  })

  it('composes tsconfig aliases with a custom resolver', () => {
    expect(customPackage).toBe('custom')
  })
})
