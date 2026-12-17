import { readFileSync } from 'node:fs'

export function unusedServerRead(p: string): string {
  return readFileSync(p, 'utf8')
}
