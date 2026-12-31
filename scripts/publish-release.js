#!/usr/bin/env node
// @ts-check

const path = require('path')
const execa = require('execa')
const semver = require('semver')
const { Sema } = require('async-sema')
const fs = require('fs/promises')
const {
  INDEPENDENTLY_VERSIONED_PACKAGES,
  readReleaseVersion,
} = require('./release-version')

const cwd = process.cwd()
const dryRun = process.argv.includes('--dry-run')
const maxPublishAttempts = 4
const publishRetryDelaySeconds = 15
// npm's metadata can lag a few minutes behind a publish, so pnpm may not see
// a package published by an earlier attempt yet. Wait longer before retrying
// the workspace publish to give it time to catch up.
const workspacePublishRetryDelaySeconds = 60
// Lets tests (test/unit/publish-release.test.ts) skip the retry delays.
const retryDelayOverrideMs =
  process.env.__NEXT_PUBLISH_RETRY_DELAY_MS !== undefined
    ? Number(process.env.__NEXT_PUBLISH_RETRY_DELAY_MS)
    : undefined

// npm rejects publishing a version that already exists with one of these
// messages. The 409 "staged" variant is returned for a version that was
// accepted but is not (yet) visible in the registry metadata.
const alreadyPublishedErrors = [
  'cannot publish over the previously published versions',
  'cannot publish over previously staged version',
]

/**
 * pnpm prints publish errors in a box and wraps them, splitting the messages
 * above across lines, e.g.:
 *
 *   × Failed to publish package @next/swc-darwin-x64@16.5.0-rc.3 (status 403
 *   │ Forbidden): {"success":false,"error":"You cannot publish over the
 *   │ previously published versions: 16.5.0-rc.3."}
 *
 * Remove ANSI escapes and the box characters, collapse whitespace and
 * lowercase the output so the messages can be matched wherever it wraps.
 *
 * @param {string} output
 */
const normalizePublishOutput = (output) =>
  output
    // eslint-disable-next-line no-control-regex -- strips ANSI color escapes
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/[│×]/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase()

/**
 * @param {string} output
 */
const isAlreadyPublishedOutput = (output) => {
  const normalizedOutput = normalizePublishOutput(output)
  return alreadyPublishedErrors.some((message) =>
    normalizedOutput.includes(message)
  )
}

/**
 * Returns the packages that a failed `pnpm publish` reported as already
 * published or staged at `version`. pnpm reports each failure as
 * "Failed to publish package <name>@<version> (status ...): <npm error>".
 *
 * @param {string} output
 * @param {string} version
 * @returns {string[]}
 */
