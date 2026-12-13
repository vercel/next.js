export function formatDiscountCode(code: string) {
  if (code === '') {
    throw new Error('Discount code cannot be empty')
  }
  return code.toUpperCase()
}
