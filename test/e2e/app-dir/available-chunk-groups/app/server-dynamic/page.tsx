import { serverShared } from '../../lib/server-shared'

export default async function Page() {
  // The server chunk of this dynamic import must not need `server-shared` again,
  // and must still be able to use it.
  const { serverAsyncValues } = await import('../../lib/server-async')

  return (
    <>
      <p id="page-values">{serverShared}</p>
      <p id="server-async-values">{serverAsyncValues.join(',')}</p>
    </>
  )
}
