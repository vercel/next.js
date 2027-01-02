// Route params can be named like Object.prototype members (`[constructor]`,
// `[__proto__]`), so only own properties count when looking them up.
export function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key)
}

/**
 * Sets `key` as an own property, even when it's `__proto__`, which a plain
 * assignment would treat as the object's prototype instead.
 */
export function setOwn(object: object, key: string, value: unknown): void {
  Object.defineProperty(object, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  })
}
