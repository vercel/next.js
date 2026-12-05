#!/usr/bin/env node
// @ts-check

const path = require('path')
const execa = require('execa')
const semver = require('semver')
const { Sema } = require('async-sema')
const fs = require('fs/promises')
const { readReleaseVersion } = require('./release-version')

const cwd = process.cwd()
const dryRun = process.argv.includes('--dry-run')
const maxPublishAttempts = 4
const publishRetryDelaySeconds = 15
// npm's metadata can lag a few minutes behind a publish, so pnpm may not see
// a package published by an earlier attempt yet. Wait longer before retrying
// the workspace publish to give it time to catch up.
const workspacePublishRetryDelaySeconds = 60

// npm rejects publishing a version that already exists with one of these
// messages. The 409 "staged" variant is returned shortly after the version
// was published.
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
const isAlreadyPublishedOutput = (output) => {
  const normalizedOutput = output
    // eslint-disable-next-line no-control-regex -- strips ANSI color escapes
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/[│×]/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase()
  return alreadyPublishedErrors.some((message) =>
    normalizedOutput.includes(message)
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
   * @param {string} label
   * @param {string[]} args
   * @param {object} options
   * @param {boolean} options.ignoreAlreadyPublished Treat "version already
   *   exists" errors as success. Only safe when `args` publishes a single
   *   package: `pnpm publish --recursive` stops at the first failure, so the
   *   remaining packages would be left unpublished.
   * @param {number} [options.retryDelaySeconds]
   * @param {number} [attempt]
   */
  const publish = async (
    label,
    args,
    { ignoreAlreadyPublished, retryDelaySeconds = publishRetryDelaySeconds },
    attempt = 1
  ) => {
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
      // Return here to avoid retry logic
      return await child
    } catch (err) {
      console.error(
        `Failed to publish ${label} (attempt ${attempt} of ${maxPublishAttempts})`,
        err
      )

      if (ignoreAlreadyPublished && isAlreadyPublishedOutput(output)) {
        console.error('Ignoring already published error', label)
        return
      }

      if (attempt >= maxPublishAttempts) {
        throw err
      }
    } finally {
      publishSema.release()
    }
    // Recursive call need to be outside of the publishSema
    console.log(`retrying ${label} in ${retryDelaySeconds}s`)
    await new Promise((resolve) =>
      setTimeout(resolve, retryDelaySeconds * 1000)
    )
    await publish(
      label,
      args,
      { ignoreAlreadyPublished, retryDelaySeconds },
      attempt + 1
    )
  }

  // Copy binaries to package folders, update version, and publish
  const nativePackagesDir = path.join(cwd, 'crates/next-napi-bindings/npm')
  const platforms = (await fs.readdir(nativePackagesDir)).filter(
    (name) => !name.startsWith('.')
  )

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
      await publish(
        platform,
        [
          'publish',
          pkgDir,
          '--access',
          'public',
          '--no-git-checks',
          '--ignore-scripts',
          '--tag',
          npmDistTag,
          ...(dryRun ? ['--dry-run'] : []),
        ],
        { ignoreAlreadyPublished: true }
      )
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
      await publish(
        `wasm-${wasmTarget}`,
        [
          'publish',
          pkgDir,
          '--access',
          'public',
          '--no-git-checks',
          '--ignore-scripts',
          '--tag',
          npmDistTag,
          ...(dryRun ? ['--dry-run'] : []),
        ],
        { ignoreAlreadyPublished: true }
      )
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
        .filter((workspacePackage) => !workspacePackage.private)
        .map((workspacePackage) => workspacePackage.name)
    )

    for (const workspacePackage of workspacePackages) {
      if (workspacePackage.private) {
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

  // pnpm skips packages whose version is already on the registry, so a retry
  // continues with the packages a failed attempt didn't get to.
  await publish(
    'workspace',
    [
      '--filter',
      './packages/**',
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
    ],
    {
      ignoreAlreadyPublished: false,
      retryDelaySeconds: workspacePublishRetryDelaySeconds,
    }
  )
})().catch((err) => {
  console.error(err)
  process.exit(1)
})
