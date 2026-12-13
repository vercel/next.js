import { getRequestLocale } from './session'

export async function getSharedBanner(viewer: { id: string; role: string }) {
  'use cache'
  const locale = await getRequestLocale()
  return `Welcome ${viewer.id} (${locale})`
}
