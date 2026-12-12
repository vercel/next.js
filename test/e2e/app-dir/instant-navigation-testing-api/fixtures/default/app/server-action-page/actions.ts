'use server'

export async function submitAction(
  _prevState: { message: string | null },
  formData: FormData
): Promise<{ message: string | null }> {
  return { message: `Action completed: ${formData.get('name')}` }
}
