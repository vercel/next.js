'use server'

import { refresh, revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'

export async function refreshAction() {
  refresh()
}

export async function revalidateAction() {
  revalidatePath('/query-order-reorder')
}

export async function redirectAction() {
  redirect('/query-order-reorder?tab=x&from=1')
}
