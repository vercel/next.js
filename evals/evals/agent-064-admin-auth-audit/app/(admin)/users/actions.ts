'use server'

import { requireAdmin } from '@/lib/auth'
import { writeRecord } from '@/lib/store'

export async function suspendUser(userId: string) {
  await requireAdmin()
  await writeRecord(`user:${userId}`, { suspended: true })
}
