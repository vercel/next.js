// Shared default dependency versions for isolated Next.js test installs.

// Do not rename or format. sync-react script relies on this line.
// prettier-ignore
const nextjsReactPeerVersion = "19.3.1";

const DEFAULT_ISOLATED_TEST_DEPS = {
  '@types/react': '19.2.2',
  '@types/react-dom': '19.2.1',
  typescript: '6.0.3',
  '@types/node': '26.1.0',
}

module.exports = {
  nextjsReactPeerVersion,
  DEFAULT_ISOLATED_TEST_DEPS,
}
