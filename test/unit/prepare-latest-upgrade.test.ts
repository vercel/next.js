import { mkdtemp, mkdir, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import semver from 'next/dist/compiled/semver'
import {
  getLatestUpgradeVersion,
  getUpgradeAssessment,
  prepareUpgrade,
} from 'next/dist/lib/upgrade/prepare-upgrade'
import type { NextConfig } from 'next/dist/server/config-shared'
import { checkPagesRouter } from 'next/dist/lib/upgrade/check-pages-router'

describe('prepare latest upgrade', () => {
  const directories: string[] = []
  const originalFetch = global.fetch

  async function createApp(version: string): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), 'next-latest-upgrade-'))
    directories.push(directory)
    await mkdir(join(directory, 'app'))
    await mkdir(join(directory, 'node_modules/next'), { recursive: true })
    await writeFile(join(directory, 'package.json'), '{}')
    await writeFile(
      join(directory, 'node_modules/next/package.json'),
      JSON.stringify({ version, engines: { node: '>=18' } })
    )
    return directory
  }

  function mockLatestVersion(version: string) {
    global.fetch = jest.fn(async (input) => {
      if (String(input).includes('/security/advisories/bulk')) {
        return Response.json({})
      }
      return Response.json({ version, engines: { node: '>=18' } })
    })
  }

  function mockFutureMetadata(vulnerableVersions: string) {
    global.fetch = jest.fn(async (input, init) => {
      const url = String(input)

      if (url === 'https://registry.npmjs.org/next/latest') {
        return Response.json({
          version: '16.4.0',
          engines: { node: '>=18' },
        })
      }

      if (
        url === 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk'
      ) {
        const { next: versions } = JSON.parse(String(init?.body)) as {
          next: string[]
        }
        return Response.json({
          next: versions.some((version) =>
            semver.satisfies(version, vulnerableVersions)
          )
            ? [
                {
                  id: 1,
                  url: 'https://github.com/advisories/GHSA-next-test',
                  severity: 'high',
                  vulnerable_versions: vulnerableVersions,
                },
              ]
            : [],
        })
      }

      throw new Error(`Unexpected request: ${url}`)
    })
  }

  function mockSecurityMetadata({
    ranges = ['>=17.2.0-canary.0 <17.2.0-canary.5'],
    target = '17.2.0-canary.5' as string | null,
    published = ['17.2.0', '17.2.0-canary.5', '17.3.0-canary.0'],
    npmFailure = false,
  } = {}) {
    global.fetch = jest.fn(async (input, init) => {
      const url = String(input)
      if (url === 'https://registry.npmjs.org/next') {
        return Response.json({
          'dist-tags': target === null ? {} : { canary: target },
          versions: Object.fromEntries(
            published.map((version) => [version, { version }])
          ),
        })
      }
      if (
        url === 'https://registry.npmjs.org/next/canary' ||
        url === 'https://registry.npmjs.org/next/latest'
      ) {
        return Response.json({ version: target })
      }
      if (
        url === 'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk'
      ) {
        if (npmFailure) {
          return new Response(null, { status: 500 })
        }
        const { next: versions } = JSON.parse(String(init?.body)) as {
          next: string[]
        }
        // Model npm's default prerelease exclusion instead of returning every
        // advisory regardless of the versions submitted in the request.
        return Response.json({
          next: ranges
            .filter((range) =>
              versions.some((version) => semver.satisfies(version, range))
            )
            .map((range) => ({ vulnerable_versions: range })),
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
  }

  it('rejects canary security upgrades without querying advisories or releases', async () => {
    const directory = await createApp('17.2.0-canary.4')
    global.fetch = jest.fn()
    await expect(
      getUpgradeAssessment('17.2.0-canary.4', 'security')
    ).resolves.toMatchObject({
      affected: null,
      reference: null,
      upgrade: {
        status: 'blocked',
        reason:
          "The installed Next.js version (17.2.0-canary.4) is a canary prerelease. Security advisories target stable versions, and prereleases do not reliably follow stable version ordering, so an advisory could be a false positive. To upgrade to the latest canary release, run this command from the app's directory:\n\nnpx next@canary upgrade --agent=latest",
      },
    })
    await expect(prepareUpgrade(directory, 'security')).resolves.toMatchObject({
      status: 'blocked',
      reason: expect.stringContaining(
        'The installed Next.js version (17.2.0-canary.4) is a canary prerelease.'
      ),
    })
    expect(global.fetch).toHaveBeenCalledTimes(0)
  })

  it('does not treat a failed advisory request as an unaffected version', async () => {
    const directory = await createApp('17.2.0')
    mockSecurityMetadata({ npmFailure: true })
    await expect(
      getUpgradeAssessment('17.2.0', 'security')
    ).resolves.toMatchObject({
      affected: null,
      upgrade: { status: 'unknown' },
    })
    await expect(prepareUpgrade(directory, 'security')).resolves.toMatchObject({
      status: 'unknown',
      reason: expect.stringContaining('Could not check for security updates.'),
    })
  })

  it.each(['17.2.0', '17.1.9'])(
    'blocks a stable security upgrade without a newer safe target: %s',
    async (target) => {
      const directory = await createApp('17.2.0')
      mockSecurityMetadata({ ranges: ['17.2.0'], published: [target] })
      await expect(
        getUpgradeAssessment('17.2.0', 'security')
      ).resolves.toMatchObject({
        affected: true,
        upgrade: { status: 'blocked' },
      })
      await expect(
        prepareUpgrade(directory, 'security')
      ).resolves.toMatchObject({
        status: 'blocked',
        reason: expect.stringContaining(
          'No safe Next.js update is currently available.'
        ),
      })
    }
  )

  it('does not request canary target metadata after a release dismissal', async () => {
    global.fetch = jest.fn()
    await expect(
      getUpgradeAssessment('16.4.0-canary.1', 'experimental-future', true)
    ).resolves.toMatchObject({ affected: null, upgrade: { status: 'blocked' } })
    expect(global.fetch).toHaveBeenCalledTimes(0)
  })

  it('checks advisories without target metadata after a release dismissal', async () => {
    mockLatestVersion('17.0.0')
    await expect(
      getUpgradeAssessment('16.4.0', 'experimental-future', true)
    ).resolves.toMatchObject({
      affected: false,
      upgrade: { status: 'unaffected' },
    })
    expect(
      jest.mocked(global.fetch).mock.calls.map(([url]) => String(url))
    ).toEqual(['https://registry.npmjs.org/-/npm/v1/security/advisories/bulk'])
  })

  describe('shared stable eligibility', () => {
    const installed = '17.2.0'
    it.each(['security', 'latest', 'experimental-future'] as const)(
      'uses the same safe target in the %s nudge and command',
      async (policy) => {
        const directory = await createApp(installed)
        const target = '17.3.0'
        mockSecurityMetadata({
          ranges: ['>=17.0.0 <17.2.1'],
          target,
          published: [installed, target],
        })
        const advisory = await getUpgradeAssessment(installed, policy)
        expect(advisory).toMatchObject({
          upgrade: { status: 'ready', targetVersion: target },
        })
        expect(await prepareUpgrade(directory, policy)).toMatchObject({
          status: 'ready',
          targetVersion: target,
        })
      }
    )

    it.each(['security', 'latest', 'experimental-future'] as const)(
      'retains the advisory when the %s target metadata cannot be fetched',
      async (policy) => {
        const directory = await createApp(installed)
        mockSecurityMetadata({ ranges: ['>=17.0.0 <17.2.1'] })
        const fetchMetadata = global.fetch
        global.fetch = jest.fn(async (input, init) => {
          if (String(input).startsWith('https://registry.npmjs.org/next')) {
            return new Response(null, { status: 503 })
          }
          return fetchMetadata(input, init)
        })
        await expect(
          getUpgradeAssessment(installed, policy)
        ).resolves.toMatchObject({
          upgrade: {
            status: 'unknown',
            reason: expect.stringContaining('Could not fetch upgrade metadata'),
          },
        })
        await expect(prepareUpgrade(directory, policy)).resolves.toMatchObject({
          status: 'unknown',
          reason: expect.stringContaining('Could not fetch upgrade metadata'),
        })
      }
    )

    it.each(['latest', 'experimental-future'] as const)(
      'checks the %s target even when the installed version is unaffected',
      async (policy) => {
        const directory = await createApp(installed)
        const target = '17.3.0'
        mockSecurityMetadata({
          ranges: [target],
          target,
          published: [installed, target],
        })
        await expect(
          getUpgradeAssessment(installed, policy)
        ).resolves.toMatchObject({
          affected: false,
          upgrade: { status: 'blocked' },
        })
        await expect(prepareUpgrade(directory, policy)).resolves.toMatchObject({
          status: 'blocked',
          reason: expect.stringContaining(
            `${target} is affected by an active advisory`
          ),
        })
      }
    )

    it.each(['security', 'latest', 'experimental-future'] as const)(
      'retains npm advisory warnings without release metadata for %s',
      async (policy) => {
        const directory = await createApp(installed)
        mockSecurityMetadata({ ranges: [installed] })
        const fetchMetadata = global.fetch
        global.fetch = jest.fn(async (input, init) => {
          if (String(input).startsWith('https://registry.npmjs.org/next')) {
            return new Response(null, { status: 503 })
          }
          return fetchMetadata(input, init)
        })
        await expect(
          getUpgradeAssessment(installed, policy)
        ).resolves.toMatchObject({
          affected: true,
          reference:
            'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk',
          upgrade: { status: 'unknown' },
        })
        await expect(prepareUpgrade(directory, policy)).resolves.toMatchObject({
          status: 'unknown',
          reason: expect.stringContaining('Could not fetch upgrade metadata.'),
        })
      }
    )
  })

  it('checks a newly published target tag', async () => {
    const target = '17.3.0'
    const directory = await createApp('17.2.0')
    mockSecurityMetadata({
      ranges: [target],
      target,
      published: ['17.2.0'],
    })
    await expect(
      getUpgradeAssessment('17.2.0', 'latest')
    ).resolves.toMatchObject({
      affected: false,
      upgrade: {
        status: 'blocked',
        reason: `Next.js ${target} is affected by an active advisory.`,
      },
    })
    await expect(prepareUpgrade(directory, 'latest')).resolves.toMatchObject({
      status: 'blocked',
      reason: expect.stringContaining('affected by an active advisory'),
    })
  })

  it('assesses the configured policy rather than a different safe security target', async () => {
    const directory = await createApp('17.2.0')
    mockSecurityMetadata({
      ranges: ['17.2.0', '17.3.0'],
      target: '17.3.0',
      published: ['17.2.0', '17.3.0', '18.0.0'],
    })
    await expect(
      getUpgradeAssessment('17.2.0', 'security')
    ).resolves.toMatchObject({
      upgrade: { status: 'ready', targetVersion: '18.0.0' },
    })
    for (const policy of ['latest', 'experimental-future'] as const) {
      await expect(
        getUpgradeAssessment('17.2.0', policy)
      ).resolves.toMatchObject({ upgrade: { status: 'blocked' } })
      await expect(prepareUpgrade(directory, policy)).resolves.toMatchObject({
        status: 'blocked',
        reason: expect.stringContaining(
          '17.3.0 is affected by an active advisory'
        ),
      })
    }
  })

  it('preserves stable security target selection', async () => {
    const directory = await createApp('17.2.0')
    mockSecurityMetadata({
      ranges: ['>=17.0.0 <17.2.1'],
      published: ['17.2.0', '17.2.1', '18.0.0', '17.3.0-canary.0'],
    })
    await expect(prepareUpgrade(directory, 'security')).resolves.toEqual(
      expect.objectContaining({ targetVersion: '17.2.1' })
    )
  })

  it('queries only the installed version and newest eligible release per major', async () => {
    mockSecurityMetadata({
      ranges: ['17.2.0', '17.3.0'],
      published: [
        '16.9.0',
        '17.2.0',
        '17.2.1',
        '17.3.0',
        '18.0.0',
        '18.0.1',
        '18.1.0-canary.0',
      ],
    })

    await expect(
      getUpgradeAssessment('17.2.0', 'security')
    ).resolves.toMatchObject({
      affected: true,
      upgrade: { status: 'ready', targetVersion: '18.0.1' },
    })

    const requests = jest.mocked(global.fetch).mock.calls
    expect(requests.map(([url]) => String(url))).toEqual([
      'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk',
      'https://registry.npmjs.org/next',
      'https://registry.npmjs.org/-/npm/v1/security/advisories/bulk',
    ])
    expect(JSON.parse(String(requests[0][1]?.body))).toEqual({
      next: ['17.2.0'],
    })
    expect(JSON.parse(String(requests[2][1]?.body))).toEqual({
      next: ['17.3.0', '18.0.1'],
    })
  })

  it('keeps a confirmed warning when the candidate advisory request fails', async () => {
    mockSecurityMetadata({
      ranges: ['17.2.0'],
      published: ['17.2.0', '17.2.1'],
    })
    const fetchMetadata = global.fetch
    let advisoryRequests = 0
    global.fetch = jest.fn(async (input, init) => {
      if (String(input).includes('/security/advisories/bulk')) {
        advisoryRequests++
        if (advisoryRequests === 2) {
          return new Response(null, { status: 503 })
        }
      }
      return fetchMetadata(input, init)
    })

    await expect(
      getUpgradeAssessment('17.2.0', 'security')
    ).resolves.toMatchObject({
      affected: true,
      upgrade: {
        status: 'unknown',
        reason: 'Could not check for security updates. Please try again.',
      },
    })
  })

  it.each(['17.2.0-rc.1', '17.2.0-beta.1', '17.2.0-preview.1'])(
    'blocks security upgrades for prereleases without querying advisories: %s',
    async (version) => {
      const directory = await createApp(version)
      global.fetch = jest.fn()
      await expect(
        prepareUpgrade(directory, 'security')
      ).resolves.toMatchObject({
        status: 'blocked',
        reason: expect.stringContaining(
          `The installed Next.js version (${version}) is a`
        ),
      })
      await expect(getUpgradeAssessment(version, 'security')).resolves.toEqual(
        expect.objectContaining({
          affected: null,
          upgrade: expect.objectContaining({
            status: 'blocked',
            reason: expect.stringContaining(
              'npx next@canary upgrade --agent=latest'
            ),
          }),
        })
      )
      expect(global.fetch).toHaveBeenCalledTimes(0)
    }
  )

  it.each(['17.2.0-rc.1', '17.2.0-beta.1', '17.2.0-preview.1'])(
    'blocks Future Defaults upgrades for prereleases without querying metadata: %s',
    async (version) => {
      const directory = await createApp(version)
      global.fetch = jest.fn()
      await expect(
        prepareUpgrade(directory, 'experimental-future')
      ).resolves.toMatchObject({
        status: 'blocked',
        reason: expect.stringContaining(
          `Future Defaults upgrades are not supported for Next.js ${version}.`
        ),
      })
      await expect(
        getUpgradeAssessment(version, 'experimental-future')
      ).resolves.toEqual(
        expect.objectContaining({
          affected: null,
          upgrade: expect.objectContaining({
            status: 'blocked',
            reason: expect.stringContaining(
              'npx next@canary upgrade --agent=latest'
            ),
          }),
        })
      )
      expect(global.fetch).toHaveBeenCalledTimes(0)
    }
  )

  it('rejects commit preview builds before requesting a dist-tag', async () => {
    const version = '16.4.0-preview-84cee7e6-20260917'
    const directory = await createApp(version)
    global.fetch = jest.fn()
    await expect(prepareUpgrade(directory, 'latest')).rejects.toThrow(
      'Agent upgrades are not available for this prerelease version of Next.js.'
    )
    await expect(getUpgradeAssessment(version, 'latest')).rejects.toThrow(
      'Agent upgrades are not available for this prerelease version of Next.js.'
    )
    expect(global.fetch).toHaveBeenCalledTimes(0)
  })

  it.each([
    ['rc', '17.2.0-rc.1'],
    ['beta', '17.2.0-beta.1'],
    ['preview', '17.2.0-preview.1'],
  ])(
    'selects stable latest for a %s installation',
    async (channel, installed) => {
      const target = '17.2.0'
      const directory = await createApp(installed)
      mockLatestVersion(target)
      await expect(
        getUpgradeAssessment(installed, 'latest')
      ).resolves.toMatchObject({
        affected: null,
        upgrade: { status: 'ready', targetVersion: target },
      })
      await expect(prepareUpgrade(directory, 'latest')).resolves.toEqual(
        expect.objectContaining({
          status: 'ready',
          installedVersion: installed,
          targetVersion: target,
          references: ['https://registry.npmjs.org/next/latest'],
        })
      )
      const advisoryRequests = jest
        .mocked(global.fetch)
        .mock.calls.filter(([url]) =>
          String(url).includes('/security/advisories/bulk')
        )
      expect(
        advisoryRequests.map(([, init]) => JSON.parse(String(init?.body)))
      ).toEqual([
        { next: [installed] },
        { next: [target] },
        { next: [installed] },
        { next: [target] },
      ])
    }
  )

  it('blocks an advised stable target for a prerelease', async () => {
    const installed = '17.2.0-rc.1'
    const target = '17.2.0'
    const directory = await createApp(installed)
    mockSecurityMetadata({ ranges: [target], target })
    await expect(
      getUpgradeAssessment(installed, 'latest')
    ).resolves.toMatchObject({
      affected: null,
      upgrade: {
        status: 'blocked',
        reason: `Next.js ${target} is affected by an active advisory.`,
      },
    })
    await expect(prepareUpgrade(directory, 'latest')).resolves.toMatchObject({
      status: 'blocked',
      reason: expect.stringContaining(
        `Next.js ${target} is affected by an active advisory.`
      ),
    })
  })

  it('does not offer stable latest when advisory validation fails for a prerelease', async () => {
    const installed = '17.2.0-rc.1'
    const directory = await createApp(installed)
    mockSecurityMetadata({ npmFailure: true })
    await expect(
      getUpgradeAssessment(installed, 'latest')
    ).resolves.toMatchObject({
      affected: null,
      upgrade: {
        status: 'unknown',
        reason: 'Could not check for security updates. Please try again.',
      },
    })
    await expect(prepareUpgrade(directory, 'latest')).resolves.toMatchObject({
      status: 'unknown',
      reason: expect.stringContaining('Could not check for security updates.'),
    })
  })

  it.each([
    '17.2.0-rc.2',
    '17.2.0-beta.2',
    '17.2.0-alpha.2',
    '17.2.0-preview-84cee7e6-20260917',
    'invalid',
  ])('rejects a prerelease or invalid stable dist-tag: %s', async (target) => {
    const directory = await createApp('17.2.0-rc.1')
    mockLatestVersion(target)
    await expect(prepareUpgrade(directory, 'latest')).resolves.toMatchObject({
      status: 'unknown',
      reason: expect.stringContaining(
        'Could not determine the latest stable Next.js version.'
      ),
    })
  })

  it.each(['17.3.0-rc.1', '17.3.0-beta.1', '17.3.0-preview.1'])(
    'does not downgrade %s when stable latest is older',
    async (installed) => {
      const directory = await createApp(installed)
      mockLatestVersion('17.2.0')
      await expect(prepareUpgrade(directory, 'latest')).resolves.toEqual({
        status: 'unaffected',
        reason: `Next.js ${installed} is newer than the latest stable release 17.2.0.`,
      })
      expect(global.fetch).toHaveBeenCalledTimes(2)
    }
  )

  afterEach(async () => {
    global.fetch = originalFetch
    await Promise.all(
      directories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true }))
    )
  })

  describe.each(['latest', 'experimental-future'] as const)(
    '%s canary upgrades',
    (policy) => {
      it.each([
        '17.2.0-canary.5',
        '17.2.1-canary.0',
        '17.3.0-canary.0',
        '18.0.0-canary.0',
      ])(
        'selects the exact canary tag %s for an explicit upgrade',
        async (target) => {
          const directory = await createApp('17.2.0-canary.4')
          mockSecurityMetadata({ target, ranges: [] })
          await expect(prepareUpgrade(directory, policy)).resolves.toEqual(
            expect.objectContaining({
              status: 'ready',
              targetVersion: target,
              references: ['https://registry.npmjs.org/next/canary'],
            })
          )
          expect(global.fetch).toHaveBeenCalledWith(
            'https://registry.npmjs.org/next/canary',
            expect.any(Object)
          )
        }
      )

      it.each(['17.2.0-canary.4', '17.2.0-canary.3'])(
        'does not change versions when the tag is equal or older: %s',
        async (target) => {
          const directory = await createApp('17.2.0-canary.4')
          mockSecurityMetadata({ target, ranges: [] })
          await expect(
            prepareUpgrade(directory, policy, { cacheComponents: true })
          ).resolves.toEqual(expect.objectContaining({ status: 'unaffected' }))
        }
      )

      it.each([null, 'invalid', '17.3.0', '17.3.0-rc.1'])(
        'rejects invalid or wrong-channel tag metadata: %s',
        async (target) => {
          const directory = await createApp('17.2.0-canary.4')
          mockSecurityMetadata({ target })
          await expect(
            prepareUpgrade(directory, policy)
          ).resolves.toMatchObject({
            status: 'unknown',
            reason: expect.stringContaining(
              'Could not determine the latest Next.js version on the canary dist-tag.'
            ),
          })
        }
      )
    }
  )

  it.each(['latest', 'experimental-future'] as const)(
    'runs canary %s without advisory assessment even when providers are unavailable',
    async (policy) => {
      const directory = await createApp('17.2.0-canary.4')
      global.fetch = jest.fn(async (input) => {
        if (String(input) === 'https://registry.npmjs.org/next/canary') {
          return Response.json({ version: '17.2.0-canary.5' })
        }
        throw new Error('Advisory lookup should not run for canaries')
      })
      await expect(
        getUpgradeAssessment('17.2.0-canary.4', policy)
      ).resolves.toMatchObject({
        affected: null,
        reference: null,
        upgrade: { status: 'ready', targetVersion: '17.2.0-canary.5' },
      })
      await expect(prepareUpgrade(directory, policy)).resolves.toMatchObject({
        status: 'ready',
        targetVersion: '17.2.0-canary.5',
      })
      expect(
        jest.mocked(global.fetch).mock.calls.map(([url]) => String(url))
      ).toEqual([
        'https://registry.npmjs.org/next/canary',
        'https://registry.npmjs.org/next/canary',
      ])
    }
  )

  it.each(['17.2.0-canary.4', '17.2.0-canary.3'])(
    'adopts available defaults without a version change when the tag is %s',
    async (target) => {
      const directory = await createApp('17.2.0-canary.4')
      mockSecurityMetadata({ target, ranges: [] })
      await expect(
        prepareUpgrade(directory, 'experimental-future')
      ).resolves.toEqual(
        expect.objectContaining({
          status: 'ready',
          targetVersion: '17.2.0-canary.4',
          futureDefaults: [
            expect.objectContaining({ name: 'Cache Components' }),
          ],
        })
      )
    }
  )

  it('keeps the stable Future availability boundary for a same-base canary', async () => {
    const directory = await createApp('16.3.0-canary.1')
    mockSecurityMetadata({ target: '16.3.0-canary.1', ranges: [] })
    await expect(
      prepareUpgrade(directory, 'experimental-future')
    ).resolves.toEqual(expect.objectContaining({ status: 'unaffected' }))
  })

  it('assesses a retained Future version missing from registry metadata', async () => {
    const directory = await createApp('17.2.9')
    mockSecurityMetadata({
      ranges: ['17.2.9'],
      target: '17.2.1',
      published: ['17.2.0', '17.2.1'],
    })
    await expect(
      prepareUpgrade(directory, 'experimental-future')
    ).resolves.toMatchObject({
      status: 'blocked',
      reason: expect.stringContaining(
        '17.2.9 is affected by an active advisory.'
      ),
    })
  })

  it.each(['latest', 'experimental-future'] as const)(
    'fails a %s assessment when the advisory endpoint is unavailable',
    async (policy) => {
      const directory = await createApp('17.2.0')
      mockSecurityMetadata({ npmFailure: true })
      await expect(prepareUpgrade(directory, policy)).resolves.toMatchObject({
        status: 'unknown',
        reason: expect.stringContaining(
          'Could not check for security updates.'
        ),
      })
    }
  )

  it('selects the exact latest stable release', async () => {
    const directory = await createApp('16.2.1')
    mockLatestVersion('17.1.0')

    await expect(prepareUpgrade(directory, 'latest')).resolves.toEqual(
      expect.objectContaining({
        status: 'ready',
        installedVersion: '16.2.1',
        targetVersion: '17.1.0',
        references: ['https://registry.npmjs.org/next/latest'],
      })
    )
    expect(global.fetch).toHaveBeenCalledTimes(3)
    expect(global.fetch).toHaveBeenCalledWith(
      'https://registry.npmjs.org/next/latest',
      expect.any(Object)
    )
  })

  it('allows an explicit patch upgrade without a reminder', async () => {
    const directory = await createApp('17.1.0')
    mockLatestVersion('17.1.1')

    await expect(prepareUpgrade(directory, 'latest')).resolves.toEqual(
      expect.objectContaining({ status: 'ready', targetVersion: '17.1.1' })
    )
    expect(getLatestUpgradeVersion('17.1.0', '17.1.1')).toBeNull()
  })

  it.each([null, {}, { version: 'invalid' }, { version: '17.2.0-canary.1' }])(
    'reports invalid metadata for explicit upgrades but suppresses reminders: %j',
    async (metadata) => {
      const directory = await createApp('17.1.0')
      global.fetch = jest.fn(async (input) =>
        String(input).includes('/security/advisories/bulk')
          ? Response.json({})
          : Response.json(metadata)
      )

      await expect(prepareUpgrade(directory, 'latest')).resolves.toMatchObject({
        status: 'unknown',
        reason: expect.stringContaining(
          'Could not determine the latest stable Next.js version.'
        ),
      })
      expect(
        getLatestUpgradeVersion(
          '17.1.0',
          String(metadata && 'version' in metadata ? metadata.version : '')
        )
      ).toBeNull()
    }
  )

  it('preserves target lookup failures in the shared assessment and command', async () => {
    const directory = await createApp('17.1.0')
    global.fetch = jest.fn(async (input) => {
      if (String(input).includes('/security/advisories/bulk')) {
        return Response.json({})
      }
      throw new Error('Network unavailable')
    })

    await expect(prepareUpgrade(directory, 'latest')).resolves.toMatchObject({
      status: 'unknown',
      reason: expect.stringContaining('Could not fetch upgrade metadata.'),
    })
    await expect(
      getUpgradeAssessment('17.1.0', 'latest')
    ).resolves.toMatchObject({
      upgrade: {
        status: 'unknown',
        reason: expect.stringContaining('Could not fetch upgrade metadata.'),
      },
    })
  })

  it('does nothing when the app already uses latest', async () => {
    const directory = await createApp('17.1.0')
    mockLatestVersion('17.1.0')

    await expect(prepareUpgrade(directory, 'latest')).resolves.toEqual({
      status: 'unaffected',
      reason: 'Next.js 17.1.0 is already the latest stable release.',
    })
  })

  it('does not downgrade an app newer than latest', async () => {
    const directory = await createApp('18.0.0')
    mockLatestVersion('17.1.0')

    await expect(prepareUpgrade(directory, 'latest')).resolves.toEqual({
      status: 'unaffected',
      reason: 'Next.js 18.0.0 is newer than the latest stable release 17.1.0.',
    })
  })

  it('ignores an affected older latest target', async () => {
    const directory = await createApp('17.3.0')
    mockSecurityMetadata({
      ranges: ['17.2.0'],
      target: '17.2.0',
      published: ['17.2.0', '17.3.0'],
    })

    await expect(
      getUpgradeAssessment('17.3.0', 'latest')
    ).resolves.toMatchObject({
      affected: false,
      upgrade: { status: 'unaffected' },
    })
    await expect(prepareUpgrade(directory, 'latest')).resolves.toEqual({
      status: 'unaffected',
      reason: 'Next.js 17.3.0 is newer than the latest stable release 17.2.0.',
    })
  })

  it('still blocks an affected equal latest target', async () => {
    const directory = await createApp('17.3.0')
    mockSecurityMetadata({
      ranges: ['17.3.0'],
      target: '17.3.0',
      published: ['17.3.0'],
    })

    await expect(
      getUpgradeAssessment('17.3.0', 'latest')
    ).resolves.toMatchObject({
      affected: true,
      upgrade: { status: 'blocked' },
    })
    await expect(prepareUpgrade(directory, 'latest')).resolves.toMatchObject({
      status: 'blocked',
      reason: expect.stringContaining(
        'Next.js 17.3.0 is affected by an active advisory.'
      ),
    })
  })

  it('allows a Future target outside npm advisory ranges', async () => {
    const directory = await createApp('16.2.0')
    mockFutureMetadata('<16.3.0')

    await expect(
      prepareUpgrade(directory, 'experimental-future')
    ).resolves.toEqual(
      expect.objectContaining({
        status: 'ready',
        installedVersion: '16.2.0',
        targetVersion: '16.4.0',
      })
    )
  })

  it('blocks a Future target inside npm advisory ranges', async () => {
    const directory = await createApp('16.2.0')
    mockFutureMetadata('<=16.4.0')

    await expect(
      prepareUpgrade(directory, 'experimental-future')
    ).resolves.toMatchObject({
      status: 'blocked',
      reason: expect.stringContaining(
        'Next.js 16.4.0 is affected by an active advisory.'
      ),
    })
  })

  it('uses the adapter to detect an adopted Future Default', async () => {
    const directory = await createApp('16.4.0')
    mockFutureMetadata('<16.3.0')

    await expect(
      prepareUpgrade(directory, 'experimental-future', {
        cacheComponents: true,
      })
    ).resolves.toEqual({
      status: 'unaffected',
      reason:
        'Next.js 16.4.0 is current and no applicable Future Defaults are pending.',
    })
  })

  it('offers migration on the current version and separates UI, API and special files', async () => {
    const directory = await createApp('16.4.0')
    await rm(join(directory, 'app'), { recursive: true })
    const pages = join(directory, 'src/pages')
    await mkdir(join(pages, 'api'), { recursive: true })
    await mkdir(join(pages, 'music'), { recursive: true })
    await Promise.all(
      [
        '_app.tsx',
        'api/time.ts',
        'index.tsx',
        'music/[...notes].tsx',
        'music/index.tsx',
        'types.d.ts',
      ].map((file) => writeFile(join(pages, file), ''))
    )
    mockFutureMetadata('<16.3.0')
    await expect(
      prepareUpgrade(directory, 'experimental-future')
    ).resolves.toMatchObject({
      status: 'ready',
      futureDefaults: [{ name: 'Cache Components' }],
      pagesRouter: {
        pages: [
          { route: '/', file: 'src/pages/index.tsx' },
          {
            route: '/music/[...notes]',
            file: 'src/pages/music/[...notes].tsx',
          },
          { route: '/music', file: 'src/pages/music/index.tsx' },
        ],
        api: [{ route: '/api/time', file: 'src/pages/api/time.ts' }],
        special: [{ route: '/_app', file: 'src/pages/_app.tsx' }],
      },
    })
    await expect(prepareUpgrade(directory, 'latest')).resolves.toMatchObject({
      status: 'unaffected',
    })
  })

  it('resumes an enabled hybrid app using configured extensions and locale settings', async () => {
    const directory = await createApp('16.4.0')
    await mkdir(join(directory, 'pages'))
    await mkdir(join(directory, 'app', 'status'))
    await writeFile(join(directory, 'app', 'favicon.ico'), '')
    await writeFile(join(directory, 'app', 'status', 'route.screen.tsx'), '')
    await writeFile(join(directory, 'pages', 'ignored.tsx'), '')
    await writeFile(join(directory, 'pages', 'index.screen.tsx'), '')
    const i18n: NextConfig['i18n'] = {
      locales: ['fr', 'es'],
      defaultLocale: 'fr',
      localeDetection: false,
      domains: [{ domain: 'example.org', defaultLocale: 'es' }],
    }
    const config = {
      pageExtensions: ['screen.tsx'],
      cacheComponents: true,
      i18n,
    }
    mockFutureMetadata('<16.3.0')
    const result = await prepareUpgrade(
      directory,
      'experimental-future',
      config
    )
    expect(result).toMatchObject({
      status: 'ready',
      futureDefaults: [{ name: 'Cache Components' }],
      pagesRouter: {
        cacheComponents: true,
        appHandlers: ['/favicon.ico', '/status'],
        appPages: [],
        pages: [{ route: '/', file: 'pages/index.screen.tsx' }],
        i18n: {
          defaultLocale: 'fr',
          locales: ['fr', 'es'],
          domainRouting: true,
          localeDetection: false,
        },
      },
    })
    expect(JSON.stringify(result)).not.toContain('example.org')
    await rm(join(directory, 'pages', 'index.screen.tsx'))
    await expect(
      prepareUpgrade(directory, 'experimental-future', config)
    ).resolves.toMatchObject({ status: 'unaffected' })
  })

  it.each(['pages', 'app', 'hybrid'])(
    'keeps Cache Components out of a static export (%s)',
    async (router) => {
      const directory = await createApp('16.2.0')
      if (router === 'pages') {
        await rm(join(directory, 'app'), { recursive: true })
      } else {
        await writeFile(join(directory, 'app/page.jsx'), '')
      }
      if (router !== 'app') {
        await mkdir(join(directory, 'pages'))
        await writeFile(join(directory, 'pages/notes.jsx'), '')
      }
      mockFutureMetadata('<16.3.0')
      const config = { output: 'export' } as const
      await expect(
        prepareUpgrade(directory, 'experimental-future', config)
      ).resolves.toMatchObject({
        status: 'blocked',
        reason: expect.stringContaining('--agent=latest'),
      })
      await expect(
        prepareUpgrade(directory, 'latest', config)
      ).resolves.toMatchObject({
        status: 'ready',
        targetVersion: '16.4.0',
        futureDefaults: [],
      })
    }
  )

  it('does not report an incompatible static export as already adopted', async () => {
    const directory = await createApp('16.4.0')
    mockFutureMetadata('<16.3.0')
    await expect(
      prepareUpgrade(directory, 'experimental-future', {
        output: 'export',
        cacheComponents: true,
      })
    ).resolves.toMatchObject({ status: 'blocked' })
  })

  it('checks built ownership, not the flag, an evidence claim or a deleted file', async () => {
    const directory = await createApp('16.4.0')
    await mkdir(join(directory, 'pages', 'api'), { recursive: true })
    for (const file of ['index.tsx', 'letter.ts', 'score.jsx', 'api/tick.ts']) {
      await writeFile(join(directory, 'pages', file), '')
    }
    mockFutureMetadata('<16.3.0')
    const result = await prepareUpgrade(directory, 'experimental-future')
    if (result.status !== 'ready' || !result.pagesRouter)
      throw new Error('Expected an inventory')
    const distDir = join(directory, 'out')
    await mkdir(join(distDir, 'server'), { recursive: true })
    const manifest = (file: string, value: object) =>
      writeFile(join(distDir, file), JSON.stringify(value))
    await writeFile(join(distDir, 'BUILD_ID'), 'trial')
    await manifest('required-server-files.json', {
      config: { cacheComponents: true },
    })
    await manifest('server/pages-manifest.json', {
      '/letter': 'pages/letter.js',
    })
    await manifest('app-path-routes-manifest.json', { '/(music)/page': '/' })
    const progress = {
      '/': { outcome: 'migrated', evidence: 'checked the landing page' },
      '/score': { outcome: 'migrated', evidence: 'incorrect' },
    }
    expect(checkPagesRouter(result.pagesRouter, progress, distDir)).toEqual({
      cacheComponents: true,
      basePathChanged: false,
      moved: ['/'],
      rewritten: [],
      localized: [],
      missingApp: [],
      unexpectedPages: [],
      retained: ['/letter'],
      missing: ['/score'],
      missingApi: ['/api/tick'],
      conflicts: [],
      endpoints: [],
      unverified: ['/letter'],
    })
    const alias = {
      ...progress,
      '/score': { outcome: 'rewritten', evidence: 'verified score URL' },
    }
    await manifest('routes-manifest.json', {
      rewrites: {
        beforeFiles: [],
        afterFiles: [{ source: '/score', destination: '/?view=score' }],
        fallback: [],
      },
    })
    expect(checkPagesRouter(result.pagesRouter, alias, distDir)).toMatchObject({
      rewritten: ['/score'],
      missing: [],
    })
    await manifest('app-path-routes-manifest.json', {
      '/(music)/page': '/',
      '/score/route': '/score',
      '/letter/page': '/letter',
      '/api/tick/route': '/api/tick',
    })
    expect(
      checkPagesRouter(result.pagesRouter, progress, distDir)
    ).toMatchObject({
      conflicts: ['/letter'],
      endpoints: ['/score'],
      missingApi: [],
      unverified: ['/letter', '/score'],
    })
  })

  it('checks public rewrite paths and rejects aliases that depend on request conditions', async () => {
    const dir = await createApp('16.4.0')
    await mkdir(join(dir, 'pages/event'), { recursive: true })
    for (const file of ['index', 'event/[id]', 'tickets', 'venue', 'lost']) {
      await writeFile(join(dir, `pages/${file}.tsx`), '')
    }
    mockFutureMetadata('<16.3.0')
    const result = await prepareUpgrade(dir, 'experimental-future', {
      basePath: '/music',
    })
    if (result.status !== 'ready' || !result.pagesRouter)
      throw new Error('Expected an inventory')
    const inventory = result.pagesRouter
    expect(inventory.basePath).toBe('/music')
    const progress = Object.fromEntries(
      inventory.pages.map(({ route }) => [
        route,
        { outcome: 'rewritten', evidence: 'checked the event page' },
      ])
    )
    await mkdir(join(dir, 'server'))
    await writeFile(join(dir, 'BUILD_ID'), 'current')
    const manifest = (file: string, value: object) =>
      writeFile(join(dir, file), JSON.stringify(value))
    await manifest('required-server-files.json', {
      config: { cacheComponents: true, basePath: '/music' },
    })
    await manifest('server/pages-manifest.json', {})
    await manifest('app-path-routes-manifest.json', {
      '/(events)/show/page': '/show',
      '/_not-found/page': '/_not-found',
    })
    const condition = [{ type: 'query', key: 'preview' }]
    await manifest('routes-manifest.json', {
      rewrites: {
        beforeFiles: [{ source: '/music', destination: '/music/show' }],
        afterFiles: [
          { source: '/music/event/:id', destination: '/music/show?event=:id' },
          {
            source: '/music/tickets',
            destination: '/music/show',
            has: condition,
          },
          {
            source: '/music/venue',
            destination: '/music/show',
            missing: condition,
          },
        ],
        fallback: [{ source: '/music/lost', destination: '/music/_not-found' }],
      },
    })
    expect(checkPagesRouter(inventory, progress, dir)).toMatchObject({
      basePathChanged: false,
      rewritten: ['/event/[id]', '/'],
      missing: ['/lost', '/tickets', '/venue'],
    })
    await manifest('required-server-files.json', {
      config: { cacheComponents: true },
    })
    expect(checkPagesRouter(inventory, progress, dir).basePathChanged).toBe(
      true
    )
  })

  it('requires an evidenced locale mapping and checks retained locale entries and App siblings', async () => {
    const dir = await createApp('16.5.0')
    await mkdir(join(dir, 'server'))
    await writeFile(join(dir, 'BUILD_ID'), 'current')
    const i18n = {
      locales: ['es', 'fr'],
      defaultLocale: 'es',
      domainRouting: false,
      localeDetection: true,
    }
    const inventory = {
      pages: [
        { file: 'pages/index.tsx', route: '/' },
        { file: 'pages/chords.tsx', route: '/chords' },
      ],
      api: [],
      special: [],
      appPages: ['/library'],
      appHandlers: ['/feed'],
      basePath: '',
      cacheComponents: false,
      i18n,
      distDir: '.next',
    }
    await writeFile(
      join(dir, 'required-server-files.json'),
      JSON.stringify({ config: { i18n, cacheComponents: true } })
    )
    await writeFile(
      join(dir, 'server/pages-manifest.json'),
      JSON.stringify({
        '/es/chords': 'pages/es/chords.html',
        '/fr/chords': 'pages/fr/chords.html',
      })
    )
    await writeFile(
      join(dir, 'app-path-routes-manifest.json'),
      JSON.stringify({ '/[lang]/page': '/[lang]', '/feed/route': '/feed' })
    )
    expect(checkPagesRouter(inventory, {}, dir)).toMatchObject({
      missing: ['/'],
      missingApp: ['/library'],
      retained: ['/chords'],
      unverified: ['/chords'],
    })
    expect(
      checkPagesRouter(
        inventory,
        {
          '/': {
            outcome: 'localized',
            appRoute: '/[lang]',
            evidence: 'checked the default landing page',
          },
          '/chords': {
            outcome: 'retained',
            evidence: 'outside scope',
          },
        },
        dir
      )
    ).toMatchObject({
      localized: ['/'],
      missing: [],
      unverified: [],
      missingApp: ['/library'],
    })
  })

  it('matches localized App Route Handlers for non-HTML endpoint migrations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'next-upgrade-localized-handler-'))
    directories.push(dir)
    await mkdir(join(dir, 'server'), { recursive: true })
    await writeFile(join(dir, 'BUILD_ID'), 'build-1')
    const i18n = {
      defaultLocale: 'en',
      locales: ['en', 'fr'],
      domainRouting: false,
      localeDetection: true,
    }
    const inventory = {
      pages: [
        { file: 'pages/index.tsx', route: '/' },
        { file: 'pages/feeds/[id]/rss.tsx', route: '/feeds/[id]/rss' },
      ],
      api: [],
      special: [],
      appPages: [],
      appHandlers: [],
      basePath: '',
      cacheComponents: false,
      i18n,
      distDir: '.next',
    }
    await writeFile(
      join(dir, 'required-server-files.json'),
      JSON.stringify({ config: { cacheComponents: true } })
    )
    await writeFile(join(dir, 'server/pages-manifest.json'), JSON.stringify({}))
    await writeFile(
      join(dir, 'app-path-routes-manifest.json'),
      JSON.stringify({
        '/[lang]/page': '/[lang]',
        '/[lang]/feeds/[id]/rss/route': '/[lang]/feeds/[id]/rss',
      })
    )
    expect(
      checkPagesRouter(
        inventory,
        {
          '/': {
            outcome: 'localized',
            appRoute: '/[lang]',
            evidence: 'verified home',
          },
          '/feeds/[id]/rss': {
            outcome: 'endpoint',
            appRoute: '/[lang]/feeds/[id]/rss',
            evidence: 'verified localized XML handler',
          },
        },
        dir
      )
    ).toMatchObject({
      localized: ['/'],
      endpoints: ['/feeds/[id]/rss'],
      missing: [],
      unverified: [],
    })
  })

  it('keeps version upgrades but excludes adoption for an API-only Pages directory', async () => {
    const directory = await createApp('16.2.0')
    await rm(join(directory, 'app'), { recursive: true })
    await mkdir(join(directory, 'pages/api'), { recursive: true })
    for (const file of [
      'api/pitch.ts',
      '_app.tsx',
      '_error.tsx',
      '404.tsx',
      '500.js',
    ]) {
      await writeFile(join(directory, 'pages', file), '')
    }
    mockFutureMetadata('<16.3.0')
    await expect(
      prepareUpgrade(directory, 'experimental-future')
    ).resolves.toMatchObject({
      status: 'ready',
      targetVersion: '16.4.0',
      futureDefaults: [],
    })
  })
})
