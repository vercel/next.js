'use server'

import { cookies } from 'next/headers'

export async function setSameCookie() {
  const cookieStore = await cookies()
  cookieStore.set('test-cookie', 'initial-value', { path: '/' })
  return 'set-same'
}

export async function setUpdatedCookie() {
  const cookieStore = await cookies()
  cookieStore.set('test-cookie', 'updated-value', { path: '/' })
  return 'set-updated'
}

export async function deleteMissingCookie() {
  const cookieStore = await cookies()
  cookieStore.delete('non-existent-cookie')
  return 'delete-missing'
}

export async function deleteExistingCookie() {
  const cookieStore = await cookies()
  cookieStore.delete('test-cookie')
  return 'delete-existing'
}
