'use server'

export async function innerAction() {
  return 'called reference'
}

export async function getAction() {
  return innerAction
}
