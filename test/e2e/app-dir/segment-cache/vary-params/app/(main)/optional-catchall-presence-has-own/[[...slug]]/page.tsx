type Params = { slug?: string[] }

/**
 * Optional catch-all page that checks whether the param is there with
 * `Object.hasOwn()`, and never reads its value.
 *
 * The segment should vary on the optional catch-all param whether it's
 * rendered with a value or without one.
 */
export async function generateStaticParams(): Promise<Params[]> {
  return [{ slug: [] }, { slug: ['aaa'] }]
}

export default async function OptionalCatchallPresencePage({
  params,
}: {
  params: Promise<Params>
}) {
  const resolvedParams = await params
  const hasSlug = Object.hasOwn(resolvedParams, 'slug')
  return (
    <div id="optional-catchall-presence-page">
      <div>{hasSlug ? 'Has slug' : 'No slug'}</div>
    </div>
  )
}
