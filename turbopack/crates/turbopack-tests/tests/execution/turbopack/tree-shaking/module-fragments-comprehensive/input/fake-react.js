export function forwardRef(render) {
  return { $$typeof: 'forward_ref', render }
}
