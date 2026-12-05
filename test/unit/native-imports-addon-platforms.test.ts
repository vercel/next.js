/**
 * The native imports addon is built for the platforms in its package's
 * `napi.targets`. The loader in `next`, the release workflow, and the docker
 * build each list them again; these tests check each list against them.
 */
import { readFileSync } from 'fs'
import { join } from 'path'

const { platformArchTriples } = require('next/dist/compiled/@napi-rs/triples')

const repoRoot = join(__dirname, '../..')

function read(path: string): string {
  return readFileSync(join(repoRoot, path), 'utf8')
}

const napiTargets: string[] = JSON.parse(
  read('packages/next-native-imports/package.json')
).napi.targets

const triples = Object.values(platformArchTriples).flatMap((byArch) =>
  Object.values(byArch).flat()
)

describe('native imports addon platforms', () => {
  it("the loader requires a binary for exactly the addon's napi.targets", () => {
    const loader = read(
      'packages/next/src/server/lib/native-imports-addon.external.ts'
    )
    const cases = Array.from(
      loader.matchAll(/^\s*case '([^']+)':/gm),
      (match) => match[1]
    )
    const pairs = Array.from(
      loader.matchAll(
        /case '([^']+)':\s*return require\('\.\.\/\.\.\/\.\.\/native\/next-native-imports\.([^']+)\.node'\)/g
      ),
      (match) => ({ key: match[1], binary: match[2] })
    )

    // Every case requires a binary, and the one for its own platform.
    expect(pairs.map(({ key }) => key)).toEqual(cases)
    for (const { key, binary } of pairs) {
      expect(binary).toBe(key)
    }

    const targets = napiTargets.map(
      (target) =>
        triples.find((triple) => triple.raw === target)!.platformArchABI
    )
    expect(pairs.map(({ binary }) => binary).sort()).toEqual(targets.sort())
  })

  it("the release workflow builds it for exactly the addon's napi.targets", () => {
    const workflow = read('.github/workflows/build_and_deploy.yml')
    const match = workflow.match(
      /^\s*BUILD_NATIVE_IMPORTS:.*?fromJSON\('(\[[^\]]*\])'\)/m
    )
    expect(match).not.toBeNull()
    const built: string[] = JSON.parse(match![1])

    expect([...built].sort()).toEqual([...napiTargets].sort())
  })

  it('the docker build builds it for gnu only', () => {
    expect(napiTargets.filter((target) => target.includes('-linux-'))).toEqual(
      napiTargets.filter((target) => target.endsWith('-linux-gnu'))
    )

    const script = read('scripts/docker-native-build.sh')
    const builds = script.match(/cd \.\.\/next-native-imports/g) ?? []
    expect(builds).toHaveLength(1)

    const gnuBlocks = Array.from(
      script.matchAll(/^if \[ "\$ABI" = "gnu" \]; then\n([\s\S]*?)^fi$/gm),
      (match) => match[1]
    )
    expect(
      gnuBlocks.some((block) => block.includes('cd ../next-native-imports'))
    ).toBe(true)
  })
})
