'use worker'

import { slow } from './slow'

export async function add(a, b) {
  return slow(a + b)
}

export const multiply = async (a, b) => a * b

async function subtract(a, b) {
  return a - b
}

export { subtract as renamedSubtract }

export default async function divide(a, b) {
  async function nested() {
    'use worker'
    return a / b
  }
  return nested()
}

export const nestedMethod = async () => {
  return {
    async method() {
      'use worker'
      return 1
    },
  }
}
