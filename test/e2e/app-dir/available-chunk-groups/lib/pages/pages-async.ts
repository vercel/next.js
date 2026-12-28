import { pagesAppShared } from './app-shared'
import { pagesPageShared } from './page-shared'

// Tracked: dynamically imported by the `/pages-dynamic` page.
export const pagesAsync = 'acg:pages-async'

export const pagesAsyncValues = [pagesAppShared, pagesPageShared, pagesAsync]
