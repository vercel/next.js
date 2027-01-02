'use client'

// Rethrowing makes the error unmount the router, like an error of the router itself.
export default function GlobalError({ error }: { error: Error }) {
  throw error
}
