import { leafA, leafB } from './leaf'

globalThis.__edge_log = globalThis.__edge_log || []

// Local PURE callee that closes over mutable state: MUST NOT move past `secret = 99`!
let secret = 10
function snapshotSecret() {
  return secret
}
export const snapAtInit = /*#__PURE__*/ snapshotSecret()
secret = 99

// Impure class with static field side effect: MUST run during init in order!
export class ImpureClass {
  static init = globalThis.__edge_log.push('impure-class-static')
  get() {
    return 'impure'
  }
}

// Mutable state read across standalone (non-scope-hoisted) parts
let liveCount = 1
export function bumpLive() {
  liveCount += 10
  return liveCount
}
export function getLive() {
  return liveCount
}

// Cascading split into leaf.js
export function useLeafA() {
  return leafA() + ':' + snapAtInit
}
export function useLeafB() {
  return leafB() + ':' + new ImpureClass().get()
}

// Destructuring shared init binding read by both routes
const { k1, k2 } = { k1: 'K1', k2: 'K2' }
export function readK1() {
  return k1
}
export function readK2() {
  return k2
}

// Default export alongside named exports
export default function defaultHelper() {
  return 'DEFAULT_OK'
}
