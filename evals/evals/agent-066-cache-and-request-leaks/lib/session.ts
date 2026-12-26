import { cookies, headers } from 'next/headers'

export async function getViewer() {
  const store = await cookies()
  return {
    id: store.get('session_user')?.value ?? 'anon',
    role: store.get('session_role')?.value ?? 'guest',
  }
}

export async function getRequestLocale() {
  const hdrs = await headers()
  return hdrs.get('accept-language') ?? 'en-US'
}
