import { appendFile } from 'node:fs/promises'

export async function GET() {
  await appendFile('revalidation.log', 'specific\n')
  return new Response('specific')
}
