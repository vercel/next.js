export async function callGetErrorsAt(
  url: string,
  id: string,
  args: Record<string, unknown> = {}
) {
  const response = await fetch(`${url}/_next/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'get_errors', arguments: args },
    }),
  })

  const text = await response.text()
  const match = text.match(/data: ({.*})/s)
  const result = JSON.parse(match![1])
  return result.result?.content?.[0]?.text
}
