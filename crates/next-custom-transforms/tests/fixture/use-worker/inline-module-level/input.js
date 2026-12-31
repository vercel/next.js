import { heavy } from 'heavy-library'
import { light } from 'light-library'

const options = { depth: 3 }

export const compute = async (input) => {
  'use worker'
  return heavy(input, options)
}

export async function recurse(n) {
  'use worker'
  return n === 0 ? 0 : 1 + (await recurse(n - 1))
}

export function callCompute() {
  return compute(light())
}
