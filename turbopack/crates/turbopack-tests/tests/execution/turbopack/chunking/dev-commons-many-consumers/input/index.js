import { countChunksContaining, chunkModules } from '../../chunk-files.js'

const loaders = [
  () => import('./module-0.js'),
  () => import('./module-1.js'),
  () => import('./module-2.js'),
  () => import('./module-3.js'),
  () => import('./module-4.js'),
  () => import('./module-5.js'),
  () => import('./module-6.js'),
  () => import('./module-7.js'),
  () => import('./module-8.js'),
  () => import('./module-9.js'),
  () => import('./module-10.js'),
  () => import('./module-11.js'),
  () => import('./module-12.js'),
  () => import('./module-13.js'),
  () => import('./module-14.js'),
  () => import('./module-15.js'),
  () => import('./module-16.js'),
  () => import('./module-17.js'),
  () => import('./module-18.js'),
  () => import('./module-19.js'),
  () => import('./module-20.js'),
  () => import('./module-21.js'),
  () => import('./module-22.js'),
  () => import('./module-23.js'),
  () => import('./module-24.js'),
  () => import('./module-25.js'),
  () => import('./module-26.js'),
  () => import('./module-27.js'),
  () => import('./module-28.js'),
  () => import('./module-29.js'),
  () => import('./module-30.js'),
  () => import('./module-31.js'),
  () => import('./module-32.js'),
  () => import('./module-33.js'),
  () => import('./module-34.js'),
  () => import('./module-35.js'),
  () => import('./module-36.js'),
  () => import('./module-37.js'),
  () => import('./module-38.js'),
  () => import('./module-39.js'),
  () => import('./module-40.js'),
  () => import('./module-41.js'),
  () => import('./module-42.js'),
  () => import('./module-43.js'),
  () => import('./module-44.js'),
  () => import('./module-45.js'),
  () => import('./module-46.js'),
  () => import('./module-47.js'),
  () => import('./module-48.js'),
  () => import('./module-49.js'),
  () => import('./module-50.js'),
  () => import('./module-51.js'),
  () => import('./module-52.js'),
  () => import('./module-53.js'),
  () => import('./module-54.js'),
  () => import('./module-55.js'),
  () => import('./module-56.js'),
  () => import('./module-57.js'),
  () => import('./module-58.js'),
  () => import('./module-59.js'),
  () => import('./module-60.js'),
  () => import('./module-61.js'),
]

it('emits a module shared by more than 60 dynamic imports once', async () => {
  let shared
  for (const [i, load] of loaders.entries()) {
    const m = await load()
    expect(m.id).toBe(i)
    expect(m.priv.startsWith(`private${i}: `)).toBe(true)
    shared ??= m.shared
    expect(m.shared).toBe(shared)
  }
  expect(countChunksContaining(shared)).toBe(1)
})
