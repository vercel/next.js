import { walk, type Entry } from '../../lib/cycles'

export const config = { runtime: 'edge' }

const entries: Entry[] = ['p', 'q', 'r', 's', 't']

export default async function handler() {
  const results: Partial<Record<Entry, string>> = {}
  for (const entry of entries) {
    results[entry] = await walk(entry)
  }
  return Response.json(results)
}
