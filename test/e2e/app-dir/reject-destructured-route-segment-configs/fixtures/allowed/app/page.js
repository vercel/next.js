// Plain JavaScript on purpose: a TypeScript app entry that exports an extra
// name fails the generated page type check for a reason that has nothing to do
// with destructuring, which would hide what this fixture is here to prove.

// The prefilter skips comments while looking for a declaration, and that has to
// stay linear: a comment mentioning `export`, followed by a banner of slashes,
// used to make it try exponentially many ways of splitting the banner before
// failing, which stalled the build. This fixture only has to build for that to
// be caught.
// re-export the fixture config for the screenshot test
////////////////////////////////////////////////////////////////////////////////

// A direct export of a reserved route segment config must keep working.
// `maxDuration` is used rather than `dynamic` because `dynamic` is incompatible
// with Cache Components, which this fixture has to build under as well.
export const maxDuration = 10

// A destructuring pattern that binds no reserved config name keeps working.
const cfg = { unrelated: 1 }

export const { unrelated } = cfg

export default function Page() {
  return <p>Hello</p>
}
