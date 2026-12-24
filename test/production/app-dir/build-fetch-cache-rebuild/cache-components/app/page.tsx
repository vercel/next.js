async function getValue() {
  'use cache'
  const response = await fetch(`${process.env.DATA_URL}/implicit`)
  return response.text()
}

export default async function Page() {
  return <p id="value">{await getValue()}</p>
}
