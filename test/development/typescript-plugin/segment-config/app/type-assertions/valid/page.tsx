export const dynamic = 'force-static' as const
export const dynamicParams = true as const
export const fetchCache = 'auto' as 'auto' | 'default-cache'
export const revalidate = 60 satisfies number
export const runtime = 'nodejs' satisfies string

export default function Page() {
  return null
}
