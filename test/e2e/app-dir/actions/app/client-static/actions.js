'use server'

export async function incrementCounter(count) {
  console.log('Button clicked!')
  return count + 1
}
