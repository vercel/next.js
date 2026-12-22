import fs from 'node:fs'
import path from 'node:path'

export default function StaticPage() {
  const token = fs
    .readFileSync(path.join(process.cwd(), 'token.txt'), 'utf8')
    .trim()
  return (
    <main>
      <p id="token">{token}</p>
    </main>
  )
}
