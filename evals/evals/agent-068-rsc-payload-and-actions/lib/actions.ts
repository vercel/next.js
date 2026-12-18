'use server'

export async function updateProfile(formData: FormData) {
  const displayName = String(formData.get('displayName') ?? '')
  if (!displayName.trim()) {
    return { error: 'Display name is required' }
  }
  return { ok: true }
}

export async function pingAudit(event: string) {
  return { recorded: event }
}
