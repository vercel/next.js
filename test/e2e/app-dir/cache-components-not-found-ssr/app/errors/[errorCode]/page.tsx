import { notFound } from 'next/navigation'

export const ensureStatic = 'navigation'

const KNOWN_ERRORS: Record<string, string> = {
  '130': 'Error 130 details',
}

export function generateStaticParams() {
  return [{ errorCode: '130' }]
}

export default async function ErrorDetailPage({
  params,
}: {
  params: Promise<{ errorCode: string }>
}) {
  const { errorCode } = await params
  const details = KNOWN_ERRORS[errorCode]
  if (!details) {
    notFound()
  }

  return <main id="error-page">{details}</main>
}
