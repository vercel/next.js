// storm's settings for the Next.js repository (`vercel/next.js`). The file is copied to the root of a Next.js
// checkout, where it stays untracked. Next.js doesn't depend on storm, so storm resolves `@vercel/storm/config` to its
// own copy when it loads the file there. `README.md` beside this file has the steps to use it.
//
// The runner recipe is for the e2e tests in dev mode with Turbopack, as CI's `test turbopack dev` job in
// `.github/workflows/build_and_test.yml` runs them. The runner snapshot holds the toolchains with CI's Node, Rust, and
// Go, a frozen install, a build of the native bindings at the profile `release-with-assertions` with its cargo
// output, a build of Next.js, and Chromium for Playwright. Each run installs and builds again after storm applies the
// checkout's changes, so a run with a Rust change tests a binary that cargo built from that change.
import {
  defineConfig,
  pnpmToolchains,
  type RunnerStep,
  type RunnerStepContext,
} from '@vercel/storm/config'

/** A step's script: it stops at the first failure. storm runs a step with a login shell in the repository's root. */
const script = (...lines: readonly string[]): string =>
  ['set -euo pipefail', ...lines].join('\n')

/** The machine's name in a download's file name, and the SHA-256 of that download. */
interface Download {
  readonly arch: string
  readonly sha256: string
}

/** Script lines that download `url` to the file `$archive` and check it. `$arch` in `url` is the machine's name. */
const download = (
  url: string,
  x64: Download,
  arm64: Download
): readonly string[] => [
  `case "$(uname -m)" in aarch64) arch=${arm64.arch}; sum=${arm64.sha256} ;; *) arch=${x64.arch}; sum=${x64.sha256} ;; esac`,
  'archive="$(mktemp)"',
  `curl -fsSL -o "$archive" "${url}"`,
  'echo "$sum  $archive" | sha256sum --check --status',
]

// The Node of CI's test jobs: `NODE_LTS_VERSION` in the Next.js `.github/workflows/build_reusable.yml`, which the
// `test turbopack dev` job's step `Use Node.js 20.9.0` installs. The `node22` runtime of a runner sandbox has Node
// 22, and tests differ between the two: the tests of `test/e2e/app-dir/next-config-ts-native-ts/` skip themselves on
// Node 20 and fail on Node 22 without that folder's own CI job's settings, and an inline snapshot of
// `test/e2e/app-dir/log-file/` holds what Node 20 prints.
//
// The step runs first, so `pnpmToolchains` finds this Node and downloads none. It follows two more steps of
// `build_reusable.yml`, with that file's versions:
// - Corepack 0.34.7 replaces the Corepack of Node 20.9.0, which is older than pnpm 11 and can't install it.
// - `@napi-rs/cli` 3.4.1 is installed beside Node, because the 3.7.2 of `packages/next-swc` needs Node 20.12 to start.
//   The native build below runs with it.
// The programs are linked into `~/.local/bin`. A step's login shell has that directory first on `PATH`, and storm
// gives the command the login shell's `PATH`, so the steps, the command, and every process they start get this Node.
// `yarn` is not linked, so the step puts no Corepack shim for it on `PATH`.
const NODE_VERSION = '20.9.0'
const COREPACK_VERSION = '0.34.7'
const NAPI_CLI_VERSION = '3.4.1'
const NODE: RunnerStep = {
  label: `Installing Node ${NODE_VERSION}`,
  script: script(
    ...download(
      `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-$arch.tar.gz`,
      {
        arch: 'x64',
        sha256:
          'f0919f092fbf74544438907fa083c21e76b2d7a4bc287f0607ada1553ef16f60',
      },
      {
        arch: 'arm64',
        sha256:
          'd2a7dbeeb274bfd16b579d2cafb92f673010df36c83a5b55de3916aad6806a6a',
      }
    ),
    'mkdir -p "$HOME/.local/bin"',
    'tar -xzf "$archive" -C "$HOME/.local"',
    'rm "$archive"',
    `node="$HOME/.local/node-v${NODE_VERSION}-linux-$arch"`,
    'export PATH="$node/bin:$PATH"',
    `npm install -g --prefix "$node" --no-fund --no-audit corepack@${COREPACK_VERSION} @napi-rs/cli@${NAPI_CLI_VERSION}`,
    'for program in node npm npx corepack napi; do ln -sf "$node/bin/$program" "$HOME/.local/bin/$program"; done',
    'hash -r',
    'node --version',
    'corepack --version',
    // `napi` has no `--version`. The first line of its help holds the version, and it shows that `napi` starts.
    'napi --help | sed -n 1p'
  ),
}

