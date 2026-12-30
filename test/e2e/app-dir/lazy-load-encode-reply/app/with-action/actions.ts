'use server'

export async function greet(name: string) {
  return `Hello, ${name}!`
}

export async function echo(value: string) {
  return value
}

export async function invokeBound(fn: () => Promise<string>) {
  return `bound:${await fn()}`
}
