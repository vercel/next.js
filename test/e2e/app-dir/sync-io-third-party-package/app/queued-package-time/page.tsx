import { queueCallback, readCurrentTime } from 'external-time'

export default async function Page() {
  const time = await new Promise<string>((resolve) => {
    queueCallback(() => resolve(readCurrentTime()))
  })
  return <p>{time}</p>
}
