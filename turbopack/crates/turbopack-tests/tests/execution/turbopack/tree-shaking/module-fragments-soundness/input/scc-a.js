export function sccPing() {
  return 'PING'
}
export async function runScc() {
  const b = await import('./scc-b')
  return b.fromB()
}
