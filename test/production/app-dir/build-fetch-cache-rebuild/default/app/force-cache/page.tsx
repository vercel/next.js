export default async function Page() {
  const response = await fetch(`${process.env.DATA_URL}/explicit`, {
    cache: 'force-cache',
  })
  return <p id="value">{await response.text()}</p>
}
