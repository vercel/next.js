const cfg = { runtime: 'experimental-edge', maxDuration: 60 }

export const { config } = cfg

// A `let` declaration is reported the same way.
export let { maxDuration } = cfg

export default function Page() {
  return <p>Hello</p>
}
