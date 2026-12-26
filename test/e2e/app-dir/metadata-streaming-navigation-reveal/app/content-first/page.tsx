import { requestTimeDelay } from '../request-time-delay'

export async function generateMetadata() {
  await requestTimeDelay(1500)
  return { title: 'content-first' }
}

export default async function Page() {
  await requestTimeDelay(1000)
  return <p id="content">Content</p>
}
