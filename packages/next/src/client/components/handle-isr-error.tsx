import { workUnitAsyncStorage } from './server-async-storage'

// if we are revalidating we want to re-throw the error so the
// function crashes so we can maintain our previous cache
// instead of caching the error page
export function handleISRError({ error }: { error: any }) {
  if (typeof window !== 'undefined' || !workUnitAsyncStorage) {
    return
  }

  const type = workUnitAsyncStorage.getStore()?.type
  if (
    type === 'prerender' ||
    type === 'prerender-client' ||
    type === 'prerender-legacy'
  ) {
    if (error) {
      console.error(error)
    }
    throw error
  }
}
