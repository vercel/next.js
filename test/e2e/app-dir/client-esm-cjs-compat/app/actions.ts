'use server'

export async function pingAction(input: string) {
  return `pong:${input}`
}
