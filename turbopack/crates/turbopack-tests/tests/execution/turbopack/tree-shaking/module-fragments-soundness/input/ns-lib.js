// Escaping namespace import on one route (`route-all`) must NOT disable splitting for narrow
// routes (`route-a`, `route-b`).
export function featA() {
  return 'NS_FEAT_A_MARKER'
}
export function featB() {
  return 'NS_FEAT_B_MARKER'
}
