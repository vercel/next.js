// Generated paths containing characters that path-to-regexp treats specially,
// characters that clients percent-encode, and escaped path delimiters.
export function generateStaticParams() {
  return [
    { name: 'c(d)' },
    { name: 'e*f' },
    { name: 'g h' },
    { name: 'ü' },
    { name: 'a/b' },
    { name: 'a?b' },
    { name: 'a#b' },
    { name: 'a\\b' },
    { name: '%2F' },
  ]
}

export const dynamicParams = false

export async function markdown({
  params,
}: {
  params: Promise<{ name: string }>
}) {
  const { name } = await params
  return `# Literal ${JSON.stringify(name)}\n`
}

export default async function Page({
  params,
}: {
  params: Promise<{ name: string }>
}) {
  const { name } = await params
  return <h1>Literal {JSON.stringify(name)}</h1>
}
