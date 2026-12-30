import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { compare, satisfies } from 'semver'

const code = readFileSync(
  join(
    __dirname,
    '../../turbopack/crates/turbopack/src/module_federation/share-versions.js'
  ),
  'utf8'
)
const { satisfiesSharedVersion, compareSharedVersionStrings } = runInNewContext(
  code
) as {
  satisfiesSharedVersion(version: string, range: string | null): boolean
  compareSharedVersionStrings(a: string, b: string): number
}

const versions = [
  '0.0.0',
  '0.2.3',
  '0.3.0',
  '1.0.0',
  '1.2.0',
  '1.2.3-alpha-beta',
  '1.2.3-beta.1',
  '1.2.3-beta.11',
  '1.2.3',
  '1.2.9',
  '1.5.0',
  '2.0.0-rc.1',
  '2.0.0',
  '2.3.0',
  '2.4.9',
  '3.0.0',
]

describe('classic Module Federation shared versions', () => {
  it.each([
    '~ 1.2.3',
    '~1',
    '^1.x',
    '^0',
    '^0.2',
    '>= 1.2.3',
    '>= 1.2.3 < 2',
    '<=1.2',
    '>1.2',
    '>1',
    '1.2.3 - 2.4',
    '^1.2.3-alpha-beta',
    '>=1.2.3-beta.1 <1.2.3-beta.11',
    '1.2.x || >=2.3.0',
    '*',
  ])('matches semver for %s', (range) => {
    expect(
      versions.filter((version) => satisfiesSharedVersion(version, range))
    ).toEqual(versions.filter((version) => satisfies(version, range)))
  })

  it('preserves prereleases without a version requirement', () => {
    expect(satisfiesSharedVersion('1.2.3-beta.1', null)).toBe(true)
  })

  it('orders prerelease identifiers and releases by semver precedence', () => {
    expect(versions.toReversed().sort(compareSharedVersionStrings)).toEqual(
      versions.toReversed().sort(compare)
    )
  })
})
