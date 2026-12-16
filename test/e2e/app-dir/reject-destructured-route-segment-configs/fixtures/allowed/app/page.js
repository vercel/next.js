// Plain JavaScript on purpose: a TypeScript app entry that exports an extra
// name fails the generated page type check for a reason that has nothing to do
// with destructuring, which would hide what this fixture is here to prove.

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
