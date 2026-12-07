import { appendFile } from 'node:fs/promises'

export async function GET() {
  await appendFile('revalidation.log', 'catch-all\n')
  return new Response('catch-all')
}
