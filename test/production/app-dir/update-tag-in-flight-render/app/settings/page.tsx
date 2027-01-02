import { cacheLife, cacheTag } from 'next/cache'

async function getSettings() {
  'use cache'
  cacheTag('update-tag-in-flight-render')
  cacheLife('hours')
  const res = await fetch(`${process.env.DATA_SERVICE_URL}/settings`)
  return res.text()
}

export default async function Page() {
  return <p id="data">{await getSettings()}</p>
}
