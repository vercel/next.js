'use server'

import { revalidatePath } from 'next/cache'

export async function updateSettingAction() {
  revalidatePath('/settings')
  return { ok: true, at: Date.now() }
}