const findAlreadyPublishedPackages = (output, version) => {
  const packageNames = []
  const failures = normalizePublishOutput(output)
    .split('failed to publish package ')
    .slice(1)
  for (const failure of failures) {
    const match = /^(\S+)@(\S+) \(status /.exec(failure)
    if (
      match !== null &&
      match[2] === version.toLowerCase() &&
      alreadyPublishedErrors.some((message) => failure.includes(message))
    ) {
      packageNames.push(match[1])
    }
  }
  return packageNames
}

const publishSummaryPath = path.join(cwd, 'pnpm-publish-summary.json')

/**
 * `pnpm publish --report-summary` overwrites `pnpm-publish-summary.json` on
 * every successful invocation, and doesn't write it at all when an invocation
 * fails, even if some packages were published before the failure. Collect
 * the packages from the summary and from pnpm's "Published package" output,
 * and write a summary listing everything this run published.
 *
 * @param {Map<string, { name: string, version: string }>} publishedPackages
 * @param {string} output
 */
const mergePublishSummary = async (publishedPackages, output) => {
  const publishedPattern = /published package (\S+)@(\S+)/g
  for (const [, name, version] of normalizePublishOutput(output).matchAll(
    publishedPattern
  )) {
    publishedPackages.set(`${name}@${version}`, { name, version })
  }
  try {
    const summary = JSON.parse(await fs.readFile(publishSummaryPath, 'utf-8'))
    for (const pkg of summary.publishedPackages ?? []) {
      publishedPackages.set(`${pkg.name}@${pkg.version}`, pkg)
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn('Failed to read pnpm publish summary', error)
    }
  }
  await fs.writeFile(
    publishSummaryPath,
    JSON.stringify(
      { publishedPackages: [...publishedPackages.values()] },
      null,
      2
    )
  )
}

;(async function () {
  if (dryRun) {
    console.log('Dry run: not publishing to npm')
  }
  const publishSema = new Sema(2)

  const version = readReleaseVersion()
  const parsedVersion = semver.parse(version)
  if (parsedVersion === null) {
    throw new Error(`Invalid version: ${version}`)
  }
  const prereleaseChannel = parsedVersion.prerelease[0]
  const isPrerelease = prereleaseChannel != null
  console.log(`Publishing ${version}`)

  let npmDistTag = isPrerelease ? String(prereleaseChannel) : 'latest'

  try {
    if (!isPrerelease) {
      const res = await fetch(
        `https://registry.npmjs.org/-/package/next/dist-tags`
      )
      const tags = await res.json()

      if (semver.lt(version, tags.latest)) {
        // If the current version is less than the latest, it means this
        // is a backport release. Since NPM sets the 'latest' tag by default
        // during publishing, when users install `next@latest`, they might
        // get the backported version instead of the actual "latest" version.
        // Therefore, we explicitly set the tag as 'backport' for backports.
        // But force @latest tag if we accidentally tagged a prerelase as latest
        if (!semver.prerelease(tags.latest)) {
          npmDistTag = 'backport'
        }
      }
    }
  } catch (error) {
    console.log('Failed to fetch Next.js dist tags from the NPM registry.')
    throw error
  }

  console.log(`Publishing as "${npmDistTag}" dist tag...`)

  /**
   * Runs `pnpm <args>`, streaming its output and capturing it for inspection.
   *
   * @param {string[]} args
   * @returns {Promise<{ error: unknown, output: string }>} `error` is
   *   `undefined` when the command succeeded.
   */
  const runPnpm = async (args) => {
    let output = ''
    try {
      await publishSema.acquire()
      const child = execa('pnpm', args, { stdio: 'pipe' })
      const handleData = (type) => (chunk) => {
        process[type].write(chunk)
        output += chunk.toString()
      }
      child.stdout?.on('data', handleData('stdout'))
      child.stderr?.on('data', handleData('stderr'))
      await child
      return { error: undefined, output }
    } catch (error) {
      return { error, output }
    } finally {
      publishSema.release()
    }
  }

  /** @param {number} seconds */
  const sleep = (seconds) =>
    new Promise((resolve) =>
      setTimeout(resolve, retryDelayOverrideMs ?? seconds * 1000)
    )

  /**
   * Publishes a single package, retrying failures. "Version already exists"
   * errors are treated as success, so a re-run skips packages that an earlier
   * run already published or staged.
   *
   * @param {string} label
   * @param {string[]} args
   */
  const publish = async (label, args) => {
    for (let attempt = 1; ; attempt++) {
      const { error, output } = await runPnpm(args)
      if (error === undefined) {
        return
      }
      console.error(
        `Failed to publish ${label} (attempt ${attempt} of ${maxPublishAttempts})`,
        error
      )
      if (isAlreadyPublishedOutput(output)) {
        console.error('Ignoring already published error', label)
        return
      }
      if (attempt >= maxPublishAttempts) {
        throw error
      }
      console.log(`retrying ${label} in ${publishRetryDelaySeconds}s`)
      await sleep(publishRetryDelaySeconds)
    }
  }

  /**
   * Publishes all public packages under `./packages` with
   * `pnpm publish --recursive`, which keeps the topological publish order.
   *
   * pnpm skips packages whose version it finds on the registry, but npm's
   * metadata can lag behind a publish, and a staged version may not show up
   * at all. pnpm then publishes the package again, npm rejects it as already
   * published/staged, and `--recursive` stops at that package. In that case
   * the package is excluded and the publish re-run right away, without
   * counting as a failed attempt. Any other failure is retried after a delay,
   * up to `maxPublishAttempts` times.
   */
  const publishWorkspace = async () => {
    /** @type {Set<string>} */
    const excludedPackages = new Set(INDEPENDENTLY_VERSIONED_PACKAGES)
    /** @type {Map<string, { name: string, version: string }>} */
    const publishedPackages = new Map()
    // Start from a clean summary so only packages published by this run are
    // reported.
    await fs.rm(publishSummaryPath, { force: true })

    for (let attempt = 1; ;) {
      const { error, output } = await runPnpm([
        '--filter',
        './packages/**',
        ...[...excludedPackages].flatMap((name) => ['--filter', `!${name}`]),
        'publish',
        '--recursive',
        '--access',
        'public',
        '--no-git-checks',
        '--ignore-scripts',
        '--report-summary',
        '--tag',
        npmDistTag,
        ...(dryRun ? ['--dry-run'] : []),
      ])
      await mergePublishSummary(publishedPackages, output)
      if (error === undefined) {
        return
      }

      // Only exclude packages that weren't excluded yet, so this can't loop
      // forever.
      const alreadyPublishedPackages = findAlreadyPublishedPackages(
        output,
        version
      ).filter((name) => !excludedPackages.has(name))
      if (alreadyPublishedPackages.length > 0) {
        for (const name of alreadyPublishedPackages) {
          console.log(
            `Skipping ${name}@${version}: already published or staged`
          )
          excludedPackages.add(name)
        }
        continue
      }

      console.error(
        `Failed to publish workspace (attempt ${attempt} of ${maxPublishAttempts})`,
        error
      )
      if (attempt >= maxPublishAttempts) {
        throw error
      }
      attempt++
      console.log(`retrying workspace in ${workspacePublishRetryDelaySeconds}s`)
      await sleep(workspacePublishRetryDelaySeconds)
    }
  }

  // Copy binaries to package folders, update version, and publish
  const nativePackagesDir = path.join(cwd, 'crates/next-napi-bindings/npm')
  const platforms = (await fs.readdir(nativePackagesDir)).filter(
    (name) => !name.startsWith('.')
  )
  /**
   * @type {{
   *   binaryName: string
   *   goArch: Record<string, string>
   *   targets: Array<{ os: string; arch: string }>
   * } | null}
   */
  const switchyardTargets =
    platforms.length > 0
      ? JSON.parse(
          await fs.readFile(
            path.join(cwd, 'packages/next/src/server/switchyard/targets.json'),
            { encoding: 'utf-8' }
          )
        )
      : null

  const nativeResults = await Promise.allSettled(
    platforms.map(async (platform) => {
      const binaryName = `next-swc.${platform}.node`
      try {
        await fs.cp(
          path.join(cwd, 'packages/next-swc/native', binaryName),
          path.join(nativePackagesDir, platform, binaryName)
        )
      } catch (error) {
        if (dryRun) {
          console.warn(
            `Binary ${binaryName} not found, but ignoring due to dry run`
          )
          return
        }
        throw error
      }

      if (switchyardTargets) {
        const [os, arch] = platform.split('-')
        const goarch = switchyardTargets.goArch[arch]
        const hasSwitchyard =
          goarch &&
          switchyardTargets.targets.some(
            (target) => target.os === os && target.arch === goarch
          )
        if (hasSwitchyard) {
          const switchyardBinaryName = switchyardTargets.binaryName
            .replace('{os}', os)
            .replace('{arch}', goarch)
          const destPath = path.join(
            nativePackagesDir,
            platform,
            switchyardBinaryName
          )
          try {
            await fs.cp(
              path.join(cwd, 'packages/next-swc/native', switchyardBinaryName),
              destPath
            )
            // GitHub Actions artifact zip extraction strips Unix executable bits.
            await fs.chmod(destPath, 0o755)
          } catch (error) {
            if (dryRun) {
              console.warn(
                `Binary ${switchyardBinaryName} not found, but ignoring due to dry run`
              )
            } else {
              throw error
            }
          }
        }
      }

      const pkgDir = path.join(nativePackagesDir, platform)
      const pkg = JSON.parse(
        await fs.readFile(path.join(pkgDir, 'package.json'), {
          encoding: 'utf-8',
        })
      )
      pkg.version = version
      await fs.writeFile(
        path.join(pkgDir, 'package.json'),
        JSON.stringify(pkg, null, 2)
      )
      await publish(platform, [
        'publish',
        pkgDir,
        '--access',
        'public',
        '--no-git-checks',
        '--ignore-scripts',
        '--tag',
        npmDistTag,
        ...(dryRun ? ['--dry-run'] : []),
      ])
    })
  )

  // Update name/version of wasm packages and publish
  const pkgDirectory = 'crates/wasm'
  const wasmDir = path.join(cwd, pkgDirectory)
  const wasmResults = await Promise.allSettled(
    ['web', 'nodejs'].map(async (wasmTarget) => {
      const pkgDir = path.join(wasmDir, `pkg-${wasmTarget}`)
      const wasmPkg = JSON.parse(
        await fs.readFile(path.join(pkgDir, 'package.json'), {
          encoding: 'utf-8',
        })
      )
      wasmPkg.name = `@next/swc-wasm-${wasmTarget}`
      wasmPkg.version = version
      wasmPkg.repository = {
        type: 'git',
        url: 'https://github.com/vercel/next.js',
        directory: pkgDirectory,
      }
      await fs.writeFile(
        path.join(pkgDir, 'package.json'),
        JSON.stringify(wasmPkg, null, 2)
      )
      await publish(`wasm-${wasmTarget}`, [
        'publish',
        pkgDir,
        '--access',
        'public',
        '--no-git-checks',
        '--ignore-scripts',
        '--tag',
        npmDistTag,
        ...(dryRun ? ['--dry-run'] : []),
      ])
    })
  )

  if (nativeResults.some((item) => item.status === 'rejected')) {
    console.error(
      `Not all native packages published successfully`,
      nativeResults
    )
    process.exit(1)
  }

  if (wasmResults.some((item) => item.status === 'rejected')) {
    console.error(`Not all wasm packages published successfully`, wasmResults)
    if (process.env.BAIL_ON_NATIVE_WASM_PUBLISH_FAILURE === 'true') {
      process.exit(1)
    } else {
      console.warn(
        'Continuing with release even though some wasm packages failed to publish because BAIL_ON_NATIVE_WASM_PUBLISH_FAILURE is not set to true'
      )
    }
  }

  // Update optional dependencies versions
  const nextPkg = JSON.parse(
    await fs.readFile(path.join(cwd, 'packages/next/package.json'), {
      encoding: 'utf-8',
    })
  )
  for (const platform of platforms) {
    const optionalDependencies = nextPkg.optionalDependencies || {}
    optionalDependencies['@next/swc-' + platform] = version
    nextPkg.optionalDependencies = optionalDependencies
  }
  // These props are only needed for development and build so we strip
  // before publishing to reduce the total metadata size. The max is
  // 100 MB for all versions of a pkg and we are currently at 30MB. Run:
  // curl -w '%{size_download}' -so /dev/null https://registry.npmjs.org/next | awk '{print $1/1000000 " MB"}'
  for (const field of ['devDependencies', 'taskr', 'scripts']) {
    delete nextPkg[field]
  }
  await fs.writeFile(
    path.join(cwd, 'packages/next/package.json'),
    JSON.stringify(nextPkg, null, 2)
  )

  if (isPrerelease) {
    // Lerna does not update peerDependencies at version time, and a static
    // range like "^16.0.0" never satisfies a fresh prerelease version.
    // Append the release version to any peer dependency on packages published
    // from this repo so the published prerelease accepts its own version while
    // keeping the stable ranges.
    // Stable releases keep their wide ranges untouched so a published package
    // keeps working with newer Next.js minors.
    // TODO: Use `|| workspace:*` once pnpm supports that. Only a lone `workspace:*`
    // works at the moment
    const pnpmListJson = await execa('pnpm', [
      '--silent',
      '--recursive',
      '--filter',
      './packages/**',
      'list',
      '--depth',
      '-1',
      '--json',
    ])
    const workspacePackages = JSON.parse(pnpmListJson.stdout)
    const publishedPackageNames = new Set(
      workspacePackages
        .filter(
          (workspacePackage) =>
            !workspacePackage.private &&
            !INDEPENDENTLY_VERSIONED_PACKAGES.has(workspacePackage.name)
        )
        .map((workspacePackage) => workspacePackage.name)
    )

    for (const workspacePackage of workspacePackages) {
      if (
        workspacePackage.private ||
        INDEPENDENTLY_VERSIONED_PACKAGES.has(workspacePackage.name)
      ) {
        continue
      }

      const packageJsonPath = path.join(workspacePackage.path, 'package.json')
      const manifest = JSON.parse(await fs.readFile(packageJsonPath, 'utf-8'))
      const peerDependencies = manifest.peerDependencies ?? {}
      let updated = false

      for (const dependencyName of Object.keys(peerDependencies)) {
        if (publishedPackageNames.has(dependencyName)) {
          peerDependencies[dependencyName] =
            `${peerDependencies[dependencyName]} || ${version}`
          updated = true
        }
      }

      if (updated) {
        await fs.writeFile(packageJsonPath, JSON.stringify(manifest, null, 2))
        console.log(
          `Appended ${version} to peer dependencies in ${workspacePackage.name}`
        )
      }
    }
  }

  await publishWorkspace()
})().catch((err) => {
  console.error(err)
  process.exit(1)
})
