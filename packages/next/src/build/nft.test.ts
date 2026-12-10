import path from 'path'
import { mapNftFileEntries, type NftJson } from './nft'

describe('mapNftFileEntries', () => {
  const filesystemRoot = path.parse(process.cwd()).root
  const nativeRepoRoot = path.join(filesystemRoot, 'repo')
  const nativeTraceFilePath = path.join(
    nativeRepoRoot,
    '.next',
    'server',
    'page.js.nft.json'
  )

  it.each([
    ['absolute root', nativeRepoRoot],
    ['trailing separator', nativeRepoRoot + path.sep],
    [
      'unnormalized root',
      nativeRepoRoot + path.sep + 'nested' + path.sep + '..',
    ],
    ['relative root', path.relative(process.cwd(), nativeRepoRoot)],
    ['empty root', ''],
    ['filesystem root', filesystemRoot],
  ])('preserves relative path semantics for %s', (_name, baseRoot) => {
    const files = [
      'asset.txt',
      'nested/asset.txt',
      'nested/../asset.txt',
      '../../asset.txt',
      '../..',
      '../../../repository/asset.txt',
      '../../../outside/asset.txt',
    ]
    const nft: NftJson = {
      version: 1,
      files,
      fileHashes: files.map((_, index) => `hash-${index}`),
    }

    expect(mapNftFileEntries(nft, nativeTraceFilePath, baseRoot)).toEqual(
      files.map((file, index) => {
        const source = path.resolve(path.dirname(nativeTraceFilePath), file)
        return {
          source,
          destination: path.relative(baseRoot, source),
          hash: `hash-${index}`,
          needsHash: false,
          symlinkTarget: undefined,
          symlinkCrossesRoot: false,
        }
      })
    )
  })

  describe.each(['posix', 'win32'] as const)(
    '%s path resolution',
    (platform) => {
      const filesystem = path[platform]
      const repoRoot = platform === 'posix' ? '/repo' : 'C:\\repo'
      const traceFilePath = filesystem.join(
        repoRoot,
        '.next',
        'server',
        'page.js.nft.json'
      )
      let mapEntries: typeof mapNftFileEntries

      beforeAll(() => {
        jest.isolateModules(() => {
          jest.doMock('path', () => filesystem)
          try {
            mapEntries =
              jest.requireActual<typeof import('./nft')>(
                './nft'
              ).mapNftFileEntries
          } finally {
            jest.dontMock('path')
          }
        })
      })

      const cases = [
        {
          name: 'files sharing parents',
          files: ['shared/a.js', 'shared/b.js', 'other/c.js', 'shared/d.js'],
        },
        {
          name: 'dot segments and trailing separators',
          files: [
            '',
            '.',
            '..',
            '../..',
            './asset.js',
            'nested/../asset.js',
            'nested/.',
            'nested/..',
            'nested/',
            'nested//asset.js///',
            '../../../repo-sibling/asset.js',
          ],
        },
        {
          name: 'absolute files and roots',
          files: [
            filesystem.parse(repoRoot).root,
            repoRoot,
            filesystem.join(repoRoot, 'shared', 'asset.js'),
            '/',
            '//',
            '///',
          ],
        },
        ...(platform === 'win32'
          ? [
              {
                name: 'drive-relative and mixed-separator paths',
                files: [
                  'C:',
                  'C:\\',
                  'C:asset.js',
                  'C:../asset.js',
                  'D:',
                  'D:asset.js',
                  'D:\\asset.js',
                  '\\shared\\asset.js',
                  'shared\\nested/asset.js',
                ],
              },
              {
                name: 'UNC roots and namespaced paths',
                files: [
                  '\\\\server\\share',
                  '\\\\server\\share\\',
                  '\\\\server\\share\\\\\\',
                  '//server/share////',
                  '\\\\server\\share\\shared\\asset.js',
                  '\\\\?\\C:\\',
                  '\\\\?\\C:\\shared\\asset.js',
                  '\\\\?\\UNC\\server\\share\\',
                  '\\\\?\\UNC\\server\\share\\shared\\asset.js',
                ],
              },
            ]
          : []),
      ]

      it.each(cases)('preserves Node path semantics for $name', ({ files }) => {
        const nft: NftJson = {
          version: 1,
          files,
          fileHashes: files.map((_, index) => `hash-${index}`),
        }
        expect(mapEntries(nft, traceFilePath, repoRoot)).toEqual(
          files.map((file, index) => {
            const source = filesystem.resolve(
              filesystem.dirname(traceFilePath),
              file
            )
            return {
              source,
              destination: filesystem.relative(repoRoot, source),
              hash: `hash-${index}`,
              needsHash: false,
              symlinkTarget: undefined,
              symlinkCrossesRoot: false,
            }
          })
        )
      })

      it('does not retain resolved parents between traces', () => {
        const files = ['shared/a.js', 'shared/b.js']
        const nft: NftJson = { version: 1, files }
        const otherRoot = platform === 'posix' ? '/other' : 'D:\\other'
        const traces = [
          traceFilePath,
          filesystem.join(otherRoot, 'page.js.nft.json'),
        ]
        for (const trace of traces) {
          expect(mapEntries(nft, trace, repoRoot)).toEqual(
            files.map((file) => {
              const source = filesystem.resolve(filesystem.dirname(trace), file)
              return {
                source,
                destination: filesystem.relative(repoRoot, source),
                hash: undefined,
                needsHash: false,
                symlinkTarget: undefined,
                symlinkCrossesRoot: false,
              }
            })
          )
        }
      })

      it('maps base-root targets from both base and additional-root symlinks', () => {
        const traceDirectory = filesystem.dirname(traceFilePath)
        const externalRoot = '../external'
        const nft: NftJson = {
          version: 1,
          files: ['shared/link'],
          fileHashes: ['base-hash'],
          symlinks: [[0, 'shared/target']],
          additionalRoots: [
            {
              name: 'external',
              path: externalRoot,
              files: ['base-link', 'shared-link'],
              fileHashes: ['external-hash', 'same-root-hash'],
              symlinks: [
                [0, 'shared/target', -1],
                [1, 'shared/target'],
              ],
            },
          ],
        }
        const target = filesystem.relative(
          repoRoot,
          filesystem.resolve(traceDirectory, 'shared/target')
        )
        expect(mapEntries(nft, traceFilePath, repoRoot)).toEqual([
          {
            source: filesystem.resolve(traceDirectory, 'shared/link'),
            destination: filesystem.relative(
              repoRoot,
              filesystem.resolve(traceDirectory, 'shared/link')
            ),
            hash: 'base-hash',
            needsHash: false,
            symlinkTarget: target,
            symlinkCrossesRoot: false,
          },
          {
            source: filesystem.resolve(
              traceDirectory,
              externalRoot,
              'base-link'
            ),
            destination: filesystem.join(
              'next_additional_roots',
              'external',
              'base-link'
            ),
            hash: 'external-hash',
            needsHash: false,
            symlinkTarget: target,
            symlinkCrossesRoot: true,
          },
          {
            source: filesystem.resolve(
              traceDirectory,
              externalRoot,
              'shared-link'
            ),
            destination: filesystem.join(
              'next_additional_roots',
              'external',
              'shared-link'
            ),
            hash: 'same-root-hash',
            needsHash: false,
            symlinkTarget: filesystem.join(
              'next_additional_roots',
              'external',
              'shared/target'
            ),
            symlinkCrossesRoot: false,
          },
        ])
      })

      it('preserves root equality and skips sibling-prefix escapes', () => {
        const onBaseRootEscape = jest.fn()
        const entries = mapEntries(
          {
            version: 1,
            files: ['shared/a.js', '../..', '../../../repo-sibling/a.js'],
          },
          traceFilePath,
          repoRoot,
          { skipBaseRootEscapes: true, onBaseRootEscape }
        )
        expect(entries.map((entry) => entry.destination)).toEqual([
          filesystem.join('.next', 'server', 'shared', 'a.js'),
          '',
        ])
        expect(onBaseRootEscape).toHaveBeenCalledTimes(1)
        expect(onBaseRootEscape).toHaveBeenCalledWith(
          filesystem.resolve(
            filesystem.dirname(traceFilePath),
            '../../../repo-sibling/a.js'
          )
        )
      })

      it('continues rejecting escaping base-root targets and additional-root files', () => {
        expect(() =>
          mapEntries(
            {
              version: 1,
              files: ['shared/link'],
              symlinks: [[0, '../../../repo-sibling/target']],
            },
            traceFilePath,
            repoRoot,
            { skipBaseRootEscapes: true }
          )
        ).toThrow('escapes the base root')
        expect(() =>
          mapEntries(
            {
              version: 1,
              files: [],
              additionalRoots: [
                {
                  name: 'external',
                  path: '../external',
                  files: ['../escape'],
                  symlinks: [],
                },
              ],
            },
            traceFilePath,
            repoRoot
          )
        ).toThrow('escapes additional root external')
      })
    }
  )

  it('marks explicit null hashes as needing a hash, but not absent hashes', () => {
    const withNull: NftJson = {
      version: 1,
      files: ['hashed.txt', 'unhashed.txt'],
      fileHashes: ['hash-0', null],
    }
    expect(
      mapNftFileEntries(withNull, nativeTraceFilePath, nativeRepoRoot).map(
        (entry) => [entry.hash, entry.needsHash]
      )
    ).toEqual([
      ['hash-0', false],
      [undefined, true],
    ])

    // Webpack NFTs have no hashes at all, nothing is explicitly unhashed.
    const withoutHashes: NftJson = { version: 1, files: ['asset.txt'] }
    expect(
      mapNftFileEntries(withoutHashes, nativeTraceFilePath, nativeRepoRoot).map(
        (entry) => [entry.hash, entry.needsHash]
      )
    ).toEqual([[undefined, false]])
  })

  it('does not treat sibling prefixes as paths inside the base root', () => {
    const onBaseRootEscape = jest.fn()
    const nft: NftJson = {
      version: 1,
      files: ['asset.txt', '../../../repository/asset.txt', '../..'],
    }

    const entries = mapNftFileEntries(
      nft,
      nativeTraceFilePath,
      nativeRepoRoot,
      {
        skipBaseRootEscapes: true,
        onBaseRootEscape,
      }
    )

    expect(entries.map((entry) => entry.destination)).toEqual([
      path.join('.next', 'server', 'asset.txt'),
      '',
    ])
    expect(onBaseRootEscape).toHaveBeenCalledTimes(1)
    expect(onBaseRootEscape).toHaveBeenCalledWith(
      path.join(filesystemRoot, 'repository', 'asset.txt')
    )
  })

  it('maps base-root symlink targets and rejects escaping targets when requested', () => {
    const nft: NftJson = {
      version: 1,
      files: ['nested-link', 'root-link', 'outside-link'],
      symlinks: [
        [0, '../../target'],
        [1, '../..'],
        [2, '../../../repository/target'],
      ],
    }

    expect(
      mapNftFileEntries(nft, nativeTraceFilePath, nativeRepoRoot).map(
        (entry) => entry.symlinkTarget
      )
    ).toEqual(['target', '', path.join('..', 'repository', 'target')])
    expect(() =>
      mapNftFileEntries(nft, nativeTraceFilePath, nativeRepoRoot, {
        skipBaseRootEscapes: true,
      })
    ).toThrow('escapes the base root')
  })

  it('marks only symlinks whose tuple specifies another root', () => {
    const nft: NftJson = {
      version: 1,
      files: ['same-root-link', 'root-zero-link', 'base-root-link'],
      symlinks: [
        [0, 'same-root-target'],
        [1, 'root-zero-target', 0],
        [2, 'base-root-target', -1],
      ],
      additionalRoots: [
        {
          name: 'root-zero',
          path: '../../../external',
          files: [],
          symlinks: [],
        },
      ],
    }

    const [sameRoot, rootZero, baseRoot] = mapNftFileEntries(
      nft,
      nativeTraceFilePath,
      nativeRepoRoot
    )

    expect(sameRoot).toEqual(
      expect.objectContaining({
        symlinkTarget: path.join('.next', 'server', 'same-root-target'),
      })
    )
    expect(sameRoot.symlinkCrossesRoot).toBe(false)

    expect(rootZero).toEqual(
      expect.objectContaining({
        symlinkTarget: path.join(
          'next_additional_roots',
          'root-zero',
          'root-zero-target'
        ),
        symlinkCrossesRoot: true,
      })
    )
    expect(baseRoot).toEqual(
      expect.objectContaining({
        symlinkTarget: path.join('.next', 'server', 'base-root-target'),
        symlinkCrossesRoot: true,
      })
    )
  })
})