// Go, for `test/e2e/app-dir/native-route-go/`: Turbopack looks for `go` on `PATH` and asks for Go 1.24 or newer, and
// the test's `go.mod` says `go 1.24`. CI's `test turbopack dev` job has the Go of its GitHub runner. For the jobs
// that it installs Go for, `build_reusable.yml` asks `actions/setup-go` for `1.24.x`. The version here is exact, the
// newest 1.24 release, so the snapshot key changes only when this line does. `go` is linked into `~/.local/bin`, and
// Go finds its own files from where the link points.
const GO_VERSION = '1.24.13'
const GO: RunnerStep = {
  label: `Installing Go ${GO_VERSION}`,
  script: script(
    ...download(
      `https://go.dev/dl/go${GO_VERSION}.linux-$arch.tar.gz`,
      {
        arch: 'amd64',
        sha256:
          '1fc94b57134d51669c72173ad5d49fd62afb0f1db9bf3f798fd98ee423f8d730',
      },
      {
        arch: 'arm64',
        sha256:
          '74d97be1cc3a474129590c67ebf748a96e72d9f3a2b6fef3ed3275de591d49b3',
      }
    ),
    'mkdir -p "$HOME/.local/bin"',
    'tar -xzf "$archive" -C "$HOME/.local"',
    'rm "$archive"',
    'ln -sf "$HOME/.local/go/bin/go" "$HOME/.local/go/bin/gofmt" "$HOME/.local/bin/"',
    'hash -r',
    'go version'
  ),
}

// Rust, at the channel and with the components of the Next.js `rust-toolchain.toml` at the base. It is a toolchain
// step, and those run before the base's files are in the build sandbox, so the step function reads the file from the
// base. A runner sandbox has no C compiler and no linker: `gcc`, `gcc-c++`, and `make` are all that the native build
// needs beside Rust. rustup leaves the shell's startup files alone, and its programs are linked into `~/.local/bin`,
// which a step's login shell has on `PATH`.
async function rustToolchain({
  readBaseFile,
}: RunnerStepContext): Promise<RunnerStep> {
  const toolchain = await readBaseFile('rust-toolchain.toml')
  const channel = /^channel\s*=\s*"([A-Za-z0-9.-]+)"/m.exec(toolchain)?.[1]
  if (channel === undefined)
    throw new Error('rust-toolchain.toml has no channel')
  const components = [
    ...(/^components\s*=\s*\[([^\]]*)\]/m.exec(toolchain)?.[1] ?? '').matchAll(
      /"([a-z0-9-]+)"/g
    ),
  ]
    .map(([, component]) => component)
    .join(',')
  return {
    label: `Installing Rust (${channel})`,
    script: script(
      'sudo dnf install -y -q gcc gcc-c++ make',
      "curl --proto '=https' --tlsv1.2 -fsSL https://sh.rustup.rs | sh -s -- -y --no-modify-path --profile minimal --default-toolchain none",
      'mkdir -p "$HOME/.local/bin"',
      'ln -sf "$HOME/.cargo/bin/"* "$HOME/.local/bin/"',
      'hash -r',
      `rustup toolchain install ${channel} --profile minimal${components === '' ? '' : ` --component ${components}`}`,
      `rustc +${channel} --version`
    ),
  }
}

