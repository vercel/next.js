import fs from 'node:fs'

export function generateStaticParams() {
  return [{ slug: ['a'] }, { slug: ['index', 'a'] }]
}

export default async function Page({
  params,
}: {
  params: Promise<{ slug: string[] }>
}) {
  const slug = (await params).slug.join('/')
  const token = fs.readFileSync('token.txt', 'utf8').trim()
  return <p id="token">{`${slug}:${token}`}</p>
}
