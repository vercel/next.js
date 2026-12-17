export async function loadItem() {
  return fetch('/api/item')
}

export function getHeading() {
  return 'Item'
}
