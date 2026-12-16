// A direct export of a reserved route segment config must keep working.
// `maxDuration` is used rather than `dynamic` because `dynamic` is incompatible
// with Cache Components, which this fixture has to build under as well.
export const maxDuration = 10

export default function Page() {
  return <p>Hello</p>
}
