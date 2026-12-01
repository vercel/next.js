import path from 'path'

/** Serialized file-list fields shared by an NFT and each additional root. */
export interface NftFileList {
  /**
   * File paths relative to the directory containing the `.nft.json` file, or
   * the current root when inside `NftAdditionalRoot`.
   *
   * When using webpack, these paths may exist outside the tracing root. The
   * [`@vercel/next` package][@vercel/next] ignores these paths.
   *
   * When using Turbopack, these paths are guaranteed to exist within the
   * `turbopack.root` specified or inferred from `next.config.js`.
   *
   * [@vercel/next]: https://github.com/vercel/vercel/blob/%40vercel/next%404.20.5/packages/next/src/server-build.ts#L1022-L1026
   */
  files: string[]
  /**
   * Turbopack extension: A parallel array to `files` with the same indices and
   * length containing file content hashes. For symlinks, this stores the hash
   * of the target path. `null` for files that are written after the NFT file
   * (e.g. per-route prerender manifests), which the consumer has to hash
   * itself.
   */
  fileHashes?: (string | null)[]
  /**
   * Turbopack extension: Explicit symlink mapping information.
   *
   * When present, files not listed in `symlinks` are not symlinks. An empty
   * array means there are no symlinks. When omitted, the NFT consumer must call
   * `readlink` on every file to identify symlinks and their targets. Entries
   * are sorted by file index.
   *
   * This field is always included when `NftJson` includes `additionalRoots`,
   * and on every `NftAdditionalRoot`.
   */
  symlinks?: NftSymlink[]
}

/** Serialized contents of a `.nft.json` trace file. */
export interface NftJson extends NftFileList {
  version: 1
  /**
   * Turbopack extension: A hash of the entrypoint that refers to these traced
   * files. This hash depends only on the entrypoint's contents, not on its
   * traced dependencies.
   */
  entryHash?: string
  /**
   * Turbopack extension: Paths stored with different base paths, typically
   * outside the tracing root.
   */
  additionalRoots?: NftAdditionalRoot[]
}

/** Turbopack extension: Paths stored with a different base path. */
export interface NftAdditionalRoot extends NftFileList {
  /**
   * Stable unique identifier. This can be used to generate the output path
   * where these files are copied, such as `next_additional_roots/${name}`.
   *
   * This uses a character set that is valid on most filesystems, and identifiers
   * are guaranteed not to overlap on case-insensitive filesystems.
   */
  name: string
  /**
   * Source root that the paths in `files` are relative to, represented relative
   * to the directory containing the `.nft.json` file.
   */
  path: string
  /** Always specified on `NftAdditionalRoot`. */
  symlinks: NftSymlink[]
}

/**
 * Turbopack extension: Information about a symlink, including which additional
 * root it maps to. Symlinks that do not cross root boundaries (the common case)
 * omit the index into `additionalRoots`.
 *
 * Transforming raw symlink targets into root-relative paths can be complicated;
 * including this information ensures that the NFT consumer gets the same result
 * expected by Turbopack's tracing system.
 *
 * Because the link target type is unspecified, on Windows the consumer must call
 * `stat` to determine whether a link target is a directory or file.
 */
export type NftSymlink =
  | [
      /** Index in `files` that refers to a symlink. */
      number,
      /**
       * Link target path. In `NftJson`, this is relative to the directory
       * containing the `.nft.json` file. In `NftAdditionalRoot`, this is
       * relative to the current root.
       */
      string,
    ]
  | [
      /** Index in `files` that refers to a symlink. */
      number,
      /** Link target path relative to the specified root. */
      string,
      /**
       * Index into `additionalRoots`, or `-1` when the target path is relative
       * to the `.nft.json` file's directory.
       *
       * This element is omitted when the target is relative to the same root as
       * the symlink itself.
       */
      number,
    ]

export interface MappedNftFileEntry {
  source: string
  destination: string
  hash?: string
  /**
   * Whether the NFT has hashes but explicitly left this file unhashed, because
   * it didn't exist yet when the NFT was written.
   */
  needsHash: boolean
  /**
   * If the `NftJson` has a top-level `symlink` field, it can be assumed that an
   * `undefined` value here means that the file is not a symlink.
   */
  symlinkTarget?: string
  /** Whether the symlink target is stored relative to a different NFT root. */
  symlinkCrossesRoot: boolean
}

function invalid(message: string): never {
  throw new Error(`Invalid NFT metadata: ${message}`)
}

function isRelativePathInside(relative: string): boolean {
  return (
    relative === '' ||
    (!path.isAbsolute(relative) &&
      relative !== '..' &&
      !relative.startsWith(`..${path.sep}`))
  )
}

function relativePathIfInside(
  root: string,
  candidate: string
): string | undefined {
  const relative = path.relative(root, candidate)
  return isRelativePathInside(relative) ? relative : undefined
}

function resolveBasePath(
  traceFileDirectory: string,
  relativePath: string,
  resolvedDirectoriesCache: Map<string, string>
): string {
  const { dir, base } = path.parse(relativePath)
  // Root-only paths and dot segments do not name a file that can be appended
  // to its resolved parent. In particular, UNC share roots must stay intact.
  if (base === '' || base === '.' || base === '..') {
    return path.resolve(traceFileDirectory, relativePath)
  }

  let directory = resolvedDirectoriesCache.get(dir)
  if (directory === undefined) {
    directory = path.resolve(traceFileDirectory, dir)
    if (!directory.endsWith(path.sep)) directory += path.sep
    resolvedDirectoriesCache.set(dir, directory)
  }
  return directory + base
}

