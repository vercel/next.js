export function ProbeResult({ result }: { result: object }) {
  return <pre id="result">{JSON.stringify(result)}</pre>
}
