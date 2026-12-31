// @ts-check
const execa = require('execa')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { INDEPENDENTLY_VERSIONED_PACKAGES } = require('./release-version')

async function main() {
  const [
    githubHeadSha,
    tarballDirectory = path.join(os.tmpdir(), 'vercel-nextjs-preview-tarballs'),
    baseUrlArg,
  ] = process.argv.slice(2)
  const baseUrl = baseUrlArg || 'https://vercel-packages.vercel.app/next'
  const repoRoot = path.resolve(__dirname, '..')

  await fs.mkdir(tarballDirectory, { recursive: true })

  // The preview version is set in packages/next/package.json by
  // scripts/set-preview-version.js before the build step.
  const nextPackageJson = JSON.parse(
    await fs.readFile(path.join(repoRoot, 'packages/next/package.json'), 'utf8')
  )
  const version = nextPackageJson.version
  console.info(`Designated version: ${version}`)

  const nativePackagesDir = path.join(repoRoot, 'crates/next-napi-bindings/npm')
  const platforms = (await fs.readdir(nativePackagesDir)).filter(
    (name) => !name.startsWith('.')
  )
  /**
   * @type {{
   *   binaryName: string
   *   goArch: Record<string, string>
   *   targets: Array<{ os: string; arch: string }>
   * }}
   */
  const switchyardTargets = JSON.parse(
    await fs.readFile(
      path.join(repoRoot, 'packages/next/src/server/switchyard/targets.json'),
      'utf8'
    )
  )

  console.info(`Creating tarballs for next-swc packages`)
  const nextSwcPackageNames = new Set()
  await Promise.all(
    platforms.map(async (platform) => {
      const binaryName = `next-swc.${platform}.node`
      try {
        await fs.cp(
          path.join(repoRoot, 'packages/next-swc/native', binaryName),
          path.join(nativePackagesDir, platform, binaryName)
        )
      } catch (error) {
        if (error.code === 'ENOENT') {
          console.warn(
            `Skipping next-swc platform '${platform}' tarball creation because ${binaryName} was never built.`
          )
          return
        }
        throw error
      }
      const [platformOs, platformArch] = platform.split('-')
      const goarch = switchyardTargets.goArch[platformArch]
      const hasSwitchyard =
        goarch &&
        switchyardTargets.targets.some(
          (target) => target.os === platformOs && target.arch === goarch
        )
      if (hasSwitchyard) {
        const switchyardBinaryName = switchyardTargets.binaryName
          .replace('{os}', platformOs)
          .replace('{arch}', goarch)
        const destPath = path.join(
          nativePackagesDir,
          platform,
          switchyardBinaryName
        )
        await fs.cp(
          path.join(repoRoot, 'packages/next-swc/native', switchyardBinaryName),
          destPath
        )
        // GitHub Actions artifact zip extraction strips Unix executable bits.
        await fs.chmod(destPath, 0o755)
      }
      const manifest = JSON.parse(
        await fs.readFile(
          path.join(nativePackagesDir, platform, 'package.json'),
          'utf8'
        )
      )
      manifest.version = version
      await fs.writeFile(
        path.join(nativePackagesDir, platform, 'package.json'),
        JSON.stringify(manifest, null, 2) + '\n'
      )
      // By encoding the package name in the directory, vercel-packages can later extract the package name of a tarball from its path when `tarballDirectory` is zipped.
      const packDestination = path.join(tarballDirectory, manifest.name)
      await fs.mkdir(packDestination, { recursive: true })
      const { stdout } = await execa(
        'npm',
        ['pack', '--pack-destination', packDestination],
        {
          cwd: path.join(nativePackagesDir, platform),
        }
      )
      // tarball name is printed as the last line of npm-pack
      const tarballName = stdout.trim().split('\n').pop()
      console.info(`Created tarball ${path.join(packDestination, tarballName)}`)

      nextSwcPackageNames.add(manifest.name)
    })
  )

  // `--depth -1` limits the output to the workspace projects themselves,
  // without their dependency trees. The filter matches the `packages/*` glob
  // the release only ever publishes from.
  const pnpmListJson = await execa('pnpm', [
    '--silent',
    'list',
    '--recursive',
    '--depth',
    '-1',
    '--json',
    '--filter',
    './packages/**',
  ])
  const packages = JSON.parse(pnpmListJson.stdout)
  for (const packageInfo of packages) {
    if (!packageInfo.path) {
      throw new Error(
        `Unexpected \`pnpm list\` output: no \`path\` for ${packageInfo.name}`
      )
    }
  }
  const packagesByVersion = new Map()
  // vercel-packages finds GH artifacts via the head SHA because that's the only
  // API GitHub offers.
  for (const packageInfo of packages) {
    packagesByVersion.set(
      packageInfo.name,
      `${baseUrl}/commits/${githubHeadSha}/${packageInfo.name}`
    )
  }
  for (const nextSwcPackageName of nextSwcPackageNames) {
    packagesByVersion.set(
      nextSwcPackageName,
      `${baseUrl}/commits/${githubHeadSha}/${nextSwcPackageName}`
    )
  }

  console.info(`Creating tarballs for regular packages`)
  for (const packageInfo of packages) {
    const packageJsonPath = path.join(packageInfo.path, 'package.json')
    const packageJson = await fs.readFile(packageJsonPath, 'utf8')
    const manifest = JSON.parse(packageJson)

    // Read `private` from the manifest rather than from the `pnpm list` entry,
    // so this does not depend on pnpm surfacing that field.
    if (manifest.private) {
      continue
    }

    if (INDEPENDENTLY_VERSIONED_PACKAGES.has(manifest.name)) {
      const dashIndex = version.indexOf('-')
      const previewSuffix = dashIndex >= 0 ? version.slice(dashIndex) : ''
      const baseVersion = manifest.version.split('-')[0]
      manifest.version = `${baseVersion}${previewSuffix}`
    } else {
      manifest.version = version
    }

    if (packageInfo.name === 'next') {
      manifest.optionalDependencies ??= {}
      for (const nextSwcPackageName of nextSwcPackageNames) {
        manifest.optionalDependencies[nextSwcPackageName] =
          packagesByVersion.get(nextSwcPackageName)
      }
    }

    // ensure it depends on packages from this release.
    for (const [dependencyName, version] of packagesByVersion) {
      if (manifest.dependencies?.[dependencyName] !== undefined) {
        manifest.dependencies[dependencyName] = version
      }
      if (manifest.devDependencies?.[dependencyName] !== undefined) {
        manifest.devDependencies[dependencyName] = version
      }
      if (manifest.peerDependencies?.[dependencyName] !== undefined) {
        manifest.peerDependencies[dependencyName] = version
      }
      if (manifest.optionalDependencies?.[dependencyName] !== undefined) {
        manifest.optionalDependencies[dependencyName] = version
      }
    }

    // Internal dependencies are `workspace:*` in the repo, and the loop above
    // is what resolves them -- to a tarball URL, not a version, because that is
    // what preview installs need. `npm pack` below does not understand the
    // protocol, so anything left unresolved would ship a broken manifest.
    for (const field of [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
    ]) {
      for (const [dependencyName, specifier] of Object.entries(
        manifest[field] ?? {}
      )) {
        if (typeof specifier === 'string' && specifier.includes('workspace:')) {
          throw new Error(
            `${manifest.name} has an unresolved workspace dependency ` +
              `${field}.${dependencyName} ("${specifier}"). It is missing from ` +
              `the release package list.`
          )
        }
      }
    }

    await fs.writeFile(
      packageJsonPath,
      JSON.stringify(manifest, null, 2) +
        // Match the formatter's final newline.
        '\n'
    )

    // By encoding the package name in the directory, vercel-packages can later extract the package name of a tarball from its path when `tarballDirectory` is zipped.
    const packDestination = path.join(tarballDirectory, manifest.name)
    await fs.mkdir(packDestination, { recursive: true })
    const { stdout } = await execa(
      'npm',
      ['pack', '--pack-destination', packDestination],
      {
        cwd: packageInfo.path,
      }
    )
    // tarball name is printed as the last line of npm-pack
    const tarballName = stdout.trim().split('\n').pop()
    console.info(`Created tarball ${path.join(packDestination, tarballName)}`)
  }

  console.info(
    `A upload_preview_tarballs (https://github.com/vercel/next.js/actions/workflows/upload_preview_tarballs.yml) will be started once this workflow completes which will make the Next.js preview build available under ${packagesByVersion.get('next')}`
  )
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
