export async function insertAuditEvent(kind: string, id: string) {
  await fetch('https://audit.internal/events', {
    method: 'POST',
    body: JSON.stringify({ kind, id }),
  })
}

export async function recordPageView(path: string) {
  await insertAuditEvent('pageview', path)
}
