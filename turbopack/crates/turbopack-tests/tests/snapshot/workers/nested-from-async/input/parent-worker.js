self.onmessage = async () => {
  const { spawnNested } = await import('./async-part.js')
  spawnNested()
}
