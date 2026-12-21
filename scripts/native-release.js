const { execFileSync } = require('node:child_process')
const { accessSync, constants, existsSync, readFileSync } = require('node:fs')
const path = require('node:path')
const { parseArgs } = require('node:util')

const root = path.resolve(__dirname, '..')
const swcDir = path.join(root, 'packages/next-swc')
const overlay = path.join(root, '.cargo/native-release.toml')
const ltoTargets = new Set([
  'x86_64-unknown-linux-gnu',
  'aarch64-unknown-linux-gnu',
  'aarch64-apple-darwin',
])

function usesNativeLto(target, task = 'build-native-release') {
  return task === 'build-native-release' && ltoTargets.has(target)
}

function runNapi(args, env) {
  const options = { cwd: swcDir, env, stdio: 'inherit' }
  if (process.platform !== 'win32') {
    execFileSync('napi', args, options)
    return
  }

  // Avoid invoking a .cmd shim in a shell. CI can also use npm's global install.
  const cli = '@napi-rs/cli/package.json'
  let manifest
  try {
    manifest = require.resolve(cli, { paths: [swcDir] })
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error
    manifest = (env.PATH || '')
      .split(path.delimiter)
      .map((dir) => path.join(dir, 'node_modules', cli))
      .find(existsSync)
  }
  if (!manifest)
    throw new Error('Install @napi-rs/cli before building @next/swc')
  const entry = path.resolve(path.dirname(manifest), require(manifest).bin.napi)
  execFileSync(process.execPath, [entry, ...args], options)
}

function rustVersion(command) {
  return execFileSync(command, ['-vV'], { cwd: swcDir, encoding: 'utf8' })
}

function configureLto(target, env, cargoArgs, hostVersion) {
  for (const variable of [
    'RUSTFLAGS',
    'CARGO_ENCODED_RUSTFLAGS',
    'CARGO_BUILD_RUSTFLAGS',
  ]) {
    if (Object.hasOwn(env, variable)) {
      throw new Error(
        `Unset ${variable} before building the native LTO release; it can override Cargo config flags`
      )
    }
  }
  const pinnedVersion = readFileSync(
    path.join(__dirname, 'native-llvm-version.txt'),
    'utf8'
  ).trim()
  const pinnedMajor = pinnedVersion.split('.')[0]
  if (!env.LLVM_BIN_DIR) {
    throw new Error(
      `LLVM_BIN_DIR must point to the pinned LLVM ${pinnedVersion} bin directory`
    )
  }
  const bin = path.resolve(env.LLVM_BIN_DIR)
  const suffix = target.replaceAll('-', '_')
  for (const [variable, name] of Object.entries({
    CC: 'clang',
    CXX: 'clang++',
    AR: 'llvm-ar',
    RANLIB: 'llvm-ranlib',
  })) {
    const tool = path.join(bin, name)
    accessSync(tool, constants.X_OK)
    env[`${variable}_${suffix}`] = tool
  }
  const clang = execFileSync(path.join(bin, 'clang'), ['--version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const clangVersion = clang.match(/^clang version (\S+)/m)?.[1]
  if (clangVersion !== pinnedVersion) {
    throw new Error(
      `Expected Clang ${pinnedVersion}, got ${clangVersion || 'unknown'}`
    )
  }
  const version = env.RUSTC
    ? rustVersion(env.RUSTC)
    : hostVersion || rustVersion('rustc')
  const llvmMajor = version.match(/^LLVM version: (\d+)\./m)?.[1]
  if (!llvmMajor || Number(llvmMajor) < Number(pinnedMajor)) {
    throw new Error(
      `rustc LLVM ${llvmMajor || 'unknown'} cannot read Clang ${pinnedMajor} bitcode`
    )
  }

  console.log(
    `Native ThinLTO: ${target}, Clang ${clangVersion}, rustc LLVM ${llvmMajor}`
  )

  const cflags = `CFLAGS_${suffix}`
  const cxxflags = `CXXFLAGS_${suffix}`
  env[cxxflags] ||= env[cflags] || ''
  const flags = ['-flto=thin']
  if (target === 'aarch64-apple-darwin') {
    env.MACOSX_DEPLOYMENT_TARGET ||= '11.0'
    flags.push(`-mmacosx-version-min=${env.MACOSX_DEPLOYMENT_TARGET}`)
    // Upstream Clang, unlike Apple's xcrun shim, does not locate the macOS SDK
    // on its own, so C dependencies fail to find system headers such as
    // <assert.h>. Clang's Darwin driver uses SDKROOT as its sysroot.
    env.SDKROOT ||= execFileSync(
      'xcrun',
      ['--sdk', 'macosx', '--show-sdk-path'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }
    ).trim()
    accessSync(env.SDKROOT, constants.R_OK)
  }
  for (const key of [cflags, cxxflags]) {
    env[key] = [
      env[key],
      ...flags.filter((flag) => !env[key]?.split(/\s+/).includes(flag)),
    ]
      .filter(Boolean)
      .join(' ')
  }
  env.TARGET = target
  env.LLVM_BIN_DIR = bin
  // Keep LTO intermediates separate from ordinary builds.
  const targetDir = path.resolve(
    env.CARGO_BUILD_TARGET_DIR ||
      env.CARGO_TARGET_DIR ||
      path.join(root, 'target/native-lto')
  )
  env.CARGO_TARGET_DIR = targetDir
  cargoArgs.push('--config', overlay)
  return targetDir
}

function build(args) {
  // pnpm forwards the npm-style leading `--` instead of consuming it.
  if (args[0] === '--') args.shift()
  const separator = args.indexOf('--')
  const cargoArgs = separator === -1 ? [] : args.splice(separator).slice(1)
  const { values } = parseArgs({
    args,
    options: {
      target: { type: 'string', short: 't' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) {
    console.log(
      'Usage: build-native-release [--target <triple>] [-- <cargo flags>]'
    )
    return
  }
  const env = { ...process.env }
  let target = values.target || env.CARGO_BUILD_TARGET
  let hostVersion
  if (!target) {
    hostVersion = rustVersion('rustc')
    target = hostVersion.match(/^host: (\S+)/m)?.[1]
    if (!target) throw new Error('Unable to determine the rustc host target')
  }

  const lto = usesNativeLto(target)
  const targetDir = lto
    ? configureLto(target, env, cargoArgs, hostVersion)
    : undefined
  const napiArgs = [
    'build',
    '--platform',
    '-p',
    'next-napi-bindings',
    '--manifest-path',
    '../../Cargo.toml',
    '--release',
    '--features',
    'tracing/release_max_level_trace',
    '--no-js',
    '-o',
    'native',
    '--target',
    target,
  ]
  if (targetDir) napiArgs.push('--target-dir', targetDir)
  if (cargoArgs.length) napiArgs.push('--', ...cargoArgs)
  runNapi(napiArgs, env)
}

if (require.main === module) {
  const args = process.argv.slice(2)
  if (args[0] === '--needs-llvm') {
    console.log(usesNativeLto(args[1], args[2]))
  } else {
    try {
      build(args)
    } catch (error) {
      console.error(`Native release build: ${error.message}`)
      process.exitCode = error.status || 1
    }
  }
}

module.exports = { usesNativeLto }