// The install leaves out the published `@next/swc-*` binary of this Next.js version, which its postinstall
// (`scripts/install-native.mjs`) would get otherwise, since `CI` isn't set in a runner sandbox. So a test's Next.js
// gets only the binary built from source, and the test setup fails when that one is missing.
const INSTALL: RunnerStep = {
  label: 'Installing dependencies (pnpm install)',
  script: script(
    'export NEXT_SKIP_NATIVE_POSTINSTALL=1',
    'pnpm install --frozen-lockfile'
  ),
}

// A build of `next-napi-bindings` at the cargo profile `release-with-assertions`, which CI's tests run with
// (`build_reusable.yml`). The profile is `release` with assertions on, no LTO, and 64 codegen units, so it builds
// faster than `release`. A debug build takes as long from nothing and less time in a run, but e2e tests run about
// two times slower with its binary, and test files fail on timeouts when `run-tests.js` runs two of them at a time.
// `README.md` has the measured times. The runner snapshot holds this one profile only: a run builds one binary, so a
// second profile would add only build time and cargo output. The script is a package script of `packages/next-swc`,
// the one that CI's Turbo task of the same name runs. The step reads the script's text from `package.json` and runs
// it in the package's directory with the step's own `PATH`, where `napi` is the `@napi-rs/cli` beside Node. CI's
// native build job gets that `napi` too, because it runs before any install. `pnpm --filter=@next/swc <script>`
// would put the package's `@napi-rs/cli` first, which doesn't start on Node 20.9.0. The script writes
// `packages/next-swc/native/next-swc.linux-x64-gnu.node`, which the test setup (`test/lib/create-next-install.js`)
// hands to each test's Next.js as `NEXT_TEST_NATIVE_DIR`. The root script `pnpm swc-build-native` isn't used: it also
// rewrites a tracked file under `packages/next/src`, which makes Turbo build every package again. The cargo output
// stays in `target/`, so a later build compiles only what changed. The step prints how long the build took. The
// prebuild step also prints the sizes it leaves behind.
const NATIVE_SCRIPT = `node -p 'require("./package.json").scripts["build-native-release-with-assertions"]'`
const NATIVE_BUILD = [
  "TIMEFORMAT='The native build took %R seconds'",
  `time (cd packages/next-swc && native="$(${NATIVE_SCRIPT})" && echo "$native" && eval "$native")`,
]
const NATIVE: RunnerStep = {
  label: 'Building the native bindings (release-with-assertions)',
  script: script(
    ...NATIVE_BUILD,
    'du -sh target packages/next-swc/native/*.node',
    'df -h /'
  ),
}

// CI runs `pnpm build`. That also builds `@turbopack/nft` (`packages/tracing-napi`), a second cargo build. Nothing
// but that package loads it, and it adds 4 GB of cargo output and 70 seconds at 32 vCPUs to a snapshot build, so the
// build leaves it out. Turbo's cache is in the runner snapshot, so a run whose changes touch no package builds
// nothing here. A change under `packages/next` rebuilds every package, not only `next`: Turbo takes no task from its
// cache then.
const NEXT_BUILD = [
  'export NEXT_TELEMETRY_DISABLED=1',
  "pnpm build --filter='!@turbopack/nft'",
]
const BUILD: RunnerStep = {
  label: 'Building Next.js (pnpm build)',
  script: script(...NEXT_BUILD),
}

// A run's build runs the native build every time and lets cargo decide what is stale. `maybe-build-native.mjs`, which
// makes that choice for `pnpm build-all`, can't make it here: it looks for the last version bump in the Git history,
// and a runner sandbox holds two commits, the base and the run's changes. A list of the paths that are Rust inputs
// would save a run a few seconds, and it would test a stale binary whenever the list missed one. cargo knows its own
// inputs. With no Rust change it still compiles `next-napi-bindings` itself and links again, because that crate's
// build script reads the commit and every run makes a new one. `README.md` has the measured times.
const RUN_BUILD: RunnerStep = {
  label: 'Building the native bindings and Next.js',
  script: script(...NATIVE_BUILD, ...NEXT_BUILD),
}

