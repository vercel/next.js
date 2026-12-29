import { Client } from './client'

export const instant = true

export default async function Page() {
  return (
    <main>
      <h1>Direct client import</h1>
      <Client />
    </main>
  )
}
