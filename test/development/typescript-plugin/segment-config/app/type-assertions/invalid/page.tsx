export const dynamic = 'foo' as const
export const revalidate = '60' satisfies string

// Turbopack only sees through a single assertion, and not through parentheses.
export const fetchCache = 'auto' as const satisfies string
// prettier-ignore
export const runtime = ('nodejs' as const)

export default function Page() {
  return null
}
