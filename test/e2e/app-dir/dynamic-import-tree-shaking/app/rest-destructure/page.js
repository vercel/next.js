export default async function Page() {
  // oxlint-disable-next-line eslint-js/no-unused-vars
  const { restUsed, ...rest } = await import('../../lib/rest-module')
  return <div>{restUsed()}</div>
}
