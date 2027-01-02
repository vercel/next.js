'use worker'

// Covers the ways in which an async function can be exported.

export async function add(a: number, b: number): Promise<number> {
  return a + b
}

export const fibonacci = async (n: number): Promise<number> => {
  let previous = 0
  let current = 1
  for (let i = 0; i < n; i++) {
    ;[previous, current] = [current, previous + current]
  }
  return previous
}

async function subtract(a: number, b: number): Promise<number> {
  return a - b
}

export { subtract as renamedSubtract }

export default async function multiply(a: number, b: number): Promise<number> {
  return a * b
}

// Types don't exist at runtime, so they are allowed next to the functions.
export type Operation = (a: number, b: number) => Promise<number>
