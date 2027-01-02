export async function loadReport() {
  const response = await fetch('http://127.0.0.1:4319/reports', {
    cache: 'no-store',
  })
  if (!response.ok) throw new Error('Failed to load report')
  return (await response.json()) as {
    title: string
    summary: string
    updatedAt: string
  }
}
