import { queueCallback } from 'external-time'

export default async function Page() {
  const time = await new Promise<number>((resolve) => {
    queueCallback(() => resolve(Date.now()))
  })
  return <p>{time}</p>
}
