export default function Page() {
  return (
    <>
      <p>hello world</p>
      <p id="env">env: {process.env.SCAN_ERROR_ENV ?? 'unset'}</p>
    </>
  )
}
