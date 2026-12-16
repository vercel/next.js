'use server'

import { Greet } from '../../greet/greet.go'

export async function greet(_: string, form: FormData) {
  return Greet(String(form.get('name')))
}