// A runner sandbox is Amazon Linux 2023, where `playwright install --with-deps` doesn't work: it installs the system
// libraries with `apt`. So `dnf` installs them, and Playwright's own installer gets the browser, at the Playwright
// version in the Next.js `package.json`. `--only-shell` gets the headless shell alone, as CI does. The browser lands
// in `~/.cache/ms-playwright`, which the runner snapshot holds. The library list is the one front's storm spike used
// for Chromium. The last line fails the snapshot build when the browser still lacks a library, and names it.
const CHROMIUM_LIBRARIES = [
  'alsa-lib',
  'atk',
  'at-spi2-atk',
  'at-spi2-core',
  'cairo',
  'cups-libs',
  'dbus-libs',
  'libdrm',
  'libX11',
  'libxcb',
  'libXcomposite',
  'libXdamage',
  'libXext',
  'libXfixes',
  'libXrandr',
  'libxkbcommon',
  'mesa-libgbm',
  'nspr',
  'nss',
  'pango',
]
const CHROMIUM: RunnerStep = {
  label: 'Installing Chromium and its system libraries',
  script: script(
    `sudo dnf install -y -q ${CHROMIUM_LIBRARIES.join(' ')}`,
    'pnpm playwright install --only-shell chromium',
    'shell="$(find "$HOME/.cache/ms-playwright" -type f -name chrome-headless-shell | head -n 1)"',
    '"$shell" --version',
    'if ldd "$shell" | grep "not found"; then echo "Chromium lacks the libraries above" >&2; exit 1; fi'
  ),
}

export default defineConfig({
  scope: 'vercel-internal-playground',
  project: 'vercel-sandbox-default-project',
  runner: {
    name: 'nextjs',
    snapshot: {
      // The native build from nothing is most of a snapshot build, and cargo uses every vCPU it gets.
      vcpus: 32,
      summary:
        'the toolchains with Node 20.9.0, Rust, and Go, a frozen install, the native bindings, a build of Next.js, and Chromium',
      toolchains: async (context) => [
        NODE,
        ...(await pnpmToolchains(context)),
        await rustToolchain(context),
        GO,
      ],
      prebuild: [INSTALL, NATIVE, BUILD, CHROMIUM],
    },
    run: { install: INSTALL, build: RUN_BUILD },
    // CI's test jobs run on 16-core runners. A run with `--shards 14` then has two times the vCPUs of CI's seven test
    // jobs. A sandbox has 2 GiB of memory for each vCPU.
    vcpus: 16,
    // A run of all of `test/e2e` with `--shards` must end before its runner sandboxes do. storm's default is 60m.
    timeout: '90m',
    // What CI's `test turbopack dev` job sets beside the mode and the bundler, which the command sets itself:
    // `pnpm test-dev-turbo` sets `NEXT_TEST_MODE=dev`, `IS_TURBOPACK_TEST=1`, and `HEADLESS=true`.
    env: {
      TURBOPACK_DEV: '1',
      __NEXT_EXPERIMENTAL_STRICT_ROUTE_TYPES: 'true',
      RUST_BACKTRACE: '1',
      NEXT_TELEMETRY_DISABLED: '1',
      NEXT_TEST_PREFER_OFFLINE: '1',
      BASELINE_BROWSER_MAPPING_IGNORE_OLD_DATA: '1',
      // CI's values for 16 cores (`build_reusable.yml`). `node run-tests.js` runs 8 test files at a time, and each
      // test's Turbopack then counts 4 cores in place of 16. The third is here because CI sets it: no code at Next.js
      // `ef97226c9b` reads it. `pnpm test-dev-turbo` runs one test file at a time whatever `TEST_CONCURRENCY` says.
      TEST_CONCURRENCY: '8',
      TURBO_TASKS_AVAILABLE_PARALLELISM: '4',
      NEXT_TURBOPACK_IO_CONCURRENCY: '64',
    },
    baseRefs: ['canary'],
  },
})
