const { lstatSync, readFileSync, realpathSync } = require('node:fs')
const { createRequire } = require('node:module')
const { dirname, extname, relative, sep } = require('node:path')
const { performance } = require('node:perf_hooks')
const { deserialize } = require('node:v8')
const { scanHasteFiles } = require('./jest-haste-scan')

const fromJest = createRequire(require.resolve('jest/package.json'))
const fromCore = createRequire(fromJest.resolve('@jest/core'))
const fromRuntime = createRequire(fromCore.resolve('jest-runtime'))
const { default: HasteMap } = fromRuntime('jest-haste-map')
const { version } = fromRuntime('jest-haste-map/package.json')

// Jest supports passing a HasteMap class, but the incremental crawl data and
// serialized file metadata are private to the version installed here.
module.exports = class StormHasteMap extends HasteMap {
  constructor(options) {
    super(options)
    this.stormOptions = options
  }

  async build() {
    // Jest skips setupCachePath when it constructs a custom HasteMap.
    this.cacheReady ??= this.setupCachePath(this.stormOptions)
    await this.cacheReady
    return super.build()
  }

  async _buildFileMap() {
    const { rootDir, resetCache, watch, enableSymlinks } = this._options
    if (version === '29.7.0' && !resetCache && !watch && !enableSymlinks) {
      try {
        // Keep the snapshot map separate from the working cache, which Jest
        // can rewrite on each invocation, including concurrent test workers.
        const snapshot = deserialize(
          readFileSync(this.getCacheFilePath() + '.storm-snapshot-v1')
        )
        if (
          snapshot.rootDir === rootDir &&
          !(await this._shouldUseWatchman())
        ) {
          return await this.buildFromSnapshot(snapshot)
        }
      } catch {
        // Old snapshots, unreadable roots, or a changed file during the scan
        // use Jest's regular filesystem crawl.
      }
    }
    return super._buildFileMap()
  }

  async buildFromSnapshot({ hasteMap, ctimes }) {
    const { rootDir, roots, extensions, forceNodeFilesystemAPI } = this._options
    if (roots.some((root) => realpathSync(root) !== root)) {
      throw new Error('Jest root changed to a symlink')
    }

    // Unlike Jest's native crawler, fetch the metadata in the find process
    // itself. This also sees generated and ignored-by-Git files after build.
    const stdout = await scanHasteFiles(roots)
    const fields = stdout.split('\0')
    if (fields.pop() !== '' || fields.length % 2 !== 0) {
      throw new Error('Incomplete Jest file metadata scan')
    }

    // Resolve the key prefix once per crawl root. A root above rootDir still
    // needs relative() because the file can sit inside or outside rootDir.
    const keyPrefixes = roots.flatMap((root) => {
      const prefix = root.endsWith(sep) ? root : root + sep
      if (rootDir.startsWith(prefix) && root !== rootDir) return []
      const key = relative(rootDir, root)
      return [[prefix, key ? key + sep : '']]
    })
    const rootPaths = new Set(roots)
    const ignoredDirs = new Map()
    const isIgnoredDir = (dir) => {
      if (rootPaths.has(dir)) return false
      if (!ignoredDirs.has(dir)) {
        ignoredDirs.set(dir, this._ignore(dir) || isIgnoredDir(dirname(dir)))
      }
      return ignoredDirs.get(dir)
    }
    const allowedExtensions = new Set(extensions)
    const nativeSuffixes = extensions.map(
      (extension) => `.${extension.toLowerCase()}`
    )
    const files = new Map()
    const changedFiles = new Map()
    const removedFiles = new Map(hasteMap.files)
    let changedModule = false

    for (let i = 0; i < fields.length; i += 2) {
      const file = fields[i]
      const lowerFile = forceNodeFilesystemAPI ? file : file.toLowerCase()
      const matchesExtension = forceNodeFilesystemAPI
        ? allowedExtensions.has(extname(file).slice(1))
        : nativeSuffixes.some((suffix) => lowerFile.endsWith(suffix))
      if (
        !matchesExtension ||
        this._ignore(file) ||
        (forceNodeFilesystemAPI && isIgnoredDir(dirname(file)))
      ) {
        continue
      }

      let key
      for (const [prefix, keyPrefix] of keyPrefixes) {
        if (file.startsWith(prefix)) {
          key = keyPrefix + file.slice(prefix.length)
          break
        }
      }
      key ??= relative(rootDir, file)
      if (files.has(key)) continue

      const [seconds, fraction] = fields[i + 1].split('.')
      const ctime = BigInt(seconds + fraction.slice(0, 9).padEnd(9, '0'))
      const previous = hasteMap.files.get(key)
      removedFiles.delete(key)
      if (previous && ctimes.get(key) === ctime) {
        files.set(key, previous)
        continue
      }

      const info = lstatSync(file, { bigint: true })
      if (!info.isFile() || info.ctimeNs !== ctime) {
        throw new Error('Jest source changed during the metadata scan')
      }
      const metadata = [
        '',
        info.mtime.getTime(),
        Number(info.size),
        0,
        '',
        null,
      ]
      files.set(key, metadata)
      changedFiles.set(key, metadata)
      if (previous?.[HasteMap.H.ID]) changedModule = true
    }

    hasteMap.files = files
    performance.mark('storm/jestHasteDelta', {
      detail: {
        reused: files.size - changedFiles.size,
        changed: changedFiles.size,
        removed: removedFiles.size,
      },
    })
    return {
      hasteMap,
      // Rebuild the cached lookup tables when an existing file can have a
      // different module ID. Jest still parses only changed file contents.
      changedFiles: changedModule ? undefined : changedFiles,
      removedFiles,
    }
  }
}