function mapBasePath(
  traceFileDirectory: string,
  baseRoot: string,
  relativePath: string,
  resolvedDirectoriesCache: Map<string, string>
): { source: string; destination: string } {
  const source = resolveBasePath(
    traceFileDirectory,
    relativePath,
    resolvedDirectoriesCache
  )
  // Both paths are resolved. Avoid resolving them again in path.relative for
  // the common case, checking the separator so sibling prefixes do not match.
  const destination =
    source.startsWith(baseRoot) && source[baseRoot.length] === path.sep
      ? source.slice(baseRoot.length + 1)
      : path.relative(baseRoot, source)
  return { source, destination }
}

function mapBasePathInsideRoot(
  traceFileDirectory: string,
  baseRoot: string,
  relativePath: string,
  resolvedDirectoriesCache: Map<string, string>
): { source: string; destination: string } {
  const mapped = mapBasePath(
    traceFileDirectory,
    baseRoot,
    relativePath,
    resolvedDirectoriesCache
  )
  if (!isRelativePathInside(mapped.destination)) {
    invalid(`path ${JSON.stringify(relativePath)} escapes the base root`)
  }
  return mapped
}

function mapAdditionalRootPath(
  traceFileDirectory: string,
  root: NftAdditionalRoot,
  relativePath: string
): { source: string; destination: string } {
  const rootPath = path.resolve(traceFileDirectory, root.path)
  const source = path.resolve(rootPath, relativePath)
  if (relativePathIfInside(rootPath, source) === undefined) {
    invalid(
      `path ${JSON.stringify(relativePath)} escapes additional root ${root.name}`
    )
  }
  return {
    source,
    destination: path.join('next_additional_roots', root.name, relativePath),
  }
}

export function mapNftFileEntries(
  nft: NftJson,
  traceFilePath: string,
  baseRoot: string,
  options?: {
    skipBaseRootEscapes?: boolean
    onBaseRootEscape?: (source: string) => void
  }
): MappedNftFileEntry[] {
  const traceFileDirectory = path.dirname(traceFilePath)
  baseRoot = path.resolve(baseRoot)
  // Traces commonly contain many files in each directory. Reuse normalization
  // within this invocation only: relative parents depend on the trace location.
  const resolvedDirectoriesCache = new Map<string, string>()
  const roots = nft.additionalRoots ?? []
  const result: MappedNftFileEntry[] = []

  const mapList = (list: NftFileList, currentRootIndex: number) => {
    // The list of symlinks is always in sorted order (by file index)
    const { files, fileHashes } = list
    const symlinks = list.symlinks ?? []
    let symlinkCursor = 0
    let nextSymlink = symlinks[symlinkCursor]

    for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
      const file = files[fileIndex]

      let symlink: NftSymlink | undefined
      if (nextSymlink?.[0] === fileIndex) {
        symlink = nextSymlink
        nextSymlink = symlinks[++symlinkCursor]
      }

      // a currentRootIndex of -1 denotes a path relative to the *.nft.json file
      // (i.e. not an additional root)
      const mapped =
        currentRootIndex === -1
          ? mapBasePath(
              traceFileDirectory,
              baseRoot,
              file,
              resolvedDirectoriesCache
            )
          : mapAdditionalRootPath(
              traceFileDirectory,
              roots[currentRootIndex],
              file
            )
      if (
        currentRootIndex === -1 &&
        options?.skipBaseRootEscapes &&
        !isRelativePathInside(mapped.destination)
      ) {
        options.onBaseRootEscape?.(mapped.source)
        continue
      }

      let symlinkTarget: string | undefined
      let symlinkCrossesRoot = false
      if (symlink !== undefined) {
        const [, target, rootIndex] = symlink
        symlinkCrossesRoot = rootIndex !== undefined
        const targetRootIndex = rootIndex ?? currentRootIndex
        symlinkTarget =
          targetRootIndex === -1
            ? (options?.skipBaseRootEscapes
                ? mapBasePathInsideRoot(
                    traceFileDirectory,
                    baseRoot,
                    target,
                    resolvedDirectoriesCache
                  )
                : mapBasePath(
                    traceFileDirectory,
                    baseRoot,
                    target,
                    resolvedDirectoriesCache
                  )
              ).destination
            : mapAdditionalRootPath(
                traceFileDirectory,
                roots[targetRootIndex],
                target
              ).destination
      }

      result.push({
        source: mapped.source,
        destination: mapped.destination,
        hash: fileHashes?.[fileIndex] ?? undefined,
        needsHash: fileHashes !== undefined && fileHashes[fileIndex] == null,
        symlinkTarget,
        symlinkCrossesRoot,
      })
    }
  }

  mapList(nft, -1)
  for (let rootIndex = 0; rootIndex < roots.length; rootIndex++) {
    mapList(roots[rootIndex], rootIndex)
  }
  return result
}

export function resolveNftOutputPath(
  outputRoot: string,
  destination: string
): string {
  const outputPath = path.resolve(outputRoot, destination)
  if (relativePathIfInside(outputRoot, outputPath) === undefined) {
    invalid(
      `output path ${JSON.stringify(destination)} escapes the deployment root`
    )
  }
  return outputPath
}
