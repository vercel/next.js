export function a(depth) {
  return depth > 0 ? import('./a').then(({ a }) => a(depth - 1)) : depth
}
