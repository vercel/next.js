export async function f(depth: number): Promise<string> {
  if (depth > 0) {
    const self = await import('./f')
    return self.f(depth - 1)
  }
  return 'f done'
}
