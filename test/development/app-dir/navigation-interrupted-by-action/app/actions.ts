'use server'

import { cookies } from 'next/headers'

export async function visit() {
  // Setting a cookie makes the response include the current page.
  const cookieStore = await cookies()
  cookieStore.set('visited', String(Date.now()))
}
