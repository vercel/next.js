'use server'

import { redirect } from 'next/navigation'

export async function submitAction(
  _prevState: { message: string | null },
  formData: FormData
): Promise<{ message: string | null }> {
  return { message: `Action completed: ${formData.get('name')}` }
}

export async function redirectAction(): Promise<never> {
  redirect('/server-action-page/redirect-target')
}
