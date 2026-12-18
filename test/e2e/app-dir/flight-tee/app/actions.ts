'use server'

export async function echoAction(input: string): Promise<string> {
  return `echo:${input}`
}
