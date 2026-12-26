'use server'

import { revalidatePath } from 'next/cache'

export async function save() {
  revalidatePath('/native-history-refresh/modal', 'layout')
}
