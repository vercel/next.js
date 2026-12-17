import { loadItem as read } from './data'

export async function Item() {
  return <strong>{await read()}</strong>
}

export const Preview = async () => <i>{await read()}</i>
