export const config = { runtime: 'experimental-edge' }

// App-only segment config names are not pages config names. They must not be
// rejected on one bundler while the other accepts them.
const cfg = { dynamic: 'force-dynamic', preferredRegion: 'home' }

export const { dynamic, preferredRegion } = cfg

export default function Page() {
  return <p>Hello</p>
}
